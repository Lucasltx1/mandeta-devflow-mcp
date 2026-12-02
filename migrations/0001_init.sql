-- mandeta-devflow-mcp: initial D1 schema (docs/SPEC.md "Modelo de dados").
-- Timestamps are Unix epoch milliseconds (INTEGER) so lease checks are plain numeric comparisons.
-- JSON columns (*_json) hold serialized arrays/objects and are validated with json_valid().
-- D1 enforces foreign keys by default, so no PRAGMA is needed.

CREATE TABLE projects (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  slug           TEXT    NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 100),
  name           TEXT    NOT NULL,
  summary        TEXT,
  spec_md        TEXT,
  repo_owner     TEXT,
  repo_name      TEXT,
  default_branch TEXT    NOT NULL DEFAULT 'main',
  created_at     INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE TABLE tasks (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id         INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq_num            INTEGER NOT NULL CHECK (seq_num > 0),
  title              TEXT    NOT NULL,
  description        TEXT,
  kind               TEXT    NOT NULL DEFAULT 'build' CHECK (kind IN ('build', 'ui', 'test')),
  status             TEXT    NOT NULL DEFAULT 'PENDING'
                       CHECK (status IN ('PENDING', 'IN_PROGRESS', 'REVIEW', 'COMPLETE', 'BLOCKED')),
  assignee           TEXT,
  claimed_by         TEXT,
  lease_expires_at   INTEGER,
  files_json         TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(files_json)),
  acceptance_json    TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(acceptance_json)),
  spec_sections_json TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(spec_sections_json)),
  verify_cmd         TEXT,
  depends_on_json    TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on_json)),
  branch_name        TEXT,
  pr_url             TEXT,
  report             TEXT,
  created_at         INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at         INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  UNIQUE (project_id, seq_num)
);

CREATE INDEX idx_tasks_project_status ON tasks (project_id, status);
CREATE INDEX idx_tasks_assignee_status ON tasks (assignee, status);
CREATE INDEX idx_tasks_lease ON tasks (lease_expires_at) WHERE claimed_by IS NOT NULL;

CREATE TABLE task_handoffs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id            INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_agent         TEXT    NOT NULL,
  to_agent           TEXT    NOT NULL,
  summary            TEXT    NOT NULL,
  files_touched_json TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(files_touched_json)),
  next_steps         TEXT,
  created_at         INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX idx_handoffs_task_created ON task_handoffs (task_id, created_at DESC);
CREATE INDEX idx_handoffs_created ON task_handoffs (created_at DESC);

CREATE TABLE agent_profiles (
  agent_id           TEXT    PRIMARY KEY CHECK (length(agent_id) BETWEEN 1 AND 100),
  display_name       TEXT    NOT NULL,
  capabilities_json  TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(capabilities_json)),
  quota_status       TEXT    NOT NULL DEFAULT 'available'
                       CHECK (quota_status IN ('available', 'throttled', 'exhausted')),
  max_context_tokens INTEGER CHECK (max_context_tokens IS NULL OR max_context_tokens > 0),
  priority_order     INTEGER NOT NULL DEFAULT 100,
  updated_at         INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX idx_agent_profiles_quota_priority ON agent_profiles (quota_status, priority_order);

CREATE TABLE memories (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  category     TEXT    NOT NULL CHECK (category IN ('adr', 'pitfall', 'convention', 'handoff')),
  title        TEXT    NOT NULL,
  content      TEXT    NOT NULL,
  tags_json    TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json)),
  author_agent TEXT    NOT NULL,
  vector_id    TEXT    UNIQUE,
  created_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX idx_memories_project_category_created ON memories (project_id, category, created_at DESC);

CREATE TABLE indexed_files (
  path            TEXT    PRIMARY KEY,
  blob_sha        TEXT    NOT NULL,
  chunk_count     INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  size_bytes      INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  last_indexed_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX idx_indexed_files_blob_sha ON indexed_files (blob_sha);

CREATE TABLE sync_runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  "trigger"       TEXT    NOT NULL CHECK ("trigger" IN ('manual', 'webhook')),
  commit_sha      TEXT,
  status          TEXT    NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'error')),
  files_total     INTEGER NOT NULL DEFAULT 0 CHECK (files_total >= 0),
  files_processed INTEGER NOT NULL DEFAULT 0 CHECK (files_processed >= 0),
  error_message   TEXT,
  started_at      INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  finished_at     INTEGER
);

CREATE INDEX idx_sync_runs_started ON sync_runs (started_at DESC);
CREATE INDEX idx_sync_runs_status ON sync_runs (status);
