-- Production deploy results (workflow_run webhook), used by src/services/deploy-failures.ts.
-- A failure is open while its run is newer than the last successful one, in whatever order the
-- events arrive. The open failures are what limits automatic corrections.
CREATE TABLE deploy_state (
  id                  INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  last_success_run_id INTEGER NOT NULL
) STRICT;
INSERT INTO deploy_state (id, last_success_run_id) VALUES (1, 0);

-- One row per commit.
CREATE TABLE deploy_failures (
  head_sha   TEXT    NOT NULL PRIMARY KEY CHECK (length(head_sha) = 40),
  run_id     INTEGER NOT NULL,
  -- 1 when this failure created a correction; stays 1 if the task is deleted with its project.
  corrected  INTEGER NOT NULL DEFAULT 0 CHECK (corrected IN (0, 1)),
  task_id    INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_deploy_failures_run ON deploy_failures (run_id);
