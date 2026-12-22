"""An in-memory Worker that follows ADR-006: each step happens once, whoever asks and however often."""

import json
from asyncio import Event, sleep

import httpx

TOKEN = "worker-token-for-tests-0000000000001"
ORIGIN = "https://worker.test"
NEXT = {"admitted": "generated", "generated": "closing"}


class FakeWorker:
    def __init__(self) -> None:
        self.step = "admitted"
        self.result = "succeeded"
        self.finished = False
        self.generations = 0
        self.calls: list[tuple[str, str | None]] = []
        self.requests: list[httpx.Request] = []
        # Answers given instead of the real one, in order. An exception is raised.
        self.failures: list[httpx.Response | Exception] = []
        self.stuck = False
        # Calls that answer "running" because a dead caller's step still holds the run.
        self.held_calls = 0
        # Stops forever at this call, before or after acting on it, as if the caller died there.
        self.hang_at: tuple[int, str] | None = None
        self.hanging = Event()

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handle), follow_redirects=False, trust_env=False)

    async def handle(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        operation = request.url.path.removeprefix("/v3/orchestrator/")
        self.calls.append((operation, body.get("checkpointId")))
        self.requests.append(request)
        await self.hang("before")
        if self.failures:
            failure = self.failures.pop(0)
            if isinstance(failure, Exception):
                raise failure
            return failure
        response = self.answer(operation, body)
        await self.hang("after")
        return response

    async def hang(self, moment: str) -> None:
        if self.hang_at == (len(self.calls), moment):
            self.hanging.set()
            await sleep(3600)

    def answer(self, operation: str, body: dict) -> httpx.Response:
        if self.finished:
            return httpx.Response(404, json={"success": False, "data": None, "error": "not_found"})
        scope = {"version": 3, "projectId": body["projectId"], "runId": body["runId"]}
        if operation == "checkpoint":
            return httpx.Response(200, json={**scope, "checkpointId": self.step})
        return httpx.Response(200, json={**scope, "state": self.advance(body["checkpointId"])})

    def advance(self, checkpoint: str) -> str:
        if self.stuck:
            return "running"
        if self.held_calls > 0:
            self.held_calls -= 1
            return "running"
        if checkpoint != self.step:
            return "checkpointed"
        if self.step == "closing":
            self.finished = True
            return self.result
        if self.result == "cancelled":
            self.step = "closing"
            return "checkpointed"
        if self.step == "admitted":
            self.generations += 1
        self.step = NEXT[self.step]
        return "checkpointed"
