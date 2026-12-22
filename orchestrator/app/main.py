import logging
from asyncio import AbstractEventLoop, SelectorEventLoop, create_task, gather, get_running_loop, sleep
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from os import getenv
from typing import Literal

from fastapi import FastAPI
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg import AsyncConnection, Error as PostgresError
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool, PoolTimeout

from .auth import BearerAuthMiddleware, load_auth_token
from .graphs.dev_graph import build_dev_graph
from .retention import RETENTION_DAYS_VARIABLE, load_retention, run_retention

logger = logging.getLogger(__name__)
CHECKPOINT_LOCK_POLL_INTERVAL_SECONDS = 0.1
CHECKPOINT_LOCK_TIMEOUT_SECONDS = 30


def selector_loop_factory(*, use_subprocess: bool = False) -> Callable[[], AbstractEventLoop]:
    """Provide a Uvicorn loop compatible with psycopg on Windows."""
    return SelectorEventLoop


async def configure_connection(connection: AsyncConnection) -> None:
    await connection.execute("SET search_path TO orchestrator_checkpoints")


async def setup_checkpoints(pool: AsyncConnectionPool) -> None:
    async with pool.connection() as connection:
        loop = get_running_loop()
        deadline = loop.time() + CHECKPOINT_LOCK_TIMEOUT_SECONDS
        # An advisory lock waiter with an open snapshot can deadlock a concurrent index build.
        while loop.time() < deadline:
            cursor = await connection.execute(
                "SELECT pg_try_advisory_lock(hashtext('mandeta-devflow-checkpoints')) AS acquired"
            )
            result = await cursor.fetchone()
            if result and result["acquired"]:
                break
            await sleep(min(CHECKPOINT_LOCK_POLL_INTERVAL_SECONDS, max(0, deadline - loop.time())))
        else:
            raise RuntimeError("Timed out waiting for the PostgreSQL checkpoint migration lock")

        try:
            await connection.execute("CREATE SCHEMA IF NOT EXISTS orchestrator_checkpoints")
            await AsyncPostgresSaver(connection).setup()
        finally:
            await connection.execute("SELECT pg_advisory_unlock(hashtext('mandeta-devflow-checkpoints'))")


@asynccontextmanager
async def lifespan(service: FastAPI) -> AsyncIterator[None]:
    auth_token = load_auth_token()
    retention = load_retention()
    dsn = getenv("ORCHESTRATOR_DATABASE_URL", "").strip()
    if not dsn:
        raise RuntimeError("ORCHESTRATOR_DATABASE_URL is required for PostgreSQL checkpoints")
    try:
        connection_options = conninfo_to_dict(dsn)
    except PostgresError:
        raise RuntimeError("ORCHESTRATOR_DATABASE_URL is not a valid PostgreSQL DSN") from None

    connection_kwargs = {
        "autocommit": True,
        "row_factory": dict_row,
        "prepare_threshold": None,
        "connect_timeout": 5,
        "sslmode": connection_options.get("sslmode", "require"),
    }

    async def open_connection() -> AsyncConnection:
        connection = await AsyncConnection.connect(dsn, **connection_kwargs)
        try:
            await configure_connection(connection)
        except BaseException:
            await connection.close()
            raise
        return connection

    async with AsyncConnectionPool(
        dsn,
        open=False,
        min_size=1,
        max_size=2,
        timeout=10,
        configure=configure_connection,
        check=AsyncConnectionPool.check_connection,
        kwargs=connection_kwargs,
    ) as pool:
        try:
            await setup_checkpoints(pool)
        except (PostgresError, PoolTimeout) as exc:
            logger.error(
                "PostgreSQL checkpoint initialization failed: %s (sqlstate=%s)",
                type(exc).__name__,
                getattr(exc, "sqlstate", None),
            )
            raise RuntimeError("Could not initialize PostgreSQL checkpoints. Check the database connection and schema permissions.") from None

        service.state.dev_graph = build_dev_graph(AsyncPostgresSaver(pool))
        service.state.auth_token = auth_token
        background = []
        if retention is None:
            logger.warning("Checkpoint history is never pruned: %s is not set", RETENTION_DAYS_VARIABLE)
        else:
            background.append(create_task(run_retention(open_connection, retention)))
        try:
            yield
        finally:
            for task in background:
                task.cancel()
            await gather(*background, return_exceptions=True)
            del service.state.auth_token
            del service.state.dev_graph


app = FastAPI(
    title="Mandeta DevFlow Orchestrator",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)
app.add_middleware(BearerAuthMiddleware)


@app.get("/health")
async def health() -> dict[str, Literal["ok"]]:
    return {"status": "ok"}
