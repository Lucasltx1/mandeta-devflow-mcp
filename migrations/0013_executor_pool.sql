-- Existing tasks and explicit assignments stay under manual control.
ALTER TABLE tasks ADD COLUMN auto_routed INTEGER NOT NULL DEFAULT 0 CHECK (auto_routed IN (0, 1));
CREATE INDEX tasks_rotation ON tasks(auto_routed, assignee, updated_at);
CREATE TABLE executor_presence (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agent_profiles(agent_id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, agent_id)
);
