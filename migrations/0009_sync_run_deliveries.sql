-- Queue redeliveries must not count twice toward sync completion.
ALTER TABLE sync_runs ADD COLUMN completed_delivery_ids TEXT NOT NULL DEFAULT '[]';
