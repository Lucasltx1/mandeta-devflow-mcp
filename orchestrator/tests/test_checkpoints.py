import asyncio
import logging
import subprocess
from collections.abc import Iterator
from time import monotonic, sleep
from uuid import uuid4

import pytest
from psycopg import OperationalError, connect
from psycopg.conninfo import make_conninfo
from psycopg.rows import dict_row
from psycopg.sql import SQL, Identifier
from psycopg_pool import AsyncConnectionPool

from app.main import app, configure_connection, selector_loop_factory, setup_checkpoints

POSTGRES_IMAGE = "postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325"


def docker(*args: str) -> str:
    result = subprocess.run(
        ["docker", *args], check=True, capture_output=True, text=True, timeout=120
    )
    return result.stdout.strip()


@pytest.fixture(scope="module")
def postgres_dsn() -> Iterator[str]:
    container = docker(
        "run", "--detach", "--rm", "--publish", "127.0.0.1::5432",
        "--env", "POSTGRES_HOST_AUTH_METHOD=trust", POSTGRES_IMAGE,
    )
    try:
        port = docker("port", container, "5432/tcp").rsplit(":", 1)[-1]
        dsn = f"host=127.0.0.1 port={port} dbname=postgres user=postgres sslmode=disable connect_timeout=2"
        deadline = monotonic() + 30
        while True:
            try:
                with connect(dsn):
                    break
            except OperationalError:
                if monotonic() >= deadline:
                    raise
                sleep(0.25)
        yield dsn
    finally:
        docker("rm", "--force", container)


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
    config = {"configurable": {"thread_id": "checkpoint-restart-test"}}
    expected = {"task_id": "task-5", "status": "initialized"}

    async def write_checkpoint():
        async with app.router.lifespan_context(app):
            graph = app.state.dev_graph
            assert await graph.ainvoke({"task_id": "task-5"}, config) == expected
            return graph.checkpointer.conn

    async def read_checkpoint():
        async with app.router.lifespan_context(app):
            graph = app.state.dev_graph
            assert graph.checkpointer.conn is not first_pool
            assert (await graph.aget_state(config)).values == expected
            return graph.checkpointer.conn

    first_pool = asyncio.run(write_checkpoint(), loop_factory=selector_loop_factory())
    assert first_pool.closed
    assert not hasattr(app.state, "dev_graph")
    assert asyncio.run(read_checkpoint(), loop_factory=selector_loop_factory()).closed
    with connect(postgres_dsn) as connection:
        tables = connection.execute(
            "SELECT to_regclass('orchestrator_checkpoints.checkpoints') IS NOT NULL, "
            "to_regclass('public.checkpoints') IS NULL"
        ).fetchone()
    assert tables == (True, True)
