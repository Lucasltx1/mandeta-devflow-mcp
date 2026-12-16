"""Typer CLI entrypoint for mcp-auto-sync."""

import json
import tomllib
from pathlib import Path

import httpx
import typer
from rich.console import Console
from rich.table import Table

from .client import CloudClient, validate_api_url
from .config import ALLOWED_AGENTS, load_config, save_cached_templates, save_config, validate_profile
from .injector import _open_parent, _read, _regular_file, inject_block, read_block
from .paths import resolve_agent_mcp_path, resolve_agent_path

app = typer.Typer(help="Sync devflow-cloud MCP instructions across Antigravity, Claude Code, and Codex.")
console = Console()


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
        clean_url = validate_api_url(url)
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


def _check_mcp(agent: str, cfg: dict, installed: bool) -> tuple[str, str]:
    try:
        path = resolve_agent_mcp_path(agent, cfg)
        with _open_parent(path.parent) as parent_fd:
            name = path.name if parent_fd is not None else str(path)
            info = _regular_file(name, parent_fd)
            if info is None:
                raise FileNotFoundError
            text = _read(name, parent_fd, info).decode("utf-8-sig")
        if agent == "codex":
            settings = tomllib.loads(text)
            key = "mcp_servers"
        else:
            settings = json.loads(text)
            key = "mcpServers"
        if not isinstance(settings, dict):
            raise ValueError
        servers = settings.get(key, {})
        if not isinstance(servers, dict):
            raise ValueError
        if "devflow-cloud" in servers:
            if not isinstance(servers["devflow-cloud"], dict):
                raise ValueError
            return "OK", "devflow-cloud is configured"
    except FileNotFoundError:
        if not installed:
            return "NOT INSTALLED", "Agent files were not found"
        return "MISSING", "MCP configuration file was not found"
    except (OSError, ValueError, RuntimeError):
        return "ERROR", "MCP configuration is invalid or unreadable"
    return "MISSING", "devflow-cloud is not configured"


@app.command()
def doctor(
    profile: str = typer.Option("default", "--profile", help="Profile name to check."),
) -> None:
    """Check the cloud API, token, agent rules, and devflow-cloud MCP configuration."""
    try:
        valid_profile = validate_profile(profile)
    except ValueError as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from None

    table = Table(title=f"mcp-auto-sync doctor ({valid_profile})")
    table.add_column("Check")
    table.add_column("Status")
    table.add_column("Details")

    try:
        cfg = load_config()
    except (OSError, ValueError, RecursionError):
        table.add_row("Config", "[red]ERROR[/red]", "config.json is invalid or unreadable")
        console.print(table)
        raise typer.Exit(code=1) from None

    url, token = cfg.get("api_url"), cfg.get("token")
    if not url or not isinstance(token, str) or not token.strip():
        table.add_row("Config", "[red]FAIL[/red]", "Missing api_url or token (run login)")
        console.print(table)
        raise typer.Exit(code=1)
    try:
        client = CloudClient(url, token)
    except ValueError as exc:
        table.add_row("Config", "[red]FAIL[/red]", str(exc))
        console.print(table)
        raise typer.Exit(code=1) from None

    failed = False

    def add_check(check: str, status: str, details: str) -> None:
        nonlocal failed
        if status == "OK":
            color = "green"
        elif status == "NOT INSTALLED":
            color = "yellow"
        else:
            color = "red"
            failed = True
        table.add_row(check, f"[{color}]{status}[/{color}]", details)

    try:
        health = client.health()
        if not isinstance(health, dict) or health.get("status") != "ok":
            raise ValueError
        add_check("API Health", "OK", "API is healthy")
    except (ValueError, httpx.HTTPError):
        add_check("API Health", "FAIL", "Cloud API health check failed")

    try:
        client.get_templates(valid_profile)
        add_check("Auth Token", "OK", f"Valid Bearer token for '{valid_profile}'")
    except (ValueError, httpx.HTTPError):
        add_check("Auth Token", "FAIL", "Could not verify the token for this profile")

    for agent in ALLOWED_AGENTS:
        check = f"Agent: {agent}"
        installed = False
        try:
            target = resolve_agent_path(agent, cfg)
        except ValueError:
            add_check(check, "FAIL", "Invalid agent rules path")
        else:
            try:
                installed = target.parent.exists()
                lock_path = target.with_name(f"{target.name}.devflow-auto.lock")
                if not installed:
                    add_check(check, "NOT INSTALLED", "Agent rules directory was not found")
                elif lock_path.exists():
                    add_check(check, "LOCKED", "Agent rules file is locked")
                elif not target.exists():
                    add_check(check, "MISSING", "Agent rules file was not found")
                elif read_block(target) is None:
                    add_check(check, "NO BLOCK", "Managed rules block was not found")
                else:
                    add_check(check, "OK", "Managed rules block is present")
            except (OSError, ValueError, RuntimeError):
                add_check(check, "ERROR", "Agent rules file is invalid or unreadable")

        status, details = _check_mcp(agent, cfg, installed)
        add_check(f"MCP: {agent}", status, details)

    console.print(table)
    if failed:
        raise typer.Exit(code=1)


if __name__ == "__main__":
    app()
