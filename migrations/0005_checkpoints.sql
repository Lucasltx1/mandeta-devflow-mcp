-- Checkpoints and reactive handoff on lease expiry (docs/SPEC.md "Camadas de agentes,
-- checkpoints e skills (v2)", task 18).
-- task_checkpoints: what an agent reported in heartbeat_task; the service keeps the newest 20 per task.
-- task_handoffs.kind: manual (handoff_task), rebalance (rebalancer) or lease_expired (reactive).
-- task_handoffs.expired_lease_at: the expired lease a reactive handoff came from; the unique index
-- makes the reactive handoff idempotent when two sweeps race on the same lease.
CREATE TABLE task_checkpoints (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id         INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent           TEXT    NOT NULL,
  checkpoint_json TEXT    NOT NULL CHECK (json_valid(checkpoint_json)),
  created_at      INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX idx_task_checkpoints_task ON task_checkpoints (task_id, id);

ALTER TABLE task_handoffs ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual'
  CHECK (kind IN ('manual', 'rebalance', 'lease_expired'));
ALTER TABLE task_handoffs ADD COLUMN expired_lease_at INTEGER;

CREATE UNIQUE INDEX ux_task_handoffs_expired_lease ON task_handoffs (task_id, expired_lease_at)
  WHERE expired_lease_at IS NOT NULL;
