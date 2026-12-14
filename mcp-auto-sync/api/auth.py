"""Authenticate API callers with personal Bearer tokens stored only as SHA-256 hashes."""

import logging
from hashlib import sha256
from typing import Annotated
from uuid import UUID

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from api.db import get_session
from api.models import ApiToken

MIN_TOKEN_LENGTH = 32
MAX_TOKEN_LENGTH = 512

logger = logging.getLogger(__name__)
_bearer = HTTPBearer(auto_error=False)


def hash_token(token: str) -> str:
    """Return the value stored in api_tokens.token_hash for a raw token."""
    return sha256(token.encode("utf-8")).hexdigest()


def _is_well_formed(token: str) -> bool:
    return (
        MIN_TOKEN_LENGTH <= len(token) <= MAX_TOKEN_LENGTH
        and token.isascii()
        and token.isprintable()
        and " " not in token
    )


def _reject(reason: str) -> HTTPException:
    logger.warning("auth_rejected", extra={"reason": reason})
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid or missing bearer token.",
        headers={"WWW-Authenticate": "Bearer"},
    )


def require_token(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
    session: Annotated[Session, Depends(get_session)],
) -> UUID:
    """Return the id of the active token that authenticated the request.

    The lookup compares SHA-256 digests through the unique index, so the raw
    token never reaches the database and its value is never logged.
    """
    if credentials is None:
        raise _reject("missing")

    token = credentials.credentials
    if not _is_well_formed(token):
        raise _reject("malformed")

    try:
        token_id = session.scalar(
            select(ApiToken.id).where(
                ApiToken.token_hash == hash_token(token),
                ApiToken.revoked_at.is_(None),
            )
        )
    except SQLAlchemyError as error:
        # Log only the type: SQLAlchemy messages carry the token hash as a parameter.
        logger.error("auth_lookup_failed", extra={"error_type": type(error).__name__})
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication is temporarily unavailable.",
        ) from None
    if token_id is None:
        raise _reject("unknown_or_revoked")
    return token_id
