-- What Hermes already learned from the daily MCP diagnosis (src/superai/health.ts): one row per
-- finding and cause hash. A finding returns to Hermes only with a cause it has not learned from.
CREATE TABLE health_learning (
  finding    TEXT    NOT NULL CHECK (length(finding) BETWEEN 1 AND 300),
  cause_hash TEXT    NOT NULL CHECK (length(cause_hash) = 64),
  learned_at INTEGER NOT NULL,
  PRIMARY KEY (finding, cause_hash)
);
