"""Typer CLI entrypoint for mcp-auto-sync."""

from pathlib import Path
from urllib.parse import urlparse

import httpx
import typer
from rich.console import Console
from rich.table import Table

from .client import CloudClient
from .config import ALLOWED_AGENTS, load_config, save_cached_templates, save_config, validate_profile
from .injector import inject_block, read_block
from .paths import resolve_agent_path

app = typer.Typer(help="Sync devflow-cloud MCP instructions across Antigravity, Claude Code, and Codex.")
console = Console()


def _validate_url(url: str) -> str:
    parsed = urlparse(url.strip())
    if parsed.scheme == "https" and parsed.netloc:
        return url.strip().rstrip("/")
    if parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1"}:
        return url.strip().rstrip("/")
    raise ValueError("API URL must use https:// (http:// is allowed only for localhost/127.0.0.1).")


def _get_client() -> tuple[CloudClient, dict]:
    cfg = load_config()
    url = cfg.get("api_url")
    token = cfg.get("token")
    if not url or not token:
        console.print("[red]Not logged in. Run `mcp-auto-sync login --url ...` first.[/red]")
        raise typer.Exit(code=1)
    return CloudClient(url, token), cfg


@app.command()
def login(
    url: str = typer.Option(..., "--url", help="Cloud API base URL (https:// required, except localhost/127.0.0.1)."),
    token: str = typer.Option(
        ...,
        "--token",
        prompt="Bearer token",
        hide_input=True,
        envvar="MCP_AUTO_SYNC_TOKEN",
        help="Personal Bearer token (prompted securely or read from MCP_AUTO_SYNC_TOKEN).",
    ),
) -> None:
    """Save cloud API URL and Bearer token locally."""
    try:
        clean_url = _validate_url(url)
    except ValueError as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from None
    cfg = load_config()
    cfg["api_url"] = clean_url
    cfg["token"] = token.strip()
    path = save_config(cfg)
    console.print(f"[green]Credentials saved to {path}[/green]")


@app.command()
def pull(
    profile: str = typer.Option("default", "--profile", help="Profile name to fetch."),
) -> None:
    """Download active templates from the cloud without modifying local agent files."""
    try:
        valid_profile = validate_profile(profile)
        client, _ = _get_client()
        templates = client.get_templates(profile=valid_profile)
        dest = save_cached_templates(templates, profile=valid_profile)
    except (ValueError, httpx.HTTPError) as exc:
        console.print(f"[red]Pull failed: {exc}[/red]")
        raise typer.Exit(code=1) from None
    console.print(f"[green]Pulled {len(templates)} template(s) for '{valid_profile}' into {dest}[/green]")


@app.command()
def sync(
    profile: str = typer.Option("default", "--profile", help="Profile name to sync."),
) -> None:
    """Download active templates and inject managed blocks into local agent files."""
    try:
        valid_profile = validate_profile(profile)
        client, cfg = _get_client()
        templates = client.get_templates(profile=valid_profile)
        save_cached_templates(templates, profile=valid_profile)
    except (ValueError, httpx.HTTPError) as exc:
        console.print(f"[red]Sync failed: {exc}[/red]")
        raise typer.Exit(code=1) from None

    table = Table(title=f"Sync ({valid_profile})")
    table.add_column("Agent")
    table.add_column("Target")
    table.add_column("Status")

    has_error = False
    for agent in ALLOWED_AGENTS:
        content = templates.get(agent)
        if content is None:
            table.add_row(agent, "-", "[yellow]skipped (not in profile)[/yellow]")
            continue
        try:
            target = resolve_agent_path(agent, cfg)
            if not target.parent.exists():
                table.add_row(agent, str(target), "[yellow]agente não instalado[/yellow]")
                continue
            changed = inject_block(target, content)
            status = "[green]updated[/green]" if changed else "[cyan]up-to-date[/cyan]"
            table.add_row(agent, str(target), status)
        except (ValueError, RuntimeError, OSError) as exc:
            has_error = True
            table.add_row(agent, str(target) if "target" in locals() else "-", f"[red]error: {exc}[/red]")

    console.print(table)
    if has_error:
        raise typer.Exit(code=1)


@app.command()
def push(
    agent: str = typer.Option(..., "--agent", help="Agent family: antigravity, claude, or codex."),
    file: Path = typer.Option(..., "--file", exists=True, readable=True, help="Markdown template file."),
    profile: str = typer.Option("default", "--profile", help="Profile name."),
) -> None:
    """Upload a local Markdown template to the cloud API."""
    if agent not in ALLOWED_AGENTS:
        console.print(f"[red]Invalid agent '{agent}'. Choose from: {', '.join(ALLOWED_AGENTS)}[/red]")
        raise typer.Exit(code=1)
    try:
        valid_profile = validate_profile(profile)
        client, _ = _get_client()
        content = file.read_text(encoding="utf-8")
        result = client.push_template(agent, content, profile=valid_profile)
    except (ValueError, OSError, httpx.HTTPError) as exc:
        console.print(f"[red]Push failed: {exc}[/red]")
        raise typer.Exit(code=1) from None
    console.print(f"[green]Pushed '{agent}' template to '{valid_profile}': {result}[/green]")


@app.command()
def doctor(
    profile: str = typer.Option("default", "--profile", help="Profile name to check."),
) -> None:
    """Check cloud API connectivity, token validity, and local agent files."""
    try:
        valid_profile = validate_profile(profile)
    except ValueError as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from None

    cfg = load_config()
    table = Table(title=f"mcp-auto-sync doctor ({valid_profile})")
    table.add_column("Check")
    table.add_column("Status")
    table.add_column("Details")

    url = cfg.get("api_url")
    token = cfg.get("token")
    if not url or not token:
        table.add_row("Config", "[red]FAIL[/red]", "Missing api_url or token (run login)")
        console.print(table)
        raise typer.Exit(code=1)

    client = CloudClient(url, token)
    try:
        health = client.health()
        table.add_row("API Health", "[green]OK[/green]", str(health))
    except httpx.HTTPError as exc:
        table.add_row("API Health", "[red]FAIL[/red]", str(exc))

    try:
        client.get_templates(valid_profile)
        table.add_row("Auth Token", "[green]OK[/green]", f"Valid Bearer token for '{valid_profile}'")
    except (ValueError, httpx.HTTPError) as exc:
        table.add_row("Auth Token", "[red]FAIL[/red]", str(exc))

    for agent in ALLOWED_AGENTS:
        try:
            target = resolve_agent_path(agent, cfg)
        except ValueError as exc:
            table.add_row(f"Agent: {agent}", "[red]FAIL[/red]", str(exc))
            continue

        lock_path = target.parent / f"{target.name}.devflow-auto.lock"
        if lock_path.exists():
            table.add_row(f"Agent: {agent}", "[red]LOCKED[/red]", f"Lock exists: {lock_path}")
            continue
        if not target.parent.exists():
            table.add_row(f"Agent: {agent}", "[yellow]NOT INSTALLED[/yellow]", str(target.parent))
            continue
        if not target.exists():
            table.add_row(f"Agent: {agent}", "[yellow]MISSING[/yellow]", str(target))
            continue

        try:
            block = read_block(target)
            status = "[green]OK[/green]" if block is not None else "[yellow]NO BLOCK[/yellow]"
            table.add_row(f"Agent: {agent}", status, str(target))
        except (ValueError, OSError) as exc:
            table.add_row(f"Agent: {agent}", "[red]ERROR[/red]", str(exc))

    console.print(table)


if __name__ == "__main__":
    app()
