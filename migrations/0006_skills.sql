-- Skills proposed by agents (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)", task 19).
-- One row per proposed version. Lifecycle: PROPOSED -> APPROVED (2 heavy reviewers of distinct
-- families) -> ACTIVE (operator merged the PR and main has the approved content) -> REVOKED;
-- PROPOSED -> REJECTED on a negative review. content_sha is the SHA-256 of SKILL.md.
CREATE TABLE skills (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  version       TEXT    NOT NULL CHECK (length(version) BETWEEN 5 AND 32),
  status        TEXT    NOT NULL DEFAULT 'PROPOSED'
                  CHECK (status IN ('PROPOSED', 'APPROVED', 'ACTIVE', 'REVOKED', 'REJECTED')),
  author_agent  TEXT    NOT NULL,
  description   TEXT    NOT NULL,
  content       TEXT    NOT NULL,
  content_sha   TEXT    NOT NULL CHECK (length(content_sha) = 64),
  rationale     TEXT,
  branch_name   TEXT,
  pr_url        TEXT,
  reviews_json  TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(reviews_json)),
  revoked_by    TEXT,
  revoke_reason TEXT,
  created_at    INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at    INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  UNIQUE (name, version)
);

-- At most one proposal in flight and one active version per skill name.
CREATE UNIQUE INDEX ux_skills_in_review ON skills (name) WHERE status IN ('PROPOSED', 'APPROVED');
CREATE UNIQUE INDEX ux_skills_active ON skills (name) WHERE status = 'ACTIVE';
CREATE INDEX idx_skills_author_created ON skills (author_agent, created_at);
