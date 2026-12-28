"""Verify hosted Nemotron tool calling and the DevFlow Cloud MCP handshake.

Set NVIDIA_API_KEY and DEVFLOW_MCP_TOKEN in the process environment.
MCP_AUTH_TOKEN is also accepted for the DevFlow credential.
"""

import json
import os
import re
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener


HERMES_CONFIG = Path(__file__).resolve().parent.parent / "cloud-agents" / "hermes" / "hermes-config.yaml"
NIM_URL = "https://integrate.api.nvidia.com/v1/chat/completions"
MCP_URL = "https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp"


class VerificationError(Exception):
    """A diagnostic safe to print without service response bodies."""


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def post(url, headers, payload, *, notification=False):
    request = Request(
        url, json.dumps(payload).encode("utf-8"),
        {"Content-Type": "application/json", **headers}, method="POST",
    )
    try:
        with build_opener(NoRedirects()).open(request, timeout=60) as response:
            if notification:
                if response.status != 202:
                    raise VerificationError("initialized notification did not return HTTP 202")
                return None, response.headers
            return json.load(response), response.headers
    except HTTPError as error:
        error.close()
        raise VerificationError(f"HTTP {error.code}") from None
    except (URLError, OSError):
        raise VerificationError("HTTPS connection or read failed") from None
    except (ValueError, UnicodeError):
        raise VerificationError("invalid JSON response") from None


def configured_model():
    """The model Hermes runs with (model.default), so this check never tests another one."""
    match = re.search(r'^model:[ \t]*\n(?:[ \t]+.*\n)*?[ \t]+default:[ \t]*"([^"\n]+)"', HERMES_CONFIG.read_text(encoding="utf-8"), re.M)
    if match is None:
        raise VerificationError("hermes-config.yaml has no model.default")
    return match.group(1)


def verify_nim():
    key = os.environ.get("NVIDIA_API_KEY")
    if not key:
        raise VerificationError("NVIDIA_API_KEY is missing")
    expected_args = {"city": "Sao Paulo"}
    response, _ = post(NIM_URL, {"Authorization": f"Bearer {key}"}, {
        "model": configured_model(),
        "messages": [{"role": "user", "content": "Call get_weather for Sao Paulo."}],
        "tools": [{
            "type": "function",
            "function": {
                "name": "get_weather",
                "description": "Get the weather for a city.",
                "parameters": {
                    "type": "object",
                    "properties": {"city": {"type": "string"}},
                    "required": ["city"],
                    "additionalProperties": False,
                },
            },
        }],
        "tool_choice": "auto",
        "temperature": 0,
        "max_tokens": 2048,
        "stream": False,
    })
    try:
        choice = response["choices"][0]
        call, = choice["message"]["tool_calls"]
        function = call["function"]
        valid = (
            choice["finish_reason"] == "tool_calls"
            and call["type"] == "function"
            and isinstance(call["id"], str)
            and bool(call["id"])
            and function["name"] == "get_weather"
            and json.loads(function["arguments"]) == expected_args
        )
    except (KeyError, IndexError, TypeError, ValueError):
        valid = False
    if not valid:
        raise VerificationError("missing or invalid get_weather tool call")


def mcp_result(headers, request_id, method, params=None):
    payload = {"jsonrpc": "2.0", "id": request_id, "method": method}
    if params is not None:
        payload["params"] = params
    response, response_headers = post(MCP_URL, headers, payload)
    if (
        not isinstance(response, dict)
        or response.get("jsonrpc") != "2.0"
        or type(response.get("id")) is not int
        or response["id"] != request_id
        or "error" in response
        or not isinstance(response.get("result"), dict)
    ):
        raise VerificationError(f"{method} returned an invalid JSON-RPC result")
    return response["result"], response_headers


def verify_mcp():
    token = os.environ.get("DEVFLOW_MCP_TOKEN") or os.environ.get("MCP_AUTH_TOKEN")
    if not token:
        raise VerificationError("DEVFLOW_MCP_TOKEN or MCP_AUTH_TOKEN is missing")
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json, text/event-stream",
    }
    result, response_headers = mcp_result(headers, 1, "initialize", {
        "protocolVersion": "2025-03-26",
        "capabilities": {},
        "clientInfo": {"name": "verify-nemotron-mcp", "version": "1.0.0"},
    })
    protocol = result.get("protocolVersion")
    if protocol not in {"2025-03-26", "2025-06-18", "2025-11-25"}:
        raise VerificationError("initialize did not negotiate a supported protocol version")
    headers["MCP-Protocol-Version"] = protocol
    session_id = response_headers.get("MCP-Session-Id")
    if session_id:
        headers["MCP-Session-Id"] = session_id
    post(MCP_URL, headers, {
        "jsonrpc": "2.0", "method": "notifications/initialized",
    }, notification=True)
    result, _ = mcp_result(headers, 2, "tools/list")
    tool_list = result.get("tools")
    if not isinstance(tool_list, list) or not any(
        isinstance(tool, dict) and tool.get("name") == "project_status"
        for tool in tool_list
    ):
        raise VerificationError("tools/list did not include DevFlow project_status")


def main():
    failed = False
    for name, verify in (("NVIDIA NIM", verify_nim), ("DevFlow Cloud MCP", verify_mcp)):
        try:
            verify()
        except VerificationError as error:
            print(f"{name}: FAIL ({error})", file=sys.stderr)
            failed = True
        else:
            print(f"{name}: PASS")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
