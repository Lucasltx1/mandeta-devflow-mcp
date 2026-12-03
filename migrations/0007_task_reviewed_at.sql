-- Reliability metrics per agent (docs/SPEC.md "Confiabilidade por agente", task 20).
-- reviewed_at marks that review_task recorded a verdict on the task (set on every verdict), so a
-- designated reviewer alone no longer looks like a review.
ALTER TABLE tasks ADD COLUMN reviewed_at INTEGER;

-- History, only where a review certainly happened: a CHANGES_REQUESTED round, or a task with a pull
-- request that is COMPLETE (since task 14 such tasks close only through review_task).
UPDATE tasks SET reviewed_at = updated_at
 WHERE review_rounds > 0 OR (status = 'COMPLETE' AND pr_url IS NOT NULL);
