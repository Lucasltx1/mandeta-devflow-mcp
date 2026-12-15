"""Read the active templates of a profile and publish new template versions."""

import logging
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Path, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from api.auth import require_token
from api.db import get_session
from api.models import AgentTemplate, Profile

PROFILE_NAME_PATTERN = r"^[a-z0-9][a-z0-9_-]*$"
MAX_PROFILE_NAME_LENGTH = 64
MAX_CONTENT_LENGTH = 100_000

AgentFamily = Literal["antigravity", "claude", "codex"]
ProfileName = Annotated[
    str,
    Path(min_length=1, max_length=MAX_PROFILE_NAME_LENGTH, pattern=PROFILE_NAME_PATTERN),
]
DbSession = Annotated[Session, Depends(get_session)]
# FastAPI caches dependencies per request, so this reuses the router-level lookup.
CallerToken = Annotated[UUID, Depends(require_token)]

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/v1/profiles", tags=["templates"], dependencies=[Depends(require_token)])


class TemplateOut(BaseModel):
    version: int
    content_md: str
    updated_at: datetime


class ProfileTemplatesOut(BaseModel):
    profile: str
    templates: dict[AgentFamily, TemplateOut]


class TemplateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    content_md: str = Field(min_length=1, max_length=MAX_CONTENT_LENGTH)

    @field_validator("content_md")
    @classmethod
    def reject_nul(cls, value: str) -> str:
        # PostgreSQL text columns cannot store NUL characters.
        if "\x00" in value:
            raise ValueError("content_md must not contain NUL characters.")
        return value


class TemplateWriteOut(BaseModel):
    profile: str
    agent_family: AgentFamily
    version: int
    updated_at: datetime


@router.get("/{name}/templates")
def get_active_templates(name: ProfileName, session: DbSession) -> ProfileTemplatesOut:
    profile_id = session.scalar(select(Profile.id).where(Profile.name == name))
    if profile_id is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Profile not found.")

    active = session.scalars(
        select(AgentTemplate).where(
            AgentTemplate.profile_id == profile_id,
            AgentTemplate.is_active,
        )
    ).all()
    return ProfileTemplatesOut(
        profile=name,
        templates={
            row.agent_family: TemplateOut(
                version=row.version, content_md=row.content_md, updated_at=row.updated_at
            )
            for row in active
        },
    )


@router.put("/{name}/templates/{agent_family}")
def publish_template(
    name: ProfileName,
    agent_family: AgentFamily,
    body: TemplateIn,
    session: DbSession,
    token_id: CallerToken,
) -> TemplateWriteOut:
    """Store a new active version; the profile is created on its first template.

    The token that creates a profile becomes its owner, and only the owner may
    publish to it afterwards (403 otherwise). Locking the profile row
    serializes writers of the same profile, so the ownership check, the
    deactivation of the previous version and the insert happen atomically.
    """
    try:
        session.execute(
            pg_insert(Profile)
            .values(name=name, owner_token_id=token_id)
            .on_conflict_do_nothing(index_elements=[Profile.name])
        )
        profile_id, owner_token_id = session.execute(
            select(Profile.id, Profile.owner_token_id).where(Profile.name == name).with_for_update()
        ).one()
        if owner_token_id != token_id:
            session.rollback()
            logger.warning("template_write_forbidden", extra={"agent_family": agent_family})
            raise HTTPException(
                status.HTTP_403_FORBIDDEN, detail="This token cannot publish templates to this profile."
            )
        latest = session.scalar(
            select(func.max(AgentTemplate.version)).where(
                AgentTemplate.profile_id == profile_id,
                AgentTemplate.agent_family == agent_family,
            )
        )
        session.execute(
            update(AgentTemplate)
            .where(
                AgentTemplate.profile_id == profile_id,
                AgentTemplate.agent_family == agent_family,
                AgentTemplate.is_active,
            )
            .values(is_active=False)
        )
        template = AgentTemplate(
            profile_id=profile_id,
            agent_family=agent_family,
            version=(latest or 0) + 1,
            content_md=body.content_md,
            is_active=True,
        )
        session.add(template)
        session.flush()
        session.refresh(template, attribute_names=["updated_at"])
        # Build the response before commit so no read happens after publishing.
        result = TemplateWriteOut(
            profile=name,
            agent_family=agent_family,
            version=template.version,
            updated_at=template.updated_at,
        )
        session.commit()
    except IntegrityError:
        session.rollback()
        logger.warning("template_write_conflict", extra={"agent_family": agent_family})
        raise HTTPException(
            status.HTTP_409_CONFLICT, detail="Concurrent template update. Retry the request."
        ) from None
    except SQLAlchemyError as error:
        # Log only the error type: SQLAlchemy messages carry the bound parameters.
        session.rollback()
        logger.error("template_write_failed", extra={"error_type": type(error).__name__})
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Template could not be stored."
        ) from None

    return result
