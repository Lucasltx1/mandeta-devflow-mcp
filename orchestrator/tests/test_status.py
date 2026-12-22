import asyncio
import json
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import pytest
from psycopg import OperationalError, connect
from psycopg.conninfo import make_conninfo

from app import main, retention
from app.main import app
from test_auth import bearer, request
from test_retention import WEEK, run


async def pooled_statement_timeouts(pool):
    """Read the setting of both connections, because the pool may hand out either one."""
    async with pool.connection() as first, pool.connection() as second:
        cursors = [await connection.execute("SHOW statement_timeout") for connection in (first, second)]
        return [(await cursor.fetchone())["statement_timeout"] for cursor in cursors]


def test_status_sizes_as_a_non_superuser(postgres_dsn, monkeypatch, auth_token):
    with connect(postgres_dsn, autocommit=True) as connection:
        connection.execute("CREATE ROLE status_reader LOGIN")
        connection.execute("CREATE DATABASE status_test OWNER status_reader")

    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", make_conninfo(
        postgres_dsn, user="status_reader", dbname="status_test",
    ))
    monkeypatch.delenv(retention.RETENTION_DAYS_VARIABLE, raising=False)

    async def scenario():
        async with app.router.lifespan_context(app):
            assert (await request(app, "/status"))[0] == 401
            assert (await request(app, "/status", [bearer("wrong")]))[0] == 401
            async with app.state.database_pool.connection() as connection:
                await connection.execute("CREATE TABLE size_probe (id integer PRIMARY KEY, payload text)")
                await connection.execute("""
                    INSERT INTO size_probe
                    SELECT 1, string_agg(gen_random_uuid()::text, '') FROM generate_series(1, 512)
                    """)
                cursor = await connection.execute("""
                    SELECT pg_database_size(current_database()) AS database_size_bytes,
                           (SELECT sum(pg_total_relation_size(format('%I.%I', schemaname, tablename)::regclass))
                            FROM pg_tables WHERE schemaname = 'orchestrator_checkpoints'
                           ) AS checkpoint_schema_size_bytes,
                           pg_indexes_size('size_probe') AS index_bytes,
                           pg_relation_size(reltoastrelid) AS toast_bytes
                    FROM pg_class WHERE oid = 'size_probe'::regclass
                    """)
                expected = await cursor.fetchone()
                assert expected.pop("index_bytes") > 0
                assert expected.pop("toast_bytes") > 0
            status, headers, body = await request(app, "/status", [bearer(auth_token)])
            assert status == 200
            assert headers[b"cache-control"] == b"no-store"
            assert json.loads(body) == {
                **expected,
                "retention": {"days": None, "last_sweep": None},
            }
            assert await pooled_statement_timeouts(app.state.database_pool) == ["0", "0"]

    run(scenario)


def test_status_statement_timeout_is_transaction_local(postgres_dsn, monkeypatch, auth_token, caplog):
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", postgres_dsn)
    monkeypatch.delenv(retention.RETENTION_DAYS_VARIABLE, raising=False)
    monkeypatch.setattr(main, "DATABASE_SIZE_SQL", "SELECT pg_sleep(15)")
    monkeypatch.setattr(main, "DATABASE_STATUS_STATEMENT_TIMEOUT", "200ms")

    async def scenario():
        async with app.router.lifespan_context(app):
            status, _, body = await request(app, "/status", [bearer(auth_token)])
            assert status == 503
            assert json.loads(body) == {"error": "database_unavailable"}
            assert await pooled_statement_timeouts(app.state.database_pool) == ["0", "0"]

    run(scenario)
    assert "Database status query failed: QueryCanceled" in caplog.text


def test_health_and_auth_bypass_a_busy_or_unavailable_database(monkeypatch, auth_token, caplog):
    started = asyncio.Event()
    release = asyncio.Event()

    async def checkout():
        started.set()
        await release.wait()
        raise OperationalError("private driver detail")

    class UnavailablePool:
        @asynccontextmanager
        async def connection(self, *, timeout):
            assert timeout < 10  # Shorter than the pool's own default.
            yield await checkout()

    monkeypatch.setattr(app.state, "auth_token", auth_token.encode(), raising=False)
    monkeypatch.setattr(app.state, "database_pool", UnavailablePool(), raising=False)
    monkeypatch.setattr(app.state, "database_status_lock", asyncio.Lock(), raising=False)

    async def scenario():
        assert (await request(app, "/status"))[0] == 401
        assert not started.is_set()
        authorized = [bearer(auth_token)]
        probe = asyncio.create_task(request(app, "/status", authorized))
        await started.wait()
        assert (await request(app, "/health"))[0] == 200
        status, _, body = await request(app, "/status", authorized)
        assert (status, json.loads(body)) == (503, {"error": "status_busy"})
        release.set()
        status, _, body = await probe
        assert (status, json.loads(body)) == (503, {"error": "database_unavailable"})

    run(scenario)
    assert "Database status query failed: OperationalError" in caplog.text
    assert "private driver detail" not in caplog.text


@pytest.mark.parametrize(("outcome", "code"), [
    ("succeeded", None), ("partial_failure", None), ("failed", "sweep_failed"),
    ("failed", "sweep_timeout"), ("skipped_locked", None),
])
def test_status_serializes_completed_sweeps(monkeypatch, auth_token, outcome, code):
    state = retention.RetentionState(days=7)
    terminal = asyncio.Event()

    async def prune(open_connection, period, now, *, sweep):
        assert period == WEEK
        if code == "sweep_timeout":
            await asyncio.Event().wait()
        if code == "sweep_failed":
            raise OperationalError("private driver detail")
        sweep.status = outcome
        if outcome == "partial_failure":
            sweep.threads_pruned = 2
            sweep.thread_failures = 1

    async def between_sweeps(seconds):
        terminal.set()
        await asyncio.Event().wait()

    class Cursor:
        async def fetchone(self):
            return {"database_size_bytes": 4096, "checkpoint_schema_size_bytes": 2048}

    class Connection:
        @asynccontextmanager
        async def transaction(self):
            yield

        async def execute(self, statement, params=None):
            return Cursor()

    class Pool:
        @asynccontextmanager
        async def connection(self, *, timeout):
            yield Connection()

    monkeypatch.setattr(retention, "prune_idle_threads", prune)
    monkeypatch.setattr(retention, "sleep", between_sweeps)
    monkeypatch.setattr(retention, "SWEEP_TIMEOUT_SECONDS", 0.01)
    monkeypatch.setattr(app.state, "auth_token", auth_token.encode(), raising=False)
    monkeypatch.setattr(app.state, "database_pool", Pool(), raising=False)
    monkeypatch.setattr(app.state, "database_status_lock", asyncio.Lock(), raising=False)
    monkeypatch.setattr(app.state, "retention", state, raising=False)

    async def scenario():
        sweep_task = asyncio.create_task(retention.run_retention(None, WEEK, state))
        try:
            await terminal.wait()
            status, _, body = await request(app, "/status", [bearer(auth_token)])
            assert status == 200
        finally:
            sweep_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await sweep_task
        data = json.loads(body)
        assert data["retention"]["days"] == 7
        sweep = data["retention"]["last_sweep"]
        assert sweep["status"] == outcome
        assert sweep["error_code"] == code
        assert sweep["threads_pruned"] == (2 if outcome == "partial_failure" else 0)
        assert sweep["thread_failures"] == (1 if outcome == "partial_failure" else 0)
        started = datetime.fromisoformat(sweep["started_at"])
        finished = datetime.fromisoformat(sweep["finished_at"])
        assert started.tzinfo == finished.tzinfo == UTC
        assert started <= finished

    run(scenario)
