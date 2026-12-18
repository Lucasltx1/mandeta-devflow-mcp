-- One byte budget for the dedicated V3 artifacts bucket, across all projects and runs.
-- Count the current object plus any positive growth reserved by an in-progress write.
CREATE TABLE v3_artifact_quota (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  accounted_bytes INTEGER NOT NULL CHECK (accounted_bytes BETWEEN 0 AND 9000000000)
) STRICT;

INSERT INTO v3_artifact_quota (singleton, accounted_bytes) VALUES (1, 0);

CREATE TABLE v3_artifact_usage (
  object_key TEXT NOT NULL PRIMARY KEY,
  stored_bytes INTEGER NOT NULL CHECK (stored_bytes >= 0),
  etag TEXT,
  reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= 0),
  reservation_id TEXT,
  CHECK (etag IS NOT NULL OR stored_bytes = 0),
  CHECK (reservation_id IS NOT NULL OR reserved_bytes = 0)
) STRICT;

CREATE TRIGGER v3_artifact_usage_insert
AFTER INSERT ON v3_artifact_usage
BEGIN
  UPDATE v3_artifact_quota
  SET accounted_bytes = accounted_bytes + NEW.stored_bytes + NEW.reserved_bytes
  WHERE singleton = 1;
END;

CREATE TRIGGER v3_artifact_usage_update
AFTER UPDATE OF stored_bytes, reserved_bytes ON v3_artifact_usage
BEGIN
  UPDATE v3_artifact_quota
  SET accounted_bytes = accounted_bytes + NEW.stored_bytes + NEW.reserved_bytes - OLD.stored_bytes - OLD.reserved_bytes
  WHERE singleton = 1;
END;

CREATE TRIGGER v3_artifact_usage_delete
AFTER DELETE ON v3_artifact_usage
BEGIN
  UPDATE v3_artifact_quota
  SET accounted_bytes = accounted_bytes - OLD.stored_bytes - OLD.reserved_bytes
  WHERE singleton = 1;
END;
