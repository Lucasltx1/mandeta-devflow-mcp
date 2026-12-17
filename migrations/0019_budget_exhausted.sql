-- super-ai-model FR 4: when an agent's daily budget runs out, record it so the operator is alerted
-- once per day and the cron pauses that agent until the 00:00 UTC reset clears the column.
ALTER TABLE agent_budgets ADD COLUMN exhausted_at INTEGER;
