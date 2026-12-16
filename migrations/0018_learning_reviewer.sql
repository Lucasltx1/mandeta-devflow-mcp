-- super-ai-model FR 6: an internal reviewer family for Hermes' learning drafts. The Worker's Cron
-- Trigger runs it (src/superai/reviewer.ts): it reviews drafts of other families through
-- reviewLearning with this fixed server-side identity, never one taken from a request.
-- routing_enabled = 0 and tier probation: it never receives tasks and never counts as a heavy
-- reviewer of tasks or skills. It can only vote on learning drafts; escalations stay with the
-- operator.
INSERT OR IGNORE INTO agent_profiles (agent_id, display_name, capabilities_json, routing_enabled)
VALUES ('argus', 'Argus (super-ai learning reviewer)', '[]', 0);
