-- A source whose summary is not usable waits longer after each consecutive failure (src/superai/precheck.ts).
-- summary_retry_at uses Unix epoch milliseconds; NULL means the source is not waiting.
ALTER TABLE external_sources ADD COLUMN summary_failures INTEGER NOT NULL DEFAULT 0 CHECK (summary_failures >= 0);
ALTER TABLE external_sources ADD COLUMN summary_retry_at INTEGER;
