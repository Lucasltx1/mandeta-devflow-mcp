-- When the hourly maintenance last tried this version, so that versions that keep failing go to the
-- end of the queue instead of holding it (docs/adr/ADR-007-artifact-retention.md).
ALTER TABLE v3_artifact_usage ADD COLUMN attempted_at INTEGER;
