-- Daily search for a skill the MCP needs (src/superai/skill-needs.ts): one row per scan, with why it
-- did or did not produce a draft. outcome is NULL while the scan runs, or if it was interrupted.
CREATE TABLE skill_scans (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id       TEXT    NOT NULL,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER,
  outcome        TEXT    CHECK (outcome IS NULL OR outcome IN
                           ('held', 'no_need', 'refused', 'unchanged', 'too_little_evidence', 'failed')),
  detail         TEXT    CHECK (detail IS NULL OR length(detail) <= 1000),
  evidence_hash  TEXT    CHECK (evidence_hash IS NULL OR length(evidence_hash) = 64),
  evidence_count INTEGER NOT NULL DEFAULT 0 CHECK (evidence_count >= 0),
  tokens_used    INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  review_loop_id INTEGER
);

CREATE INDEX idx_skill_scans_started ON skill_scans (started_at);

-- What a skill draft was written from: several incidents, more than source_excerpt (2,000) can hold.
-- The reviewer and the author's revision read it instead of source_excerpt.
ALTER TABLE learning_drafts ADD COLUMN skill_evidence TEXT
  CHECK (skill_evidence IS NULL OR length(skill_evidence) <= 7000);
-- The scan that wrote the draft, so a scan interrupted after saving it is closed as held, not repeated.
ALTER TABLE learning_drafts ADD COLUMN skill_scan_id INTEGER;
CREATE UNIQUE INDEX idx_learning_drafts_skill_scan ON learning_drafts (skill_scan_id) WHERE skill_scan_id IS NOT NULL;
