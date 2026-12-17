-- mandeta-devflow-v3 task 4: Agent Registry v3 (SPEC "Requisitos funcionais" 3, contract src/contracts/v3.ts).
-- A logical agent belongs to one project and references four separate registry entries: the runtime
-- (execution adapter), the worker that runs it, the model and the provider that serves the model.
-- Composite foreign keys keep each reference consistent: the worker must belong to the runtime and
-- the model to the provider. The V2 table agent_profiles is left untouched.
--
-- trust_level is registry state, not part of the V3 contract. A profile starts on probation and only
-- the operator changes it; capabilities that need a heavy agent are checked in the service layer.
-- revision counts profile writes for optimistic concurrency.

CREATE TABLE v3_providers (
  provider_id  TEXT    NOT NULL PRIMARY KEY CHECK (length(provider_id) BETWEEN 1 AND 128),
  display_name TEXT    NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE TABLE v3_models (
  model_id     TEXT    NOT NULL PRIMARY KEY CHECK (length(model_id) BETWEEN 1 AND 128),
  provider_id  TEXT    NOT NULL REFERENCES v3_providers(provider_id),
  display_name TEXT    NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  UNIQUE (model_id, provider_id)
);

CREATE TABLE v3_runtimes (
  runtime_id   TEXT    NOT NULL PRIMARY KEY CHECK (length(runtime_id) BETWEEN 1 AND 128),
  display_name TEXT    NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
);

CREATE TABLE v3_workers (
  worker_id    TEXT    NOT NULL PRIMARY KEY CHECK (length(worker_id) BETWEEN 1 AND 128),
  runtime_id   TEXT    NOT NULL REFERENCES v3_runtimes(runtime_id),
  display_name TEXT    NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  UNIQUE (worker_id, runtime_id)
);

CREATE TABLE v3_agent_profiles (
  project_slug      TEXT    NOT NULL REFERENCES projects(slug) ON DELETE CASCADE,
  agent_id          TEXT    NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128),
  contract_version  INTEGER NOT NULL DEFAULT 3 CHECK (contract_version = 3),
  display_name      TEXT    NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  capabilities_json TEXT    NOT NULL DEFAULT '[]'
                      CHECK (json_valid(capabilities_json) AND json_type(capabilities_json) = 'array'),
  runtime_id        TEXT    NOT NULL,
  worker_id         TEXT    NOT NULL,
  provider_id       TEXT    NOT NULL,
  model_id          TEXT    NOT NULL,
  enabled           INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  trust_level       TEXT    NOT NULL DEFAULT 'probation' CHECK (trust_level IN ('probation', 'light', 'heavy')),
  revision          INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at        INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  updated_at        INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  PRIMARY KEY (project_slug, agent_id),
  FOREIGN KEY (worker_id, runtime_id) REFERENCES v3_workers(worker_id, runtime_id),
  FOREIGN KEY (model_id, provider_id) REFERENCES v3_models(model_id, provider_id)
);

CREATE INDEX idx_v3_agent_profiles_discovery ON v3_agent_profiles (project_slug, enabled, agent_id);
CREATE INDEX idx_v3_agent_profiles_worker ON v3_agent_profiles (worker_id, runtime_id);
CREATE INDEX idx_v3_agent_profiles_model ON v3_agent_profiles (model_id, provider_id);
