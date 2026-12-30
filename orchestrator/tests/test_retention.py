import asyncio
import json
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from operator import add
from pathlib import Path
from typing import Annotated, Any, TypedDict
from uuid import uuid4

import pytest
from langgraph.checkpoint.base.id import uuid6
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from langgraph.graph import START, StateGraph
from psycopg import AsyncConnection, OperationalError, connect
from psycopg.conninfo import make_conninfo
from psycopg.errors import SerializationFailure
from psycopg.rows import dict_row
from psycopg.sql import SQL, Identifier

from app import main, retention
from app.graphs.dev_graph import new_delivery
from app.main import app, configure_connection, selector_loop_factory
from app.retention import first_checkpoint_id_at, load_retention, prune_idle_threads
from fake_worker import ORIGIN, TOKEN, FakeWorker
from test_auth import bearer, request

WEEK = timedelta(days=7)
TABLES = ("checkpoints", "checkpoint_blobs", "checkpoint_writes")


class Notes(TypedDict):
    # A list is stored in checkpoint_blobs, unlike the plain strings of the dev graph.
    notes: Annotated[list[str], add]


class Database:
    def __init__(self, dsn: str) -> None:
        self.dsn = dsn

    async def open(self) -> AsyncConnection:
        connection = await AsyncConnection.connect(
            self.dsn, autocommit=True, row_factory=dict_row, prepare_threshold=None
        )
        await configure_connection(connection)
        return connection

    async def rows(self, thread_id: str) -> dict[str, int]:
        async with await self.open() as connection:
            counts = {}
            for table in TABLES:
                query = SQL("SELECT count(*) AS total FROM {} WHERE thread_id = %s").format(Identifier(table))
                counts[table] = (await (await connection.execute(query, (thread_id,))).fetchone())["total"]
            return counts

    async def write(self, thread_id: str, *notes: str) -> dict[str, Any]:
        """Run the graph once per note and return the resulting state."""
        async with await self.open() as connection:
            graph = notes_graph(connection)
            for note in notes:
                await graph.ainvoke({"notes": [note]}, thread(thread_id))
            return (await graph.aget_state(thread(thread_id))).values

    async def latest(self, thread_id: str) -> dict[str, Any]:
        async with await self.open() as connection:
            cursor = await connection.execute(
                "SELECT * FROM checkpoints WHERE thread_id = %s ORDER BY checkpoint_id DESC LIMIT 1", (thread_id,)
            )
            return await cursor.fetchone()

    async def read(self, thread_id: str) -> dict[str, Any]:
        return await self.write(thread_id)


def thread(thread_id: str) -> dict[str, Any]:
    return {"configurable": {"thread_id": thread_id}}


def notes_graph(connection: AsyncConnection):
    graph = StateGraph(Notes)
    graph.add_node("echo", lambda state: {"notes": [f"echo {state['notes'][-1]}"]})
    graph.add_edge(START, "echo")
    return graph.compile(checkpointer=AsyncPostgresSaver(connection))


def run(test: Callable[[], Awaitable[None]]) -> None:
    asyncio.run(test(), loop_factory=selector_loop_factory())


@pytest.fixture
def database(postgres_dsn: str) -> Database:
    name = f"retention_{uuid4().hex}"
    with connect(postgres_dsn, autocommit=True) as connection:
        connection.execute(SQL("CREATE DATABASE {}").format(Identifier(name)))
    created = Database(make_conninfo(postgres_dsn, dbname=name))

    async def setup() -> None:
        async with await created.open() as connection:
            await connection.execute("CREATE SCHEMA orchestrator_checkpoints")
            await AsyncPostgresSaver(connection).setup()

    run(setup)
    return created


def test_prunes_idle_history_and_keeps_the_latest_checkpoint(database: Database) -> None:
    async def scenario() -> None:
        expected = await database.write("idle", "one", "two", "three")
        before = await database.rows("idle")
        assert before["checkpoints"] > 1
        newest = await database.latest("idle")
        assert newest["parent_checkpoint_id"] is not None

        pruned = await prune_idle_threads(database.open, WEEK, datetime.now(UTC) + WEEK)

        after = await database.rows("idle")
        assert pruned == 1
        assert after["checkpoints"] == 1
        assert all(after[table] < before[table] for table in TABLES)
        assert await database.read("idle") == expected
        kept = await database.latest("idle")
        assert kept == {**newest, "parent_checkpoint_id": None}
        # The thread still works, and a second sweep finds nothing to do.
        assert (await database.write("idle", "four"))["notes"] == [*expected["notes"], "four", "echo four"]
        await prune_idle_threads(database.open, WEEK, datetime.now(UTC) + WEEK)
        assert await prune_idle_threads(database.open, WEEK, datetime.now(UTC) + WEEK) == 0

    run(scenario)


def test_leaves_recently_active_threads_alone(database: Database) -> None:
    async def scenario() -> None:
        await database.write("idle", "one", "two")
        await database.write("resumed", "one", "two")
        await asyncio.sleep(0.01)
        cutoff = datetime.now(UTC)
        await asyncio.sleep(0.01)
        await database.write("resumed", "three")
        await database.write("recent", "one", "two")
        untouched = {name: await database.rows(name) for name in ("resumed", "recent")}

        assert await prune_idle_threads(database.open, WEEK, cutoff + WEEK) == 1

        assert (await database.rows("idle"))["checkpoints"] == 1
        assert {name: await database.rows(name) for name in untouched} == untouched

    run(scenario)


def test_keeps_the_history_of_a_thread_resumed_after_the_selection(
    database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    prune_if_idle = retention.prune_if_idle
    resumed = {}

    async def resume_first(connection, saver, thread_id, cutoff) -> bool:
        await database.write(thread_id, "three")
        resumed.update(await database.rows(thread_id))
        return await prune_if_idle(connection, saver, thread_id, cutoff)

    monkeypatch.setattr(retention, "prune_if_idle", resume_first)

    async def scenario() -> None:
        await database.write("idle", "one", "two")
        now = datetime.now(UTC) + WEEK
        await asyncio.sleep(0.01)
        assert await prune_idle_threads(database.open, WEEK, now) == 0
        assert resumed and await database.rows("idle") == resumed

    run(scenario)


def test_keeps_checkpoints_saved_while_the_thread_is_pruned(
    database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    prune = AsyncPostgresSaver.aprune

    async def save_first(self, thread_ids, *, strategy) -> None:
        await database.write(thread_ids[0], "three")
        await prune(self, thread_ids, strategy=strategy)

    monkeypatch.setattr(AsyncPostgresSaver, "aprune", save_first)

    async def scenario() -> None:
        await database.write("single", "one")
        one_run = (await database.rows("single"))["checkpoints"]
        await database.write("idle", "one", "two")
        now = datetime.now(UTC) + WEEK
        await asyncio.sleep(0.01)
        assert await prune_idle_threads(database.open, WEEK, now) == 2
        assert (await database.rows("idle"))["checkpoints"] == 1 + one_run
        assert (await database.read("idle"))["notes"][-2:] == ["three", "echo three"]

    run(scenario)


def test_refuses_a_collation_that_does_not_sort_ids_by_time(
    database: Database, caplog: pytest.LogCaptureFixture
) -> None:
    async def scenario() -> None:
        async with await database.open() as connection:
            await connection.execute("CREATE COLLATION numbers (provider = icu, locale = 'en-u-kn-true')")
            await connection.execute("ALTER TABLE checkpoints ALTER COLUMN checkpoint_id TYPE text COLLATE numbers")
            for middle in ("1690", "2a00"):
                await connection.execute(
                    "INSERT INTO checkpoints (thread_id, checkpoint_id, checkpoint) VALUES (%s, %s, %s)",
                    ("idle", f"1f000000-{middle}-6000-8000-000000000000", '{"v": 4, "channel_versions": {}}'),
                )
        assert await prune_idle_threads(database.open, WEEK) == 0
        assert (await database.rows("idle"))["checkpoints"] == 2

    run(scenario)
    assert "Could not prune a checkpoint thread: NotImplementedError" in caplog.text


def test_concurrent_instances_prune_each_thread_once_and_keep_its_state(database: Database) -> None:
    async def scenario() -> None:
        names = [f"thread-{index}" for index in range(12)]
        expected = {name: await database.write(name, "one", name) for name in names}
        now = datetime.now(UTC) + WEEK

        pruned = await asyncio.gather(*(prune_idle_threads(database.open, WEEK, now) for _ in range(3)))

        assert sum(pruned) == len(names)
        for name in names:
            assert (await database.rows(name))["checkpoints"] == 1
            assert await database.read(name) == expected[name]

    run(scenario)


def test_skips_the_sweep_while_another_instance_holds_the_lock(database: Database) -> None:
    async def scenario() -> None:
        await database.write("idle", "one", "two")
        before = await database.rows("idle")
        now = datetime.now(UTC) + WEEK
        async with await database.open() as other:
            await other.execute("SELECT pg_advisory_lock(hashtext('mandeta-devflow-checkpoint-retention'))")
            sweep = retention.RetentionSweep(started_at=now)
            assert await prune_idle_threads(database.open, WEEK, now, sweep=sweep) == 0
            assert sweep.status == "skipped_locked"
            assert await database.rows("idle") == before
        assert await prune_idle_threads(database.open, WEEK, now) == 1

    run(scenario)


@pytest.mark.parametrize("healthy_threads", [(), ("a", "z")])
def test_failing_threads_are_counted_and_do_not_stop_the_others(
    database: Database, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
    healthy_threads: tuple[str, ...],
) -> None:
    prune = AsyncPostgresSaver.aprune

    async def fail_for_one(self, thread_ids, *, strategy) -> None:
        if thread_ids == ["broken"]:
            raise SerializationFailure("private detail")
        await prune(self, thread_ids, strategy=strategy)

    monkeypatch.setattr(AsyncPostgresSaver, "aprune", fail_for_one)

    async def scenario() -> None:
        for name in sorted((*healthy_threads, "broken")):
            await database.write(name, "one", "two")
        before = await database.rows("broken")
        now = datetime.now(UTC) + WEEK
        sweep = retention.RetentionSweep(started_at=now)
        assert await prune_idle_threads(database.open, WEEK, now, sweep=sweep) == len(healthy_threads)
        assert sweep.thread_failures == 1
        assert sweep.status == ("partial_failure" if healthy_threads else "failed")
        assert await database.rows("broken") == before

    run(scenario)
    assert "SerializationFailure (sqlstate=40001)" in caplog.text
    assert "private detail" not in caplog.text


def test_service_sweeps_at_startup_without_delaying_requests(
    database: Database, monkeypatch: pytest.MonkeyPatch, auth_token: str,
) -> None:
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", database.dsn)
    monkeypatch.setenv("ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS", "3")
    monkeypatch.setenv("V3_WORKER_URL", ORIGIN)
    monkeypatch.setenv("V3_ORCHESTRATOR_TOKEN", TOKEN)
    monkeypatch.setattr(main, "open_http_client", FakeWorker().client)
    started = asyncio.Event()
    received = []
    cancelled = []

    async def never_ending(open_connection, period, now, *, sweep) -> int:
        async with await open_connection() as connection:
            row = await (await connection.execute("SELECT current_schema() AS name")).fetchone()
            received.append((row["name"], period))
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.append(True)

    monkeypatch.setattr(retention, "prune_idle_threads", never_ending)

    async def scenario() -> None:
        async with app.router.lifespan_context(app):
            await started.wait()
            status, _, body = await request(app, "/status", [bearer(auth_token)])
            assert status == 200
            assert json.loads(body)["retention"] == {"days": 3, "last_sweep": None}
            result = await app.state.deliveries.graph.ainvoke(new_delivery("demo", "run-4"), thread("busy"))
            assert result["run_state"] == "succeeded"
        # Checked here because asyncio.run would cancel a leftover task anyway.
        assert cancelled == [True]

    run(lambda: asyncio.wait_for(scenario(), 20))
    assert received == [("orchestrator_checkpoints", timedelta(days=3))]


def test_service_without_retention_never_prunes(
    database: Database, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", database.dsn)
    monkeypatch.delenv("ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS", raising=False)
    sweeps = []
    monkeypatch.setattr(main, "run_retention", lambda *args: sweeps.append(args))

    async def scenario() -> None:
        async with app.router.lifespan_context(app):
            await asyncio.sleep(0)

    run(scenario)
    assert sweeps == []
    assert "Checkpoint history is never pruned: ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS is not set" in caplog.text


def test_failed_sweep_is_logged_without_details_and_retried(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    attempts = []
    state = retention.RetentionState(days=7)

    async def open_connection() -> AsyncConnection:
        attempts.append(True)
        raise OperationalError("private detail")

    async def scenario() -> None:
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(retention.run_retention(open_connection, WEEK, state), 0.5)

    monkeypatch.setattr(retention, "SWEEP_INTERVAL_SECONDS", 0.01)
    run(scenario)
    assert len(attempts) > 1
    assert state.last_sweep.status == "failed"
    assert state.last_sweep.error_code == "sweep_failed"
    assert "Checkpoint retention sweep failed: OperationalError" in caplog.text
    assert "private detail" not in caplog.text


@pytest.mark.parametrize(("value", "days"), [("1", 1), (" 30 ", 30), ("3650", 3650)])
def test_retention_accepts_whole_days(monkeypatch: pytest.MonkeyPatch, value: str, days: int) -> None:
    monkeypatch.setenv("ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS", value)
    assert load_retention() == timedelta(days=days)


@pytest.mark.parametrize("value", ["", "  ", "0", "-1", "3651", "1.5", "7d", "1e2", "99999", "\u0667"])
def test_invalid_retention_prevents_startup(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS", value)

    async def start() -> None:
        async with app.router.lifespan_context(app):
            pass

    with pytest.raises(RuntimeError, match="ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS must be a whole number of days"):
        asyncio.run(start())


def test_cutoff_id_sorts_with_langgraph_checkpoint_ids() -> None:
    before = first_checkpoint_id_at(datetime.now(UTC) - timedelta(seconds=1))
    checkpoint_id = str(uuid6())
    after = first_checkpoint_id_at(datetime.now(UTC) + timedelta(seconds=1))
    assert before < checkpoint_id < after


def test_image_contains_every_service_module() -> None:
    root = Path(main.__file__).parent.parent
    dockerfile = (root / "Dockerfile").read_text(encoding="utf-8")
    for module in (root / "app").rglob("*.py"):
        path = module.relative_to(root).as_posix()
        assert f"COPY {path} ./{path}" in dockerfile


# Exact text on purpose: a new pattern or COPY form must fail here until this test covers it.
BUILD_FILTER = """
    buildFilter:
      paths:
        - orchestrator/**
      ignoredPaths:
        - orchestrator/README.md
        - orchestrator/pyproject.toml
        - orchestrator/tests/**
    envVars:
"""


def test_render_build_filter_ignores_nothing_the_image_uses() -> None:
    root = Path(main.__file__).parent.parent
    assert BUILD_FILTER in (root.parent / "render.yaml").read_text(encoding="utf-8")
    copied = []
    for line in (root / "Dockerfile").read_text(encoding="utf-8").splitlines():
        if not re.search(r"^\s*(COPY|ADD)\b|--mount", line, re.IGNORECASE):
            continue
        copy = re.fullmatch(r"COPY ([\w./-]+) [\w./-]+", line)
        assert copy, f"write it as COPY <file> <destination>: {line}"
        source = root / copy[1]
        assert source.is_file(), f"copy files by name: {line}"
        copied.append(source.resolve().relative_to(root.resolve()).as_posix())
    assert copied
    for path in copied:
        assert path not in {"README.md", "pyproject.toml"} and not path.startswith("tests/"), path
