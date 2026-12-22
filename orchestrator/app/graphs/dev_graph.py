"""The V3 run flow (docs/adr/ADR-006-first-v3-run.md): ask the Worker where the run is, ask for the next step, repeat.

The state has only IDs and counters, never the prompt or the generated text. The Worker's database is
the source of truth: every delivery starts by asking, so losing a checkpoint here loses nothing.
"""

from asyncio import sleep
from typing import Literal, Protocol, TypedDict

from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph import END, START, StateGraph
from langgraph.graph.state import CompiledStateGraph

from ..contract import FINAL_STATES, Checkpoint, RunState
from ..worker_client import ErrorCode, RunNotActive, WorkerError

WAIT_SECONDS = 15
# Three minutes in total: longer than the 120 s a step can hold the run in the Worker.
MAX_WAITS = 12
# Far above the longest path, which is about three nodes per wait.
RECURSION_LIMIT = 100

Outcome = Literal["finished", "not_active", "no_progress"] | ErrorCode


class RunFlowState(TypedDict):
    project_id: str
    run_id: str
    checkpoint: Checkpoint | None
    resumed: Checkpoint | None
    run_state: RunState | None
    waits: int
    outcome: Outcome | None


class Worker(Protocol):
    async def checkpoint(self, project_id: str, run_id: str) -> Checkpoint: ...

    async def resume(self, project_id: str, run_id: str, checkpoint_id: Checkpoint) -> RunState: ...


def new_delivery(project_id: str, run_id: str) -> RunFlowState:
    """The input of one delivery. It resets what a previous one left in the thread."""
    return {
        "project_id": project_id, "run_id": run_id, "checkpoint": None, "resumed": None,
        "run_state": None, "waits": 0, "outcome": None,
    }


def after_ask(state: RunFlowState) -> str:
    if state["outcome"] is not None:
        return END
    # Still where it was before the last resume: another caller has the step, or it cannot run now.
    return "wait" if state["checkpoint"] == state["resumed"] else "advance"


def unless_over(following: str):
    return lambda state: END if state["outcome"] is not None else following


def build_dev_graph(checkpointer: BaseCheckpointSaver, worker: Worker) -> CompiledStateGraph:
    """Compile the run flow with a durable checkpoint store."""

    async def ask(state: RunFlowState) -> dict:
        try:
            return {"checkpoint": await worker.checkpoint(state["project_id"], state["run_id"])}
        except RunNotActive:
            return {"outcome": "not_active"}
        except WorkerError as exc:
            return {"outcome": exc.code}

    async def advance(state: RunFlowState) -> dict:
        current = state["checkpoint"]
        try:
            run_state = await worker.resume(state["project_id"], state["run_id"], current)
        except RunNotActive:
            return {"outcome": "not_active"}
        except WorkerError as exc:
            return {"outcome": exc.code}
        return {"run_state": run_state, "resumed": current, "outcome": "finished" if run_state in FINAL_STATES else None}

    async def wait(state: RunFlowState) -> dict:
        if state["waits"] >= MAX_WAITS:
            return {"outcome": "no_progress"}
        await sleep(WAIT_SECONDS)
        return {"waits": state["waits"] + 1, "resumed": None}

    graph = StateGraph(RunFlowState)
    graph.add_node("ask", ask)
    graph.add_node("advance", advance)
    graph.add_node("wait", wait)
    graph.add_edge(START, "ask")
    graph.add_conditional_edges("ask", after_ask, ["advance", "wait", END])
    graph.add_conditional_edges("advance", unless_over("ask"), ["ask", END])
    graph.add_conditional_edges("wait", unless_over("advance"), ["advance", END])
    return graph.compile(checkpointer=checkpointer)
