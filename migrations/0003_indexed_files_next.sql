-- Bookkeeping for the candidate vector index (VECTORIZE_NEXT) during a blue/green change
-- (docs/SPEC.md "Fluxo de revisão e entrega", task 15). Same shape as indexed_files, so the
-- promotion PR can copy it over with: DELETE FROM indexed_files; INSERT INTO indexed_files
-- SELECT * FROM indexed_files_next; DELETE FROM indexed_files_next;
CREATE TABLE indexed_files_next (
  path            TEXT    PRIMARY KEY,
  blob_sha        TEXT    NOT NULL,
  chunk_count     INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  size_bytes      INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  last_indexed_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);
