-- super-ai-model (devflow-cloud project super-ai-model, task 1): token budgets, external sources,
-- learning cycles and review loops for Hermes and peer agents, in the same D1 as the MCP.
-- Timestamps are Unix epoch milliseconds, like the rest of the schema. Agents are registered
-- families from agent_profiles, so a budget or cycle cannot name an unknown agent.
-- The CHECK constraints repeat the rules in src/superai/models.ts.

CREATE TABLE agent_budgets (
  agent_id          TEXT    PRIMARY KEY REFERENCES agent_profiles(agent_id) ON DELETE CASCADE,
  daily_token_limit INTEGER NOT NULL CHECK (daily_token_limit >= 0),
  tokens_used_today INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used_today >= 0),
  reset_at          INTEGER NOT NULL,
  paused            INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1))
);

CREATE TABLE external_sources (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  url             TEXT    NOT NULL UNIQUE CHECK (url LIKE 'https://%' AND length(url) <= 2048),
  kind            TEXT    NOT NULL CHECK (kind IN ('rss', 'github_release', 'docs')),
  last_etag       TEXT    CHECK (last_etag IS NULL OR length(last_etag) <= 512),
  last_hash       TEXT    CHECK (last_hash IS NULL OR length(last_hash) = 64),
  last_checked_at INTEGER,
  enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
);

CREATE TABLE learning_cycles (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER CHECK (finished_at IS NULL OR finished_at >= started_at),
  mode           TEXT    NOT NULL CHECK (mode IN ('task', 'idle_learning', 'noop')),
  agent_id       TEXT    NOT NULL REFERENCES agent_profiles(agent_id) ON DELETE CASCADE,
  provider       TEXT    CHECK (provider IS NULL OR length(provider) <= 100),
  tokens_used    INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  result_summary TEXT    CHECK (result_summary IS NULL OR length(result_summary) <= 4000),
  CHECK (mode <> 'noop' OR tokens_used = 0)
);

CREATE INDEX idx_learning_cycles_agent_started ON learning_cycles (agent_id, started_at);

CREATE TABLE review_loops (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type    TEXT    NOT NULL CHECK (target_type IN ('skill', 'memory')),
  target_id      TEXT    NOT NULL CHECK (length(target_id) BETWEEN 1 AND 200),
  round          INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  max_rounds     INTEGER NOT NULL DEFAULT 3 CHECK (max_rounds BETWEEN 1 AND 3),
  status         TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'escalated')),
  reviewers_json TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(reviewers_json) AND json_type(reviewers_json) = 'array'),
  created_at     INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at     INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  CHECK (round <= max_rounds)
);

CREATE INDEX idx_review_loops_target ON review_loops (target_type, target_id);
