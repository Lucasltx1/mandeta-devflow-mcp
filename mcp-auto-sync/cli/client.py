"""HTTPX client for the mcp-auto-sync cloud API."""

from typing import Any

import httpx

from .config import ALLOWED_AGENTS, validate_profile


class CloudClient:
    def __init__(self, base_url: str, token: str, timeout: float = 15.0) -> None:
        self.base_url = base_url.rstrip("/")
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
