"""Runs the Worker handed over, each worked on in the background after the 202."""

import logging
from asyncio import Task, create_task, gather, timeout

from langgraph.graph.state import CompiledStateGraph

from .contract import RunState
from .graphs.dev_graph import RECURSION_LIMIT, new_delivery
from .retention import log_failure

logger = logging.getLogger(__name__)
# Below the 15 minutes without inbound traffic after which Render Free stops the service.
DELIVERY_TIMEOUT_SECONDS = 10 * 60
# As many as the runs the Worker starts in a day.
MAX_ACTIVE_DELIVERIES = 10


class TooManyDeliveries(Exception):
    pass


class RunDeliveries:
    def __init__(self, graph: CompiledStateGraph) -> None:
        self.graph = graph
        self._active: dict[tuple[str, str], Task[None]] = {}

    def accept(self, project_id: str, run_id: str) -> RunState:
        """Start working on a run, unless this instance already is. Another instance is kept apart by the Worker."""
        key = (project_id, run_id)
        if key in self._active:
            return "running"
        if len(self._active) >= MAX_ACTIVE_DELIVERIES:
            raise TooManyDeliveries
        task = create_task(self._deliver(project_id, run_id))
        self._active[key] = task
        task.add_done_callback(lambda _task: self._active.pop(key, None))
        return "queued"

    async def close(self) -> None:
        """Stop working. The runs stay in the Worker, which delivers them again."""
        tasks = list(self._active.values())
        for task in tasks:
            task.cancel()
        await gather(*tasks, return_exceptions=True)

    async def _deliver(self, project_id: str, run_id: str) -> None:
        config = {"configurable": {"thread_id": f"{project_id}:{run_id}"}, "recursion_limit": RECURSION_LIMIT}
        try:
            async with timeout(DELIVERY_TIMEOUT_SECONDS):
                result = await self.graph.ainvoke(new_delivery(project_id, run_id), config)
        except Exception as exc:  # The task has no caller to tell; the Worker delivers the run again.
            log_failure(f"Delivery of run {project_id}:{run_id} failed", exc)
            return
        level = logging.INFO if result["outcome"] in ("finished", "not_active") else logging.WARNING
        logger.log(level, "Delivery of run %s:%s ended: %s (state=%s)", project_id, run_id, result["outcome"], result["run_state"])
