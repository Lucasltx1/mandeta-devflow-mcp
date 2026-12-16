"""Exercise doctor with a fake cloud API and an isolated home directory."""

import json
from pathlib import Path

import pytest

import cli.main as main
from cli.injector import END_MARKER, START_MARKER
from tests.test_cli import API_URL, TOKEN, _config_file, api, home, runner  # noqa: F401


RULES = {
    "antigravity": ".gemini/GEMINI.md",
    "claude": ".claude/CLAUDE.md",
    "codex": ".codex/AGENTS.md",
}
MCP_FILES = {
    "antigravity": ".gemini/config/mcp_config.json",
    "claude": ".claude.json",
    "codex": ".codex/config.toml",
}
MCP_SECRET = "fake-mcp-test-secret"
MCP_URL = "https://private-mcp.example.test"


def _write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def _mcp_config(agent):
    if agent == "codex":
        return (
            f'[mcp_servers.devflow-cloud]\nurl = "{MCP_URL}"\n'
            f'http_headers = {{ Authorization = "Bearer {MCP_SECRET}" }}\n'
        )
    url_key = "serverUrl" if agent == "antigravity" else "url"
    return json.dumps({
        "mcpServers": {
            "devflow-cloud": {url_key: MCP_URL, "headers": {"Authorization": f"Bearer {MCP_SECRET}"}}
        }
    })


@pytest.fixture
def doctor_home(home, monkeypatch):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    _write(_config_file(home), json.dumps({"api_url": API_URL, "token": TOKEN}))
    return home


@pytest.fixture
def installed(doctor_home):
    for agent, rule_path in RULES.items():
        _write(doctor_home / rule_path, f"{START_MARKER}\nA rule\n{END_MARKER}\n")
        _write(doctor_home / MCP_FILES[agent], _mcp_config(agent))
    return doctor_home


def _assert_status(result, check, status):
    row = next(line for line in result.output.splitlines() if f"│ {check} " in line)
    assert row.split("│")[2].strip() == status


def _assert_safe(result):
    assert result.exception is None or isinstance(result.exception, SystemExit)
    for value in (TOKEN, MCP_SECRET, MCP_URL, "Authorization", "Traceback"):
        assert value not in result.output


def test_doctor_checks_each_agents_default_config(installed, api):
    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 0
    for agent in RULES:
        _assert_status(result, f"Agent: {agent}", "OK")
        _assert_status(result, f"MCP: {agent}", "OK")
    _assert_safe(result)


def test_doctor_allows_agents_that_are_not_installed(doctor_home, api):
    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 0
    for agent in RULES:
        _assert_status(result, f"Agent: {agent}", "NOT INSTALLED")
        _assert_status(result, f"MCP: {agent}", "NOT INSTALLED")


@pytest.mark.parametrize("agent", RULES)
@pytest.mark.parametrize("absent_file", [True, False])
def test_doctor_fails_when_an_installed_agent_lacks_the_server(installed, api, agent, absent_file):
    path = installed / MCP_FILES[agent]
    if absent_file:
        path.unlink()
    else:
        _write(path, '[mcp_servers.other]\n' if agent == "codex" else '{"mcpServers":{"other":{}}}')

    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 1
    _assert_status(result, f"MCP: {agent}", "MISSING")
    _assert_safe(result)


@pytest.mark.parametrize(("agent", "content"), [
    ("antigravity", '{"headers":{"Authorization":"Bearer ' + MCP_SECRET + '"},'),
    ("claude", '{"mcpServers":{"devflow-cloud":"' + MCP_SECRET + '"}}'),
    ("codex", f'[mcp_servers.devflow-cloud]\nhttp_headers = "{MCP_SECRET}'),
])
def test_doctor_reports_invalid_mcp_config_without_leaking_values(installed, api, agent, content):
    _write(installed / MCP_FILES[agent], content)

    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 1
    _assert_status(result, f"MCP: {agent}", "ERROR")
    _assert_safe(result)


def test_doctor_supports_mcp_path_overrides(installed, api):
    for agent in RULES:
        (installed / MCP_FILES[agent]).unlink()
        _write(installed / "custom" / agent, _mcp_config(agent))
    _write(_config_file(installed), json.dumps({
        "api_url": API_URL,
        "token": TOKEN,
        "mcp_paths": {
            "antigravity": "~/custom/antigravity",
            "claude": str(installed / "custom" / "claude"),
            "codex": {"default": "~/custom/codex"},
        },
    }))

    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 0
    for agent in RULES:
        _assert_status(result, f"MCP: {agent}", "OK")
    _assert_safe(result)


@pytest.mark.parametrize(("rules_state", "expected"), [
    ("lock", "LOCKED"),
    ("runtime error", "ERROR"),
    ("missing", "MISSING"),
    ("no block", "NO BLOCK"),
])
def test_doctor_fails_on_unhealthy_rules(installed, api, monkeypatch, rules_state, expected):
    path = installed / RULES["claude"]
    if rules_state == "lock":
        _write(path.with_name(path.name + ".devflow-auto.lock"), "")
    elif rules_state == "missing":
        path.unlink()
    elif rules_state == "no block":
        _write(path, "Unmanaged rules")
    else:
        read_block = main.read_block

        def read_with_error(target):
            if target == path:
                raise RuntimeError(MCP_SECRET)
            return read_block(target)

        monkeypatch.setattr(main, "read_block", read_with_error)

    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 1
    _assert_status(result, "Agent: claude", expected)
    _assert_status(result, "MCP: claude", "OK")
    _assert_safe(result)


@pytest.mark.parametrize("url", [
    "http://api.example.test",
    f"https://user:{MCP_SECRET}@api.example.test",
])
def test_doctor_rejects_bad_url_before_any_request(doctor_home, api, url):
    _write(_config_file(doctor_home), json.dumps({"api_url": url, "token": TOKEN}))

    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 1
    _assert_status(result, "Config", "FAIL")
    assert api.requests == []
    _assert_safe(result)


def test_login_rejects_credentials_embedded_in_url(home, api):
    url = f"https://user:{MCP_SECRET}@api.example.test"
    result = runner.invoke(main.app, ["login", "--url", url], input=f"{TOKEN}\n")

    assert result.exit_code == 1
    assert not _config_file(home).exists()
    _assert_safe(result)


def test_doctor_handles_malformed_auto_sync_config(doctor_home, api):
    _write(_config_file(doctor_home), '{"token":"' + TOKEN)

    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 1
    _assert_status(result, "Config", "ERROR")
    assert api.requests == []
    _assert_safe(result)


def test_doctor_fails_when_only_the_token_is_rejected(installed, api):
    _write(_config_file(installed), json.dumps({"api_url": API_URL, "token": MCP_SECRET}))

    result = runner.invoke(main.app, ["doctor"])

    assert result.exit_code == 1
    _assert_status(result, "API Health", "OK")
    _assert_status(result, "Auth Token", "FAIL")
    for agent in RULES:
        _assert_status(result, f"Agent: {agent}", "OK")
        _assert_status(result, f"MCP: {agent}", "OK")
    _assert_safe(result)
