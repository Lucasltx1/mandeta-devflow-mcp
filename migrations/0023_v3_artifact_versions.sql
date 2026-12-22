-- One row per R2 object. Every write gets its own object key, which is never reused, so a write or
-- delete that lands late can only reach its own version. The triggers of 0022 keep charging rows.
--
-- Life of a row: reserved (reservation_id set) -> live (reservation_id and retired_at NULL) ->
-- retired (retired_at set, still charged until its bytes are gone from R2) -> deleted.
-- Rows from before this migration have NULL here and are not served. No code wrote any: the
-- artifact store had no caller when this migration was added.
ALTER TABLE v3_artifact_usage ADD COLUMN run_key TEXT;
ALTER TABLE v3_artifact_usage ADD COLUMN artifact_id TEXT;
ALTER TABLE v3_artifact_usage ADD COLUMN media_type TEXT;
ALTER TABLE v3_artifact_usage ADD COLUMN write_seq INTEGER;
ALTER TABLE v3_artifact_usage ADD COLUMN reserved_at INTEGER;
ALTER TABLE v3_artifact_usage ADD COLUMN retired_at INTEGER;

CREATE UNIQUE INDEX v3_artifact_usage_versions
ON v3_artifact_usage (run_key, artifact_id, write_seq);

-- At most one live version per artifact.
CREATE UNIQUE INDEX v3_artifact_usage_live
ON v3_artifact_usage (run_key, artifact_id)
WHERE reservation_id IS NULL AND retired_at IS NULL;
