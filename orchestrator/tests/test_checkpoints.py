import asyncio
import logging
from uuid import uuid4

import pytest
from psycopg import connect
from psycopg.conninfo import make_conninfo
from psycopg.rows import dict_row
from psycopg.sql import SQL, Identifier
from psycopg_pool import AsyncConnectionPool

from app import main
from app.graphs.dev_graph import new_delivery
from app.main import app, configure_connection, selector_loop_factory, setup_checkpoints
from fake_worker import ORIGIN, TOKEN, FakeWorker


async def start() -> None:
    async with app.router.lifespan_context(app):
        pass


@pytest.mark.parametrize("dsn", [None, "   "])
def test_startup_requires_database_url(monkeypatch: pytest.MonkeyPatch, dsn: str | None) -> None:
    if dsn is None:
        monkeypatch.delenv("ORCHESTRATOR_DATABASE_URL", raising=False)
    else:
        monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", dsn)
    with pytest.raises(RuntimeError, match="ORCHESTRATOR_DATABASE_URL is required"):
        asyncio.run(start())


def test_invalid_database_url_is_reported_without_echoing_its_value(monkeypatch: pytest.MonkeyPatch) -> None:
    invalid_dsn = "invalid-connection-option=value"
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", invalid_dsn)
    with pytest.raises(RuntimeError, match="not a valid PostgreSQL DSN") as caught:
        asyncio.run(start())
    assert invalid_dsn not in str(caught.value)


def test_connection_failure_does_not_expose_password(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    password = uuid4().hex
    monkeypatch.setenv(
        "ORCHESTRATOR_DATABASE_URL",
        f"postgresql://svc:{password}@127.0.0.1:1/postgres?sslmode=disable",
    )
    caplog.set_level(logging.DEBUG)

    with pytest.raises(RuntimeError, match="Could not initialize PostgreSQL checkpoints") as caught:
        asyncio.run(start(), loop_factory=selector_loop_factory())

    assert password not in str(caught.value)
    assert password not in caplog.text
    assert "PoolTimeout (sqlstate=None)" in caplog.text


def test_concurrent_startup_on_fresh_database(postgres_dsn: str) -> None:
    database = f"concurrent_setup_{uuid4().hex}"
    with connect(postgres_dsn, autocommit=True) as connection:
        connection.execute(SQL("CREATE DATABASE {}").format(Identifier(database)))
    dsn = make_conninfo(postgres_dsn, dbname=database)

    async def start_both() -> None:
        async with AsyncConnectionPool(
            dsn,
            open=False,
            min_size=2,
            max_size=2,
            configure=configure_connection,
            kwargs={"autocommit": True, "row_factory": dict_row, "prepare_threshold": None},
        ) as pool:
            await pool.wait()
            results = await asyncio.gather(
                setup_checkpoints(pool), setup_checkpoints(pool), return_exceptions=True
            )
            assert results == [None, None]

    asyncio.run(start_both(), loop_factory=selector_loop_factory())


def test_checkpoint_survives_service_restart(monkeypatch: pytest.MonkeyPatch, postgres_dsn: str) -> None:
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", postgres_dsn)
    monkeypatch.setenv("V3_WORKER_URL", ORIGIN)
    monkeypatch.setenv("V3_ORCHESTRATOR_TOKEN", TOKEN)
    monkeypatch.setattr(main, "open_http_client", FakeWorker().client)
    config = {"configurable": {"thread_id": "checkpoint-restart-test"}}
    expected = {
        "project_id": "demo", "run_id": "run-5", "checkpoint": "closing", "resumed": "closing",
        "run_state": "succeeded", "waits": 0, "outcome": "finished",
    }

    async def write_checkpoint():
        async with app.router.lifespan_context(app):
            graph = app.state.deliveries.graph
            assert await graph.ainvoke(new_delivery("demo", "run-5"), config) == expected
            return graph.checkpointer.conn

    async def read_checkpoint():
        async with app.router.lifespan_context(app):
            graph = app.state.deliveries.graph
            assert graph.checkpointer.conn is not first_pool
            assert (await graph.aget_state(config)).values == expected
            return graph.checkpointer.conn

    first_pool = asyncio.run(write_checkpoint(), loop_factory=selector_loop_factory())
    assert first_pool.closed
    assert not hasattr(app.state, "deliveries")
    assert asyncio.run(read_checkpoint(), loop_factory=selector_loop_factory()).closed
    with connect(postgres_dsn) as connection:
        tables = connection.execute(
            "SELECT to_regclass('orchestrator_checkpoints.checkpoints') IS NOT NULL, "
            "to_regclass('public.checkpoints') IS NULL"
        ).fetchone()
    assert tables == (True, True)
