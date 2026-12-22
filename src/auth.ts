/**
 * Authentication for `/mcp` (docs/SPEC.md "Requisitos não funcionais"): `Authorization: Bearer
 * <MCP_AUTH_TOKEN>` compared in constant time, or a Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`,
 * RS256 via team JWKS, `aud` = CF_ACCESS_AUD) from a Service Token or from ALLOWED_USER_EMAIL.
 *
 * There is deliberately no registration flow: the only identity that can ever authenticate is
 * ALLOWED_USER_EMAIL. Every misconfiguration fails closed.
 */
import { ConfigError, MIN_SECRET_LENGTH, requireSecret, requireVar, type AppEnv } from "./env";
import { logger } from "./logger";

export type Principal =
  | { readonly kind: "access_user"; readonly email: string }
  | { readonly kind: "access_service_token"; readonly clientId: string }
  | { readonly kind: "bearer" }
  | { readonly kind: "read_only_bearer" }
  /** Agent-bound bearer (MCP_AGENT_TOKENS): may only act as `agent` or its subagents, never as operator. */
  | { readonly kind: "agent_bearer"; readonly agent: string };

export type AuthFailureStatus = 401 | 403 | 500;

export type AuthResult =
  | { readonly ok: true; readonly principal: Principal }
  | { readonly ok: false; readonly status: AuthFailureStatus; readonly error: string };

export interface AuthOptions {
  /** Current time in ms (injectable for tests). */
  readonly now?: number;
  /** fetch used to download the Access JWKS (injectable for tests). */
  readonly fetcher?: typeof fetch;
}

type AuthEnv = Pick<AppEnv, "ALLOWED_USER_EMAIL" | "CF_ACCESS_TEAM_DOMAIN" | "CF_ACCESS_AUD" | "MCP_AUTH_TOKEN" | "MCP_READ_ONLY_TOKEN" | "MCP_AGENT_TOKENS" | "V3_ORCHESTRATOR_TOKEN">;

export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
const CLOCK_SKEW_SEC = 60;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_MIN_REFETCH_MS = 30 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const MAX_JWT_LENGTH = 16_384;
/** Agent family ids accepted as MCP_AGENT_TOKENS keys (no subagent suffix: a token covers its subagents). */
const AGENT_FAMILY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function base64UrlDecode(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = base64UrlDecode(segment);
  if (bytes === null) return null;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(bytes));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Constant-time string comparison. Both inputs are hashed first so the comparison does not leak
 * the length of the expected value.
 */
export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

function allowedEmail(env: AuthEnv): string {
  return normalizeEmail(requireVar(env, "ALLOWED_USER_EMAIL"));
}

// ---------------------------------------------------------------------------------------------
// Cloudflare Access JWT (RS256 + JWKS)
// ---------------------------------------------------------------------------------------------

interface RsaJwk {
  readonly kid: string;
  readonly kty: "RSA";
  readonly n: string;
  readonly e: string;
}

interface JwksCacheEntry {
  keys: ReadonlyMap<string, RsaJwk>;
  fetchedAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();

/** Test hook: clears the module-level JWKS cache. */
export function resetJwksCache(): void {
  jwksCache.clear();
}

/** Accepts `team.cloudflareaccess.com` or `https://team.cloudflareaccess.com/`; returns the host. */
export function normalizeTeamDomain(raw: string): string {
  const host = raw.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/+$/, "");
  if (!HOSTNAME_RE.test(host)) throw new ConfigError("CF_ACCESS_TEAM_DOMAIN is not a valid hostname");
  return host;
}

function parseJwks(body: unknown): Map<string, RsaJwk> {
  const keys = new Map<string, RsaJwk>();
  const list = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(list)) return keys;
  for (const item of list) {
    const k = item as Partial<Record<string, unknown>>;
    if (k.kty === "RSA" && typeof k.kid === "string" && typeof k.n === "string" && typeof k.e === "string") {
      keys.set(k.kid, { kid: k.kid, kty: "RSA", n: k.n, e: k.e });
    }
  }
  return keys;
}

async function fetchJwks(teamHost: string, fetcher: typeof fetch, nowMs: number): Promise<JwksCacheEntry> {
  const response = await fetcher(`https://${teamHost}/cdn-cgi/access/certs`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`JWKS fetch failed with HTTP ${response.status}`);
  const entry = { keys: parseJwks(await response.json()), fetchedAt: nowMs };
  if (entry.keys.size === 0) throw new Error("JWKS has no usable RSA keys");
  jwksCache.set(teamHost, entry);
  return entry;
}

async function getSigningKey(
  teamHost: string,
  kid: string,
  fetcher: typeof fetch,
  nowMs: number,
): Promise<RsaJwk | null> {
  let entry = jwksCache.get(teamHost);
  if (entry === undefined || nowMs - entry.fetchedAt > JWKS_CACHE_TTL_MS) {
    entry = await fetchJwks(teamHost, fetcher, nowMs);
  }
  const key = entry.keys.get(kid);
  if (key !== undefined) return key;
  // Unknown kid: keys may have rotated. Refetch, but not more than once per JWKS_MIN_REFETCH_MS.
  if (nowMs - entry.fetchedAt < JWKS_MIN_REFETCH_MS) return null;
  return (await fetchJwks(teamHost, fetcher, nowMs)).keys.get(kid) ?? null;
}

export type AccessIdentity =
  | { readonly kind: "user"; readonly email: string }
  | { readonly kind: "service_token"; readonly clientId: string };

/** Verifies an Access JWT. Returns null for any invalid token; throws ConfigError if Access is misconfigured. */
export async function verifyAccessJwt(
  env: AuthEnv,
  token: string,
  options: AuthOptions = {},
): Promise<AccessIdentity | null> {
  const nowMs = options.now ?? Date.now();
  const fetcher = options.fetcher ?? fetch;
  const teamHost = normalizeTeamDomain(requireVar(env, "CF_ACCESS_TEAM_DOMAIN"));
  const audience = requireVar(env, "CF_ACCESS_AUD");

  if (token.length > MAX_JWT_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, sigPart] = parts as [string, string, string];
  const header = decodeJsonSegment(headerPart);
  const payload = decodeJsonSegment(payloadPart);
  const signature = base64UrlDecode(sigPart);
  if (header === null || payload === null || signature === null) return null;
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

  const jwk = await getSigningKey(teamHost, header.kid, fetcher, nowMs);
  if (jwk === null) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature,
    encoder.encode(`${headerPart}.${payloadPart}`),
  );
  if (!valid) return null;

  const nowSec = Math.floor(nowMs / 1000);
  const aud = payload.aud;
  const audOk = Array.isArray(aud) ? aud.includes(audience) : aud === audience;
  if (!audOk) return null;
  if (payload.iss !== `https://${teamHost}`) return null;
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SEC <= nowSec) return null;
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SEC > nowSec) return null;

  if (typeof payload.email === "string" && payload.email !== "") {
    return { kind: "user", email: normalizeEmail(payload.email) };
  }
  if (typeof payload.common_name === "string" && payload.common_name !== "") {
    return { kind: "service_token", clientId: payload.common_name };
  }
  return null;
}

function accessConfigured(env: AuthEnv): boolean {
  return env.CF_ACCESS_TEAM_DOMAIN.trim() !== "" && env.CF_ACCESS_AUD.trim() !== "";
}

// ---------------------------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------------------------

function configFailure(error: unknown): AuthResult {
  if (error instanceof ConfigError) {
    logger.error("auth.misconfigured", { error });
    return { ok: false, status: 500, error: "auth_not_configured" };
  }
  throw error;
}

async function authenticateAccess(env: AuthEnv, token: string, options: AuthOptions): Promise<AuthResult> {
  let identity: AccessIdentity | null;
  try {
    identity = await verifyAccessJwt(env, token, options);
  } catch (error) {
    if (error instanceof ConfigError) return configFailure(error);
    logger.error("auth.access_jwks_error", { error });
    return { ok: false, status: 401, error: "unauthorized" };
  }
  if (identity === null) return { ok: false, status: 401, error: "unauthorized" };
  if (identity.kind === "service_token") {
    return { ok: true, principal: { kind: "access_service_token", clientId: identity.clientId } };
  }
  if (identity.email !== allowedEmail(env)) {
    logger.warn("auth.email_not_allowed");
    return { ok: false, status: 403, error: "forbidden" };
  }
  return { ok: true, principal: { kind: "access_user", email: identity.email } };
}

/**
 * Decoded object keys of a JSON text, in order and with repeats. JSON.parse keeps only the last
 * duplicate, which would hide an earlier value from validation. Assumes `raw` already parsed.
 */
function jsonObjectKeys(raw: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== '"') {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < raw.length && raw[end] !== '"') end += raw[end] === "\\" ? 2 : 1;
    const literal = raw.slice(i, end + 1);
    i = end + 1;
    while (i < raw.length && /\s/.test(raw[i] ?? "")) i += 1;
    if (raw[i] === ":") keys.push(JSON.parse(literal) as string);
  }
  return keys;
}

/**
 * Parses MCP_AGENT_TOKENS (`{"claude": "<token>", "codex": "<token>"}`). Any malformed entry is a
 * ConfigError: a typo must not silently turn an agent token into "unknown token" or worse.
 */
export function parseAgentTokens(raw: string): ReadonlyMap<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError("MCP_AGENT_TOKENS is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError("MCP_AGENT_TOKENS must be a JSON object of family -> token");
  }
  const keys = jsonObjectKeys(raw);
  if (new Set(keys).size !== keys.length) throw new ConfigError("MCP_AGENT_TOKENS has a duplicated family key");
  const tokens = new Map<string, string>();
  for (const [family, token] of Object.entries(parsed)) {
    if (!AGENT_FAMILY_RE.test(family)) throw new ConfigError("MCP_AGENT_TOKENS has an invalid family key");
    if (typeof token !== "string" || token.length < MIN_SECRET_LENGTH) {
      throw new ConfigError(`MCP_AGENT_TOKENS tokens must be strings of at least ${MIN_SECRET_LENGTH} chars`);
    }
    tokens.set(family, token);
  }
  if (tokens.size === 0) throw new ConfigError("MCP_AGENT_TOKENS is empty");
  return tokens;
}

interface BearerSecrets {
  readonly operator: string;
  readonly readOnly: string | null;
  readonly agents: ReadonlyMap<string, string>;
}

/**
 * Every bearer value that is set (operator, read-only, agents, orchestrator), so free text can be checked for a
 * pasted token. Unlike loadBearerSecrets it never throws: an Access-only install (no
 * MCP_AUTH_TOKEN) or a malformed MCP_AGENT_TOKENS must not break operator calls authenticated
 * another way. Callers must never log or echo the values.
 */
export function configuredBearers(env: AuthEnv): readonly string[] {
  // Only values that could ever authenticate (requireSecret / parseAgentTokens rules): a blank or
  // short entry would otherwise refuse every reason containing a space or a short word.
  const usable = (value: unknown): value is string => typeof value === "string" && value.length >= MIN_SECRET_LENGTH && !/\s/.test(value);
  const found = [env.MCP_AUTH_TOKEN, env.MCP_READ_ONLY_TOKEN, env.V3_ORCHESTRATOR_TOKEN].filter(usable);
  if (typeof env.MCP_AGENT_TOKENS === "string") {
    try {
      const parsed: unknown = JSON.parse(env.MCP_AGENT_TOKENS);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        for (const value of Object.values(parsed)) if (usable(value)) found.push(value);
      }
    } catch {
      // Malformed: bearer auth already answers 500 auth_not_configured; nothing to collect here.
    }
  }
  return found;
}

/** True when the value of `name` is also another variable, secret or agent token of this Worker. */
export function isReusedSecret(env: AuthEnv, name: string): boolean {
  const { [name]: value, ...others } = env as Readonly<Record<string, unknown>>;
  return Object.values(others).includes(value) || (typeof value === "string" && configuredBearers(others as AuthEnv).includes(value));
}

/**
 * Loads every bearer secret and fails closed unless all of them are distinct, also from the
 * orchestrator's: its holder must not get the permissions of a bearer.
 */
function loadBearerSecrets(env: AuthEnv): BearerSecrets {
  const operator = requireSecret(env, "MCP_AUTH_TOKEN");
  const readOnly = env.MCP_READ_ONLY_TOKEN === undefined ? null : requireSecret(env, "MCP_READ_ONLY_TOKEN");
  const agents = env.MCP_AGENT_TOKENS === undefined ? new Map<string, string>() : parseAgentTokens(env.MCP_AGENT_TOKENS);
  const orchestrator = env.V3_ORCHESTRATOR_TOKEN ? [env.V3_ORCHESTRATOR_TOKEN] : [];
  const all = [operator, ...(readOnly === null ? [] : [readOnly]), ...agents.values(), ...orchestrator];
  if (new Set(all).size !== all.length) throw new ConfigError("MCP bearer and orchestrator tokens must be distinct");
  return { operator, readOnly, agents };
}

async function authenticateBearer(env: AuthEnv, authorization: string): Promise<AuthResult> {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  if (match === null) return { ok: false, status: 401, error: "unauthorized" };
  const presented = match[1] ?? "";
  const secrets = loadBearerSecrets(env);
  if (secrets.readOnly !== null && (await timingSafeEqualString(presented, secrets.readOnly))) {
    return { ok: true, principal: { kind: "read_only_bearer" } };
  }
  let agent: string | null = null;
  // Compare against every agent token (no early exit), so timing does not reveal which family matched.
  for (const [family, token] of secrets.agents) {
    if (await timingSafeEqualString(presented, token)) agent = family;
  }
  if (agent !== null) return { ok: true, principal: { kind: "agent_bearer", agent } };
  if (await timingSafeEqualString(presented, secrets.operator)) {
    return { ok: true, principal: { kind: "bearer" } };
  }
  logger.warn("auth.bearer_rejected");
  return { ok: false, status: 401, error: "unauthorized" };
}

/**
 * Authenticates an `/mcp` request: Bearer (if an Authorization header is present it is decisive)
 * → Access JWT → 401. An `Cf-Access-Jwt-Assertion` header is ignored when Access is not
 * configured, since it could be forged by a client hitting the Worker directly.
 */
export async function authenticate(request: Request, env: AuthEnv, options: AuthOptions = {}): Promise<AuthResult> {
  const nowMs = options.now ?? Date.now();
  try {
    allowedEmail(env); // fail closed when the single allowed identity is not configured
    const authorization = request.headers.get("Authorization");
    if (authorization !== null) return await authenticateBearer(env, authorization);
    const accessToken = request.headers.get(ACCESS_JWT_HEADER);
    if (accessToken !== null && accessToken !== "" && accessConfigured(env)) {
      return await authenticateAccess(env, accessToken, { ...options, now: nowMs });
    }
    return { ok: false, status: 401, error: "unauthorized" };
  } catch (error) {
    return configFailure(error);
  }
}

/** JSON error response for a failed AuthResult (never echoes credentials). */
export function authErrorResponse(result: Extract<AuthResult, { ok: false }>): Response {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  if (result.status === 401) headers.set("WWW-Authenticate", 'Bearer realm="mcp"');
  return new Response(JSON.stringify({ success: false, data: null, error: result.error }), {
    status: result.status,
    headers,
  });
}
