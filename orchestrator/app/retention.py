import logging
import re
from asyncio import sleep, timeout
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from os import getenv
from typing import Literal

from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg import AsyncConnection, Error as PostgresError

logger = logging.getLogger(__name__)
RETENTION_DAYS_VARIABLE = "ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS"
MAX_RETENTION_DAYS = 3650
SWEEP_INTERVAL_SECONDS = 6 * 60 * 60
SWEEP_TIMEOUT_SECONDS = 30 * 60
# 100 ns intervals between the UUID epoch (1582-10-15) and the Unix epoch.
UUID_EPOCH_OFFSET = 0x01B21DD213814000

OpenConnection = Callable[[], Awaitable[AsyncConnection]]


@dataclass
class RetentionSweep:
    started_at: datetime
    finished_at: datetime | None = None
    status: Literal["succeeded", "partial_failure", "failed", "skipped_locked"] = "succeeded"
    threads_pruned: int = 0
    thread_failures: int = 0
    error_code: Literal["sweep_failed", "sweep_timeout"] | None = None


@dataclass
class RetentionState:
    days: int | None
    last_sweep: RetentionSweep | None = None


# Threads with more than one checkpoint in some namespace, whose newest one is before the cutoff.
# COLLATE "C" compares bytes, which is chronological for these IDs whatever the database locale.
IDLE_THREADS_SQL = """
SELECT thread_id FROM checkpoints
GROUP BY thread_id
HAVING max(checkpoint_id COLLATE "C") < %s AND count(*) > count(DISTINCT checkpoint_ns)
"""

# The saver picks the latest checkpoint in the column's own collation, so check that both orders agree.
THREAD_STATE_SQL = """
SELECT max(newest) < %s AS idle, bool_and(newest = kept COLLATE "C") AS chronological
FROM (
    SELECT max(checkpoint_id COLLATE "C") AS newest, max(checkpoint_id) AS kept
    FROM checkpoints WHERE thread_id = %s GROUP BY checkpoint_ns
) AS namespaces
"""


def load_retention() -> timedelta | None:
    """The retention period, or None when unset: pruning cannot be undone, so it needs an explicit choice."""
    value = getenv(RETENTION_DAYS_VARIABLE)
    if value is None:
        return None
    value = value.strip()
    if not re.fullmatch(r"[0-9]{1,4}", value) or not 1 <= int(value) <= MAX_RETENTION_DAYS:
        raise RuntimeError(f"{RETENTION_DAYS_VARIABLE} must be a whole number of days from 1 to {MAX_RETENTION_DAYS}")
    return timedelta(days=int(value))


def first_checkpoint_id_at(moment: datetime) -> str:
    """The lowest checkpoint ID created at a moment. LangGraph IDs are UUIDv6, so they sort by time."""
    ticks = (moment - datetime(1970, 1, 1, tzinfo=UTC)) // timedelta(microseconds=1) * 10 + UUID_EPOCH_OFFSET
    return f"{ticks >> 28:08x}-{ticks >> 12 & 0xFFFF:04x}-6{ticks & 0xFFF:03x}-8000-000000000000"


async def prune_if_idle(connection: AsyncConnection, saver: AsyncPostgresSaver, thread_id: str, cutoff: str) -> bool:
    """Prune one thread, unless it was resumed since it was selected.

    The check and the deletion read the same snapshot, so checkpoints saved meanwhile are kept.
    """
    async with connection.transaction():
        await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        cursor = await connection.execute(THREAD_STATE_SQL, (cutoff, thread_id))
        state = await cursor.fetchone()
        if not state or not state["idle"]:
            return False
        if not state["chronological"]:
            raise NotImplementedError("The database collation does not sort checkpoint IDs by time")
        await saver.aprune([thread_id], strategy="keep_latest")
        return True


async def prune_idle_threads(
    open_connection: OpenConnection, retention: timedelta, now: datetime | None = None,
    *, sweep: RetentionSweep | None = None,
) -> int:
    """Reduce every thread idle for longer than the retention to its latest checkpoint.

    Returns how many threads were pruned. Only idle threads are touched because pruning is not safe
    while a run forks or replays from an old checkpoint; appending to the thread meanwhile is.
    """
    now = now or datetime.now(UTC)
    if sweep is None:
        sweep = RetentionSweep(started_at=now)
    cutoff = first_checkpoint_id_at(now - retention)
    # Its own connection: the service pool is small and must stay free for requests.
    async with await open_connection() as connection:
        # Two instances pruning the same thread would deadlock or fail to serialize. The lock ends
        # with the connection.
        cursor = await connection.execute(
            "SELECT pg_try_advisory_lock(hashtext('mandeta-devflow-checkpoint-retention')) AS acquired"
        )
        lock = await cursor.fetchone()
        if not lock or not lock["acquired"]:
            logger.info("Checkpoint retention skipped: another instance is running it")
            sweep.status = "skipped_locked"
            return 0

        cursor = await connection.execute(IDLE_THREADS_SQL, (cutoff,))
        thread_ids = [row["thread_id"] for row in await cursor.fetchall()]
        saver = AsyncPostgresSaver(connection)
        for thread_id in thread_ids:
            try:
                sweep.threads_pruned += await prune_if_idle(connection, saver, thread_id, cutoff)
            except (PostgresError, NotImplementedError) as exc:
                sweep.thread_failures += 1
                if connection.closed:
                    raise
                # One transaction per thread, so this one is unchanged and the next sweep retries it.
                log_failure("Could not prune a checkpoint thread", exc)
        if sweep.thread_failures:
            sweep.status = "partial_failure" if sweep.threads_pruned else "failed"
        logger.info("Checkpoint retention pruned %d of %d idle threads", sweep.threads_pruned, len(thread_ids))
        return sweep.threads_pruned


async def run_retention(open_connection: OpenConnection, retention: timedelta, state: RetentionState) -> None:
    """Prune at startup and then periodically, until cancelled. A failed sweep never stops the service."""
    while True:
        sweep = RetentionSweep(started_at=datetime.now(UTC))
        try:
            async with timeout(SWEEP_TIMEOUT_SECONDS):
                await prune_idle_threads(open_connection, retention, sweep.started_at, sweep=sweep)
        except Exception as exc:
            sweep.status = "failed"
            sweep.error_code = "sweep_timeout" if isinstance(exc, TimeoutError) else "sweep_failed"
            log_failure("Checkpoint retention sweep failed", exc)
        sweep.finished_at = datetime.now(UTC)
        state.last_sweep = sweep
        await sleep(SWEEP_INTERVAL_SECONDS)


def log_failure(message: str, exc: Exception) -> None:
    # Driver messages can carry connection details, so only the type and code are logged.
    logger.error("%s: %s (sqlstate=%s)", message, type(exc).__name__, getattr(exc, "sqlstate", None))
