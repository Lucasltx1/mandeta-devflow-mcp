-- Idempotent: safe to apply to a new database and to one that already has data.
BEGIN;

CREATE SCHEMA IF NOT EXISTS mcp_auto_sync;
REVOKE ALL ON SCHEMA mcp_auto_sync FROM PUBLIC;

CREATE TABLE IF NOT EXISTS mcp_auto_sync.profiles (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL UNIQUE,
    description text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mcp_auto_sync.agent_templates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    profile_id uuid NOT NULL REFERENCES mcp_auto_sync.profiles (id),
    agent_family text NOT NULL,
    version integer NOT NULL,
    content_md text NOT NULL,
    is_active boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT agent_templates_family_check CHECK (agent_family IN ('antigravity', 'claude', 'codex')),
    CONSTRAINT agent_templates_version_check CHECK (version > 0),
    CONSTRAINT agent_templates_version_key UNIQUE (profile_id, agent_family, version)
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_templates_one_active
    ON mcp_auto_sync.agent_templates (profile_id, agent_family)
    WHERE is_active;

CREATE TABLE IF NOT EXISTS mcp_auto_sync.api_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    label text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);

-- H3 (2026-12-15): each profile is owned by the token that created it; only
-- the owner may publish templates to it. Additive: profiles created before
-- this migration keep owner_token_id NULL and refuse every writer until the
-- operator assigns an owner, for example:
--   UPDATE mcp_auto_sync.profiles
--      SET owner_token_id = '<api_tokens.id of the owner>'
--    WHERE name = '<profile>';
-- The same statement transfers ownership, e.g. after the owner token is revoked.
ALTER TABLE mcp_auto_sync.profiles
    ADD COLUMN IF NOT EXISTS owner_token_id uuid REFERENCES mcp_auto_sync.api_tokens (id);

COMMIT;
