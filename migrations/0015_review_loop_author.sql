-- super-ai-model task 5: the cross-review engine needs the author to refuse a reviewer from the
-- same family, and at most one open loop per target so two cycles cannot review the same skill
-- or memory in parallel. Rows created before this migration keep author_agent NULL; the engine
-- refuses to review them instead of guessing the author.

ALTER TABLE review_loops ADD COLUMN author_agent TEXT
  CHECK (author_agent IS NULL OR length(author_agent) BETWEEN 1 AND 100);

CREATE UNIQUE INDEX idx_review_loops_one_pending
  ON review_loops (target_type, target_id) WHERE status = 'pending';
