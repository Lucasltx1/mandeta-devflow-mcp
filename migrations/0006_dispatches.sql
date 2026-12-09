ALTER TABLE agents ADD COLUMN dispatch_url TEXT;

CREATE TABLE dispatches (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  role TEXT NOT NULL CHECK (role IN ('implementer', 'reviewer')),
  -- Review round (verdicts already given): each round notifies once per role.
  round INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (task_id, agent_id, role, round)
);

CREATE INDEX dispatches_due ON dispatches (status, next_attempt_at);
