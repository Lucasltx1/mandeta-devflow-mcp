-- Conditions the operator has to act on, found by scheduled checks (src/services/operator-notices.ts).
-- One row per kind: a condition that persists updates its row instead of adding another, and
-- `resolved_at` is set when it ends. Separate from operator_actions, which is the audit trail of
-- what the operator credential did.
CREATE TABLE operator_notices (
  kind        TEXT    NOT NULL PRIMARY KEY CHECK (length(kind) BETWEEN 1 AND 100),
  message     TEXT    NOT NULL CHECK (length(message) BETWEEN 1 AND 1000),
  opened_at   INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  resolved_at INTEGER
) STRICT;
