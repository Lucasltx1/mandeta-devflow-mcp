"""Calls to the two Worker routes that move a V3 run (docs/adr/ADR-006-first-v3-run.md).

The Worker owns the run and makes each step happen once, so repeating a call is safe. Failures become
a code chosen here: neither the token nor anything the Worker sent can reach a log or a checkpoint.
"""

import logging
from asyncio import sleep, timeout
from dataclasses import dataclass, field
from os import getenv
from typing import Literal, TypeVar
from urllib.parse import urlsplit

import httpx
from pydantic import ValidationError

from .auth import parse_token
from .contract import CONTRACT_VERSION, MAX_BODY_BYTES, Checkpoint, CheckpointResponse, RunScope, RunState, RunStatus

logger = logging.getLogger(__name__)
WORKER_URL_ENV = "V3_WORKER_URL"
WORKER_TOKEN_ENV = "V3_ORCHESTRATOR_TOKEN"
CHECKPOINT_TIMEOUT_SECONDS = 15
# Longer than the 100 s the Worker gives the model (MODEL_TIMEOUT_MS in src/services/run-steps.ts),
# shorter than the 120 s it holds the step.
RESUME_TIMEOUT_SECONDS = 115
RETRY_DELAYS_SECONDS = (2, 8)

ErrorCode = Literal["worker_unavailable", "worker_rejected", "worker_invalid_response"]
Answer = TypeVar("Answer", bound=RunScope)


class WorkerError(Exception):
    """The Worker did not do what was asked, and asking again now will not help."""

    def __init__(self, code: ErrorCode) -> None:
        super().__init__(code)
        self.code: ErrorCode = code


class RunNotActive(Exception):
    """The run has finished, or never existed: the Worker answers both the same way."""


@dataclass(frozen=True)
class WorkerConfig:
    origin: str
    token: str = field(repr=False)


def load_worker_config(auth_token: bytes) -> WorkerConfig | None:
    """Where the runs live, or None while either variable is missing: V3 runs are then off."""
    address = getenv(WORKER_URL_ENV, "").strip()
    token = getenv(WORKER_TOKEN_ENV, "").strip()
    if not address or not token:
        return None
    if parse_token(WORKER_TOKEN_ENV, token) == auth_token:
        raise RuntimeError(f"{WORKER_TOKEN_ENV} must differ from the token that protects this service")
    try:
        url = urlsplit(address)
        valid = url.scheme == "https" and bool(url.hostname) and url.port != 0
    except ValueError:
        valid = False
    if not valid or address.rstrip("/") != f"https://{url.netloc}" or "@" in url.netloc:
        raise RuntimeError(f"{WORKER_URL_ENV} must be an https origin without path, credentials, query or fragment")
    return WorkerConfig(origin=f"https://{url.netloc}", token=token)


def open_http_client() -> httpx.AsyncClient:
    # Redirects are never followed and proxies from the environment are ignored, so the token only reaches the Worker.
    return httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=None)


class WorkerClient:
    def __init__(self, config: WorkerConfig, http: httpx.AsyncClient) -> None:
        self._config = config
        self._http = http

    async def checkpoint(self, project_id: str, run_id: str) -> Checkpoint:
        """The last step the Worker finished."""
        body = {"version": CONTRACT_VERSION, "projectId": project_id, "runId": run_id, "requestId": f"{run_id}:checkpoint"}
        return (await self._call("checkpoint", body, CheckpointResponse, CHECKPOINT_TIMEOUT_SECONDS)).checkpointId

    async def resume(self, project_id: str, run_id: str, checkpoint_id: Checkpoint) -> RunState:
        """Ask for the step after `checkpoint_id`. The Worker does nothing if the run is already past it."""
        body = {
            "version": CONTRACT_VERSION, "projectId": project_id, "runId": run_id,
            "requestId": f"{run_id}:{checkpoint_id}", "checkpointId": checkpoint_id,
        }
        return (await self._call("resume", body, RunStatus, RESUME_TIMEOUT_SECONDS)).state

    async def _call(self, operation: str, body: dict, schema: type[Answer], seconds: float) -> Answer:
        for delay in (*RETRY_DELAYS_SECONDS, None):
            try:
                async with timeout(seconds):
                    status, content = await self._post(operation, body)
            except (httpx.RequestError, TimeoutError) as exc:
                reason = type(exc).__name__
            else:
                if status == 200:
                    return parse_answer(schema, content, body)
                if status == 404:
                    raise RunNotActive
                if status != 429 and status < 500:
                    logger.warning("Worker refused %s of run %s: HTTP %d", operation, body["runId"], status)
                    raise WorkerError("worker_rejected")
                reason = f"HTTP {status}"
            logger.warning("Worker did not answer %s of run %s: %s", operation, body["runId"], reason)
            if delay is not None:
                await sleep(delay)
        raise WorkerError("worker_unavailable")

    async def _post(self, operation: str, body: dict) -> tuple[int, bytes | None]:
        """The status and, for a 200, the body: None when it is larger than any valid answer."""
        async with self._http.stream(
            "POST", f"{self._config.origin}/v3/orchestrator/{operation}", json=body,
            headers={"Authorization": f"Bearer {self._config.token}", "Accept": "application/json"},
        ) as response:
            if response.status_code != 200:
                return response.status_code, None
            content = bytearray()
            async for chunk in response.aiter_bytes():
                content += chunk
                if len(content) > MAX_BODY_BYTES:
                    return 200, None
            return 200, bytes(content)


def parse_answer(schema: type[Answer], content: bytes | None, body: dict) -> Answer:
    try:
        answer = schema.model_validate_json(content or b"")
    except ValidationError:
        raise WorkerError("worker_invalid_response") from None
    if (answer.projectId, answer.runId) != (body["projectId"], body["runId"]):
        raise WorkerError("worker_invalid_response")
    return answer
