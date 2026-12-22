-- Authoritative V3 budget (docs/adr/ADR-005-authoritative-budget.md): one row per run.
-- An open row charges the larger of what it reserved and what it already spent. A closed row, or an
-- open one past expires_at, charges only what it spent. The project limit is in V3_ROUTING_CONFIG.
CREATE TABLE v3_budget_runs (
  project_id      TEXT    NOT NULL,
  run_id          TEXT    NOT NULL,
  reserved_tokens INTEGER NOT NULL CHECK (reserved_tokens >= 0),
  reserved_cost_usd_micros INTEGER NOT NULL CHECK (reserved_cost_usd_micros >= 0),
  spent_tokens    INTEGER NOT NULL DEFAULT 0 CHECK (spent_tokens >= 0),
  spent_cost_usd_micros INTEGER NOT NULL DEFAULT 0 CHECK (spent_cost_usd_micros >= 0),
  -- NULL while the reservation is open.
  outcome         TEXT    CHECK (outcome IN ('settled', 'released')),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  closed_at       INTEGER,
  CHECK ((outcome IS NULL) = (closed_at IS NULL)),
  PRIMARY KEY (project_id, run_id)
) STRICT, WITHOUT ROWID;
