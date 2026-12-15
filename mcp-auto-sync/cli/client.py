"""HTTPX client for the mcp-auto-sync cloud API."""

from typing import Any
from urllib.parse import urlsplit

import httpx

from .config import ALLOWED_AGENTS, validate_profile


def validate_api_url(value: str) -> str:
    """Validate a base URL before constructing an authenticated API client."""
    message = "API URL must use HTTPS without user credentials (HTTP is allowed only for localhost/127.0.0.1)."
    if not isinstance(value, str):
        raise ValueError(message)

    base_url = value.strip().rstrip("/")
    try:
        authority = urlsplit(base_url).netloc
        parsed = httpx.URL(base_url)
    except (ValueError, httpx.InvalidURL):
        raise ValueError(message) from None

    if not authority or "@" in authority or parsed.userinfo or not parsed.host:
        raise ValueError(message)
    if parsed.scheme != "https" and not (
        parsed.scheme == "http" and parsed.host in {"localhost", "127.0.0.1"}
    ):
        raise ValueError(message)
    return str(parsed)


class CloudClient:
    def __init__(self, base_url: str, token: str, timeout: float = 15.0) -> None:
        self.base_url = validate_api_url(base_url)
        self.token = token
        self.timeout = timeout

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}

    def health(self) -> dict[str, Any]:
        with httpx.Client(base_url=self.base_url, timeout=self.timeout) as client:
            resp = client.get("/health")
            resp.raise_for_status()
            return resp.json()

    def get_templates(self, profile: str = "default") -> dict[str, str]:
        valid_profile = validate_profile(profile)
        with httpx.Client(base_url=self.base_url, timeout=self.timeout) as client:
            resp = client.get(f"/v1/profiles/{valid_profile}/templates", headers=self._headers())
            resp.raise_for_status()
            payload = resp.json()
        if not isinstance(payload, dict) or not isinstance(payload.get("templates"), dict):
            raise ValueError("Unexpected templates response format")

        result: dict[str, str] = {}
        for agent, entry in payload["templates"].items():
            if agent not in ALLOWED_AGENTS:
                continue
            if not isinstance(entry, dict) or not isinstance(entry.get("content_md"), str):
                raise ValueError(f"Invalid template entry for '{agent}'")
            result[agent] = entry["content_md"]
        return result

    def push_template(self, agent_family: str, content_md: str, profile: str = "default") -> dict[str, Any]:
        if agent_family not in ALLOWED_AGENTS:
            raise ValueError(f"Unsupported agent family: {agent_family}")
        valid_profile = validate_profile(profile)
        with httpx.Client(base_url=self.base_url, timeout=self.timeout) as client:
            resp = client.put(
                f"/v1/profiles/{valid_profile}/templates/{agent_family}",
                headers=self._headers(),
                json={"content_md": content_md},
            )
            resp.raise_for_status()
            return resp.json()
