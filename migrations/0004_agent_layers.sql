-- Agent tiers, task weight and one level of subtasks (docs/SPEC.md "Camadas de agentes,
-- checkpoints e skills (v2)", task 17).
-- tier:   heavy agents take any task and review; light/probation agents take only light tasks.
-- weight: existing tasks stay heavy, so nothing moves to a lighter agent by surprise.
-- parent_task_id: set on tasks created by split_task; the parent waits BLOCKED for its children.
ALTER TABLE agent_profiles ADD COLUMN tier TEXT NOT NULL DEFAULT 'probation'
  CHECK (tier IN ('heavy', 'light', 'probation'));
UPDATE agent_profiles SET tier = 'heavy' WHERE agent_id IN ('claude', 'codex');
UPDATE agent_profiles SET tier = 'light' WHERE agent_id = 'antigravity';

ALTER TABLE tasks ADD COLUMN weight TEXT NOT NULL DEFAULT 'heavy' CHECK (weight IN ('heavy', 'light'));
ALTER TABLE tasks ADD COLUMN parent_task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE;

CREATE INDEX idx_tasks_parent ON tasks (parent_task_id);
