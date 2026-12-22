import asyncio
import json
from collections.abc import Iterable, Iterator

import pytest
from fastapi import FastAPI

from app import auth
from app.auth import MIN_AUTH_TOKEN_LENGTH, BearerAuthMiddleware, load_auth_token
from app.main import app, selector_loop_factory

Header = tuple[bytes, bytes]


async def request(
    asgi, path: str, headers: Iterable[Header] = (), method: str = "GET", content: bytes = b""
) -> tuple[int, dict[bytes, bytes], bytes]:
    """Drive an ASGI app with one HTTP request, without a client library."""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": list(headers),
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 80),
    }
    messages: list[dict] = []

    async def receive() -> dict:
        return {"type": "http.request", "body": content, "more_body": False}

    async def send(message: dict) -> None:
        messages.append(message)

    await asgi(scope, receive, send)
    start = next(message for message in messages if message["type"] == "http.response.start")
    body = b"".join(message.get("body", b"") for message in messages if message["type"] == "http.response.body")
    return start["status"], dict(start["headers"]), body


def bearer(token: str | bytes, scheme: bytes = b"Bearer") -> Header:
    value = token if isinstance(token, bytes) else token.encode()
    return (b"authorization", scheme + b" " + value)


def probe_app(token: str | None) -> FastAPI:
    service = FastAPI()
    service.add_middleware(BearerAuthMiddleware)
    if token is not None:
        service.state.auth_token = token.encode()

    @service.get("/probe")
    async def probe() -> dict[str, str]:
        return {"status": "reached"}

    @service.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    return service


def run(coroutine):
    return asyncio.run(coroutine)


def test_correct_token_reaches_protected_route(auth_token: str) -> None:
    status, _, body = run(request(probe_app(auth_token), "/probe", [bearer(auth_token)]))
    assert status == 200
    assert json.loads(body) == {"status": "reached"}


def test_scheme_is_case_insensitive(auth_token: str) -> None:
    status, _, _ = run(request(probe_app(auth_token), "/probe", [bearer(auth_token, b"bearer")]))
    assert status == 200


def test_missing_credential_is_rejected(auth_token: str) -> None:
    status, headers, body = run(request(probe_app(auth_token), "/probe"))
    assert status == 401
    assert headers[b"www-authenticate"] == b"Bearer"
    assert json.loads(body) == {"error": "unauthorized"}


@pytest.mark.parametrize(
    "header",
    [
        pytest.param(lambda t: bearer("x" * len(t)), id="wrong-token-same-length"),
        pytest.param(lambda t: bearer(t[:-1]), id="token-prefix"),
        pytest.param(lambda t: bearer(t + "x"), id="token-with-suffix"),
        pytest.param(lambda t: bearer(t, b"Basic"), id="wrong-scheme"),
        pytest.param(lambda t: (b"authorization", t.encode()), id="no-scheme"),
        pytest.param(lambda t: (b"authorization", b"Bearer "), id="empty-token"),
        pytest.param(lambda t: (b"authorization", b"Bearer  " + t.encode()), id="double-space"),
        pytest.param(lambda t: (b"authorization", b"Bearer " + t.encode() + b" extra"), id="extra-part"),
        pytest.param(lambda t: bearer(b"\xff\xfe" + t.encode()), id="non-ascii-bytes"),
        pytest.param(lambda t: (b"x-api-key", t.encode()), id="other-header"),
    ],
)
def test_invalid_credentials_are_rejected(auth_token: str, header) -> None:
    sent = header(auth_token)
    status, _, body = run(request(probe_app(auth_token), "/probe", [sent]))
    assert status == 401
    assert json.loads(body) == {"error": "unauthorized"}


def test_repeated_authorization_headers_are_rejected(auth_token: str) -> None:
    headers = [bearer(auth_token), bearer(auth_token)]
    status, _, _ = run(request(probe_app(auth_token), "/probe", headers))
    assert status == 401


def test_token_is_compared_in_constant_time(monkeypatch: pytest.MonkeyPatch, auth_token: str) -> None:
    calls: list[tuple[bytes, bytes]] = []
    real = auth.compare_digest

    def spy(left: bytes, right: bytes) -> bool:
        calls.append((left, right))
        return real(left, right)

    monkeypatch.setattr(auth, "compare_digest", spy)
    status, _, _ = run(request(probe_app(auth_token), "/probe", [bearer("y" * len(auth_token))]))
    assert status == 401
    assert calls == [(b"y" * len(auth_token), auth_token.encode())]


def test_health_is_public_and_minimal() -> None:
    status, _, body = run(request(probe_app("z" * MIN_AUTH_TOKEN_LENGTH), "/health"))
    assert status == 200
    assert json.loads(body) == {"status": "ok"}


def test_only_the_exact_health_path_is_public(auth_token: str) -> None:
    status, _, _ = run(request(probe_app(auth_token), "/health/"))
    assert status == 401


@pytest.mark.parametrize("method", ["HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"])
def test_other_methods_on_health_need_a_token(auth_token: str, method: str) -> None:
    status, _, _ = run(request(probe_app(auth_token), "/health", method=method))
    assert status == 401


def test_service_without_loaded_token_fails_closed() -> None:
    service = probe_app(None)
    status, _, _ = run(request(service, "/probe", [bearer("anything")]))
    assert status == 503
    status, _, _ = run(request(service, "/health"))
    assert status == 200


@pytest.mark.parametrize("path", ["/probe", "/health"])
def test_unauthenticated_websocket_is_closed(auth_token: str, path: str) -> None:
    service = probe_app(auth_token)
    sent: list[dict] = []

    async def receive() -> dict:
        return {"type": "websocket.connect"}

    async def send(message: dict) -> None:
        sent.append(message)

    scope = {"type": "websocket", "path": path, "headers": [], "app": service}
    run(BearerAuthMiddleware(service)(scope, receive, send))
    assert sent == [{"type": "websocket.close", "code": 1008}]


@pytest.mark.parametrize("value", [None, "", "   "])
def test_startup_requires_auth_token(monkeypatch: pytest.MonkeyPatch, value: str | None) -> None:
    if value is None:
        monkeypatch.delenv("ORCHESTRATOR_AUTH_TOKEN", raising=False)
    else:
        monkeypatch.setenv("ORCHESTRATOR_AUTH_TOKEN", value)
    # The database is unset too: the auth check must run, and fail, first.
    monkeypatch.delenv("ORCHESTRATOR_DATABASE_URL", raising=False)

    async def start() -> None:
        async with app.router.lifespan_context(app):
            pass

    with pytest.raises(RuntimeError, match="ORCHESTRATOR_AUTH_TOKEN is required"):
        run(start())


@pytest.mark.parametrize(
    "token",
    [
        pytest.param("a" * (MIN_AUTH_TOKEN_LENGTH - 1), id="too-short"),
        pytest.param("a" * 20 + " " + "a" * 20, id="inner-space"),
        pytest.param("a" * 40 + "\u00e9", id="non-ascii"),
        pytest.param("a" * 40 + "\x07", id="control-char"),
        pytest.param("a" * 40 + ",", id="comma"),
        pytest.param("a" * 20 + "=" + "a" * 20, id="inner-equals"),
        pytest.param("a" * 40 + '"', id="quote"),
    ],
)
def test_weak_or_malformed_token_is_refused_without_echo(monkeypatch: pytest.MonkeyPatch, token: str) -> None:
    monkeypatch.setenv("ORCHESTRATOR_AUTH_TOKEN", token)
    with pytest.raises(RuntimeError, match="ORCHESTRATOR_AUTH_TOKEN must") as caught:
        load_auth_token()
    assert token.strip() not in str(caught.value)


def test_minimum_length_token_is_accepted(monkeypatch: pytest.MonkeyPatch) -> None:
    token = "b" * MIN_AUTH_TOKEN_LENGTH
    monkeypatch.setenv("ORCHESTRATOR_AUTH_TOKEN", f"  {token}\n")
    assert load_auth_token() == token.encode()


def test_every_b64token_character_is_accepted(monkeypatch: pytest.MonkeyPatch) -> None:
    token = "AZaz09-._~+/" * 3 + "=="
    monkeypatch.setenv("ORCHESTRATOR_AUTH_TOKEN", token)
    assert load_auth_token() == token.encode()


@pytest.fixture
def protected_route() -> Iterator[str]:
    """Mount a route on the real app for the duration of one test."""
    path = "/__test_protected"

    async def protected() -> dict[str, str]:
        return {"status": "reached"}

    app.add_api_route(path, protected, methods=["GET"])
    route = app.router.routes[-1]
    try:
        yield path
    finally:
        app.router.routes.remove(route)


def test_running_service_gates_every_route_but_health(
    monkeypatch: pytest.MonkeyPatch, postgres_dsn: str, auth_token: str, protected_route: str
) -> None:
    monkeypatch.setenv("ORCHESTRATOR_DATABASE_URL", postgres_dsn)

    async def exercise() -> dict[str, int]:
        async with app.router.lifespan_context(app):
            return {
                "health": (await request(app, "/health"))[0],
                "anonymous": (await request(app, protected_route))[0],
                "wrong": (await request(app, protected_route, [bearer("w" * len(auth_token))]))[0],
                "authorized": (await request(app, protected_route, [bearer(auth_token)]))[0],
                "unknown-anonymous": (await request(app, "/not-a-route"))[0],
                # A valid token passes the gate and reaches routing, which has no such route.
                "unknown-authorized": (await request(app, "/not-a-route", [bearer(auth_token)]))[0],
            }

    statuses = asyncio.run(exercise(), loop_factory=selector_loop_factory())
    assert statuses == {
        "health": 200,
        "anonymous": 401,
        "wrong": 401,
        "authorized": 200,
        "unknown-anonymous": 401,
        "unknown-authorized": 404,
    }
    assert not hasattr(app.state, "auth_token")
