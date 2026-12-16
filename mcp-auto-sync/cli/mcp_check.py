"""Read-only check that the devflow-cloud MCP server is configured for an agent.

The doctor only reads these files, so links are followed (dotfile managers
often link them) as long as the final target is a regular file. Values from
the configuration are never returned, only fixed status messages.
"""

import json
import os
import stat
import tomllib
from collections.abc import Mapping
from pathlib import Path

from .paths import resolve_agent_mcp_path

SERVER_NAME = "devflow-cloud"
MAX_CONFIG_BYTES = 4 * 1024 * 1024
# O_NONBLOCK keeps a FIFO planted at the config path from blocking the open.
_READ_FLAGS = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)


class _Invalid(ValueError):
    """The configuration exists but cannot be used."""


def _broken_link_on(path: Path) -> bool:
    """True when the path or an ancestor is a link whose target is gone."""
    return any(os.path.lexists(part) and not os.path.exists(part) for part in (path, *path.parents))


def _read_config(path: Path) -> str | None:
    """Return the file text, None when absent; raise _Invalid when unusable."""
    try:
        fd = os.open(path, _READ_FLAGS)
    except FileNotFoundError:
        if _broken_link_on(path):
            raise _Invalid from None
        return None
    except OSError:
        raise _Invalid from None
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_CONFIG_BYTES:
            raise _Invalid
        data = stream.read(MAX_CONFIG_BYTES + 1)
    if len(data) > MAX_CONFIG_BYTES:
        raise _Invalid
    return data.decode("utf-8-sig")


def _parse(text: str, toml: bool) -> Mapping:
    settings = tomllib.loads(text) if toml else json.loads(text)
    if not isinstance(settings, Mapping):
        raise _Invalid
    return settings


def _has_server(container: Mapping, key: str) -> bool:
    servers = container.get(key, {})
    if not isinstance(servers, Mapping):
        raise _Invalid
    if SERVER_NAME not in servers:
        return False
    if not isinstance(servers[SERVER_NAME], Mapping):
        raise _Invalid
    return True


def _same_path(left: str, right: Path) -> bool:
    def normalize(value: str) -> str:
        return os.path.normcase(os.path.normpath(value))

    return normalize(left) == normalize(str(right))


def _local_scope(settings: Mapping, cwd: Path) -> bool:
    """Claude Code keeps local-scope servers under projects[<absolute path>]."""
    projects = settings.get("projects", {})
    if not isinstance(projects, Mapping):
        raise _Invalid
    for key, project in projects.items():
        if isinstance(key, str) and _same_path(key, cwd):
            if not isinstance(project, Mapping):
                raise _Invalid
            return _has_server(project, "mcpServers")
    return False


def _claude_scope(user_text: str | None, cwd: Path) -> str | None:
    """Return the highest-precedence scope that defines the server, if any."""
    settings = _parse(user_text, toml=False) if user_text is not None else {}
    project_text = _read_config(cwd / ".mcp.json")
    project = _parse(project_text, toml=False) if project_text is not None else {}
    if _local_scope(settings, cwd):
        return "local"
    if _has_server(project, "mcpServers"):
        return "project"
    if _has_server(settings, "mcpServers"):
        return "user"
    return None


def check_mcp(agent: str, cfg: Mapping, installed: bool) -> tuple[str, str]:
    """Return (status, details) for the devflow-cloud server of one agent."""
    try:
        text = _read_config(resolve_agent_mcp_path(agent, cfg))
        if agent == "claude":
            scope = _claude_scope(text, Path.cwd())
            if scope is not None:
                return "OK", f"{SERVER_NAME} is configured ({scope} scope)"
            found_file = text is not None
        elif text is None:
            found_file = False
        else:
            if agent == "codex":
                found = _has_server(_parse(text, toml=True), "mcp_servers")
            else:
                found = _has_server(_parse(text, toml=False), "mcpServers")
            if found:
                return "OK", f"{SERVER_NAME} is configured"
            found_file = True
    except (OSError, ValueError, RecursionError):
        return "ERROR", "MCP configuration is invalid or unreadable"
    if found_file:
        return "MISSING", f"{SERVER_NAME} is not configured"
    if not installed:
        return "NOT INSTALLED", "Agent files were not found"
    return "MISSING", "MCP configuration file was not found"
