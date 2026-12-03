-- Reliability metrics per agent (docs/SPEC.md "Confiabilidade por agente", task 20).
-- tier_set_at: last set_agent_tier (manual or automatic demotion). Demotion and promotion eligibility
-- count only reviews since then, so a manual promotion is not undone by the old history.
ALTER TABLE agent_profiles ADD COLUMN tier_set_at INTEGER;
