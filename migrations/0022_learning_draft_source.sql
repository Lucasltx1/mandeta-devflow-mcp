-- super-ai-model FR 6: the reviewer and the author's revision see the source a learning came from,
-- so facts can be checked against it instead of being invented. NULL for drafts held before this
-- migration and for skills.
ALTER TABLE learning_drafts ADD COLUMN source_excerpt TEXT
  CHECK (source_excerpt IS NULL OR length(source_excerpt) <= 2000);
