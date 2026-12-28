/**
 * super-ai-model configuration, read from the Worker environment (devflow-cloud project
 * super-ai-model, task 1).
 *
 * Running inside the MCP Worker, the cycle uses the existing bindings: `AI` (Workers AI, the
 * primary provider, no API token), `VECTORIZE` and `DB`. Only the external fallback providers need
 * secrets, set with `wrangler secret put`; both are optional, and a provider without its key is
 * simply skipped by the gateway. Values never appear in errors or logs.
 *
 * Optional vars (strings, defaults in code):
 *   SUPER_AI_DAILY_TOKEN_LIMIT  per-agent daily token budget (0..100000000, default 60000),
 *                               copied to agent_budgets on first use: later changes need an UPDATE there
 *   SUPER_AI_REVIEW_MAX_ROUNDS  cross-review rounds before escalation (1..3, default 3)
 * Optional secrets:
 *   GROQ_API_KEY, OPENROUTER_API_KEY
 */
import { ConfigError, MIN_SECRET_LENGTH } from "../env";
import { MAX_DAILY_TOKEN_LIMIT, MAX_REVIEW_ROUNDS } from "./models";

/**
 * Workers Free gives the whole account 10,000 Neurons a day, shared with indexing and search. On
 * 2026-12-23 it ran out. At the list prices of that date, Hermes and argus at 60,000 tokens each use
 * about 5,200 (estimate: 12% output for Hermes, 20% for argus).
 */
export const DEFAULT_DAILY_TOKEN_LIMIT = 60_000;
const MAX_SECRET_LENGTH = 4096;
const DIGITS_RE = /^\d{1,12}$/;
// Printable ASCII only: provider keys never contain spaces or control characters.
const SECRET_CHARS_RE = /^[\x21-\x7e]+$/;

export interface SuperAiEnv {
  readonly SUPER_AI_DAILY_TOKEN_LIMIT?: string;
  readonly SUPER_AI_REVIEW_MAX_ROUNDS?: string;
  readonly GROQ_API_KEY?: string;
  readonly OPENROUTER_API_KEY?: string;
}

export type FallbackProvider = "groq" | "openrouter";

const PROVIDER_SECRET: Readonly<Record<FallbackProvider, keyof SuperAiEnv>> = {
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

export interface SuperAiConfig {
  readonly dailyTokenLimit: number;
  readonly reviewMaxRounds: number;
  /** Fallback providers whose key is configured, in fallback order. Names only, safe to log. */
  readonly fallbackProviders: readonly FallbackProvider[];
}

function readInt(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  const value = raw?.trim() ?? "";
  if (value === "") return fallback;
  if (!DIGITS_RE.test(value)) throw new ConfigError(`${name} must be an integer`);
  const parsed = Number(value);
  if (parsed < min || parsed > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return parsed;
}

/** A configured key, or null when unset. A key that is set but malformed is an error, not a skip. */
function readProviderKey(env: SuperAiEnv, name: keyof SuperAiEnv): string | null {
  const value = env[name]?.trim() ?? "";
  if (value === "") return null;
  if (value.length < MIN_SECRET_LENGTH || value.length > MAX_SECRET_LENGTH || !SECRET_CHARS_RE.test(value)) {
    throw new ConfigError(`Secret ${name} has an invalid format`);
  }
  return value;
}

export function loadSuperAiConfig(env: SuperAiEnv): SuperAiConfig {
  const fallbackProviders = (Object.keys(PROVIDER_SECRET) as FallbackProvider[]).filter(
    (provider) => readProviderKey(env, PROVIDER_SECRET[provider]) !== null,
  );
  return Object.freeze({
    dailyTokenLimit: readInt(
      env.SUPER_AI_DAILY_TOKEN_LIMIT,
      "SUPER_AI_DAILY_TOKEN_LIMIT",
      DEFAULT_DAILY_TOKEN_LIMIT,
      0,
      MAX_DAILY_TOKEN_LIMIT,
    ),
    reviewMaxRounds: readInt(
      env.SUPER_AI_REVIEW_MAX_ROUNDS,
      "SUPER_AI_REVIEW_MAX_ROUNDS",
      MAX_REVIEW_ROUNDS,
      1,
      MAX_REVIEW_ROUNDS,
    ),
    fallbackProviders: Object.freeze(fallbackProviders),
  });
}

/** The key for one fallback provider, or ConfigError naming the missing secret (never its value). */
export function requireProviderKey(env: SuperAiEnv, provider: FallbackProvider): string {
  const name = PROVIDER_SECRET[provider];
  const key = readProviderKey(env, name);
  if (key === null) throw new ConfigError(`Secret ${name} is not set`);
  return key;
}
