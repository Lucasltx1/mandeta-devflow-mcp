"""SQLAlchemy mappings for profiles, versioned templates, and token hashes."""

from datetime import datetime
from uuid import UUID

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    MetaData,
    Text,
    UniqueConstraint,
    Uuid,
    false,
    func,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


SCHEMA = "mcp_auto_sync"


class Base(DeclarativeBase):
    metadata = MetaData(schema=SCHEMA)


class Profile(Base):
    __tablename__ = "profiles"

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, server_default=func.gen_random_uuid())
    name: Mapped[str] = mapped_column(Text, unique=True)
    description: Mapped[str] = mapped_column(Text, server_default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    # Token allowed to publish to this profile; NULL (legacy rows) means nobody.
    owner_token_id: Mapped[UUID | None] = mapped_column(ForeignKey(f"{SCHEMA}.api_tokens.id"))


class AgentTemplate(Base):
    __tablename__ = "agent_templates"
    __table_args__ = (
        CheckConstraint("agent_family IN ('antigravity', 'claude', 'codex')", name="agent_templates_family_check"),
        CheckConstraint("version > 0", name="agent_templates_version_check"),
        UniqueConstraint("profile_id", "agent_family", "version", name="agent_templates_version_key"),
        Index("agent_templates_one_active", "profile_id", "agent_family", unique=True, postgresql_where=text("is_active")),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, server_default=func.gen_random_uuid())
    profile_id: Mapped[UUID] = mapped_column(ForeignKey(f"{SCHEMA}.profiles.id"))
    agent_family: Mapped[str] = mapped_column(Text)
    version: Mapped[int]
    content_md: Mapped[str] = mapped_column(Text)
    is_active: Mapped[bool] = mapped_column(Boolean, server_default=false())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())


class ApiToken(Base):
    __tablename__ = "api_tokens"

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, server_default=func.gen_random_uuid())
    label: Mapped[str] = mapped_column(Text)
    token_hash: Mapped[str] = mapped_column(Text, unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
