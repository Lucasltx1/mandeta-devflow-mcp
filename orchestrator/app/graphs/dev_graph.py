from typing import Literal, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.graph.state import CompiledStateGraph


class DevState(TypedDict):
    task_id: str
    status: NotRequired[Literal["initialized"]]


def initialize(_state: DevState) -> dict[str, Literal["initialized"]]:
    return {"status": "initialized"}


def build_dev_graph() -> CompiledStateGraph:
    """Compile the initial development workflow."""
    graph = StateGraph(DevState)
    graph.add_node("initialize", initialize)
    graph.add_edge(START, "initialize")
    graph.add_edge("initialize", END)
    return graph.compile()
