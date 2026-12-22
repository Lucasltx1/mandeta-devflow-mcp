-- Work time per agent family (docs/SPEC.md "Confiabilidade por agente").
-- claimed_at: start of the current claim; renewing the same claim keeps it. NULL for claims made
-- before this migration, which are not measured.
ALTER TABLE tasks ADD COLUMN claimed_at INTEGER;

-- One row per delivery (complete_task with REVIEW or COMPLETE): a rework round is its own run.
CREATE TABLE task_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_family TEXT    NOT NULL,
  weight       TEXT    NOT NULL CHECK (weight IN ('heavy', 'light')),
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER NOT NULL
);

CREATE INDEX idx_task_runs_family ON task_runs (agent_family, weight, id DESC);
CREATE INDEX idx_task_runs_task ON task_runs (task_id);
