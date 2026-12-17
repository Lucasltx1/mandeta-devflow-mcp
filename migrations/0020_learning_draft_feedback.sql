-- super-ai-model FR 6: feedback between review rounds. Each verdict on a learning draft keeps the
-- reviewer's reason. After changes_requested the draft waits for its author (Hermes) to revise it
-- with that feedback before the next round, so rounds 2 and 3 review a new version instead of
-- repeating the same verdict on the same text.

CREATE TABLE learning_draft_feedback (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id   INTEGER NOT NULL REFERENCES learning_drafts(id) ON DELETE CASCADE,
  round      INTEGER NOT NULL CHECK (round BETWEEN 1 AND 3),
  reviewer   TEXT    NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 100),
  verdict    TEXT    NOT NULL CHECK (verdict IN ('approved', 'changes_requested')),
  feedback   TEXT    CHECK (feedback IS NULL OR length(feedback) <= 1000),
  created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE INDEX idx_learning_draft_feedback_draft ON learning_draft_feedback (draft_id, id);

-- 1 between a changes_requested verdict and the author's revision; reviewers skip such drafts.
ALTER TABLE learning_drafts ADD COLUMN awaiting_revision INTEGER NOT NULL DEFAULT 0 CHECK (awaiting_revision IN (0, 1));
-- How many times the author revised the draft after feedback.
ALTER TABLE learning_drafts ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0);
