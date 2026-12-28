-- Failed production deploys (workflow_run webhook), one row per commit. The rows not yet recovered
-- are what limits automatic corrections: src/services/deploy-failures.ts.
CREATE TABLE deploy_failures (
  head_sha     TEXT    NOT NULL PRIMARY KEY CHECK (length(head_sha) = 40),
  run_id       INTEGER NOT NULL,
  -- The correction this failure created; NULL when it created none.
  task_id      INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  created_at   INTEGER NOT NULL,
  -- When a later run deployed successfully.
  recovered_at INTEGER
) STRICT;

CREATE INDEX idx_deploy_failures_open ON deploy_failures (run_id) WHERE recovered_at IS NULL;
