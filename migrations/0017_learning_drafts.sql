-- super-ai-model FR 6: what Hermes learns is held as a draft until another agent family approves it
-- in a review loop (max 3 rounds, then the operator). Only an approved draft is promoted: a memory
-- is saved (D1 + Vectorize), a skill is proposed as a PR (which still needs review_skill and the
-- operator's merge). A rejected draft is discarded. Drafts never reach Vectorize while pending.
--
-- 'promoting' is a short claim so two settlers never promote the same draft twice; a stale claim
-- (older than the lease) is taken over.
-- review_loops rows for drafts use target_type = kind and target_id = 'draft:<id>'.

CREATE TABLE learning_drafts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT    NOT NULL CHECK (kind IN ('memory', 'skill')),
  project_slug   TEXT    NOT NULL CHECK (length(project_slug) BETWEEN 1 AND 100),
  author_agent   TEXT    NOT NULL CHECK (length(author_agent) BETWEEN 1 AND 100),
  title          TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  payload_json   TEXT    NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'
                                         AND length(payload_json) <= 32768),
  status         TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'promoting', 'promoted', 'discarded')),
  review_loop_id INTEGER UNIQUE,
  promoted_ref   TEXT    CHECK (promoted_ref IS NULL OR length(promoted_ref) <= 2048),
  cycle_id       INTEGER,
  created_at     INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at     INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  CHECK (status <> 'promoted' OR promoted_ref IS NOT NULL)
);

CREATE INDEX idx_learning_drafts_status ON learning_drafts (status, id);
CREATE INDEX idx_learning_drafts_project_title ON learning_drafts (project_slug, kind, title);
