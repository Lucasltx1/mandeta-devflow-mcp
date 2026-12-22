import type { AgentCoordinatorDO } from "./do/coordinator";
import type { ProviderCircuitDO } from "./do/provider-circuit";

/**
 * Secrets set via `wrangler secret put` (and `.dev.vars` locally). They are not part of the
 * generated `Env` because wrangler types only sees `vars`; any of them may be missing at runtime,
 * so every consumer must go through `requireSecret` and fail closed.
 */
export interface AppSecrets {
  readonly MCP_AUTH_TOKEN?: string;
  readonly MCP_READ_ONLY_TOKEN?: string;
  /** JSON object `{ "<family>": "<token>" }`: one bearer per agent family (see src/auth.ts). */
  readonly MCP_AGENT_TOKENS?: string;
  /** Bearer of the orchestrator on /v3/orchestrator/* only (src/run-routes.ts). */
  readonly V3_ORCHESTRATOR_TOKEN?: string;
  readonly GITHUB_TOKEN?: string;
  readonly GITHUB_WEBHOOK_SECRET?: string;
}

type ConfigVarName =
  | "ALLOWED_USER_EMAIL"
  | "CF_ACCESS_TEAM_DOMAIN"
  | "CF_ACCESS_AUD"
  | "ORCHESTRATOR_URL"
  | "GITHUB_REPO_OWNER"
  | "GITHUB_REPO_NAME"
  | "GITHUB_DEFAULT_BRANCH";

/**
 * Worker environment: generated bindings, with vars widened to `string` (the generated literal
 * types only reflect the empty defaults in wrangler.jsonc) and a typed Durable Object namespace.
 */
export type AppEnv = Omit<Env, ConfigVarName | "COORDINATOR_DO" | "PROVIDER_CIRCUIT_DO" | "ROUTER"> &
  Readonly<Record<ConfigVarName, string>> &
  AppSecrets & {
    readonly COORDINATOR_DO: DurableObjectNamespace<AgentCoordinatorDO>;
    readonly PROVIDER_CIRCUIT_DO: DurableObjectNamespace<ProviderCircuitDO>;
    /** Optional Service Binding to the extensao-mcp router; absent until that Worker is deployed. */
    readonly ROUTER?: Fetcher;
    readonly ROUTER_ADMIN_TOKEN?: string;
    /** Same bearer as in Render; without it the daily check and the V3 runs are off (src/services/orchestrator-client.ts). */
    readonly ORCHESTRATOR_AUTH_TOKEN?: string;
    /** Only "true" lets new V3 runs start (docs/adr/ADR-006-first-v3-run.md). */
    readonly V3_RUNS_ENABLED?: string;
    /** Days to keep V3 artifacts; unset keeps them forever (docs/adr/ADR-007-artifact-retention.md). */
    readonly V3_ARTIFACT_RETENTION_DAYS?: string;
  };

export type SecretName = keyof AppSecrets;

/** Minimum length for secrets used as HMAC keys or bearer tokens. */
export const MIN_SECRET_LENGTH = 32;

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** Returns a secret or throws `ConfigError` (never includes the value in the message). */
export function requireSecret(env: AppSecrets, name: SecretName): string {
  const value = env[name];
  if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(`Secret ${name} is missing or shorter than ${MIN_SECRET_LENGTH} chars`);
  }
  return value;
}

/** Returns a non-empty, trimmed config var or throws `ConfigError`. */
export function requireVar<K extends ConfigVarName>(env: Readonly<Record<K, string>>, name: K): string {
  const value = env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`Config var ${name} is not set`);
  }
  return value.trim();
}
