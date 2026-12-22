"""Bearer authentication for every orchestrator route except the health check."""

import re
from hmac import compare_digest
from os import getenv

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

AUTH_TOKEN_ENV = "ORCHESTRATOR_AUTH_TOKEN"
MIN_AUTH_TOKEN_LENGTH = 32
# Only the HTTP GET health check is public.
PUBLIC_ROUTES = frozenset({("GET", "/health")})
WEBSOCKET_POLICY_VIOLATION = 1008
_BEARER_SCHEME = b"bearer"
# RFC 6750 section 2.1 b64token: the characters a Bearer credential may carry.
_B64TOKEN = re.compile(r"[A-Za-z0-9\-._~+/]+=*")


def load_auth_token() -> bytes:
    """Read the control-plane token, refusing to start without a strong one."""
    token = getenv(AUTH_TOKEN_ENV, "").strip()
    if not token:
        raise RuntimeError(f"{AUTH_TOKEN_ENV} is required to authenticate the control plane")
    return parse_token(AUTH_TOKEN_ENV, token)


def parse_token(name: str, token: str) -> bytes:
    """Refuse a weak or malformed token, without echoing it."""
    if len(token) < MIN_AUTH_TOKEN_LENGTH:
        raise RuntimeError(f"{name} must have at least {MIN_AUTH_TOKEN_LENGTH} characters")
    if not _B64TOKEN.fullmatch(token):
        raise RuntimeError(f"{name} must use only RFC 6750 token characters: A-Z a-z 0-9 - . _ ~ + / and trailing =")
    return token.encode("ascii")


def is_authorized(headers: list[tuple[bytes, bytes]], expected: bytes) -> bool:
    """Accept exactly one `Authorization: Bearer <token>` header matching the expected token."""
    values = [value for name, value in headers if name.lower() == b"authorization"]
    if len(values) != 1:
        return False
    scheme, separator, provided = values[0].partition(b" ")
    if not separator or scheme.lower() != _BEARER_SCHEME or not provided:
        return False
    return compare_digest(provided, expected)


def _is_public(scope: Scope) -> bool:
    return scope["type"] == "http" and (scope["method"], scope["path"]) in PUBLIC_ROUTES


class BearerAuthMiddleware:
    """Gate HTTP and WebSocket traffic; the token is loaded into app.state at startup."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket") or _is_public(scope):
            await self.app(scope, receive, send)
            return

        expected: bytes | None = getattr(scope["app"].state, "auth_token", None)
        if expected and is_authorized(scope["headers"], expected):
            await self.app(scope, receive, send)
            return

        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": WEBSOCKET_POLICY_VIOLATION})
            return
        if not expected:
            # Fail closed if the service is reached before startup loaded the token.
            response = JSONResponse({"error": "unavailable"}, status_code=503)
        else:
            response = JSONResponse(
                {"error": "unauthorized"}, status_code=401, headers={"WWW-Authenticate": "Bearer"}
            )
        await response(scope, receive, send)
