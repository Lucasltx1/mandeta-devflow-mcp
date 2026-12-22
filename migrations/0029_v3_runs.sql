-- V3 runs (docs/adr/ADR-006-first-v3-run.md): the official state of each run. 0028 belongs to the
-- daily orchestrator check. Rows are kept after the run ends, without the prompt and the text.
CREATE TABLE v3_runs (
  project_id    TEXT    NOT NULL,
  run_id        TEXT    NOT NULL,
  request_id    TEXT    NOT NULL,
  task_id       TEXT    NOT NULL,
  agent_id      TEXT    NOT NULL,
  runtime_id    TEXT    NOT NULL,
  worker_id     TEXT    NOT NULL,
  provider_id   TEXT    NOT NULL,
  model_id      TEXT    NOT NULL,
  -- Agent family of the credential that started the run, or NULL for the operator.
  started_by    TEXT,
  policy_json   TEXT    NOT NULL CHECK (json_valid(policy_json)),
  prompt_json   TEXT    CHECK (prompt_json IS NULL OR json_valid(prompt_json)),
  output_text   TEXT,
  -- Last completed step. NULL until the budget is reserved.
  checkpoint    TEXT    CHECK (checkpoint IN ('admitted', 'generated', 'closing')),
  -- Decided on entering 'closing'; it becomes the run's state when finished_at is set.
  outcome       TEXT    CHECK (outcome IN ('succeeded', 'failed', 'cancelled')),
  failure_code  TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  -- Who holds the running step, and until when.
  step_token    TEXT,
  step_expires_at INTEGER,
  generations   INTEGER NOT NULL DEFAULT 0 CHECK (generations >= 0),
  writes        INTEGER NOT NULL DEFAULT 0 CHECK (writes >= 0),
  -- Real usage, plus the worst case of every generation whose usage is unknown.
  spent_tokens  INTEGER NOT NULL DEFAULT 0 CHECK (spent_tokens >= 0),
  spent_cost_usd_micros INTEGER NOT NULL DEFAULT 0 CHECK (spent_cost_usd_micros >= 0),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  -- Set on admission.
  deadline_at   INTEGER,
  finished_at   INTEGER,
  CHECK ((step_token IS NULL) = (step_expires_at IS NULL)),
  CHECK ((outcome IS NULL) = (checkpoint IS NOT 'closing')),
  CHECK (finished_at IS NULL OR (checkpoint = 'closing' AND prompt_json IS NULL AND output_text IS NULL)),
  PRIMARY KEY (project_id, run_id),
  UNIQUE (project_id, request_id)
) STRICT;

-- One active run per project.
CREATE UNIQUE INDEX v3_runs_active ON v3_runs (project_id) WHERE finished_at IS NULL;
CREATE INDEX v3_runs_created ON v3_runs (created_at);
