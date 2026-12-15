"""Tests for the managed-block injector and agent path resolution."""

import os
from pathlib import Path

import pytest

from cli.injector import END_MARKER, START_MARKER, inject_block, read_block
from cli.paths import resolve_agent_path

WRAPPED = f"{START_MARKER}\nREGRA\n{END_MARKER}\n"


def _lock_for(target: Path) -> Path:
    return target.with_name(target.name + ".devflow-auto.lock")


def test_backup_holds_original_bytes_and_outside_content_is_kept(tmp_path):
    target = tmp_path / "CLAUDE.md"
    original = b"\xef\xbb\xbf# pessoal\r\nlinha minha\r\n"
    target.write_bytes(original)

    assert inject_block(target, WRAPPED) is True

    updated = target.read_bytes()
    assert (tmp_path / "CLAUDE.md.bak").read_bytes() == original
    assert updated.startswith(original)
    assert updated.count(START_MARKER.encode()) == 1
    assert updated.count(END_MARKER.encode()) == 1
    assert b"REGRA\r\n" in updated
    assert b"\n" not in updated.replace(b"\r\n", b"")


def test_only_the_managed_block_changes(tmp_path):
    target = tmp_path / "AGENTS.md"
    target.write_bytes(f"antes\n{START_MARKER}\nvelho\n{END_MARKER}\ndepois\n".encode())

    inject_block(target, "novo\n")

    assert target.read_bytes() == f"antes\n{START_MARKER}\nnovo\n{END_MARKER}\ndepois\n".encode()


def test_second_sync_is_a_no_op_and_keeps_the_backup(tmp_path):
    target = tmp_path / "CLAUDE.md"
    target.write_text("# pessoal\n", encoding="utf-8")
    inject_block(target, WRAPPED)
    backup = (tmp_path / "CLAUDE.md.bak").read_bytes()

    assert inject_block(target, WRAPPED) is False
    assert (tmp_path / "CLAUDE.md.bak").read_bytes() == backup


def test_new_file_is_created_without_backup(tmp_path):
    target = tmp_path / "GEMINI.md"

    assert inject_block(target, "REGRA\n") is True

    assert target.read_bytes() == f"{START_MARKER}\nREGRA\n{END_MARKER}\n".encode()
    assert not (tmp_path / "GEMINI.md.bak").exists()


def test_no_temporary_or_lock_files_are_left(tmp_path):
    target = tmp_path / "CLAUDE.md"
    target.write_text("x\n", encoding="utf-8")

    inject_block(target, WRAPPED)

    assert sorted(p.name for p in tmp_path.iterdir()) == ["CLAUDE.md", "CLAUDE.md.bak"]


def test_read_block_returns_body_or_none(tmp_path):
    target = tmp_path / "CLAUDE.md"
    assert read_block(target) is None
    target.write_bytes(b"sem bloco\n")
    assert read_block(target) is None

    inject_block(target, WRAPPED)

    assert read_block(target) == "REGRA\n"


@pytest.mark.parametrize(
    "content",
    [
        f"{START_MARKER}\nsem fim\n",
        f"{END_MARKER}\n{START_MARKER}\n",
        f"{START_MARKER}\na\n{END_MARKER}\n{START_MARKER}\nb\n{END_MARKER}\n",
        f"texto {START_MARKER}\na\n{END_MARKER}\n",
    ],
    ids=["missing-end", "reversed", "duplicated", "not-standalone"],
)
def test_malformed_markers_are_refused_without_writing(tmp_path, content):
    target = tmp_path / "CLAUDE.md"
    target.write_text(content, encoding="utf-8")
    before = target.read_bytes()

    with pytest.raises(ValueError):
        inject_block(target, "REGRA\n")

    assert target.read_bytes() == before
    assert not (tmp_path / "CLAUDE.md.bak").exists()


@pytest.mark.parametrize(
    "template",
    [f"fora\n{WRAPPED}", "com\x00nul", f"{START_MARKER}\nsem fim\n"],
    ids=["text-outside-block", "nul", "unbalanced"],
)
def test_invalid_templates_are_refused(tmp_path, template):
    target = tmp_path / "CLAUDE.md"
    target.write_text("x\n", encoding="utf-8")

    with pytest.raises(ValueError):
        inject_block(target, template)

    assert target.read_text(encoding="utf-8") == "x\n"


def test_invalid_utf8_target_is_refused(tmp_path):
    target = tmp_path / "CLAUDE.md"
    target.write_bytes(b"\xff\xfe invalido")

    with pytest.raises(ValueError):
        inject_block(target, "REGRA\n")

    assert target.read_bytes() == b"\xff\xfe invalido"


def test_existing_lock_blocks_sync_and_keeps_file(tmp_path):
    target = tmp_path / "CLAUDE.md"
    target.write_text("x\n", encoding="utf-8")
    _lock_for(target).write_text("", encoding="utf-8")

    with pytest.raises(RuntimeError):
        inject_block(target, "REGRA\n")

    assert target.read_text(encoding="utf-8") == "x\n"
    assert _lock_for(target).exists()


def test_hardlinked_target_is_refused(tmp_path):
    target = tmp_path / "CLAUDE.md"
    target.write_text("x\n", encoding="utf-8")
    os.link(target, tmp_path / "outro.md")

    with pytest.raises(ValueError):
        inject_block(target, "REGRA\n")

    assert target.read_text(encoding="utf-8") == "x\n"


def test_symlinked_target_is_refused(tmp_path):
    real = tmp_path / "real.md"
    real.write_text("x\n", encoding="utf-8")
    link = tmp_path / "CLAUDE.md"
    try:
        link.symlink_to(real)
    except OSError as error:
        pytest.skip(f"symlinks unavailable here: {error}")

    with pytest.raises(ValueError):
        inject_block(link, "REGRA\n")

    assert real.read_text(encoding="utf-8") == "x\n"


def test_relative_target_path_is_refused():
    with pytest.raises(ValueError):
        inject_block("CLAUDE.md", "REGRA\n")


def test_default_agent_paths(tmp_path):
    expected = {
        "antigravity": tmp_path / ".gemini" / "GEMINI.md",
        "claude": tmp_path / ".claude" / "CLAUDE.md",
        "codex": tmp_path / ".codex" / "AGENTS.md",
    }
    for agent, path in expected.items():
        assert resolve_agent_path(agent, {}, system="linux", home=tmp_path) == path


def test_overrides_per_agent_and_operating_system(tmp_path):
    windows_path = str(tmp_path / "win" / "CLAUDE.md")
    config = {
        "paths": {
            "claude": {"windows": windows_path, "default": "~/custom/CLAUDE.md"},
            "codex": str(tmp_path / "codex" / "AGENTS.md"),
        }
    }

    assert resolve_agent_path("claude", config, system="windows", home=tmp_path) == Path(windows_path)
    assert resolve_agent_path("claude", config, system="linux", home=tmp_path) == tmp_path / "custom" / "CLAUDE.md"
    assert resolve_agent_path("codex", config, system="macos", home=tmp_path) == tmp_path / "codex" / "AGENTS.md"
    assert resolve_agent_path("antigravity", config, system="linux", home=tmp_path) == tmp_path / ".gemini" / "GEMINI.md"


@pytest.mark.parametrize(
    ("agent", "config", "system"),
    [
        ("gpt", {}, "linux"),
        ("claude", {}, "plan9"),
        ("claude", {"paths": {"claude": "relative/CLAUDE.md"}}, "linux"),
        ("claude", {"paths": {"claude": "~/"}}, "linux"),
        ("claude", {"paths": {"claude": ""}}, "linux"),
        ("claude", {"paths": {"claude": {"solaris": "/x/CLAUDE.md"}}}, "linux"),
        ("claude", {"paths": {"gpt": "/x/AGENTS.md"}}, "linux"),
    ],
    ids=["unknown-agent", "unknown-os", "relative", "empty-home", "empty", "unknown-os-key", "unknown-agent-key"],
)
def test_invalid_path_configuration_is_refused(tmp_path, agent, config, system):
    with pytest.raises(ValueError):
        resolve_agent_path(agent, config, system=system, home=tmp_path)


def test_parent_traversal_override_is_refused(tmp_path):
    override = str(tmp_path / "a" / ".." / "CLAUDE.md")

    with pytest.raises(ValueError):
        resolve_agent_path("claude", {"paths": {"claude": override}}, system="linux", home=tmp_path)
