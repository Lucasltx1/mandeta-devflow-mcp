import type { AgentCoordinatorDO } from "./do/coordinator";

/**
 * Secrets set via `wrangler secret put` (and `.dev.vars` locally). They are not part of the
 * generated `Env` because wrangler types only sees `vars`; any of them may be missing at runtime,
 * so every consumer must go through `requireSecret` and fail closed.
 */
export interface AppSecrets {
  readonly MCP_AUTH_TOKEN?: string;
  readonly SESSION_SECRET?: string;
  readonly PANEL_MASTER_KEY?: string;
  readonly GITHUB_TOKEN?: string;
  readonly GITHUB_WEBHOOK_SECRET?: string;
  readonly GITHUB_OAUTH_CLIENT_SECRET?: string;
}

type ConfigVarName =
  | "ALLOWED_USER_EMAIL"
  | "CF_ACCESS_TEAM_DOMAIN"
  | "CF_ACCESS_AUD"
  | "GITHUB_REPO_OWNER"
  | "GITHUB_REPO_NAME"
  | "GITHUB_DEFAULT_BRANCH"
  | "GITHUB_OAUTH_CLIENT_ID"
  | "ALLOWED_GITHUB_USER_ID";

/**
 * Worker environment: generated bindings, with vars widened to `string` (the generated literal
 * types only reflect the empty defaults in wrangler.jsonc) and a typed Durable Object namespace.
 */
export type AppEnv = Omit<Env, ConfigVarName | "COORDINATOR_DO"> &
  Readonly<Record<ConfigVarName, string>> &
  AppSecrets & {
    readonly COORDINATOR_DO: DurableObjectNamespace<AgentCoordinatorDO>;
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
