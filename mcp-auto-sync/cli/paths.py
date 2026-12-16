"""Resolve agent rule files and MCP configs from local config.json."""

import ntpath
import sys
from collections.abc import Mapping
from pathlib import Path, PureWindowsPath


_DEFAULT_PATHS = {
    "antigravity": (".gemini", "GEMINI.md"),
    "claude": (".claude", "CLAUDE.md"),
    "codex": (".codex", "AGENTS.md"),
}
_DEFAULT_MCP_PATHS = {
    "antigravity": (".gemini", "config", "mcp_config.json"),
    "claude": (".claude.json",),
    "codex": (".codex", "config.toml"),
}
_SYSTEMS = {"windows", "macos", "linux"}


def _windows_reserved(part: str) -> bool:
    if hasattr(ntpath, "isreserved"):
        return ntpath.isreserved(part)
    # Python 3.11 and 3.12 expose the device-name check through pathlib.
    return PureWindowsPath(part).is_reserved() or any(char in part for char in '<>:"|?*')


def resolve_agent_path(
    agent: str,
    config: Mapping[str, object] | None = None,
    *,
    system: str | None = None,
    home: Path | None = None,
) -> Path:
    """Resolve config['paths'][agent] as a path or a per-OS mapping.

    OS keys are windows, macos, and linux, with an optional default.
    Paths are absolute or start with ~/ (also ~\\ on Windows). A local
    project file can be selected by setting an absolute override.
    """
    return _resolve_path(agent, config, "paths", _DEFAULT_PATHS, system, home)


def resolve_agent_mcp_path(
    agent: str,
    config: Mapping[str, object] | None = None,
    *,
    system: str | None = None,
    home: Path | None = None,
) -> Path:
    """Resolve config['mcp_paths'][agent] using the same rules as 'paths'."""
    return _resolve_path(agent, config, "mcp_paths", _DEFAULT_MCP_PATHS, system, home)


def _resolve_path(
    agent: str,
    config: Mapping[str, object] | None,
    key: str,
    defaults: Mapping[str, tuple[str, ...]],
    system: str | None,
    home: Path | None,
) -> Path:
    if agent not in defaults:
        raise ValueError("Unknown agent family")
    if system is None:
        system = {"win32": "windows", "darwin": "macos", "linux": "linux"}.get(sys.platform)
    if system not in _SYSTEMS:
        raise ValueError("Unsupported operating system")

    paths = {} if config is None else config.get(key, {})
    if not isinstance(paths, Mapping) or paths.keys() - defaults.keys():
        raise ValueError(f"Expected {key} keyed by agent family")

    home = Path.home() if home is None else home
    if agent not in paths:
        return _absolute_path(home.joinpath(*defaults[agent]))

    override = paths[agent]
    if isinstance(override, Mapping):
        if override.keys() - (_SYSTEMS | {"default"}):
            raise ValueError("Unknown operating system in agent paths")
        if system not in override and "default" not in override:
            return _absolute_path(home.joinpath(*defaults[agent]))
        override = override.get(system, override.get("default"))
    if not isinstance(override, str) or not override.strip():
        raise ValueError("Expected a non-empty agent path")
    if override.startswith(("~/", "~\\") if sys.platform == "win32" else "~/"):
        relative = Path(override[2:])
        if not relative.parts or relative.anchor:
            raise ValueError("Invalid home-relative agent path")
        return _absolute_path(home / relative)
    return _absolute_path(override)


def _absolute_path(value: str | Path) -> Path:
    """Validate a local path without resolving links or collapsing traversal."""
    path = Path(value)
    if not path.is_absolute() or not path.name or ".." in path.parts:
        raise ValueError("Expected an absolute file path without parent traversal")
    if any(ord(character) < 32 or ord(character) == 127 for character in str(path)):
        raise ValueError("Control character in file path")
    if sys.platform == "win32":
        if path.drive.startswith(("\\\\?\\", "\\\\.\\")) or any(
            _windows_reserved(part) or part.endswith((".", " "))
            for part in path.parts[1:]
        ):
            raise ValueError("Unsupported Windows file path")
    return path
