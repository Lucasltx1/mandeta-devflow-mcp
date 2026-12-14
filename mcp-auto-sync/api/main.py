"""FastAPI application for MCP Auto Sync."""

import logging

from fastapi import FastAPI, HTTPException, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from api.db import get_engine
from api.routes import templates

# Numeric codes: the named constants differ across the supported Starlette range.
HTTP_413_TOO_LARGE = 413
HTTP_422_INVALID = 422
# A JSON client may escape every supplementary character as a 12-byte
# surrogate pair (😀), so the limit covers that worst case.
JSON_BYTES_PER_CHAR = 12
BODY_OVERHEAD_BYTES = 4_096
MAX_BODY_BYTES = templates.MAX_CONTENT_LENGTH * JSON_BYTES_PER_CHAR + BODY_OVERHEAD_BYTES
_TOO_LARGE = "Request body too large."

logger = logging.getLogger(__name__)


class BodySizeLimitMiddleware:
    """Reject request bodies above a byte limit before they are fully read.

    It runs ahead of routing and authentication, so an unauthenticated caller
    cannot make the API buffer an arbitrarily large body.
    """

    def __init__(self, app: ASGIApp, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        declared = dict(scope["headers"]).get(b"content-length")
        if declared is not None and (not declared.isdigit() or int(declared) > self.max_bytes):
            await _too_large()(scope, receive, send)
            return

        received = 0

        async def limited_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_bytes:
                    raise HTTPException(HTTP_413_TOO_LARGE, detail=_TOO_LARGE)
            return message

        await self.app(scope, limited_receive, send)


def _too_large() -> JSONResponse:
    logger.warning("request_body_too_large")
    return JSONResponse({"detail": _TOO_LARGE}, status_code=HTTP_413_TOO_LARGE)


async def validation_error_without_input(_: Request, error: RequestValidationError) -> JSONResponse:
    """Return field and reason of each validation error, never the rejected value."""
    detail = [{"loc": item["loc"], "msg": item["msg"], "type": item["type"]} for item in error.errors()]
    return JSONResponse({"detail": detail}, status_code=HTTP_422_INVALID)


app = FastAPI(title="MCP Auto Sync API", version="0.1.0")
app.add_middleware(BodySizeLimitMiddleware, max_bytes=MAX_BODY_BYTES)
app.add_exception_handler(RequestValidationError, validation_error_without_input)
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
