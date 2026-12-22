import asyncio
import json
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
from langgraph.checkpoint.memory import InMemorySaver

from app import deliveries as deliveries_module, main, worker_client
from app.deliveries import DELIVERY_TIMEOUT_SECONDS, MAX_ACTIVE_DELIVERIES, RunDeliveries
from app.graphs import dev_graph
from app.graphs.dev_graph import MAX_WAITS, WAIT_SECONDS, build_dev_graph
from app.main import app
from app.worker_client import WorkerClient, WorkerConfig, load_worker_config
from fake_worker import ORIGIN, TOKEN, FakeWorker
from test_auth import bearer, request
from test_retention import run

START = "/v3/runs/start"
FULL_RUN = [
    ("checkpoint", None), ("resume", "admitted"), ("checkpoint", None),
    ("resume", "generated"), ("checkpoint", None), ("resume", "closing"),
]


def start_body(**overrides) -> dict:
    return {
        "version": 3, "projectId": "demo", "runId": "run-1", "requestId": "request-1",
        "taskId": "1", "agentId": "writer", "runtimeId": "runtime", "workerId": "worker", **overrides,
    }


@pytest.fixture
def waits(monkeypatch) -> list[float]:
    """Every wait of the graph and of the retries, which then take no time."""
    recorded: list[float] = []

    async def record(seconds: float) -> None:
        recorded.append(seconds)

    monkeypatch.setattr(dev_graph, "sleep", record)
    monkeypatch.setattr(worker_client, "sleep", record)
    return recorded


@pytest.fixture
def fake() -> FakeWorker:
    return FakeWorker()


def service(fake: FakeWorker, saver) -> RunDeliveries:
    return RunDeliveries(build_dev_graph(saver, WorkerClient(WorkerConfig(ORIGIN, TOKEN), fake.client())))


async def deliver(fake: FakeWorker, saver=None) -> dict:
    """One whole delivery. Returns the state it left in the checkpoint store."""
    saver = saver or InMemorySaver()
    runs = service(fake, saver)
    assert runs.accept("demo", "run-1") == "queued"
    await asyncio.gather(*runs._active.values())
    return (await runs.graph.aget_state({"configurable": {"thread_id": "demo:run-1"}})).values


def test_a_run_goes_through_every_step_and_stores_only_ids(fake, waits) -> None:
    async def scenario() -> None:
        state = await deliver(fake)
        assert state == {
            "project_id": "demo", "run_id": "run-1", "checkpoint": "closing", "resumed": "closing",
            "run_state": "succeeded", "waits": 0, "outcome": "finished",
        }

    run(scenario)
    assert fake.calls == FULL_RUN
    assert fake.generations == 1
    assert waits == []
    assert {call.headers["authorization"] for call in fake.requests} == {f"Bearer {TOKEN}"}
    assert [json.loads(call.content)["requestId"] for call in fake.requests[:2]] == ["run-1:checkpoint", "run-1:admitted"]


@pytest.mark.parametrize("moment", ["before", "after"])
@pytest.mark.parametrize("call", range(1, len(FULL_RUN) + 1))
@pytest.mark.parametrize("keeps_checkpoints", [True, False])
def test_a_restart_at_any_call_resumes_without_generating_again(fake, waits, call, moment, keeps_checkpoints) -> None:
    async def scenario() -> None:
        saver = InMemorySaver()
        fake.hang_at = (call, moment)
        dying = service(fake, saver)
        dying.accept("demo", "run-1")
        await fake.hanging.wait()
        await dying.close()
        assert dying._active == {}
        step, before = fake.step, len(fake.calls)
        state = await deliver(fake, saver if keeps_checkpoints else InMemorySaver())
        assert state["outcome"] in ("finished", "not_active")
        # It asks first, then goes on from the Worker's step: nothing already finished is asked for again.
        steps = ["admitted", "generated", "closing"]
        resumed = [checkpoint for operation, checkpoint in fake.calls[before:] if operation == "resume"]
        assert fake.calls[before] == ("checkpoint", None)
        assert resumed == ([] if state["outcome"] == "not_active" else steps[steps.index(step):])

    run(scenario)
    assert fake.finished
    assert fake.generations == 1


def test_a_step_still_held_by_a_dead_caller_is_waited_for(fake, waits) -> None:
    async def scenario() -> None:
        fake.held_calls = 3
        assert (await deliver(fake))["outcome"] == "finished"

    run(scenario)
    assert waits == [WAIT_SECONDS] * 3
    assert [call for call in fake.calls if call[0] == "resume"] == [("resume", "admitted")] * 4 + FULL_RUN[3::2]


def test_every_outcome_is_visible_in_production() -> None:
    """In a fresh process with Uvicorn's logging, because pytest captures what production would drop."""
    script = """
import logging, logging.config
from uvicorn.config import LOGGING_CONFIG
logging.config.dictConfig(LOGGING_CONFIG)
from app.main import configure_logging
configure_logging()
configure_logging()
logging.getLogger("app.deliveries").info("delivery ended")
logging.getLogger("httpx").info("library detail")
"""
    result = subprocess.run([sys.executable, "-c", script], cwd=Path(main.__file__).parent.parent, capture_output=True, text=True, timeout=60)
    assert result.stderr.splitlines() == ["INFO: app.deliveries: delivery ended"]


def test_a_repeated_request_does_not_start_a_second_delivery(fake, waits) -> None:
    async def scenario() -> None:
        runs = service(fake, InMemorySaver())
        assert [runs.accept("demo", "run-1") for _ in range(3)] == ["queued", "running", "running"]
        await asyncio.gather(*runs._active.values())

    run(scenario)
    assert fake.calls == FULL_RUN


def test_two_instances_do_not_repeat_a_step(fake, waits) -> None:
    async def scenario() -> None:
        saver = InMemorySaver()
        await asyncio.gather(deliver(fake, saver), deliver(fake, saver))

    run(scenario)
    assert fake.finished
    assert fake.generations == 1


def test_a_cancelled_run_stops_before_the_next_step(fake, waits) -> None:
    async def scenario() -> None:
        fake.result = "cancelled"
        assert (await deliver(fake))["run_state"] == "cancelled"

    run(scenario)
    assert fake.generations == 0
    assert ("resume", "generated") not in fake.calls


def test_a_finished_run_is_left_alone(fake, waits) -> None:
    async def scenario() -> None:
        fake.finished = True
        assert (await deliver(fake))["outcome"] == "not_active"

    run(scenario)
    assert fake.calls == [("checkpoint", None)]


def test_a_run_without_progress_waits_a_limited_time(fake, waits, caplog) -> None:
    async def scenario() -> None:
        fake.stuck = True
        assert (await deliver(fake))["outcome"] == "no_progress"
        # A later delivery starts counting again.
        fake.stuck = False
        assert (await deliver(fake))["outcome"] == "finished"

    run(scenario)
    assert waits == [WAIT_SECONDS] * MAX_WAITS
    assert "Delivery of run demo:run-1 ended: no_progress (state=running)" in caplog.text


@pytest.mark.parametrize("failure", [
    httpx.Response(500), httpx.Response(503), httpx.Response(429),
    httpx.ConnectError("secret detail"), httpx.ReadTimeout("secret detail"), TimeoutError(),
])
def test_a_passing_failure_is_retried(fake, waits, failure) -> None:
    async def scenario() -> None:
        fake.failures = [failure, failure]
        assert (await deliver(fake))["outcome"] == "finished"

    run(scenario)
    assert waits == [2, 8]


def test_an_unavailable_worker_ends_the_delivery_and_is_recorded(fake, waits, caplog) -> None:
    async def scenario() -> None:
        fake.failures = [httpx.ConnectError("secret detail")] * 3
        assert (await deliver(fake))["outcome"] == "worker_unavailable"

    run(scenario)
    assert len(fake.calls) == 3
    assert "Delivery of run demo:run-1 ended: worker_unavailable" in caplog.text
    assert "secret detail" not in caplog.text
    assert TOKEN not in caplog.text


@pytest.mark.parametrize("status", [302, 400, 401, 413])
def test_a_refusal_is_not_retried(fake, waits, status) -> None:
    async def scenario() -> None:
        fake.failures = [httpx.Response(status, headers={"location": "https://evil.test/"})]
        assert (await deliver(fake))["outcome"] == "worker_rejected"

    run(scenario)
    assert len(fake.calls) == 1
    assert waits == []


VALID = {"version": 3, "projectId": "demo", "runId": "run-1", "checkpointId": "admitted"}


@pytest.mark.parametrize("content", [
    b"", b"<html>starting</html>", json.dumps(VALID | {"runId": "other"}).encode(),
    json.dumps(VALID | {"projectId": "other"}).encode(), json.dumps(VALID | {"checkpointId": "unknown"}).encode(),
    json.dumps(VALID | {"version": 2}).encode(), json.dumps(VALID | {"extra": 1}).encode(),
    json.dumps(VALID).encode() + b" " * 70_000,
])
def test_an_answer_outside_the_contract_is_refused(fake, waits, content) -> None:
    async def scenario() -> None:
        fake.failures = [httpx.Response(200, content=content)]
        assert (await deliver(fake))["outcome"] == "worker_invalid_response"

    run(scenario)
    assert len(fake.calls) == 1


def test_a_call_that_never_answers_times_out(fake, waits, monkeypatch) -> None:
    monkeypatch.setattr(worker_client, "CHECKPOINT_TIMEOUT_SECONDS", 0.05)

    async def scenario() -> None:
        fake.hang_at = (1, "before")
        assert (await deliver(fake))["outcome"] == "finished"

    run(scenario)
    assert waits == [2]


def test_a_delivery_has_a_deadline_and_can_be_repeated(fake, waits, monkeypatch, caplog) -> None:
    monkeypatch.setattr(deliveries_module, "DELIVERY_TIMEOUT_SECONDS", 0.2)

    async def scenario() -> None:
        fake.hang_at = (2, "before")
        runs = service(fake, InMemorySaver())
        runs.accept("demo", "run-1")
        await asyncio.gather(*runs._active.values())
        monkeypatch.setattr(deliveries_module, "DELIVERY_TIMEOUT_SECONDS", DELIVERY_TIMEOUT_SECONDS)
        assert runs.accept("demo", "run-1") == "queued"
        await asyncio.gather(*runs._active.values())

    run(scenario)
    assert "Delivery of run demo:run-1 failed: TimeoutError" in caplog.text
    assert fake.finished


def test_limits_keep_a_working_run_out_of_the_retention() -> None:
    # The shortest retention is a day, and a delivery touches its thread for minutes at most.
    assert DELIVERY_TIMEOUT_SECONDS < 15 * 60
    assert MAX_WAITS * WAIT_SECONDS > 120


async def post(token: str, body: dict | bytes) -> tuple[int, dict]:
    content = body if isinstance(body, bytes) else json.dumps(body).encode()
    status, headers, answer = await request(app, START, [bearer(token)], "POST", content)
    assert headers[b"cache-control"] == b"no-store"
    return status, json.loads(answer)


def test_the_route_needs_the_token(monkeypatch, auth_token) -> None:
    class Untouched:
        def accept(self, *_args):
            raise AssertionError("reached without a token")

    monkeypatch.setattr(app.state, "auth_token", auth_token.encode(), raising=False)
    monkeypatch.setattr(app.state, "deliveries", Untouched(), raising=False)

    async def scenario() -> None:
        content = json.dumps(start_body()).encode()
        for headers in ([], [bearer("wrong")], [bearer(TOKEN)]):
            assert (await request(app, START, headers, "POST", content))[0] == 401

    run(scenario)


def test_the_route_validates_the_request(monkeypatch, auth_token, fake, waits) -> None:
    monkeypatch.setattr(app.state, "auth_token", auth_token.encode(), raising=False)

    async def scenario() -> None:
        runs = service(fake, InMemorySaver())
        monkeypatch.setattr(app.state, "deliveries", runs, raising=False)
        missing = start_body()
        del missing["agentId"]
        for body in (
            b"", b"{", b"[]", missing, start_body(version=2), start_body(version="3"), start_body(prompt="text"),
            start_body(projectId="../x"), start_body(runId="r" * 65), start_body(runId="run-1\n"), start_body(taskId=1),
        ):
            assert await post(auth_token, body) == (400, {"error": "invalid_input"})
        assert await post(auth_token, b" " * 70_000) == (413, {"error": "payload_too_large"})
        assert runs._active == {}

        scope = {"version": 3, "projectId": "demo", "runId": "run-1"}
        assert await post(auth_token, start_body()) == (202, {**scope, "state": "queued"})
        assert await post(auth_token, start_body(requestId="other")) == (202, {**scope, "state": "running"})
        await runs.close()

    run(scenario)


def test_the_route_refuses_what_it_cannot_do(monkeypatch, auth_token, fake) -> None:
    monkeypatch.setattr(app.state, "auth_token", auth_token.encode(), raising=False)

    async def scenario() -> None:
        monkeypatch.setattr(app.state, "deliveries", None, raising=False)
        assert await post(auth_token, start_body()) == (503, {"error": "not_configured"})
        runs = app.state.deliveries = service(fake, InMemorySaver())
        for index in range(MAX_ACTIVE_DELIVERIES):
            assert (await post(auth_token, start_body(runId=f"run-{index}")))[0] == 202
        assert await post(auth_token, start_body(runId="one-more")) == (503, {"error": "busy"})
        await runs.close()

    run(scenario)


@pytest.mark.parametrize(("url", "token"), [(None, None), (ORIGIN, None), (None, TOKEN), (ORIGIN, " ")])
def test_runs_are_off_until_both_variables_exist(monkeypatch, url, token) -> None:
    for name, value in (("V3_WORKER_URL", url), ("V3_ORCHESTRATOR_TOKEN", token)):
        monkeypatch.delenv(name, raising=False)
        if value is not None:
            monkeypatch.setenv(name, value)
    assert load_worker_config(b"a" * 32) is None


@pytest.mark.parametrize(("url", "token", "message"), [
    ("http://worker.test", TOKEN, "V3_WORKER_URL must be an https origin"),
    ("https://worker.test/path", TOKEN, "V3_WORKER_URL must be an https origin"),
    ("https://user:pass@worker.test", TOKEN, "V3_WORKER_URL must be an https origin"),
    ("https://worker.test?x=1", TOKEN, "V3_WORKER_URL must be an https origin"),
    ("https://worker.test:port", TOKEN, "V3_WORKER_URL must be an https origin"),
    ("https://", TOKEN, "V3_WORKER_URL must be an https origin"),
    (ORIGIN, "short", "V3_ORCHESTRATOR_TOKEN must have at least 32"),
    (ORIGIN, "with spaces " * 4, "V3_ORCHESTRATOR_TOKEN must use only"),
    (ORIGIN, "a" * 32, "V3_ORCHESTRATOR_TOKEN must differ"),
])
def test_a_wrong_configuration_prevents_startup_without_echo(monkeypatch, url, token, message) -> None:
    monkeypatch.setenv("V3_WORKER_URL", url)
    monkeypatch.setenv("V3_ORCHESTRATOR_TOKEN", token)
    with pytest.raises(RuntimeError, match=message) as caught:
        load_worker_config(b"a" * 32)
    assert token.strip() not in str(caught.value)
    assert "pass" not in str(caught.value)


def test_the_configuration_never_shows_the_token(monkeypatch) -> None:
    monkeypatch.setenv("V3_WORKER_URL", f"{ORIGIN}/")
    monkeypatch.setenv("V3_ORCHESTRATOR_TOKEN", TOKEN)
    config = load_worker_config(b"a" * 32)
    assert config == WorkerConfig(ORIGIN, TOKEN)
    assert TOKEN not in repr(config)


def test_the_real_client_follows_no_redirect_and_no_proxy() -> None:
    client = main.open_http_client()
    assert client.follow_redirects is False
    assert client.trust_env is False


def test_the_service_resumes_a_run_after_a_restart(monkeypatch, postgres_dsn, auth_token, fake, waits) -> None:
    """The same through the real startup, shutdown, route and PostgreSQL checkpoints."""
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", postgres_dsn)
    monkeypatch.setenv("V3_WORKER_URL", ORIGIN)
    monkeypatch.setenv("V3_ORCHESTRATOR_TOKEN", TOKEN)
    monkeypatch.setattr(main, "open_http_client", fake.client)
    fake.hang_at = (4, "before")

    async def first() -> None:
        async with app.router.lifespan_context(app):
            assert (await post(auth_token, start_body()))[0] == 202
            await fake.hanging.wait()

    async def second() -> None:
        async with app.router.lifespan_context(app):
            runs = app.state.deliveries
            config = {"configurable": {"thread_id": "demo:run-1"}}
            assert (await runs.graph.aget_state(config)).values["checkpoint"] == "generated"
            assert (await post(auth_token, start_body()))[1]["state"] == "queued"
            await asyncio.gather(*runs._active.values())
            assert (await runs.graph.aget_state(config)).values["outcome"] == "finished"

    run(first)
    assert not hasattr(app.state, "deliveries")
    run(second)
    assert fake.finished
    assert fake.generations == 1


def test_the_service_starts_with_runs_off(monkeypatch, postgres_dsn, auth_token, caplog) -> None:
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", postgres_dsn)
    monkeypatch.delenv("V3_ORCHESTRATOR_TOKEN", raising=False)

    async def scenario() -> None:
        async with app.router.lifespan_context(app):
            assert await post(auth_token, start_body()) == (503, {"error": "not_configured"})
            assert (await request(app, "/status", [bearer(auth_token)]))[0] == 200

    run(scenario)
    assert "V3 runs are off" in caplog.text
