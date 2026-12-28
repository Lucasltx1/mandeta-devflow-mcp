-- Quota cooldown uses Unix epoch milliseconds; NULL means no cooldown is set.
ALTER TABLE agent_profiles ADD COLUMN cooldown_until INTEGER;
ALTER TABLE agent_profiles ADD COLUMN last_quota_error TEXT;

ALTER TABLE tasks ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0);
ALTER TABLE tasks ADD COLUMN deploy_attempt INTEGER NOT NULL DEFAULT 0 CHECK (deploy_attempt >= 0);
ALTER TABLE tasks ADD COLUMN auto_created_from_deploy_failure INTEGER NOT NULL DEFAULT 0
  CHECK (auto_created_from_deploy_failure IN (0, 1));
