"""Local configuration and template cache for mcp-auto-sync."""

import json
import os
import re
from pathlib import Path
from typing import Any
from uuid import uuid4


DEFAULT_CONFIG_DIR = Path.home() / ".mcp-auto-sync"
CONFIG_FILENAME = "config.json"
ALLOWED_AGENTS = ("antigravity", "claude", "codex")
_PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def validate_profile(profile: str) -> str:
    """Validate profile name against ^[a-z0-9][a-z0-9_-]*$ (max 64 chars)."""
    if not isinstance(profile, str) or not _PROFILE_RE.fullmatch(profile):
        raise ValueError(
            "Invalid profile name. Use 1-64 lowercase alphanumeric, '_' or '-' chars starting with [a-z0-9]."
        )
    return profile


def config_path(config_dir: Path | None = None) -> Path:
    base = config_dir or DEFAULT_CONFIG_DIR
    return base / CONFIG_FILENAME


def load_config(config_dir: Path | None = None) -> dict[str, Any]:
    path = config_path(config_dir)
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Invalid config.json format")
    return data


def save_config(data: dict[str, Any], config_dir: Path | None = None) -> Path:
    """Atomically write config.json with 0600 permissions."""
    path = config_path(config_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, indent=2) + "\n"
    tmp_path = path.parent / f".{CONFIG_FILENAME}.{uuid4().hex}.tmp"
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
        os.chmod(path, 0o600)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise
    return path


def cache_dir(profile: str = "default", config_dir: Path | None = None) -> Path:
    valid_profile = validate_profile(profile)
    base = config_dir or DEFAULT_CONFIG_DIR
    return base / "cache" / valid_profile


def save_cached_templates(
    templates: dict[str, str],
    profile: str = "default",
    config_dir: Path | None = None,
) -> Path:
    target_dir = cache_dir(profile, config_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    for agent, content in templates.items():
        if agent not in ALLOWED_AGENTS:
            raise ValueError(f"Unsupported agent family: {agent}")
        (target_dir / f"{agent}.md").write_text(content, encoding="utf-8")
    return target_dir
