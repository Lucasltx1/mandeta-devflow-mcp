import logging
from asyncio import AbstractEventLoop, Lock, SelectorEventLoop, create_task, gather, get_running_loop, sleep, timeout
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from os import getenv
from typing import Literal

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg import AsyncConnection, Error as PostgresError
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool, PoolTimeout
from pydantic import ValidationError

from .auth import BearerAuthMiddleware, load_auth_token
from .contract import CONTRACT_VERSION, MAX_BODY_BYTES, RunStatus, StartRequest
from .deliveries import RunDeliveries, TooManyDeliveries
from .graphs.dev_graph import build_dev_graph
from .retention import RETENTION_DAYS_VARIABLE, RetentionState, load_retention, log_failure, run_retention
from .worker_client import WORKER_TOKEN_ENV, WORKER_URL_ENV, WorkerClient, load_worker_config, open_http_client

logger = logging.getLogger(__name__)
CHECKPOINT_LOCK_POLL_INTERVAL_SECONDS = 0.1
CHECKPOINT_LOCK_TIMEOUT_SECONDS = 30
# Long enough for a reconnection and a busy free-plan database, so slowness is not reported as an outage.
DATABASE_STATUS_POOL_TIMEOUT_SECONDS = 3
DATABASE_STATUS_STATEMENT_TIMEOUT = "5s"
DATABASE_STATUS_TIMEOUT_SECONDS = 9
DATABASE_SIZE_SQL = """
SELECT pg_catalog.pg_database_size(current_database()) AS database_size_bytes,
       COALESCE(sum(pg_catalog.pg_total_relation_size(c.oid)), 0)::bigint AS checkpoint_schema_size_bytes
FROM pg_catalog.pg_class AS c
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE n.nspname = 'orchestrator_checkpoints' AND c.relkind IN ('r', 'm', 'S')
"""


class DriverLogFormatter(logging.Formatter):
    """The message template and the type of the error: the values can carry the address and user of the database."""

    def format(self, record: logging.LogRecord) -> str:
        values = record.args if isinstance(record.args, tuple) else ()
        raised = record.exc_info[1] if record.exc_info else None
        error = next((value for value in (*values, raised) if isinstance(value, BaseException)), None)
        # Without arguments the message may already have the values in it.
        message = record.msg if record.args else "message omitted"
        detail = "" if error is None else f" [{type(error).__name__}, sqlstate={getattr(error, 'sqlstate', None)}]"
        return f"{record.levelname}: {record.name}: {message}{detail}"


def configure_logging() -> None:
    """Show this service's INFO lines and keep connection details out of the driver's.

    Uvicorn only configures its own loggers, and Python drops the rest below WARNING.
    """
    # Every logger of psycopg and its pool ends here. Replaced, so that no other handler sees the original record.
    driver_handler = logging.StreamHandler()
    driver_handler.setFormatter(DriverLogFormatter())
    driver = logging.getLogger("psycopg")
    driver.propagate = False
    driver.handlers = [driver_handler]

    service = logging.getLogger(__package__)
    service.setLevel(logging.INFO)
    if not service.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(levelname)s: %(name)s: %(message)s"))
        service.addHandler(handler)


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
    configure_logging()
    auth_token = load_auth_token()
    worker = load_worker_config(auth_token)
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

    async with open_http_client() as http, AsyncConnectionPool(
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

        service.state.deliveries = None
        if worker is None:
            logger.warning("V3 runs are off: %s and %s are not both set", WORKER_URL_ENV, WORKER_TOKEN_ENV)
        else:
            service.state.deliveries = RunDeliveries(build_dev_graph(AsyncPostgresSaver(pool), WorkerClient(worker, http)))
        service.state.auth_token = auth_token
        service.state.database_pool = pool
        service.state.database_status_lock = Lock()
        service.state.retention = RetentionState(days=retention.days if retention is not None else None)
        background = []
        if retention is None:
            logger.warning("Checkpoint history is never pruned: %s is not set", RETENTION_DAYS_VARIABLE)
        else:
            background.append(create_task(run_retention(open_connection, retention, service.state.retention)))
        try:
            yield
        finally:
            for task in background:
                task.cancel()
            await gather(*background, return_exceptions=True)
            if service.state.deliveries is not None:
                await service.state.deliveries.close()
            del service.state.auth_token
            del service.state.deliveries
            del service.state.database_pool
            del service.state.database_status_lock
            del service.state.retention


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


async def read_body(request: Request) -> bytes | None:
    """The body, or None when it is above the limit, whatever its Content-Length says."""
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BODY_BYTES:
            return None
    return bytes(body)


@app.post("/v3/runs/start")
async def start_run(request: Request) -> JSONResponse:
    """Take a run over from the Worker. 202 means that it is being worked on, not that it will succeed."""
    headers = {"Cache-Control": "no-store"}
    body = await read_body(request)
    if body is None:
        return JSONResponse({"error": "payload_too_large"}, status_code=413, headers=headers)
    try:
        run = StartRequest.model_validate_json(body)
    except ValidationError:
        return JSONResponse({"error": "invalid_input"}, status_code=400, headers=headers)
    deliveries: RunDeliveries | None = request.app.state.deliveries
    if deliveries is None:
        return JSONResponse({"error": "not_configured"}, status_code=503, headers=headers)
    try:
        state = deliveries.accept(run.projectId, run.runId)
    except TooManyDeliveries:
        return JSONResponse({"error": "busy"}, status_code=503, headers=headers)
    status = RunStatus(version=CONTRACT_VERSION, projectId=run.projectId, runId=run.runId, state=state)
    return JSONResponse(status.model_dump(), status_code=202, headers=headers)


@app.get("/status")
async def operational_status(request: Request, response: Response):
    state = request.app.state
    response.headers["Cache-Control"] = "no-store"
    try:
        # Reject concurrent probes before they can borrow both checkpoint connections.
        if state.database_status_lock.locked():
            return JSONResponse({"error": "status_busy"}, status_code=503, headers=response.headers)
        async with state.database_status_lock, timeout(DATABASE_STATUS_TIMEOUT_SECONDS):
            async with state.database_pool.connection(timeout=DATABASE_STATUS_POOL_TIMEOUT_SECONDS) as connection:
                async with connection.transaction():
                    await connection.execute(
                        "SELECT set_config('statement_timeout', %s, true)", (DATABASE_STATUS_STATEMENT_TIMEOUT,)
                    )
                    cursor = await connection.execute(DATABASE_SIZE_SQL)
                    sizes = await cursor.fetchone()
    except (PostgresError, PoolTimeout, TimeoutError) as exc:
        log_failure("Database status query failed", exc)
        return JSONResponse({"error": "database_unavailable"}, status_code=503, headers=response.headers)
    return {**sizes, "retention": state.retention}
