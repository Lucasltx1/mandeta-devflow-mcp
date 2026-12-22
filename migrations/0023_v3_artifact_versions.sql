-- One row per R2 object. Every write gets its own object key, which is never reused, so a write
-- that lands late can only reach its own version. The triggers of 0022 keep charging rows.
--
-- Life of a row: reserved (reservation_id set) -> live (reservation_id and retired_at NULL) ->
-- retired (retired_at set, still charged until a tombstone replaced its bytes) -> deleted.
--
-- The table must be empty: rows of 0022 use shared keys that this design cannot serve or free. On
-- purpose, the NOT NULL columns without a default make SQLite reject this migration otherwise. No
-- code wrote rows before it: the artifact store had no caller.
ALTER TABLE v3_artifact_usage ADD COLUMN run_key TEXT NOT NULL;
ALTER TABLE v3_artifact_usage ADD COLUMN artifact_id TEXT NOT NULL;
ALTER TABLE v3_artifact_usage ADD COLUMN media_type TEXT NOT NULL;
ALTER TABLE v3_artifact_usage ADD COLUMN write_seq INTEGER NOT NULL;
ALTER TABLE v3_artifact_usage ADD COLUMN reserved_at INTEGER NOT NULL;
ALTER TABLE v3_artifact_usage ADD COLUMN retired_at INTEGER;

CREATE UNIQUE INDEX v3_artifact_usage_versions
ON v3_artifact_usage (run_key, artifact_id, write_seq);

-- At most one live version per artifact.
CREATE UNIQUE INDEX v3_artifact_usage_live
ON v3_artifact_usage (run_key, artifact_id)
WHERE reservation_id IS NULL AND retired_at IS NULL;
