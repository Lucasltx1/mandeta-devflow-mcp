-- Daily usage history per agent. The live quota stays in agents; each debit, release or
-- administrative change copies that day's state here in the same transaction.
CREATE TABLE quotas (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  period TEXT NOT NULL,
  used INTEGER NOT NULL CHECK (used >= 0),
  daily_limit INTEGER NOT NULL CHECK (daily_limit >= 0),
  PRIMARY KEY (agent_id, period)
);

INSERT INTO quotas (agent_id, period, used, daily_limit)
SELECT id, quota_period, used_quota, daily_quota FROM agents WHERE quota_period IS NOT NULL;
