/**
 * Panel login with GitHub (OAuth App, authorization-code flow). Only one GitHub account is
 * accepted: the numeric user id in ALLOWED_GITHUB_USER_ID (ids never change or get reused,
 * unlike logins). On success the panel gets the same 30-day session cookie as the key login.
 *
 * - State: 32 random bytes in a short-lived __Host- cookie, compared in constant time on callback.
 * - The GitHub access token is used once to read /user and then discarded (never stored or logged).
 * - Failures redirect to "/?auth_error=<code>" with a fixed code; details only go to the logs.
 */
import { buildSessionCookie, readCookie, timingSafeEqualString } from "./auth";
import { ConfigError, requireSecret, requireVar, type AppEnv } from "./env";
import { logger } from "./logger";

const log = logger.child({ component: "auth-github" });

export const OAUTH_STATE_COOKIE = "__Host-devflow_oauth_state";
export const OAUTH_STATE_TTL_SEC = 600;
export const GITHUB_CALLBACK_PATH = "/api/auth/github/callback";
const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const USER_URL = "https://api.github.com/user";
const REQUEST_TIMEOUT_MS = 10_000;

export type GithubAuthEnv = Parameters<typeof buildSessionCookie>[0] &
  Pick<AppEnv, "GITHUB_OAUTH_CLIENT_ID" | "GITHUB_OAUTH_CLIENT_SECRET" | "ALLOWED_GITHUB_USER_ID">;

export type GithubAuthErrorCode = "state" | "denied" | "forbidden" | "github_unavailable" | "not_configured";

const stateCookie = (value: string, maxAge: number): string =>
  `${OAUTH_STATE_COOKIE}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;

function redirect(location: string, cookies: readonly string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

const failure = (code: GithubAuthErrorCode): Response => redirect(`/?auth_error=${code}`, [stateCookie("", 0)]);

function randomState(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function callbackUrl(request: Request): string {
  return `${new URL(request.url).origin}${GITHUB_CALLBACK_PATH}`;
}

function allowedUserId(env: GithubAuthEnv): string {
  const id = requireVar(env, "ALLOWED_GITHUB_USER_ID");
  if (!/^\d{1,20}$/.test(id)) throw new ConfigError("ALLOWED_GITHUB_USER_ID must be a numeric GitHub user id");
  return id;
}

/** GET /api/auth/github/login: sets the state cookie and redirects to GitHub. */
export function startGithubLogin(request: Request, env: GithubAuthEnv): Response {
  try {
    const clientId = requireVar(env, "GITHUB_OAUTH_CLIENT_ID");
    allowedUserId(env); // fail before sending the user to GitHub
    const state = randomState();
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", callbackUrl(request));
    url.searchParams.set("state", state);
    url.searchParams.set("allow_signup", "false");
    return redirect(url.toString(), [stateCookie(state, OAUTH_STATE_TTL_SEC)]);
  } catch (error) {
    log.error("github_login.misconfigured", { error });
    return failure("not_configured");
  }
}

async function exchangeCode(env: GithubAuthEnv, code: string, redirectUri: string): Promise<string | null> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "mandeta-devflow-mcp" },
    body: JSON.stringify({
      client_id: requireVar(env, "GITHUB_OAUTH_CLIENT_ID"),
      client_secret: requireSecret(env, "GITHUB_OAUTH_CLIENT_SECRET"),
      code,
      redirect_uri: redirectUri,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`token exchange failed with HTTP ${response.status}`);
  const body = (await response.json()) as { access_token?: unknown; error?: unknown };
  if (typeof body.access_token === "string" && body.access_token !== "") return body.access_token;
  const error = typeof body.error === "string" ? body.error : "unknown";
  log.warn("github_login.code_rejected", { error });
  // Wrong client secret / callback URL are server misconfiguration, not an expired attempt.
  if (error === "incorrect_client_credentials" || error === "redirect_uri_mismatch") {
    throw new ConfigError(`GitHub rejected the OAuth app configuration (${error})`);
  }
  return null;
}

async function fetchGithubUser(token: string): Promise<{ id: string; login: string }> {
  const response = await fetch(USER_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "mandeta-devflow-mcp",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GET /user failed with HTTP ${response.status}`);
  const user = (await response.json()) as { id?: unknown; login?: unknown };
  if (typeof user.id !== "number" || !Number.isSafeInteger(user.id)) throw new Error("GET /user returned no numeric id");
  return { id: String(user.id), login: typeof user.login === "string" ? user.login : "" };
}

/** GET /api/auth/github/callback: validates state, identifies the user, issues the session. */
export async function finishGithubLogin(request: Request, env: GithubAuthEnv): Promise<Response> {
  const params = new URL(request.url).searchParams;
  if (params.get("error") !== null) return failure("denied"); // user cancelled on GitHub
  const code = params.get("code") ?? "";
  const state = params.get("state") ?? "";
  const expected = readCookie(request, OAUTH_STATE_COOKIE) ?? "";
  if (code === "" || state === "" || expected === "" || !(await timingSafeEqualString(state, expected))) {
    log.warn("github_login.bad_state");
    return failure("state");
  }

  let allowedId: string;
  try {
    allowedId = allowedUserId(env);
    requireSecret(env, "SESSION_SECRET");
  } catch (error) {
    log.error("github_login.misconfigured", { error });
    return failure("not_configured");
  }

  let user: { id: string; login: string };
  try {
    const token = await exchangeCode(env, code, callbackUrl(request));
    if (token === null) return failure("state");
    user = await fetchGithubUser(token);
  } catch (error) {
    if (error instanceof ConfigError) {
      log.error("github_login.misconfigured", { error });
      return failure("not_configured");
    }
    log.error("github_login.github_failed", { error });
    return failure("github_unavailable");
  }

  if (!(await timingSafeEqualString(user.id, allowedId))) {
    log.warn("github_login.forbidden", { githubLogin: user.login });
    return failure("forbidden");
  }
  log.info("github_login.ok", { githubLogin: user.login });
  return redirect("/", [stateCookie("", 0), await buildSessionCookie(env)]);
}
