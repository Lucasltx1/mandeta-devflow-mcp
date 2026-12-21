-- When a reservation (an artifact write or delete in progress) was taken, in ms since the epoch.
-- Reconciliation only settles reservations older than a grace period, so it cannot race
-- an RPC that is still in flight. Rows reserved before this migration have NULL and count as old.
ALTER TABLE v3_artifact_usage ADD COLUMN reserved_at INTEGER;
