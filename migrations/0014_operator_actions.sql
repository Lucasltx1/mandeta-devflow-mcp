-- Operator credentials (MCP_AUTH_TOKEN, Cloudflare Access) may act for an agent family only with
-- an explicit on_behalf flag and reason (ADRs #46/#47 of devflow-agent-identity). Each such call
-- is recorded here before it runs; `succeeded` is filled once the tool returns (NULL = outcome
-- unknown, e.g. the Worker stopped). Additive only; deleting a project keeps its audit rows.
CREATE TABLE operator_actions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  task_seq     INTEGER CHECK (task_seq IS NULL OR task_seq > 0),
  tool         TEXT    NOT NULL CHECK (length(tool) BETWEEN 1 AND 100),
  acting_agent TEXT    NOT NULL CHECK (length(acting_agent) BETWEEN 1 AND 100),
  recorded_by  TEXT    NOT NULL DEFAULT 'operator' CHECK (recorded_by = 'operator'),
  reason       TEXT    NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  succeeded    INTEGER CHECK (succeeded IS NULL OR succeeded IN (0, 1)),
  created_at   INTEGER NOT NULL
);
CREATE INDEX operator_actions_project ON operator_actions(project_id, id);
