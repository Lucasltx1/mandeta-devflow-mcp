"""Local configuration and template cache for mcp-auto-sync."""

import json
import os
import re
import stat
from pathlib import Path
from typing import Any
from uuid import uuid4

from .injector import _directory_chain, _is_link, _open_parent, _regular_file, _snapshot, _staged


_CACHE_FILE_MODE = 0o600
_CACHE_DIR_MODE = 0o700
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


def _ensure_real_directory(path: Path) -> None:
    """Create ``path`` one component at a time, refusing any link on the way.

    Every existing component is checked with lstat before the next one is
    created, so a symlink or junction in an ancestor (or a broken link) is
    refused before anything is created through it.
    """
    for directory in (*reversed(path.parents), path):
        try:
            info = directory.lstat()
        except FileNotFoundError:
            directory.mkdir(mode=_CACHE_DIR_MODE)
            info = directory.lstat()
        if _is_link(info) or not stat.S_ISDIR(info.st_mode):
            raise ValueError(f"Cache directory must not be or contain a link: {directory}")


def save_cached_templates(
    templates: dict[str, str],
    profile: str = "default",
    config_dir: Path | None = None,
) -> Path:
    """Write each template atomically into the profile cache.

    Links are never followed: a cache directory, an ancestor or an entry that
    is a symlink, junction or hardlink raises ValueError, so a planted link
    cannot redirect the write into an agent's rules file. File system errors
    are reported as ValueError too, with their cause, so callers can show a
    short message instead of a traceback.
    """
    for agent, content in templates.items():
        if agent not in ALLOWED_AGENTS:
            raise ValueError(f"Unsupported agent family: {agent}")
        if not isinstance(content, str):
            raise ValueError(f"Template for {agent} must be text")

    target_dir = cache_dir(profile, config_dir)
    absolute_dir = Path(os.path.abspath(target_dir))
    try:
        _write_cache(absolute_dir, templates)
    except OSError as error:
        raise ValueError(f"Could not write template cache in {absolute_dir}: {error}") from None
    except RuntimeError as error:
        raise ValueError(str(error)) from None
    return target_dir


def _write_cache(target_dir: Path, templates: dict[str, str]) -> None:
    _ensure_real_directory(target_dir)
    chain = _directory_chain(target_dir)
    with _open_parent(target_dir) as fd:
        for agent, content in templates.items():
            leaf = f"{agent}.md"
            entry = leaf if fd is not None else str(target_dir / leaf)
            seen = _snapshot(_check_entry(target_dir, leaf, entry, fd))
            with _staged(target_dir, fd, content.encode("utf-8"), _CACHE_FILE_MODE) as staged:
                # Re-check right before the swap: the directory chain and the
                # entry must be exactly the ones validated above.
                if _directory_chain(target_dir) != chain:
                    raise RuntimeError(f"Cache directory changed while writing: {target_dir}")
                if _snapshot(_check_entry(target_dir, leaf, entry, fd)) != seen:
                    raise RuntimeError(f"Cache file changed while writing: {target_dir / leaf}")
                os.replace(staged, entry, src_dir_fd=fd, dst_dir_fd=fd)


def _check_entry(target_dir: Path, leaf: str, entry: str, fd: int | None) -> os.stat_result | None:
    try:
        return _regular_file(entry, fd)
    except ValueError:
        raise ValueError(f"Cache file must be a regular file without links: {target_dir / leaf}") from None
