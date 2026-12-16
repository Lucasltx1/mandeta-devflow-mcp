"""Verify that invalid configured URLs are rejected before network I/O."""

import json

import pytest

from cli.client import CloudClient
from cli.main import app
from tests.test_cli import TOKEN, _config_file, api, home, runner  # noqa: F401


@pytest.mark.parametrize("url", [
    "http://api.example.test",
    "api.example.test",
    "https://user:private@api.example.test",
    "https://@api.example.test",
    "https:///templates",
    "http://localhost.example.test",
])
def test_client_rejects_url_without_sending_request(api, url):
    with pytest.raises(ValueError, match="API URL must use HTTPS") as error:
        CloudClient(url, TOKEN).get_templates()
    assert "private" not in str(error.value)
    assert api.requests == []


@pytest.mark.parametrize("url", [
    "https://api.example.test",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
])
def test_client_authenticates_to_allowed_url(api, url):
    CloudClient(url + "/", TOKEN).get_templates()
    assert len(api.requests) == 1
    assert str(api.requests[0].url) == url + "/v1/profiles/default/templates"
    assert api.requests[0].headers["Authorization"] == f"Bearer {TOKEN}"


@pytest.mark.parametrize("command", ["pull", "sync", "push", "doctor"])
def test_commands_send_no_requests_to_refused_configured_url(home, api, command):
    path = _config_file(home)
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"api_url": "http://api.example.test", "token": TOKEN}), encoding="utf-8")
    args = [command]
    if command == "push":
        template = home / "template.md"
        template.write_text("Template\n", encoding="utf-8")
        args += ["--agent", "codex", "--file", str(template)]

    result = runner.invoke(app, args)

    assert result.exit_code == 1
    assert api.requests == []
    assert TOKEN not in result.output
