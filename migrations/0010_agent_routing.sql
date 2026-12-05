ALTER TABLE agent_profiles ADD COLUMN routing_enabled INTEGER NOT NULL DEFAULT 1 CHECK (routing_enabled IN (0, 1));
