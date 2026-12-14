"""FastAPI application for MCP Auto Sync."""

import logging

from fastapi import FastAPI, Response, status
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from api.db import get_engine
from api.routes import templates

logger = logging.getLogger(__name__)

app = FastAPI(title="MCP Auto Sync API", version="0.1.0")
app.include_router(templates.router)


@app.get("/health")
def health(response: Response) -> dict[str, str]:
    """Report API status and database reachability without exposing error details."""
    try:
        with get_engine().connect() as connection:
            connection.execute(text("SELECT 1"))
    except (RuntimeError, SQLAlchemyError) as error:
        logger.error("health_database_unavailable", extra={"error_type": type(error).__name__})
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        return {"status": "degraded", "database": "unavailable"}
    return {"status": "ok", "database": "ok"}
