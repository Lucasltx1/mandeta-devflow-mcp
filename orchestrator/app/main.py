from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI

from .graphs.dev_graph import build_dev_graph


@asynccontextmanager
async def lifespan(service: FastAPI) -> AsyncIterator[None]:
    service.state.dev_graph = build_dev_graph()
    yield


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
