/**
 * Authentication for the single allowed user (docs/SPEC.md "Requisitos não funcionais").
 *
 * - Panel (`/`, `/api/*`): Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`, RS256 via team JWKS,
 *   `aud` = CF_ACCESS_AUD) locked to ALLOWED_USER_EMAIL, or a 30-day HttpOnly session cookie signed
 *   with HMAC-SHA256 (SESSION_SECRET) issued by the single-user login (ALLOWED_USER_EMAIL + PANEL_MASTER_KEY).
 * - MCP (`/mcp`): `Authorization: Bearer <MCP_AUTH_TOKEN>` compared in constant time, or an
 *   Access JWT from a Service Token (or from ALLOWED_USER_EMAIL).
 *
 * There is deliberately no registration flow: the only identity that can ever authenticate is
 * ALLOWED_USER_EMAIL. Every misconfiguration fails closed.
 */
import { ConfigError, requireSecret, requireVar, type AppEnv } from "./env";
import { logger } from "./logger";

export type AuthSurface = "panel" | "mcp";

export type Principal =
  | { readonly kind: "access_user"; readonly email: string }
  | { readonly kind: "access_service_token"; readonly clientId: string }
  | { readonly kind: "session"; readonly email: string; readonly expiresAt: number }
  | { readonly kind: "bearer" };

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

type AuthEnv = Pick<
  AppEnv,
  "ALLOWED_USER_EMAIL" | "CF_ACCESS_TEAM_DOMAIN" | "CF_ACCESS_AUD" | "MCP_AUTH_TOKEN" | "SESSION_SECRET" | "PANEL_MASTER_KEY"
>;

export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
export const SESSION_COOKIE_NAME = "__Host-devflow_session";
export const SESSION_TTL_SEC = 30 * 24 * 60 * 60;

const SESSION_VERSION = "v1";
const CLOCK_SKEW_SEC = 60;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_MIN_REFETCH_MS = 30 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const MAX_JWT_LENGTH = 16_384;
const MAX_COOKIE_VALUE_LENGTH = 1_024;
const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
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

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

function allowedEmail(env: AuthEnv): string {
  return normalizeEmail(requireVar(env, "ALLOWED_USER_EMAIL"));
}

// ---------------------------------------------------------------------------------------------
// Session cookie (HMAC-SHA256, 30 days)
// ---------------------------------------------------------------------------------------------

/** Signed session token: `v1.<b64url(email)>.<expSec>.<b64url(hmac)>`. */
export async function createSessionToken(
  secret: string,
  email: string,
  nowMs: number = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  const expSec = Math.floor(nowMs / 1000) + SESSION_TTL_SEC;
  const payload = `${SESSION_VERSION}.${base64UrlEncode(encoder.encode(normalizeEmail(email)))}.${expSec}`;
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return { token: `${payload}.${base64UrlEncode(sig)}`, expiresAt: expSec * 1000 };
}

/** Verifies signature (constant time via WebCrypto) and expiry. Returns the email or null. */
export async function verifySessionToken(
  secret: string,
  token: string,
  nowMs: number = Date.now(),
): Promise<{ email: string; expiresAt: number } | null> {
  if (token.length > MAX_COOKIE_VALUE_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [version, emailPart, expPart, sigPart] = parts as [string, string, string, string];
  if (version !== SESSION_VERSION || !/^\d{1,12}$/.test(expPart)) return null;
  const sig = base64UrlDecode(sigPart);
  const emailBytes = base64UrlDecode(emailPart);
  if (sig === null || emailBytes === null) return null;

  const key = await importHmacKey(secret);
  const valid = await crypto.subtle.verify("HMAC", key, sig, encoder.encode(`${version}.${emailPart}.${expPart}`));
  if (!valid) return null;

  const expSec = Number(expPart);
  const nowSec = Math.floor(nowMs / 1000);
  if (expSec <= nowSec || expSec > nowSec + SESSION_TTL_SEC + CLOCK_SKEW_SEC) return null;
  return { email: decoder.decode(emailBytes), expiresAt: expSec * 1000 };
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (header === null) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

/** `Set-Cookie` value for a fresh 30-day session. `__Host-` prefix forces Secure + Path=/ + no Domain. */
export async function buildSessionCookie(env: AuthEnv, nowMs: number = Date.now()): Promise<string> {
  const secret = requireSecret(env, "SESSION_SECRET");
  const { token } = await createSessionToken(secret, allowedEmail(env), nowMs);
  return `${SESSION_COOKIE_NAME}=${token}; Max-Age=${SESSION_TTL_SEC}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function buildClearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

/**
 * Single-user login check (no registration). Both comparisons always run, in constant time, and
 * any mismatch returns 403 without revealing which field was wrong.
 */
export async function verifyPanelLogin(env: AuthEnv, email: unknown, masterKey: unknown): Promise<AuthResult> {
  try {
    const expectedEmail = allowedEmail(env);
    const expectedKey = requireSecret(env, "PANEL_MASTER_KEY");
    requireSecret(env, "SESSION_SECRET");
    const emailInput = typeof email === "string" ? normalizeEmail(email) : "";
    const keyInput = typeof masterKey === "string" ? masterKey : "";
    const [emailOk, keyOk] = await Promise.all([
      timingSafeEqualString(emailInput, expectedEmail),
      timingSafeEqualString(keyInput, expectedKey),
    ]);
    if (!emailOk || !keyOk) {
      logger.warn("auth.login_rejected", { emailMatches: emailOk });
      return { ok: false, status: 403, error: "forbidden" };
    }
    return { ok: true, principal: { kind: "session", email: expectedEmail, expiresAt: Date.now() + SESSION_TTL_SEC * 1000 } };
  } catch (error) {
    return configFailure(error);
  }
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

async function authenticateAccess(
  env: AuthEnv,
  token: string,
  surface: AuthSurface,
  options: AuthOptions,
): Promise<AuthResult> {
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
    // Service tokens are machine credentials: only accepted on /mcp, never for the panel.
    if (surface === "mcp") return { ok: true, principal: { kind: "access_service_token", clientId: identity.clientId } };
    logger.warn("auth.service_token_on_panel");
    return { ok: false, status: 403, error: "forbidden" };
  }
  if (identity.email !== allowedEmail(env)) {
    logger.warn("auth.email_not_allowed", { surface });
    return { ok: false, status: 403, error: "forbidden" };
  }
  return { ok: true, principal: { kind: "access_user", email: identity.email } };
}

async function authenticateBearer(env: AuthEnv, authorization: string): Promise<AuthResult> {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  if (match === null) return { ok: false, status: 401, error: "unauthorized" };
  const expected = requireSecret(env, "MCP_AUTH_TOKEN");
  if (!(await timingSafeEqualString(match[1] ?? "", expected))) {
    logger.warn("auth.bearer_rejected");
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true, principal: { kind: "bearer" } };
}

async function authenticateSession(env: AuthEnv, cookie: string, nowMs: number): Promise<AuthResult> {
  const session = await verifySessionToken(requireSecret(env, "SESSION_SECRET"), cookie, nowMs);
  if (session === null) return { ok: false, status: 401, error: "unauthorized" };
  if (normalizeEmail(session.email) !== allowedEmail(env)) {
    // Validly signed but for an email that is no longer allowed (ALLOWED_USER_EMAIL changed).
    logger.warn("auth.email_not_allowed", { surface: "panel" });
    return { ok: false, status: 403, error: "forbidden" };
  }
  return { ok: true, principal: { kind: "session", email: session.email, expiresAt: session.expiresAt } };
}

/**
 * Authenticates a request for the given surface. Order:
 * - mcp:   Bearer (if an Authorization header is present it is decisive) → Access JWT → 401.
 * - panel: Access JWT (decisive when present and Access is configured) → session cookie → 401.
 * An `Cf-Access-Jwt-Assertion` header is ignored when Access is not configured, since it could be
 * forged by a client hitting the Worker directly.
 */
export async function authenticate(
  request: Request,
  env: AuthEnv,
  surface: AuthSurface,
  options: AuthOptions = {},
): Promise<AuthResult> {
  const nowMs = options.now ?? Date.now();
  try {
    allowedEmail(env); // fail closed when the single allowed identity is not configured
    const accessToken = request.headers.get(ACCESS_JWT_HEADER);
    const useAccess = accessToken !== null && accessToken !== "" && accessConfigured(env);

    if (surface === "mcp") {
      const authorization = request.headers.get("Authorization");
      if (authorization !== null) return await authenticateBearer(env, authorization);
      if (useAccess) return await authenticateAccess(env, accessToken, surface, { ...options, now: nowMs });
      return { ok: false, status: 401, error: "unauthorized" };
    }

    if (useAccess) return await authenticateAccess(env, accessToken, surface, { ...options, now: nowMs });
    const cookie = readCookie(request, SESSION_COOKIE_NAME);
    if (cookie !== null && cookie !== "") return await authenticateSession(env, cookie, nowMs);
    return { ok: false, status: 401, error: "unauthorized" };
  } catch (error) {
    return configFailure(error);
  }
}

/** JSON error response for a failed AuthResult (never echoes credentials). */
export function authErrorResponse(result: Extract<AuthResult, { ok: false }>, surface: AuthSurface): Response {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  if (result.status === 401 && surface === "mcp") headers.set("WWW-Authenticate", 'Bearer realm="mcp"');
  return new Response(JSON.stringify({ success: false, data: null, error: result.error }), {
    status: result.status,
    headers,
  });
}
