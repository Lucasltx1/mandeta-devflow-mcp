"""HTTPX client for the mcp-auto-sync cloud API."""

from typing import Any

import httpx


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
        with httpx.Client(base_url=self.base_url, timeout=self.timeout) as client:
            resp = client.get(f"/v1/profiles/{profile}/templates", headers=self._headers())
            resp.raise_for_status()
            payload = resp.json()
            if isinstance(payload, dict) and "templates" in payload:
                items = payload["templates"]
                if isinstance(items, list):
                    return {item["agent_family"]: item["content_md"] for item in items}
                if isinstance(items, dict):
                    return {str(k): str(v) for k, v in items.items()}
            if isinstance(payload, list):
                return {item["agent_family"]: item["content_md"] for item in payload}
            if isinstance(payload, dict):
                return {str(k): str(v) for k, v in payload.items()}
            raise ValueError("Unexpected templates response format")

    def push_template(self, agent_family: str, content_md: str, profile: str = "default") -> dict[str, Any]:
        with httpx.Client(base_url=self.base_url, timeout=self.timeout) as client:
            resp = client.put(
                f"/v1/profiles/{profile}/templates/{agent_family}",
                headers=self._headers(),
                json={"content_md": content_md},
            )
            resp.raise_for_status()
            return resp.json()
