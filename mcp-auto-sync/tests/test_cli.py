"""Tests for the Typer CLI against a mocked API and temporary agent files.

Agent paths are always overridden into tmp_path, so no test touches the real
~/.claude, ~/.codex or ~/.gemini files.
"""

import json
import os
import re
from pathlib import Path

import httpx
import pytest
from typer.testing import CliRunner

import cli.config as config_module
from cli.injector import END_MARKER, START_MARKER
from cli.main import app

TOKEN = "test-token-0123456789abcdefghijklmnop"
API_URL = "https://api.example.test"
CLAUDE_TEMPLATE = f"{START_MARKER}\nREGRA CLAUDE\n{END_MARKER}\n"

runner = CliRunner()


LIST_ROUTE = re.compile(r"/v1/profiles/(?P<profile>[a-z0-9][a-z0-9_-]{0,63})/templates")
PUT_ROUTE = re.compile(
    r"/v1/profiles/(?P<profile>[a-z0-9][a-z0-9_-]{0,63})/templates/(?P<family>antigravity|claude|codex)"
)


class FakeApi:
    """Answers only the routes of the API from task #3; anything else is 404/405."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.templates: dict[str, object] = {
            "claude": {"version": 2, "content_md": CLAUDE_TEMPLATE, "updated_at": "2026-12-15T00:00:00Z"},
            "codex": {"version": 1, "content_md": "REGRA CODEX\n", "updated_at": "2026-12-15T00:00:00Z"},
            "antigravity": {"version": 1, "content_md": "REGRA GEMINI\n", "updated_at": "2026-12-15T00:00:00Z"},
        }
        self.down = False

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.down:
            raise httpx.ConnectError("connection refused", request=request)
        path, method = request.url.path, request.method
        if path == "/health":
            if method != "GET":
                return httpx.Response(405)
            return httpx.Response(200, json={"status": "ok", "database": "ok"})
        list_match, put_match = LIST_ROUTE.fullmatch(path), PUT_ROUTE.fullmatch(path)
        if not (list_match or put_match):
            return httpx.Response(404, json={"detail": "Not Found"})
        if (list_match and method != "GET") or (put_match and method != "PUT"):
            return httpx.Response(405, json={"detail": "Method Not Allowed"})
        if request.headers.get("authorization") != f"Bearer {TOKEN}":
            return httpx.Response(401, json={"detail": "Invalid or missing bearer token."})
        if put_match:
            body = json.loads(request.content)
            if set(body) != {"content_md"}:
                return httpx.Response(422, json={"detail": []})
            return httpx.Response(
                200,
                json={"profile": put_match["profile"], "agent_family": put_match["family"], "version": 3, "updated_at": "x"},
            )
        return httpx.Response(200, json={"profile": list_match["profile"], "templates": self.templates})


@pytest.fixture
def api(monkeypatch):
    fake = FakeApi()
    real_client = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(fake), **kwargs)
    )
    return fake


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(config_module, "DEFAULT_CONFIG_DIR", tmp_path / ".mcp-auto-sync")
    monkeypatch.delenv("MCP_AUTO_SYNC_TOKEN", raising=False)
    (tmp_path / "agents" / ".claude").mkdir(parents=True)
    (tmp_path / "agents" / ".codex").mkdir(parents=True)
    return tmp_path


def _config_file(home: Path) -> Path:
    return home / ".mcp-auto-sync" / "config.json"


@pytest.fixture
def logged_in(home, api):
    result = runner.invoke(app, ["login", "--url", API_URL], input=f"{TOKEN}\n")
    assert result.exit_code == 0, result.output
    config = json.loads(_config_file(home).read_text(encoding="utf-8"))
    config["paths"] = {
        "claude": str(home / "agents" / ".claude" / "CLAUDE.md"),
        "codex": str(home / "agents" / ".codex" / "AGENTS.md"),
        "antigravity": str(home / "agents" / ".gemini" / "GEMINI.md"),
    }
    _config_file(home).write_text(json.dumps(config), encoding="utf-8")
    return home


# --- login ---------------------------------------------------------------------


def test_login_prompts_for_hidden_token_and_saves_it(home, api):
    result = runner.invoke(app, ["login", "--url", API_URL + "/"], input=f"{TOKEN}\n")

    assert result.exit_code == 0
    assert TOKEN not in result.output
    assert json.loads(_config_file(home).read_text(encoding="utf-8")) == {"api_url": API_URL, "token": TOKEN}
    assert not list(_config_file(home).parent.glob("*.tmp"))


@pytest.mark.skipif(os.name == "nt", reason="POSIX permission bits; Windows relies on the profile ACL")
def test_login_saves_config_readable_only_by_the_owner(home, api):
    runner.invoke(app, ["login", "--url", API_URL], input=f"{TOKEN}\n")

    assert _config_file(home).stat().st_mode & 0o777 == 0o600


def test_login_reads_token_from_environment(home, api, monkeypatch):
    monkeypatch.setenv("MCP_AUTO_SYNC_TOKEN", TOKEN)

    result = runner.invoke(app, ["login", "--url", API_URL])

    assert result.exit_code == 0
    assert json.loads(_config_file(home).read_text(encoding="utf-8"))["token"] == TOKEN


@pytest.mark.parametrize("url", ["http://api.example.test", "ftp://api.example.test", "api.example.test"])
def test_login_rejects_urls_without_tls(home, api, url):
    result = runner.invoke(app, ["login", "--url", url], input=f"{TOKEN}\n")

    assert result.exit_code == 1
    assert not _config_file(home).exists()


@pytest.mark.parametrize("url", ["http://localhost:8000", "http://127.0.0.1:8000"])
def test_login_allows_plain_http_on_loopback(home, api, url):
    result = runner.invoke(app, ["login", "--url", url], input=f"{TOKEN}\n")

    assert result.exit_code == 0


def test_commands_require_login(home, api):
    for command in (["pull"], ["sync"]):
        result = runner.invoke(app, command)
        assert result.exit_code == 1
        assert "Not logged in" in result.output
    assert api.requests == []


# --- pull ----------------------------------------------------------------------


def test_pull_caches_only_markdown_and_leaves_agent_files_alone(logged_in, api):
    result = runner.invoke(app, ["pull"])

    cache = logged_in / ".mcp-auto-sync" / "cache" / "default"
    assert result.exit_code == 0
    assert (cache / "claude.md").read_text(encoding="utf-8") == CLAUDE_TEMPLATE
    assert (cache / "codex.md").read_text(encoding="utf-8") == "REGRA CODEX\n"
    assert not (logged_in / "agents" / ".claude" / "CLAUDE.md").exists()
    request = api.requests[-1]
    assert (request.method, request.url.path) == ("GET", "/v1/profiles/default/templates")
    assert request.headers["authorization"] == f"Bearer {TOKEN}"


def test_pull_uses_the_requested_profile(logged_in, api):
    result = runner.invoke(app, ["pull", "--profile", "team-a"])

    assert result.exit_code == 0
    assert api.requests[-1].url.path == "/v1/profiles/team-a/templates"
    assert (logged_in / ".mcp-auto-sync" / "cache" / "team-a" / "claude.md").exists()


def test_pull_fails_when_the_api_answers_404(logged_in, api, monkeypatch):
    monkeypatch.setattr(
        FakeApi, "__call__", lambda self, request: httpx.Response(404, json={"detail": "Profile not found."})
    )

    result = runner.invoke(app, ["pull"])

    assert result.exit_code == 1


def test_pull_ignores_server_keys_outside_the_agent_families(logged_in, api):
    api.templates["../../evil"] = {"content_md": "x"}

    result = runner.invoke(app, ["pull"])

    assert result.exit_code == 0
    assert not list(logged_in.rglob("evil.md"))


@pytest.mark.parametrize("profile", ["../../../outside", "Default", "a" * 65, "-x"])
def test_invalid_profile_is_rejected_before_any_request(logged_in, api, profile):
    sent = len(api.requests)

    result = runner.invoke(app, ["pull", "--profile", profile])

    assert result.exit_code == 1
    assert len(api.requests) == sent
    assert not (logged_in.parent / "outside").exists()


def test_pull_reports_unexpected_payload(logged_in, api):
    api.templates["claude"] = "not-an-object"

    result = runner.invoke(app, ["pull"])

    assert result.exit_code == 1
    assert "Pull failed" in result.output


# --- sync ----------------------------------------------------------------------


def test_sync_injects_blocks_with_backup_and_skips_missing_agents(logged_in, api):
    claude = logged_in / "agents" / ".claude" / "CLAUDE.md"
    claude.write_bytes(b"# pessoal\r\n")

    result = runner.invoke(app, ["sync"])

    assert "agente não instalado" in result.output  # antigravity has a template but no directory

    assert result.exit_code == 0, result.output
    data = claude.read_bytes()
    assert data.startswith(b"# pessoal\r\n")
    assert data.count(START_MARKER.encode()) == 1 and b"REGRA CLAUDE" in data
    assert (claude.parent / "CLAUDE.md.bak").read_bytes() == b"# pessoal\r\n"
    assert b"REGRA CODEX" in (logged_in / "agents" / ".codex" / "AGENTS.md").read_bytes()
    assert not (logged_in / "agents" / ".gemini").exists()


def test_second_sync_reports_up_to_date(logged_in, api):
    runner.invoke(app, ["sync"])

    result = runner.invoke(app, ["sync"])

    assert result.exit_code == 0
    assert "up-to-date" in result.output


def test_sync_with_leftover_lock_fails_cleanly(logged_in, api):
    claude = logged_in / "agents" / ".claude" / "CLAUDE.md"
    claude.write_text("x\n", encoding="utf-8")
    (claude.parent / "CLAUDE.md.devflow-auto.lock").write_text("", encoding="utf-8")

    result = runner.invoke(app, ["sync"])

    assert result.exit_code == 1
    assert isinstance(result.exception, SystemExit)
    assert claude.read_text(encoding="utf-8") == "x\n"


def test_sync_with_api_down_fails_cleanly(logged_in, api):
    api.down = True

    result = runner.invoke(app, ["sync"])

    assert result.exit_code == 1
    assert isinstance(result.exception, SystemExit)
    assert "Sync failed" in result.output


def test_sync_with_rejected_token_fails_cleanly(logged_in, api):
    config = json.loads(_config_file(logged_in).read_text(encoding="utf-8"))
    config["token"] = "wrong-token-0123456789abcdefghijklmno"
    _config_file(logged_in).write_text(json.dumps(config), encoding="utf-8")

    result = runner.invoke(app, ["sync"])

    assert result.exit_code == 1
    assert isinstance(result.exception, SystemExit)


# --- push ----------------------------------------------------------------------


def test_push_sends_file_content_as_json(logged_in, api, tmp_path):
    template = tmp_path / "claude.md"
    template.write_text("nova regra", encoding="utf-8")

    result = runner.invoke(app, ["push", "--agent", "claude", "--file", str(template)])

    request = api.requests[-1]
    assert result.exit_code == 0
    assert request.method == "PUT" and request.url.path == "/v1/profiles/default/templates/claude"
    assert json.loads(request.content) == {"content_md": "nova regra"}
    assert TOKEN not in result.output


def test_push_rejects_unknown_agent(logged_in, api, tmp_path):
    template = tmp_path / "x.md"
    template.write_text("x", encoding="utf-8")
    sent = len(api.requests)

    result = runner.invoke(app, ["push", "--agent", "gpt", "--file", str(template)])

    assert result.exit_code == 1
    assert len(api.requests) == sent


# --- doctor --------------------------------------------------------------------


@pytest.fixture
def doctor_setup(logged_in):
    config_file = _config_file(logged_in)
    config = json.loads(config_file.read_text(encoding="utf-8"))
    mcp_dir = logged_in / "agents"
    config["mcp_paths"] = {
        "claude": str(mcp_dir / ".claude.json"),
        "codex": str(mcp_dir / ".codex" / "config.toml"),
        "antigravity": str(mcp_dir / ".gemini" / "config" / "mcp_config.json"),
    }
    config_file.write_text(json.dumps(config), encoding="utf-8")
    (mcp_dir / ".claude.json").write_text(
        '{"mcpServers":{"devflow-cloud":{"url":"https://mcp.example.test"}}}', encoding="utf-8"
    )
    (mcp_dir / ".codex" / "config.toml").write_text(
        '[mcp_servers.devflow-cloud]\nurl = "https://mcp.example.test"\n', encoding="utf-8"
    )
    return logged_in


def test_doctor_reports_healthy_setup(doctor_setup, api):
    runner.invoke(app, ["sync"])

    result = runner.invoke(app, ["doctor"])

    assert result.exit_code == 0
    assert "API Health" in result.output and "Auth Token" in result.output
    assert "NOT INSTALLED" in result.output  # antigravity has no directory
    assert "FAIL" not in result.output


def test_doctor_reports_leftover_lock(doctor_setup, api):
    claude = doctor_setup / "agents" / ".claude" / "CLAUDE.md"
    (claude.parent / "CLAUDE.md.devflow-auto.lock").write_text("", encoding="utf-8")

    result = runner.invoke(app, ["doctor"])

    assert result.exit_code == 1
    assert "LOCKED" in result.output


def test_doctor_reports_api_failures(doctor_setup, api):
    api.down = True

    result = runner.invoke(app, ["doctor"])

    assert result.exit_code == 1
    assert "FAIL" in result.output


def test_doctor_without_login_fails(home, api):
    result = runner.invoke(app, ["doctor"])

    assert result.exit_code == 1
    assert "Missing api_url or token" in result.output
