-- What Hermes already learned from the daily MCP diagnosis (src/superai/health.ts): one row per
-- finding, with the hash of its cause. A finding returns to Hermes only when its cause changes.
CREATE TABLE health_learning (
  finding    TEXT    PRIMARY KEY CHECK (length(finding) BETWEEN 1 AND 300),
  cause_hash TEXT    NOT NULL CHECK (length(cause_hash) = 64),
  learned_at INTEGER NOT NULL
);
