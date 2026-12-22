-- Hourly artifact maintenance (src/services/artifact-maintenance.ts, docs/adr/ADR-007-artifact-retention.md).
-- Finds what is left to clean up without reading the live rows.
CREATE INDEX v3_artifact_usage_retired
ON v3_artifact_usage (retired_at)
WHERE retired_at IS NOT NULL;

CREATE INDEX v3_artifact_usage_uncertain
ON v3_artifact_usage (reserved_at)
WHERE reservation_id IS NOT NULL AND retired_at IS NULL;

-- One row while a scheduled job runs, so a second run of the same job does nothing.
CREATE TABLE job_leases (
  name       TEXT    NOT NULL PRIMARY KEY,
  expires_at INTEGER NOT NULL
) STRICT;
