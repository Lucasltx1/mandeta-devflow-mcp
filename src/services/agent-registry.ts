/**
 * Agent Registry v3 (mandeta-devflow-v3 task 4; SPEC "Requisitos funcionais" 3).
 *
 * Keeps the logical agent of a project apart from what runs it: the runtime (execution adapter),
 * the worker, the model and the provider. Profiles follow the V3 contract (src/contracts/v3.ts);
 * trust_level is registry state outside the contract. A profile starts on probation, only the
 * operator changes its trust level, and an enabled profile may hold a capability from
 * HEAVY_CAPABILITIES only while its trust level is heavy (V2 lets only heavy agents review or split).
 *
 * Schema: migrations/0019_agent_registry_v3.sql. Composite foreign keys keep a worker inside its
 * runtime and a model inside its provider; this module checks the same rules first so callers get
 * a precise ServiceError instead of a constraint failure.
 */
import { z } from "zod";
import { AgentProfileSchema, CONTRACT_VERSION, type AgentProfile } from "../contracts/v3";
import { ServiceError, invalid, withoutCredential } from "./errors";

type RegistryEnv = { readonly DB: D1Database };

export const TRUST_LEVELS = ["probation", "light", "heavy"] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

/** Capabilities an enabled profile may hold only at trust level heavy. */
export const HEAVY_CAPABILITIES: ReadonlySet<string> = new Set(["review", "split"]);

export const DEFAULT_DISCOVERY_LIMIT = 50;
export const MAX_DISCOVERY_LIMIT = 200;

const id = AgentProfileSchema.shape.agentId;
const displayName = AgentProfileSchema.shape.displayName;

const ProviderInputSchema = z.strictObject({ providerId: id, displayName, enabled: z.boolean().default(true) });
const ModelInputSchema = z.strictObject({ modelId: id, providerId: id, displayName, enabled: z.boolean().default(true) });
const RuntimeInputSchema = z.strictObject({ runtimeId: id, displayName, enabled: z.boolean().default(true) });
const WorkerInputSchema = z.strictObject({ workerId: id, runtimeId: id, displayName, enabled: z.boolean().default(true) });

export type ProviderInput = z.input<typeof ProviderInputSchema>;
export type ModelInput = z.input<typeof ModelInputSchema>;
export type RuntimeInput = z.input<typeof RuntimeInputSchema>;
export type WorkerInput = z.input<typeof WorkerInputSchema>;

/** A stored profile: the contract object as is, plus registry metadata kept outside it. */
export interface RegisteredAgentProfile {
  readonly profile: AgentProfile;
  readonly trustLevel: TrustLevel;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface DiscoveryQuery {
  readonly capability?: string;
  readonly minTrustLevel?: TrustLevel;
  readonly limit?: number;
}

type ProfileRow = {
  project_slug: string;
  agent_id: string;
  display_name: string;
  capabilities_json: string;
  runtime_id: string;
  worker_id: string;
  provider_id: string;
  model_id: string;
  enabled: number;
  trust_level: TrustLevel;
  revision: number;
  created_at: number;
  updated_at: number;
};

const PROFILE_COLUMNS =
  "project_slug, agent_id, display_name, capabilities_json, runtime_id, worker_id, provider_id, model_id, enabled, trust_level, revision, created_at, updated_at";

function parse<T>(schema: z.ZodType<T>, input: unknown, what: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const path = issue && issue.path.length > 0 ? issue.path.join(".") : what;
  throw invalid(`${what}: ${path} ${issue?.message ?? "is invalid"}`);
}

function toProfile(row: ProfileRow): RegisteredAgentProfile {
  return {
    profile: {
      version: CONTRACT_VERSION,
      projectId: row.project_slug,
      agentId: row.agent_id,
      displayName: row.display_name,
      capabilities: JSON.parse(row.capabilities_json) as string[],
      runtimeId: row.runtime_id,
      modelId: row.model_id,
      providerId: row.provider_id,
      workerId: row.worker_id,
      enabled: row.enabled === 1,
    },
    trustLevel: row.trust_level,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function heavyCapabilities(capabilities: readonly string[]): string[] {
  return capabilities.filter((capability) => HEAVY_CAPABILITIES.has(capability));
}

/** Maps a constraint failure that slipped past the checks (a concurrent write) to a ServiceError. */
async function guarded<T>(write: () => Promise<T>, what: string): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("FOREIGN KEY constraint failed")) throw new ServiceError("not_found", `${what} references an entry that no longer exists`);
    if (message.includes("UNIQUE constraint failed")) throw new ServiceError("conflict", `${what} was registered concurrently; read it and retry`);
    throw error;
  }
}

/** Creates or updates a provider. */
export async function registerProvider(env: RegistryEnv, input: ProviderInput): Promise<void> {
  const value = parse(ProviderInputSchema, input, "provider");
  withoutCredential(value.displayName, "displayName");
  await env.DB.prepare(
    `INSERT INTO v3_providers (provider_id, display_name, enabled, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (provider_id) DO UPDATE SET display_name = excluded.display_name, enabled = excluded.enabled, updated_at = excluded.updated_at`,
  )
    .bind(value.providerId, value.displayName, value.enabled ? 1 : 0, Date.now())
    .run();
}

/** Creates or updates a runtime (execution adapter). */
export async function registerRuntime(env: RegistryEnv, input: RuntimeInput): Promise<void> {
  const value = parse(RuntimeInputSchema, input, "runtime");
  withoutCredential(value.displayName, "displayName");
  await env.DB.prepare(
    `INSERT INTO v3_runtimes (runtime_id, display_name, enabled, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (runtime_id) DO UPDATE SET display_name = excluded.display_name, enabled = excluded.enabled, updated_at = excluded.updated_at`,
  )
    .bind(value.runtimeId, value.displayName, value.enabled ? 1 : 0, Date.now())
    .run();
}

/** Creates or updates a model. A model never moves to another provider: profiles point at the pair. */
export async function registerModel(env: RegistryEnv, input: ModelInput): Promise<void> {
  const value = parse(ModelInputSchema, input, "model");
  withoutCredential(value.displayName, "displayName");
  await registerChild(env, {
    what: `model '${value.modelId}'`,
    parent: { table: "v3_providers", column: "provider_id", id: value.providerId, label: "provider" },
    sql: `INSERT INTO v3_models (model_id, provider_id, display_name, enabled, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
          ON CONFLICT (model_id) DO UPDATE SET display_name = excluded.display_name, enabled = excluded.enabled, updated_at = excluded.updated_at
          WHERE v3_models.provider_id = excluded.provider_id
          RETURNING model_id`,
    binds: [value.modelId, value.providerId, value.displayName, value.enabled ? 1 : 0, Date.now()],
  });
}

/** Creates or updates a worker. A worker never moves to another runtime: profiles point at the pair. */
export async function registerWorker(env: RegistryEnv, input: WorkerInput): Promise<void> {
  const value = parse(WorkerInputSchema, input, "worker");
  withoutCredential(value.displayName, "displayName");
  await registerChild(env, {
    what: `worker '${value.workerId}'`,
    parent: { table: "v3_runtimes", column: "runtime_id", id: value.runtimeId, label: "runtime" },
    sql: `INSERT INTO v3_workers (worker_id, runtime_id, display_name, enabled, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
          ON CONFLICT (worker_id) DO UPDATE SET display_name = excluded.display_name, enabled = excluded.enabled, updated_at = excluded.updated_at
          WHERE v3_workers.runtime_id = excluded.runtime_id
          RETURNING worker_id`,
    binds: [value.workerId, value.runtimeId, value.displayName, value.enabled ? 1 : 0, Date.now()],
  });
}

interface ChildWrite {
  readonly what: string;
  readonly parent: { readonly table: "v3_providers" | "v3_runtimes"; readonly column: string; readonly id: string; readonly label: string };
  readonly sql: string;
  readonly binds: readonly (string | number)[];
}

async function registerChild(env: RegistryEnv, write: ChildWrite): Promise<void> {
  const { parent } = write;
  const exists = await env.DB.prepare(`SELECT 1 AS x FROM ${parent.table} WHERE ${parent.column} = ?1`).bind(parent.id).first();
  if (exists === null) throw new ServiceError("not_found", `${parent.label} '${parent.id}' is not registered`);
  const row = await guarded(() => env.DB.prepare(write.sql).bind(...write.binds).first(), write.what);
  if (row === null) throw new ServiceError("conflict", `${write.what} belongs to another ${parent.label}`);
}

/**
 * Registers a new profile, or updates one when `expectedRevision` matches the stored revision.
 * Every reference must exist and be consistent (worker in runtime, model in provider).
 */
export async function registerAgentProfile(
  env: RegistryEnv,
  input: unknown,
  options: { readonly expectedRevision?: number } = {},
): Promise<RegisteredAgentProfile> {
  const profile = parse(AgentProfileSchema, input, "agent profile");
  const { expectedRevision } = options;
  checkProfileInput(profile, expectedRevision);
  const write = checkProfileWrite(profile, await checkReferences(env, profile), expectedRevision);
  const statement = prepareProfileWrite(env.DB, write, expectedRevision);
  const row = await guarded(() => statement.first<ProfileRow>(), write.what);
  return profileWriteResult(row, write, expectedRevision);
}

function checkProfileInput(profile: AgentProfile, expectedRevision: number | undefined): void {
  withoutCredential(profile.displayName, "displayName");
  if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
    throw invalid("expectedRevision must be a positive integer");
  }
}

/** Refuses a write that the stored profile (null when new) does not allow. */
function checkProfileWrite(profile: AgentProfile, current: ProfileRow | null, expectedRevision: number | undefined): ProfileWrite {
  // The contract allows repeats; the registry stores each capability once, sorted.
  const capabilities = [...new Set(profile.capabilities)].sort();
  const needsHeavy = profile.enabled ? heavyCapabilities(capabilities) : [];
  const trust = current?.trust_level ?? "probation";
  if (needsHeavy.length > 0 && trust !== "heavy") {
    throw new ServiceError("forbidden", `an enabled profile with ${needsHeavy.join(", ")} needs trust level heavy; '${profile.agentId}' is ${trust}`, {
      trustLevel: trust,
    });
  }

  const write: ProfileWrite = {
    profile, capabilities, needsHeavy: needsHeavy.length > 0, what: `agent '${profile.agentId}' in project '${profile.projectId}'`,
  };
  if (current === null) {
    if (expectedRevision !== undefined) throw new ServiceError("not_found", `${write.what} is not registered`);
    return write;
  }
  if (expectedRevision === undefined) {
    throw new ServiceError("conflict", `${write.what} is already registered; send expectedRevision ${current.revision} to update it`, {
      revision: current.revision,
    });
  }
  if (current.revision !== expectedRevision) throw staleRevision(write, expectedRevision);
  return write;
}

/**
 * Registers or updates a profile together with whatever it runs on. A provider, model, runtime or
 * worker that is missing is created, named by its ID. One that exists is left as it is: other
 * projects may use it, so this never renames or re-enables it. The caller checks that the project exists.
 */
export async function registerAgentWithComponents(
  env: RegistryEnv,
  input: AgentProfile,
  options: { readonly expectedRevision?: number } = {},
): Promise<RegisteredAgentProfile> {
  const profile = parse(AgentProfileSchema, input, "agent profile");
  const { providerId, modelId, runtimeId, workerId } = profile;
  const { expectedRevision } = options;
  checkProfileInput(profile, expectedRevision);
  for (const [field, value] of Object.entries({ providerId, modelId, runtimeId, workerId })) withoutCredential(value, field);

  // Check first for precise errors. The profile constraints and revision are enforced again in D1.
  const [current, worker, model] = await Promise.all([
    env.DB.prepare(`SELECT ${PROFILE_COLUMNS} FROM v3_agent_profiles WHERE project_slug = ?1 AND agent_id = ?2`)
      .bind(profile.projectId, profile.agentId).first<ProfileRow>(),
    env.DB.prepare("SELECT runtime_id FROM v3_workers WHERE worker_id = ?1").bind(workerId).first<{ runtime_id: string }>(),
    env.DB.prepare("SELECT provider_id FROM v3_models WHERE model_id = ?1").bind(modelId).first<{ provider_id: string }>(),
  ]);
  if (worker !== null && worker.runtime_id !== runtimeId) throw invalid(`worker '${workerId}' belongs to runtime '${worker.runtime_id}', not '${runtimeId}'`);
  if (model !== null && model.provider_id !== providerId) throw invalid(`model '${modelId}' belongs to provider '${model.provider_id}', not '${providerId}'`);
  const write = checkProfileWrite(profile, current, expectedRevision);

  // A conflicting profile INSERT rolls back the batch. A stale UPDATE succeeds with no rows,
  // so the component INSERTs must use the same revision and trust check as the UPDATE.
  const guard = expectedRevision === undefined ? "1" : `EXISTS (SELECT 1 FROM v3_agent_profiles WHERE ${PROFILE_UPDATE_TARGET})`;
  const target = expectedRevision === undefined ? [] : profileUpdateTarget(write, expectedRevision);
  const component = (insert: string, ...values: string[]) =>
    env.DB.prepare(`${insert} WHERE ${guard} ON CONFLICT DO NOTHING`).bind(...values, ...target);

  const results = await guarded(() => env.DB.batch<ProfileRow>([
    component("INSERT INTO v3_providers (provider_id, display_name) SELECT ?1, ?1", providerId),
    component("INSERT INTO v3_models (model_id, provider_id, display_name) SELECT ?1, ?2, ?1", modelId, providerId),
    component("INSERT INTO v3_runtimes (runtime_id, display_name) SELECT ?1, ?1", runtimeId),
    component("INSERT INTO v3_workers (worker_id, runtime_id, display_name) SELECT ?1, ?2, ?1", workerId, runtimeId),
    prepareProfileWrite(env.DB, write, expectedRevision),
  ]), write.what);
  return profileWriteResult(results.at(-1)?.results[0], write, expectedRevision);
}

interface ProfileWrite {
  readonly profile: AgentProfile;
  readonly capabilities: readonly string[];
  readonly needsHeavy: boolean;
  readonly what: string;
}

const staleRevision = (write: ProfileWrite, expectedRevision: number): ServiceError =>
  new ServiceError("conflict", `${write.what} changed since revision ${expectedRevision}; read it and retry`);

function profileValues({ profile, capabilities }: ProfileWrite) {
  return [
    profile.projectId,
    profile.agentId,
    profile.displayName,
    JSON.stringify(capabilities),
    profile.runtimeId,
    profile.workerId,
    profile.providerId,
    profile.modelId,
    profile.enabled ? 1 : 0,
    Date.now(),
  ] as const;
}

const PROFILE_UPDATE_TARGET = "project_slug = ? AND agent_id = ? AND revision = ? AND (? = 0 OR trust_level = 'heavy')";

function profileUpdateTarget({ profile, needsHeavy }: ProfileWrite, expectedRevision: number) {
  return [profile.projectId, profile.agentId, expectedRevision, needsHeavy ? 1 : 0] as const;
}

function prepareProfileWrite(db: D1Database, write: ProfileWrite, expectedRevision: number | undefined): D1PreparedStatement {
  const values = profileValues(write);
  if (expectedRevision === undefined) {
    return db.prepare(
      `INSERT INTO v3_agent_profiles (project_slug, agent_id, display_name, capabilities_json, runtime_id, worker_id, provider_id, model_id, enabled, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10) RETURNING ${PROFILE_COLUMNS}`,
    ).bind(...values);
  }
  const [, , ...fields] = values;
  return db.prepare(
    `UPDATE v3_agent_profiles
     SET display_name = ?, capabilities_json = ?, runtime_id = ?, worker_id = ?, provider_id = ?, model_id = ?,
         enabled = ?, updated_at = ?, revision = revision + 1
     WHERE ${PROFILE_UPDATE_TARGET}
     RETURNING ${PROFILE_COLUMNS}`,
  ).bind(...fields, ...profileUpdateTarget(write, expectedRevision));
}

function profileWriteResult(row: ProfileRow | null | undefined, write: ProfileWrite, expectedRevision: number | undefined): RegisteredAgentProfile {
  if (row != null) return toProfile(row);
  if (expectedRevision !== undefined) throw staleRevision(write, expectedRevision);
  throw new Error(`insert of ${write.what} returned no row`);
}

/** Validates the references of a profile and returns its stored row, or null when it is new. */
async function checkReferences(env: RegistryEnv, profile: AgentProfile): Promise<ProfileRow | null> {
  const [project, runtime, worker, provider, model, current] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare("SELECT 1 AS x FROM projects WHERE slug = ?1").bind(profile.projectId),
    env.DB.prepare("SELECT 1 AS x FROM v3_runtimes WHERE runtime_id = ?1").bind(profile.runtimeId),
    env.DB.prepare("SELECT runtime_id FROM v3_workers WHERE worker_id = ?1").bind(profile.workerId),
    env.DB.prepare("SELECT 1 AS x FROM v3_providers WHERE provider_id = ?1").bind(profile.providerId),
    env.DB.prepare("SELECT provider_id FROM v3_models WHERE model_id = ?1").bind(profile.modelId),
    env.DB.prepare(`SELECT ${PROFILE_COLUMNS} FROM v3_agent_profiles WHERE project_slug = ?1 AND agent_id = ?2`).bind(
      profile.projectId,
      profile.agentId,
    ),
  ]);
  const first = (result: D1Result<Record<string, unknown>> | undefined) => result?.results[0];
  if (first(project) === undefined) throw new ServiceError("not_found", `project '${profile.projectId}' does not exist`);
  if (first(runtime) === undefined) throw new ServiceError("not_found", `runtime '${profile.runtimeId}' is not registered`);
  if (first(provider) === undefined) throw new ServiceError("not_found", `provider '${profile.providerId}' is not registered`);
  const workerRow = first(worker);
  if (workerRow === undefined) throw new ServiceError("not_found", `worker '${profile.workerId}' is not registered`);
  if (workerRow.runtime_id !== profile.runtimeId) {
    throw invalid(`worker '${profile.workerId}' belongs to runtime '${String(workerRow.runtime_id)}', not '${profile.runtimeId}'`);
  }
  const modelRow = first(model);
  if (modelRow === undefined) throw new ServiceError("not_found", `model '${profile.modelId}' is not registered`);
  if (modelRow.provider_id !== profile.providerId) {
    throw invalid(`model '${profile.modelId}' belongs to provider '${String(modelRow.provider_id)}', not '${profile.providerId}'`);
  }
  return (first(current) as ProfileRow | undefined) ?? null;
}

export async function getAgentProfile(env: RegistryEnv, projectId: string, agentId: string): Promise<RegisteredAgentProfile | null> {
  const row = await env.DB.prepare(`SELECT ${PROFILE_COLUMNS} FROM v3_agent_profiles WHERE project_slug = ?1 AND agent_id = ?2`)
    .bind(parse(id, projectId, "projectId"), parse(id, agentId, "agentId"))
    .first<ProfileRow>();
  return row === null ? null : toProfile(row);
}

/**
 * Enabled profiles of a project whose runtime, worker, model and provider are all enabled,
 * optionally narrowed by capability and minimum trust level. Ordered by agent id, so the same
 * registry state always yields the same list.
 */
export async function discoverAgents(env: RegistryEnv, projectId: string, query: DiscoveryQuery = {}): Promise<RegisteredAgentProfile[]> {
  const project = parse(id, projectId, "projectId");
  const capability = query.capability === undefined ? null : parse(id, query.capability, "capability");
  const minTrust = query.minTrustLevel ?? "probation";
  const minRank = TRUST_LEVELS.indexOf(minTrust);
  if (minRank < 0) throw invalid(`minTrustLevel must be one of: ${TRUST_LEVELS.join(", ")}`);
  const limit = query.limit ?? DEFAULT_DISCOVERY_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DISCOVERY_LIMIT) {
    throw invalid(`limit must be an integer between 1 and ${MAX_DISCOVERY_LIMIT}`);
  }

  const { results } = await env.DB.prepare(
    `SELECT ${PROFILE_COLUMNS.split(", ").map((column) => `p.${column}`).join(", ")}
     FROM v3_agent_profiles p
     JOIN v3_runtimes r ON r.runtime_id = p.runtime_id AND r.enabled = 1
     JOIN v3_workers w ON w.worker_id = p.worker_id AND w.runtime_id = p.runtime_id AND w.enabled = 1
     JOIN v3_providers v ON v.provider_id = p.provider_id AND v.enabled = 1
     JOIN v3_models m ON m.model_id = p.model_id AND m.provider_id = p.provider_id AND m.enabled = 1
     WHERE p.project_slug = ?1 AND p.enabled = 1
       AND (?2 IS NULL OR EXISTS (SELECT 1 FROM json_each(p.capabilities_json) WHERE json_each.value = ?2))
       AND p.trust_level IN (SELECT value FROM json_each(?3))
     ORDER BY p.agent_id
     LIMIT ?4`,
  )
    .bind(project, capability, JSON.stringify(TRUST_LEVELS.slice(minRank)), limit)
    .all<ProfileRow>();
  return results.map(toProfile);
}

/**
 * Operator-only. Changes a profile's trust level; a demotion below heavy is refused while the
 * profile is enabled with a capability from HEAVY_CAPABILITIES.
 */
export async function setAgentTrustLevel(
  env: RegistryEnv,
  input: { readonly projectId: string; readonly agentId: string; readonly trustLevel: TrustLevel },
  actor: { readonly operator: boolean },
): Promise<RegisteredAgentProfile> {
  if (!actor.operator) throw new ServiceError("forbidden", "only the operator can change an agent's trust level");
  const project = parse(id, input.projectId, "projectId");
  const agent = parse(id, input.agentId, "agentId");
  const trustLevel = parse(z.enum(TRUST_LEVELS), input.trustLevel, "trustLevel");
  const row = await env.DB.prepare(
    `UPDATE v3_agent_profiles SET trust_level = ?3, revision = revision + 1, updated_at = ?4
     WHERE project_slug = ?1 AND agent_id = ?2
       AND (?3 = 'heavy' OR enabled = 0 OR NOT EXISTS (
         SELECT 1 FROM json_each(capabilities_json) WHERE json_each.value IN (SELECT value FROM json_each(?5))))
     RETURNING ${PROFILE_COLUMNS}`,
  )
    .bind(project, agent, trustLevel, Date.now(), JSON.stringify([...HEAVY_CAPABILITIES]))
    .first<ProfileRow>();
  if (row !== null) return toProfile(row);
  const exists = await getAgentProfile(env, project, agent);
  if (exists === null) throw new ServiceError("not_found", `agent '${agent}' is not registered in project '${project}'`);
  throw new ServiceError("conflict", `'${agent}' is enabled with ${heavyCapabilities(exists.profile.capabilities).join(", ")}; disable it or remove those capabilities before lowering its trust level`);
}
