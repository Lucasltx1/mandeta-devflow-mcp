from asyncio import AbstractEventLoop, SelectorEventLoop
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

from .graphs.dev_graph import build_dev_graph


def selector_loop_factory(*, use_subprocess: bool = False) -> Callable[[], AbstractEventLoop]:
    """Provide a Uvicorn loop compatible with psycopg on Windows."""
    return SelectorEventLoop


async def configure_connection(connection: AsyncConnection) -> None:
    await connection.execute("SET search_path TO orchestrator_checkpoints")


async def setup_checkpoints(pool: AsyncConnectionPool) -> None:
    async with pool.connection() as connection:
        # Serialize migrations when two service instances start during a rollout.
        await connection.execute("SELECT pg_advisory_lock(hashtext('mandeta-devflow-checkpoints'))")
        try:
            await connection.execute("CREATE SCHEMA IF NOT EXISTS orchestrator_checkpoints")
            await AsyncPostgresSaver(connection).setup()
        finally:
            await connection.execute("SELECT pg_advisory_unlock(hashtext('mandeta-devflow-checkpoints'))")


@asynccontextmanager
async def lifespan(service: FastAPI) -> AsyncIterator[None]:
    dsn = getenv("ORCHESTRATOR_DATABASE_URL", "").strip()
    if not dsn:
        raise RuntimeError("ORCHESTRATOR_DATABASE_URL is required for PostgreSQL checkpoints")
    try:
        connection_options = conninfo_to_dict(dsn)
    except PostgresError:
        raise RuntimeError("ORCHESTRATOR_DATABASE_URL is not a valid PostgreSQL DSN") from None

    async with AsyncConnectionPool(
        dsn,
        open=False,
        min_size=1,
        max_size=2,
        timeout=10,
        configure=configure_connection,
        check=AsyncConnectionPool.check_connection,
        kwargs={
            "autocommit": True,
            "row_factory": dict_row,
            "prepare_threshold": None,
            "connect_timeout": 5,
            "sslmode": connection_options.get("sslmode", "require"),
        },
    ) as pool:
        try:
            await setup_checkpoints(pool)
        except (PostgresError, PoolTimeout):
            raise RuntimeError("Could not initialize PostgreSQL checkpoints. Check the database connection and schema permissions.") from None

        service.state.dev_graph = build_dev_graph(AsyncPostgresSaver(pool))
        try:
            yield
        finally:
            del service.state.dev_graph


app = FastAPI(
    title="Mandeta DevFlow Orchestrator",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)


@app.get("/health")
async def health() -> dict[str, Literal["ok"]]:
    return {"status": "ok"}
