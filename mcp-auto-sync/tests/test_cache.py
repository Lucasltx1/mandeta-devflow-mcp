"""Tests for the template cache: atomic writes that never follow links (H1)."""

import os
import subprocess
from pathlib import Path

import pytest

from cli.config import cache_dir, save_cached_templates
from tests.test_cli import api, home, logged_in, runner  # noqa: F401  (pytest fixtures)
from cli.main import app

PERSONAL = b"# conteudo pessoal\r\n"


def _cache_file(config_dir: Path, agent: str = "claude") -> Path:
    return cache_dir("default", config_dir) / f"{agent}.md"


def _leftovers(directory: Path) -> list[str]:
    return sorted(p.name for p in directory.iterdir() if p.name.endswith(".tmp"))


def _junction(link: Path, target: Path) -> None:
    result = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True, check=False
    )
    if result.returncode != 0:
        pytest.skip("could not create a directory junction")


def test_writes_exact_utf8_bytes_and_replaces_existing_files(tmp_path):
    save_cached_templates({"claude": "primeira\n", "codex": "çodex\n"}, config_dir=tmp_path)
    target = save_cached_templates({"claude": "segunda\n"}, config_dir=tmp_path)

    assert target == cache_dir("default", tmp_path)
    assert _cache_file(tmp_path).read_bytes() == b"segunda\n"
    assert _cache_file(tmp_path, "codex").read_bytes() == "çodex\n".encode()
    assert _leftovers(target) == []


@pytest.mark.skipif(os.name == "nt", reason="POSIX permission bits")
def test_cache_files_are_private(tmp_path):
    save_cached_templates({"claude": "x"}, config_dir=tmp_path)

    assert _cache_file(tmp_path).stat().st_mode & 0o777 == 0o600


def test_hardlinked_cache_entry_is_refused_and_linked_file_kept(tmp_path):
    rules = tmp_path / "CLAUDE.md"
    rules.write_bytes(PERSONAL)
    _cache_file(tmp_path).parent.mkdir(parents=True)
    os.link(rules, _cache_file(tmp_path))

    with pytest.raises(ValueError):
        save_cached_templates({"claude": "TEMPLATE\n"}, config_dir=tmp_path)

    assert rules.read_bytes() == PERSONAL


def test_symlinked_cache_entry_is_refused(tmp_path):
    rules = tmp_path / "CLAUDE.md"
    rules.write_bytes(PERSONAL)
    _cache_file(tmp_path).parent.mkdir(parents=True)
    try:
        _cache_file(tmp_path).symlink_to(rules)
    except OSError as error:
        pytest.skip(f"symlinks unavailable here: {error}")

    with pytest.raises(ValueError):
        save_cached_templates({"claude": "TEMPLATE\n"}, config_dir=tmp_path)

    assert rules.read_bytes() == PERSONAL


def test_linked_cache_directory_is_refused(tmp_path):
    agent_dir = tmp_path / ".claude"
    agent_dir.mkdir()
    (agent_dir / "claude.md").write_bytes(PERSONAL)
    link = cache_dir("default", tmp_path / "cfg")
    link.parent.mkdir(parents=True)
    if os.name == "nt":
        _junction(link, agent_dir)
    else:
        link.symlink_to(agent_dir, target_is_directory=True)

    with pytest.raises(ValueError):
        save_cached_templates({"claude": "TEMPLATE\n"}, config_dir=tmp_path / "cfg")

    assert (agent_dir / "claude.md").read_bytes() == PERSONAL


def test_unknown_agent_is_refused_before_writing_anything(tmp_path):
    with pytest.raises(ValueError):
        save_cached_templates({"claude": "x", "../evil": "y"}, config_dir=tmp_path)

    assert not _cache_file(tmp_path).exists()


def test_non_text_content_is_refused(tmp_path):
    with pytest.raises(ValueError):
        save_cached_templates({"claude": {"content_md": "x"}}, config_dir=tmp_path)  # type: ignore[dict-item]


def test_failed_replace_keeps_old_content_and_leaves_no_temporary_file(tmp_path, monkeypatch):
    save_cached_templates({"claude": "antigo\n"}, config_dir=tmp_path)

    def fail(*args, **kwargs):
        raise OSError("simulated replace failure")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError):
        save_cached_templates({"claude": "novo\n"}, config_dir=tmp_path)

    assert _cache_file(tmp_path).read_bytes() == b"antigo\n"
    assert _leftovers(_cache_file(tmp_path).parent) == []


@pytest.mark.parametrize("command", ["pull", "sync"])
def test_cli_stops_cleanly_when_the_cache_entry_is_linked(logged_in, api, command):  # noqa: F811
    rules = logged_in / "agents" / ".claude" / "CLAUDE.md"
    rules.write_bytes(PERSONAL)
    cached = logged_in / ".mcp-auto-sync" / "cache" / "default" / "claude.md"
    cached.parent.mkdir(parents=True)
    os.link(rules, cached)

    result = runner.invoke(app, [command])

    assert result.exit_code == 1
    assert isinstance(result.exception, SystemExit)
    assert "failed" in result.output
    assert rules.read_bytes() == PERSONAL
    assert not (rules.parent / "CLAUDE.md.bak").exists()
