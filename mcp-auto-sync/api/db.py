"""Create database connections on demand and scope sessions to callers."""

from collections.abc import Iterator
from functools import lru_cache
from os import getenv

from sqlalchemy import create_engine
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.exc import ArgumentError
from sqlalchemy.orm import Session


@lru_cache(maxsize=1)
def get_engine() -> Engine:
    database_url = getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is required.")

    try:
        url = make_url(database_url)
    except (ArgumentError, ValueError):
        raise RuntimeError("DATABASE_URL must be a valid PostgreSQL URL.") from None

    if url.drivername not in {"postgres", "postgresql", "postgresql+psycopg"}:
        raise RuntimeError("DATABASE_URL must use PostgreSQL with psycopg.")

    return create_engine(url.set(drivername="postgresql+psycopg"), pool_pre_ping=True)


def get_session() -> Iterator[Session]:
    """Yield one session. Write operations manage their own transactions."""
    with Session(get_engine()) as session:
        yield session
