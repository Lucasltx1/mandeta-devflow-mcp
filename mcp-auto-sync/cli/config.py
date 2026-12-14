"""Local configuration and template cache for mcp-auto-sync."""

import json
from pathlib import Path
from typing import Any


DEFAULT_CONFIG_DIR = Path.home() / ".mcp-auto-sync"
CONFIG_FILENAME = "config.json"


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
    path = config_path(config_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return path


def cache_dir(profile: str = "default", config_dir: Path | None = None) -> Path:
    base = config_dir or DEFAULT_CONFIG_DIR
    return base / "cache" / profile


def save_cached_templates(
    templates: dict[str, str],
    profile: str = "default",
    config_dir: Path | None = None,
) -> Path:
    target_dir = cache_dir(profile, config_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    for agent, content in templates.items():
        (target_dir / f"{agent}.md").write_text(content, encoding="utf-8")
    return target_dir
