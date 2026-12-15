"""Tests for the FastAPI app: authentication, validation, errors and templates.

Tests marked ``postgres`` need a PostgreSQL database in
MCP_AUTO_SYNC_TEST_DATABASE_URL; they apply api/schema.sql when the schema is
missing and truncate its tables. Use a disposable database: never production.
"""

import json
import logging
import os
import secrets
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from api.auth import hash_token, require_token
from api.db import get_engine
from api.main import MAX_BODY_BYTES, app

TEST_DATABASE_URL = os.environ.get("MCP_AUTO_SYNC_TEST_DATABASE_URL")
UNREACHABLE_DATABASE_URL = "postgresql://test@127.0.0.1:1/unreachable"
SCHEMA_SQL = Path(__file__).resolve().parents[1] / "api" / "schema.sql"
TEMPLATES_URL = "/v1/profiles/default/templates"

postgres = pytest.mark.skipif(
    not TEST_DATABASE_URL, reason="MCP_AUTO_SYNC_TEST_DATABASE_URL is not set"
)


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def offline_client(monkeypatch):
    """Client whose database can never be reached."""
    monkeypatch.setenv("DATABASE_URL", UNREACHABLE_DATABASE_URL)
    get_engine.cache_clear()
    yield TestClient(app)
    app.dependency_overrides.clear()
    get_engine.cache_clear()


@pytest.fixture
def authorized_offline_client(offline_client):
    """Offline client with authentication stubbed out, to test validation alone."""
    app.dependency_overrides[require_token] = lambda: uuid4()
    return offline_client


# --- token hashing ---------------------------------------------------------


def test_hash_token_is_a_sha256_hex_digest():
    digest = hash_token("token-de-teste")

    assert digest == hash_token("token-de-teste")
    assert len(digest) == 64 and int(digest, 16) >= 0
    assert "token-de-teste" not in digest
    assert digest != hash_token("token-de-teste2")


# --- authentication without a database --------------------------------------


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"Authorization": "Basic dXNlcjpwYXNz"},
        _bearer("short"),
        _bearer("x" * 513),
    ],
    ids=["missing", "basic-scheme", "too-short", "too-long"],
)
def test_requests_without_a_well_formed_bearer_are_rejected(offline_client, headers):
    response = offline_client.get(TEMPLATES_URL, headers=headers)

    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"
    assert response.json() == {"detail": "Invalid or missing bearer token."}


def test_put_without_credentials_is_rejected(offline_client):
    response = offline_client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "x"})

    assert response.status_code == 401


def test_token_lookup_failure_returns_503_and_keeps_token_out_of_logs(offline_client, caplog):
    token = "test-" + secrets.token_urlsafe(32)
    caplog.set_level(logging.DEBUG)

    response = offline_client.get(TEMPLATES_URL, headers=_bearer(token))

    assert response.status_code == 503
    assert response.json() == {"detail": "Authentication is temporarily unavailable."}
    logged = " ".join(repr(record.__dict__) for record in caplog.records)
    assert "auth_lookup_failed" in logged
    assert token not in logged and hash_token(token) not in logged


# --- health -----------------------------------------------------------------


def test_health_reports_unavailable_database_without_details(offline_client):
    response = offline_client.get("/health")

    assert response.status_code == 503
    assert response.json() == {"status": "degraded", "database": "unavailable"}


def test_health_fails_closed_without_database_url(monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    get_engine.cache_clear()
    try:
        response = TestClient(app).get("/health")
    finally:
        get_engine.cache_clear()

    assert response.status_code == 503


# --- input validation (authentication stubbed) -------------------------------


@pytest.mark.parametrize(
    ("method", "url", "body"),
    [
        ("put", "/v1/profiles/default/templates/gpt", {"content_md": "x"}),
        ("put", "/v1/profiles/Bad%20Name/templates/claude", {"content_md": "x"}),
        ("get", "/v1/profiles/" + "a" * 65 + "/templates", None),
        ("put", f"{TEMPLATES_URL}/claude", {"content_md": ""}),
        ("put", f"{TEMPLATES_URL}/claude", {"content_md": "a\x00b"}),
        ("put", f"{TEMPLATES_URL}/claude", {"content_md": "a" * 100_001}),
        ("put", f"{TEMPLATES_URL}/claude", {}),
    ],
    ids=["unknown-family", "bad-profile", "profile-65-chars", "empty", "nul", "too-long", "missing-field"],
)
def test_invalid_input_is_rejected_with_422(authorized_offline_client, method, url, body):
    response = authorized_offline_client.request(method.upper(), url, json=body)

    assert response.status_code == 422


def test_validation_errors_do_not_echo_rejected_values(authorized_offline_client):
    secret_markdown = "SENSITIVE-MARKDOWN-" + "z" * 100_000

    too_long = authorized_offline_client.put(f"{TEMPLATES_URL}/claude", json={"content_md": secret_markdown})
    extra = authorized_offline_client.put(
        f"{TEMPLATES_URL}/claude", json={"content_md": "x", "leak": "EXTRA-VALUE"}
    )

    for response in (too_long, extra):
        assert response.status_code == 422
        assert "SENSITIVE-MARKDOWN" not in response.text and "EXTRA-VALUE" not in response.text
        assert all(set(item) == {"loc", "msg", "type"} for item in response.json()["detail"])


def test_database_failure_on_publish_returns_generic_500(authorized_offline_client, caplog):
    caplog.set_level(logging.DEBUG)

    response = authorized_offline_client.put(
        f"{TEMPLATES_URL}/claude", json={"content_md": "CONTEUDO-PRIVADO"}
    )

    assert response.status_code == 500
    assert response.json() == {"detail": "Template could not be stored."}
    assert "CONTEUDO-PRIVADO" not in " ".join(repr(record.__dict__) for record in caplog.records)


# --- body size limit (enforced before authentication) -------------------------


def test_oversized_body_is_rejected_before_authentication(offline_client):
    body = b'{"content_md":"' + b"a" * MAX_BODY_BYTES + b'"}'

    response = offline_client.put(
        f"{TEMPLATES_URL}/claude", content=body, headers={"Content-Type": "application/json"}
    )

    assert response.status_code == 413


def test_oversized_streamed_body_is_rejected_before_authentication(offline_client):
    chunk = b"a" * 100_000
    chunks = MAX_BODY_BYTES // len(chunk) + 1

    def stream():
        yield b'{"content_md":"'
        for _ in range(chunks):
            yield chunk
        yield b'"}'

    response = offline_client.put(
        f"{TEMPLATES_URL}/claude", content=stream(), headers={"Content-Type": "application/json"}
    )

    assert response.status_code == 413


def test_non_numeric_content_length_is_rejected(offline_client):
    response = offline_client.put(
        f"{TEMPLATES_URL}/claude",
        content=b"{}",
        headers={"Content-Type": "application/json", "Content-Length": "abc"},
    )

    assert response.status_code == 413


def test_escaped_supplementary_characters_fit_the_body_limit():
    body = json.dumps({"content_md": "\U0001F600" * 100_000}).encode()

    assert len(body) <= MAX_BODY_BYTES


# --- PostgreSQL integration ------------------------------------------------------


@pytest.fixture
def database(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE_URL)
    get_engine.cache_clear()
    engine = get_engine()
    with engine.begin() as connection:
        if connection.scalar(text("SELECT to_regclass('mcp_auto_sync.profiles')")) is None:
            connection.exec_driver_sql(SCHEMA_SQL.read_text(encoding="utf-8").replace("BEGIN;", "").replace("COMMIT;", ""))
        connection.execute(
            text("TRUNCATE mcp_auto_sync.agent_templates, mcp_auto_sync.profiles, mcp_auto_sync.api_tokens")
        )
    yield engine
    get_engine.cache_clear()


def _issue_token(engine, *, revoked: bool = False) -> str:
    token = "test-" + secrets.token_urlsafe(32)
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO mcp_auto_sync.api_tokens (label, token_hash, revoked_at) "
                "VALUES ('pytest', :token_hash, CASE WHEN :revoked THEN now() END)"
            ),
            {"token_hash": hash_token(token), "revoked": revoked},
        )
    return token


@postgres
def test_health_ok_with_database(database):
    response = TestClient(app).get("/health")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "database": "ok"}


@postgres
@pytest.mark.parametrize("kind", ["unknown", "revoked"])
def test_unknown_and_revoked_tokens_are_rejected(database, kind):
    token = _issue_token(database, revoked=True) if kind == "revoked" else "test-" + secrets.token_urlsafe(32)

    response = TestClient(app).get(TEMPLATES_URL, headers=_bearer(token))

    assert response.status_code == 401


@postgres
def test_unknown_profile_returns_404(database):
    response = TestClient(app).get(TEMPLATES_URL, headers=_bearer(_issue_token(database)))

    assert response.status_code == 404


@postgres
def test_publish_creates_profile_and_get_returns_only_active_versions(database):
    client = TestClient(app)
    headers = _bearer(_issue_token(database))

    first = client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "v1"}, headers=headers)
    second = client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "v2"}, headers=headers)
    client.put(f"{TEMPLATES_URL}/codex", json={"content_md": "c1"}, headers=headers)
    listed = client.get(TEMPLATES_URL, headers=headers)

    assert first.status_code == 200 and first.json()["version"] == 1
    assert second.status_code == 200 and second.json()["version"] == 2 and second.json()["updated_at"]
    body = listed.json()
    assert listed.status_code == 200 and body["profile"] == "default"
    assert set(body["templates"]) == {"claude", "codex"}
    assert body["templates"]["claude"]["content_md"] == "v2"
    assert body["templates"]["claude"]["version"] == 2
    with database.connect() as connection:
        active = connection.scalar(
            text("SELECT count(*) FROM mcp_auto_sync.agent_templates WHERE agent_family = 'claude' AND is_active")
        )
    assert active == 1


@postgres
def test_content_at_the_limit_is_accepted(database):
    response = TestClient(app).put(
        f"{TEMPLATES_URL}/antigravity",
        json={"content_md": "\U0001F600" * 100_000},
        headers=_bearer(_issue_token(database)),
    )

    assert response.status_code == 200


@postgres
def test_concurrent_publishes_get_contiguous_versions_and_one_active(database):
    headers = _bearer(_issue_token(database))
    url = "/v1/profiles/race/templates/claude"

    def publish(index: int) -> int:
        with TestClient(app) as client:
            return client.put(url, json={"content_md": f"r{index}"}, headers=headers).status_code

    with ThreadPoolExecutor(max_workers=8) as pool:
        codes = list(pool.map(publish, range(16)))

    assert codes == [200] * 16
    with database.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT version, is_active FROM mcp_auto_sync.agent_templates t "
                "JOIN mcp_auto_sync.profiles p ON p.id = t.profile_id WHERE p.name = 'race' ORDER BY version"
            )
        ).all()
    assert [version for version, _ in rows] == list(range(1, 17))
    assert [version for version, active in rows if active] == [16]
