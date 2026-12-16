-- super-ai-model: the operator can reject an escalated review loop (task 7 panel), so status gains
-- 'rejected'. SQLite cannot change a CHECK constraint in place, so the table is rebuilt:
-- create the new table, copy every row (ids, timestamps and author kept), drop the old table,
-- rename, and recreate both indexes. Nothing references review_loops, so no foreign key breaks.
-- Every rule from 0014 and 0015 is kept unchanged.

CREATE TABLE review_loops_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type    TEXT    NOT NULL CHECK (target_type IN ('skill', 'memory')),
  target_id      TEXT    NOT NULL CHECK (length(target_id) BETWEEN 1 AND 200),
  round          INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  max_rounds     INTEGER NOT NULL DEFAULT 3 CHECK (max_rounds BETWEEN 1 AND 3),
  status         TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'approved', 'escalated', 'rejected')),
  reviewers_json TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(reviewers_json) AND json_type(reviewers_json) = 'array'),
  created_at     INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at     INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  author_agent   TEXT    CHECK (author_agent IS NULL OR length(author_agent) BETWEEN 1 AND 100),
  CHECK (round <= max_rounds)
);

INSERT INTO review_loops_new
  (id, target_type, target_id, round, max_rounds, status, reviewers_json, created_at, updated_at, author_agent)
SELECT id, target_type, target_id, round, max_rounds, status, reviewers_json, created_at, updated_at, author_agent
FROM review_loops;

DROP TABLE review_loops;

ALTER TABLE review_loops_new RENAME TO review_loops;

CREATE INDEX idx_review_loops_target ON review_loops (target_type, target_id);

CREATE UNIQUE INDEX idx_review_loops_one_pending
  ON review_loops (target_type, target_id) WHERE status = 'pending';
