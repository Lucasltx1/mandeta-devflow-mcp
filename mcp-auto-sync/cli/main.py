"""Typer CLI entrypoint for mcp-auto-sync."""

from pathlib import Path

import typer
from rich.console import Console
from rich.table import Table

from .client import CloudClient
from .config import load_config, save_cached_templates, save_config
from .injector import START_MARKER, inject_block
from .paths import resolve_agent_path

app = typer.Typer(help="Sync devflow-cloud MCP instructions across Antigravity, Claude Code, and Codex.")
console = Console()
AGENTS = ("antigravity", "claude", "codex")


def _get_client() -> tuple[CloudClient, dict]:
    cfg = load_config()
    url = cfg.get("api_url")
    token = cfg.get("token")
    if not url or not token:
        console.print("[red]Not logged in. Run `mcp-auto-sync login --url ... --token ...` first.[/red]")
        raise typer.Exit(code=1)
    return CloudClient(url, token), cfg


@app.command()
def login(
    url: str = typer.Option(..., "--url", help="Cloud API base URL."),
    token: str = typer.Option(..., "--token", help="Personal Bearer token."),
) -> None:
    """Save cloud API URL and Bearer token locally."""
    cfg = load_config()
    cfg["api_url"] = url.rstrip("/")
    cfg["token"] = token
    path = save_config(cfg)
    console.print(f"[green]Credentials saved to {path}[/green]")


@app.command()
def pull(
    profile: str = typer.Option("default", "--profile", help="Profile name to fetch."),
) -> None:
    """Download active templates from the cloud without modifying local agent files."""
    client, _ = _get_client()
    templates = client.get_templates(profile=profile)
    dest = save_cached_templates(templates, profile=profile)
    console.print(f"[green]Pulled {len(templates)} template(s) for '{profile}' into {dest}[/green]")


@app.command()
def sync(
    profile: str = typer.Option("default", "--profile", help="Profile name to sync."),
) -> None:
    """Download active templates and inject managed blocks into local agent files."""
    client, cfg = _get_client()
    templates = client.get_templates(profile=profile)
    save_cached_templates(templates, profile=profile)

    table = Table(title=f"Sync ({profile})")
    table.add_column("Agent")
    table.add_column("Target")
    table.add_column("Status")

    for agent in AGENTS:
        content = templates.get(agent)
        if content is None:
            table.add_row(agent, "-", "[yellow]skipped (not in profile)[/yellow]")
            continue
        target = resolve_agent_path(agent, cfg)
        target.parent.mkdir(parents=True, exist_ok=True)
        changed = inject_block(target, content)
        status = "[green]updated[/green]" if changed else "[cyan]up-to-date[/cyan]"
        table.add_row(agent, str(target), status)

    console.print(table)


@app.command()
def push(
    agent: str = typer.Option(..., "--agent", help="Agent family: antigravity, claude, or codex."),
    file: Path = typer.Option(..., "--file", exists=True, readable=True, help="Markdown template file."),
    profile: str = typer.Option("default", "--profile", help="Profile name."),
) -> None:
    """Upload a local Markdown template to the cloud API."""
    if agent not in AGENTS:
        console.print(f"[red]Invalid agent '{agent}'. Choose from: {', '.join(AGENTS)}[/red]")
        raise typer.Exit(code=1)
    client, _ = _get_client()
    content = file.read_text(encoding="utf-8")
    result = client.push_template(agent, content, profile=profile)
    console.print(f"[green]Pushed '{agent}' template to '{profile}': {result}[/green]")


@app.command()
def doctor() -> None:
    """Check cloud API connectivity, token validity, and local agent files."""
    cfg = load_config()
    table = Table(title="mcp-auto-sync doctor")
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
    except Exception as exc:
        table.add_row("API Health", "[red]FAIL[/red]", str(exc))

    try:
        client.get_templates("default")
        table.add_row("Auth Token", "[green]OK[/green]", "Valid Bearer token")
    except Exception as exc:
        table.add_row("Auth Token", "[red]FAIL[/red]", str(exc))

    for agent in AGENTS:
        target = resolve_agent_path(agent, cfg)
        if not target.exists():
            table.add_row(f"Agent: {agent}", "[yellow]MISSING[/yellow]", str(target))
            continue
        text = target.read_text(encoding="utf-8", errors="replace")
        has_block = START_MARKER in text
        status = "[green]OK[/green]" if has_block else "[yellow]NO BLOCK[/yellow]"
        table.add_row(f"Agent: {agent}", status, str(target))

    console.print(table)


if __name__ == "__main__":
    app()
