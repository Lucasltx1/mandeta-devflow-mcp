import asyncio
import json
import logging
import re
import socket
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import pytest
from psycopg import AsyncConnection, OperationalError, connect
from psycopg.conninfo import make_conninfo
from psycopg_pool import AsyncConnectionPool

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


@pytest.fixture
def driver_log(monkeypatch, capsys):
    """What the service writes to stderr. The test calls configure_logging, because pytest adds its own handlers after the fixtures."""
    for name in ("psycopg", main.__package__):
        monkeypatch.setattr(logging.getLogger(name), "handlers", [])
    monkeypatch.setattr(logging.getLogger("psycopg"), "propagate", True)
    return lambda: capsys.readouterr().err


def test_a_connection_that_cannot_be_opened_does_not_log_its_address(monkeypatch, auth_token, caplog, driver_log):
    main.configure_logging()
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))  # Bound but not listening, so connections are refused.
        port = reserved.getsockname()[1]
        monkeypatch.setattr(app.state, "auth_token", auth_token.encode(), raising=False)
        monkeypatch.setattr(app.state, "database_status_lock", asyncio.Lock(), raising=False)

        async def scenario():
            dsn = f"host=127.0.0.1 port={port} user=private_user dbname=private_db connect_timeout=2"
            async with AsyncConnectionPool(dsn, open=False, min_size=1, max_size=2) as pool:
                monkeypatch.setattr(app.state, "database_pool", pool, raising=False)
                status, _, body = await request(app, "/status", [bearer(auth_token)])
                assert (status, json.loads(body)) == (503, {"error": "database_unavailable"})

        run(scenario)
    logged = driver_log()
    # The type depends on the system: Windows reports a refused connection as a timeout.
    assert re.search(r"^WARNING: psycopg\.pool: error connecting in %r: %s \[\w+, sqlstate=None\]$", logged, re.M)
    for text in (logged, caplog.text):
        assert not re.search(rf"127\.0\.0\.1|{port}|private_", text)


def test_a_lost_connection_does_not_log_its_address(postgres_dsn, monkeypatch, auth_token, caplog, driver_log):
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", make_conninfo(postgres_dsn, application_name="lost_connection"))
    monkeypatch.delenv(retention.RETENTION_DAYS_VARIABLE, raising=False)

    async def refuse(*args, **kwargs):
        raise OperationalError("connection to private_host failed")

    async def scenario():
        async with app.router.lifespan_context(app):
            monkeypatch.setattr(AsyncConnection, "connect", refuse)
            with connect(postgres_dsn, autocommit=True) as connection:
                connection.execute(
                    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'lost_connection'"
                )
            status, _, body = await request(app, "/status", [bearer(auth_token)])
            assert (status, json.loads(body)) == (503, {"error": "database_unavailable"})

    run(scenario)
    logged = driver_log()
    assert "error connecting" in logged
    for text in (logged, caplog.text):
        assert not re.search(r"private_host|host=|user=|127\.0\.0\.1", text)


def test_driver_logs_keep_only_the_template_and_the_error_type(driver_log):
    main.configure_logging()
    logger = logging.getLogger("psycopg.pool")
    error = OperationalError("private detail")
    logger.warning("discarding closed connection: %s", "<AsyncConnection (host=private)>")
    logger.warning("private message without arguments")
    try:
        raise error
    except OperationalError:
        logger.exception("failed: %s", error)
    main.configure_logging()  # Must not add a second handler.
    logger.warning("last %s", "private")
    assert driver_log().splitlines() == [
        "WARNING: psycopg.pool: discarding closed connection: %s",
        "WARNING: psycopg.pool: message omitted",
        "ERROR: psycopg.pool: failed: %s [OperationalError, sqlstate=None]",
        "WARNING: psycopg.pool: last %s",
    ]
