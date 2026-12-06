ALTER TABLE tasks ADD COLUMN website_security INTEGER NOT NULL DEFAULT 0 CHECK (website_security IN (0, 1));
