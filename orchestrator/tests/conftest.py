import subprocess
from collections.abc import Iterator
from secrets import token_urlsafe
from time import monotonic, sleep

import pytest
from psycopg import OperationalError, connect

POSTGRES_IMAGE = "postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325"


def docker(*args: str) -> str:
    result = subprocess.run(
        ["docker", *args], check=True, capture_output=True, text=True, timeout=120
    )
    return result.stdout.strip()


@pytest.fixture(autouse=True)
def auth_token(monkeypatch: pytest.MonkeyPatch) -> str:
    """Give every test a valid control-plane token; auth tests override or remove it."""
    token = token_urlsafe(32)
    monkeypatch.setenv("ORCHESTRATOR_AUTH_TOKEN", token)
    return token


@pytest.fixture(scope="session")
def postgres_dsn() -> Iterator[str]:
    container = docker(
        "run", "--detach", "--rm", "--publish", "127.0.0.1::5432",
        "--env", "POSTGRES_HOST_AUTH_METHOD=trust", POSTGRES_IMAGE,
    )
    try:
        port = docker("port", container, "5432/tcp").rsplit(":", 1)[-1]
        dsn = f"host=127.0.0.1 port={port} dbname=postgres user=postgres sslmode=disable connect_timeout=2"
        deadline = monotonic() + 30
        while True:
            try:
                with connect(dsn):
                    break
            except OperationalError:
                if monotonic() >= deadline:
                    raise
                sleep(0.25)
        yield dsn
    finally:
        docker("rm", "--force", container)
