-- The limit is copied into agent_budgets on an agent's first use, so a new default in
-- src/superai/config.ts does not reach the rows that already exist. This lowers the super-ai agents
-- still on the old default (200000); a limit set by hand is kept.
UPDATE agent_budgets SET daily_token_limit = 60000
WHERE agent_id IN ('hermes', 'argus') AND daily_token_limit = 200000;
