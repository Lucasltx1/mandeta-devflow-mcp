BEGIN;

CREATE SCHEMA IF NOT EXISTS mcp_auto_sync;
REVOKE ALL ON SCHEMA mcp_auto_sync FROM PUBLIC;

CREATE TABLE mcp_auto_sync.profiles (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL UNIQUE,
    description text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mcp_auto_sync.agent_templates (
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

CREATE UNIQUE INDEX agent_templates_one_active
    ON mcp_auto_sync.agent_templates (profile_id, agent_family)
    WHERE is_active;

CREATE TABLE mcp_auto_sync.api_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    label text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);

COMMIT;
