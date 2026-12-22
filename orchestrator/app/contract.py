"""The part of the V3 contract (src/contracts/v3.ts) that this service speaks."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, StringConstraints

CONTRACT_VERSION = 3
# Bodies are IDs only. The same limit applies in both directions.
MAX_BODY_BYTES = 64 * 1024
IDENTIFIER = r"^[a-zA-Z0-9][a-zA-Z0-9._:-]*$"

Identifier = Annotated[str, StringConstraints(max_length=128, pattern=IDENTIFIER)]
# Shorter, so that the request IDs derived from it still fit in an identifier.
RunId = Annotated[str, StringConstraints(max_length=64, pattern=IDENTIFIER)]
# The last finished step of a run (docs/adr/ADR-006-first-v3-run.md).
Checkpoint = Literal["admitted", "generated", "closing"]
RunState = Literal["queued", "running", "checkpointed", "succeeded", "failed", "cancelled"]
FINAL_STATES = frozenset({"succeeded", "failed", "cancelled"})


class RunScope(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    version: Literal[3]
    projectId: Identifier
    runId: RunId


class StartRequest(RunScope):
    requestId: Identifier
    taskId: Identifier
    agentId: Identifier
    runtimeId: Identifier
    workerId: Identifier


class RunStatus(RunScope):
    state: RunState


class CheckpointResponse(RunScope):
    checkpointId: Checkpoint
