CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  family TEXT NOT NULL,
  specialties TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(specialties) AND json_type(specialties) = 'array'),
  max_weight TEXT NOT NULL CHECK (max_weight IN ('light', 'heavy')),
  daily_quota INTEGER NOT NULL CHECK (daily_quota >= 0),
  used_quota INTEGER NOT NULL DEFAULT 0 CHECK (used_quota >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  weight TEXT NOT NULL CHECK (weight IN ('light', 'heavy')),
  status TEXT NOT NULL DEFAULT 'pending',
  assignee_id TEXT REFERENCES agents(id),
  reviewer_id TEXT REFERENCES agents(id),
  pr_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE routing_logs (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  selected_agent_id TEXT NOT NULL REFERENCES agents(id),
  reason TEXT NOT NULL,
  score REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX tasks_by_status ON tasks(status);
CREATE INDEX routing_logs_by_task ON routing_logs(task_id, created_at);
