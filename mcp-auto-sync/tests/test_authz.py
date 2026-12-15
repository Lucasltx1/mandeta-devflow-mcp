"""Profile ownership (H3): only the token that owns a profile may publish to it.

All tests need a disposable PostgreSQL database (MCP_AUTO_SYNC_TEST_DATABASE_URL,
name ending in _test); see tests/test_api.py for the safety checks.
"""

from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient
from sqlalchemy import text

from api.auth import hash_token
from api.main import app
from tests.test_api import SCHEMA_SQL, TEMPLATES_URL, _bearer, _issue_token, database, postgres  # noqa: F401

FORBIDDEN = {"detail": "This token cannot publish templates to this profile."}


def _token_id(engine, token: str):
    with engine.connect() as connection:
        return connection.scalar(
            text("SELECT id FROM mcp_auto_sync.api_tokens WHERE token_hash = :h"), {"h": hash_token(token)}
        )


def _owner(engine, profile: str):
    with engine.connect() as connection:
        return connection.scalar(
            text("SELECT owner_token_id FROM mcp_auto_sync.profiles WHERE name = :n"), {"n": profile}
        )


def _template_count(engine) -> int:
    with engine.connect() as connection:
        return connection.scalar(text("SELECT count(*) FROM mcp_auto_sync.agent_templates"))


def _apply_schema(engine) -> None:
    ddl = SCHEMA_SQL.read_text(encoding="utf-8").replace("BEGIN;", "").replace("COMMIT;", "")
    with engine.begin() as connection:
        connection.exec_driver_sql(ddl)


@postgres
def test_first_publisher_becomes_the_owner(database):
    owner = _issue_token(database)

    response = TestClient(app).put(f"{TEMPLATES_URL}/claude", json={"content_md": "v1"}, headers=_bearer(owner))

    assert response.status_code == 200
    assert _owner(database, "default") == _token_id(database, owner)


@postgres
def test_other_token_cannot_publish_and_nothing_is_written(database):
    client = TestClient(app)
    owner, intruder = _issue_token(database), _issue_token(database)
    client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "do dono"}, headers=_bearer(owner))

    responses = [
        client.put(f"{TEMPLATES_URL}/{family}", json={"content_md": "injetado"}, headers=_bearer(intruder))
        for family in ("claude", "codex", "antigravity")
    ]

    assert [r.status_code for r in responses] == [403, 403, 403]
    assert all(r.json() == FORBIDDEN for r in responses)
    assert _template_count(database) == 1
    listed = client.get(TEMPLATES_URL, headers=_bearer(owner)).json()
    assert listed["templates"]["claude"]["content_md"] == "do dono"
    assert _owner(database, "default") == _token_id(database, owner)


@postgres
def test_owner_keeps_publishing_new_versions(database):
    client = TestClient(app)
    owner = _issue_token(database)
    client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "v1"}, headers=_bearer(owner))

    response = client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "v2"}, headers=_bearer(owner))

    assert response.status_code == 200 and response.json()["version"] == 2


@postgres
def test_any_valid_token_can_still_read(database):
    client = TestClient(app)
    owner, reader = _issue_token(database), _issue_token(database)
    client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "v1"}, headers=_bearer(owner))

    response = client.get(TEMPLATES_URL, headers=_bearer(reader))

    assert response.status_code == 200
    assert response.json()["templates"]["claude"]["content_md"] == "v1"


@postgres
def test_other_token_can_create_and_own_its_own_profile(database):
    client = TestClient(app)
    first, second = _issue_token(database), _issue_token(database)
    client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "a"}, headers=_bearer(first))

    response = client.put("/v1/profiles/team-b/templates/claude", json={"content_md": "b"}, headers=_bearer(second))

    assert response.status_code == 200
    assert _owner(database, "team-b") == _token_id(database, second)
    assert _owner(database, "default") == _token_id(database, first)


@postgres
def test_revoked_owner_is_rejected_before_authorization(database):
    client = TestClient(app)
    owner = _issue_token(database)
    client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "v1"}, headers=_bearer(owner))
    with database.begin() as connection:
        connection.execute(
            text("UPDATE mcp_auto_sync.api_tokens SET revoked_at = now() WHERE token_hash = :h"),
            {"h": hash_token(owner)},
        )

    response = client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "v2"}, headers=_bearer(owner))

    assert response.status_code == 401
    assert _template_count(database) == 1


@postgres
def test_profile_without_owner_refuses_every_writer(database):
    with database.begin() as connection:
        connection.execute(text("INSERT INTO mcp_auto_sync.profiles (name) VALUES ('legacy')"))
    token = _issue_token(database)

    response = TestClient(app).put("/v1/profiles/legacy/templates/claude", json={"content_md": "x"}, headers=_bearer(token))

    assert response.status_code == 403
    assert _owner(database, "legacy") is None
    assert _template_count(database) == 0


@postgres
def test_concurrent_creation_by_two_tokens_has_a_single_owner(database):
    tokens = [_issue_token(database), _issue_token(database)]
    url = "/v1/profiles/race/templates/claude"

    def publish(index: int) -> tuple[int, int]:
        with TestClient(app) as client:
            response = client.put(url, json={"content_md": f"r{index}"}, headers=_bearer(tokens[index % 2]))
            return index % 2, response.status_code

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(publish, range(16)))

    owner_index = [_token_id(database, t) for t in tokens].index(_owner(database, "race"))
    assert all(code == (200 if who == owner_index else 403) for who, code in results)
    with database.connect() as connection:
        versions = connection.scalars(
            text(
                "SELECT version FROM mcp_auto_sync.agent_templates t JOIN mcp_auto_sync.profiles p "
                "ON p.id = t.profile_id WHERE p.name = 'race' ORDER BY version"
            )
        ).all()
    assert versions == list(range(1, 9))


@postgres
def test_schema_is_idempotent_and_migrates_a_populated_database(database):
    client = TestClient(app)
    owner = _issue_token(database)
    client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "antes"}, headers=_bearer(owner))
    # Simulate a database created before H3: no owner column, data present.
    with database.begin() as connection:
        connection.execute(text("ALTER TABLE mcp_auto_sync.profiles DROP COLUMN owner_token_id"))

    _apply_schema(database)
    _apply_schema(database)

    assert _template_count(database) == 1
    assert _owner(database, "default") is None  # legacy rows stay unowned (fail closed)
    response = client.put(f"{TEMPLATES_URL}/claude", json={"content_md": "depois"}, headers=_bearer(owner))
    assert response.status_code == 403
    assert client.get(TEMPLATES_URL, headers=_bearer(owner)).json()["templates"]["claude"]["content_md"] == "antes"
