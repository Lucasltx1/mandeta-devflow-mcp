-- Task review layer (docs/SPEC.md "Fluxo de revisão e entrega", task 14).
-- implemented_by: agent that completed the task (set by complete_task).
-- reviewer:       designated reviewer (update_task) or, if none, the agent that reviewed it.
-- review_feedback / review_rounds: last review_task feedback and how many times changes were requested.
ALTER TABLE tasks ADD COLUMN implemented_by  TEXT;
ALTER TABLE tasks ADD COLUMN reviewer        TEXT;
ALTER TABLE tasks ADD COLUMN review_feedback TEXT;
ALTER TABLE tasks ADD COLUMN review_rounds   INTEGER NOT NULL DEFAULT 0 CHECK (review_rounds >= 0);
