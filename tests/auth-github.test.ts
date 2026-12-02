/**
 * Panel login with GitHub through the Worker's real fetch handler. GitHub's OAuth and REST
 * endpoints are faked; everything else (routing, cookies, session verification) is real.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAUTH_STATE_COOKIE } from "../src/auth-github";
import worker from "../src/index";
import { harness, type Harness } from "./fakes";

const ORIGIN = "https://devflow.test";
const ALLOWED_ID = 4242;
let h: Harness;
let githubUserId: number;
let tokenResponse: Record<string, unknown>;
let githubCalls: { url: string; body: string | null; auth: string | null }[];

beforeEach(() => {
  h = harness();
  githubUserId = ALLOWED_ID;
  tokenResponse = { access_token: "gho_test_access_token", token_type: "bearer" };
  githubCalls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const body = request.method === "POST" ? await request.text() : null;
    githubCalls.push({ url: request.url, body, auth: request.headers.get("Authorization") });
    if (request.url === "https://github.com/login/oauth/access_token") return Response.json(tokenResponse);
    if (request.url === "https://api.github.com/user") return Response.json({ id: githubUserId, login: "someone" });
    throw new Error(`unexpected outbound request to ${request.url}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const send = (path: string, cookie?: string): Promise<Response> =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, { headers: cookie === undefined ? {} : { Cookie: cookie } }) as Parameters<typeof worker.fetch>[0],
    h.env,
  );

const setCookies = (res: Response): string[] => res.headers.getSetCookie();
const cookieValue = (cookies: string[], name: string): string | undefined =>
  cookies.find((c) => c.startsWith(`${name}=`))?.split(";")[0]?.slice(name.length + 1);

/** Starts the flow and returns the state GitHub would echo back plus the cookie the browser holds. */
async function begin(): Promise<{ state: string; stateCookie: string }> {
  const res = await send("/api/auth/github/login");
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("Location") ?? "");
  const state = location.searchParams.get("state") ?? "";
  return { state, stateCookie: `${OAUTH_STATE_COOKIE}=${cookieValue(setCookies(res), OAUTH_STATE_COOKIE) ?? ""}` };
}

describe("GET /api/auth/github/login", () => {
  it("redirects to GitHub with client id, exact callback and a fresh state in a short-lived __Host- cookie", async () => {
    const res = await send("/api/auth/github/login");
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.origin + location.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe("test-oauth-client-id");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/github/callback`);
    expect(location.searchParams.get("allow_signup")).toBe("false");
    const state = location.searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThanOrEqual(40);

    const cookie = setCookies(res).find((c) => c.startsWith(`${OAUTH_STATE_COOKIE}=`)) ?? "";
    expect(cookie).toContain(`${OAUTH_STATE_COOKIE}=${state};`);
    for (const attr of ["Max-Age=600", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]) expect(cookie).toContain(attr);

    const again = new URL((await send("/api/auth/github/login")).headers.get("Location") ?? "");
    expect(again.searchParams.get("state")).not.toBe(state);
  });

  it("refuses to start when the OAuth app is not configured", async () => {
    h = { ...h, env: { ...h.env, GITHUB_OAUTH_CLIENT_ID: "" } };
    const res = await send("/api/auth/github/login");
    expect(res.headers.get("Location")).toBe("/?auth_error=not_configured");
  });
});

describe("GET /api/auth/github/callback", () => {
  it("logs in the allowed GitHub account: session cookie works and the GitHub token is not kept", async () => {
    const { state, stateCookie } = await begin();
    const res = await send(`/api/auth/github/callback?code=abc&state=${state}`, stateCookie);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");

    const cookies = setCookies(res);
    expect(cookies.find((c) => c.startsWith(`${OAUTH_STATE_COOKIE}=`))).toContain("Max-Age=0");
    const session = cookies.find((c) => c.startsWith("__Host-devflow_session=")) ?? "";
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=2592000"]) expect(session).toContain(attr);
    expect(cookies.join(";")).not.toContain("gho_test_access_token");

    const [exchange, user] = githubCalls;
    expect(JSON.parse(exchange?.body ?? "{}")).toMatchObject({
      client_id: "test-oauth-client-id",
      code: "abc",
      redirect_uri: `${ORIGIN}/api/auth/github/callback`,
    });
    expect(user?.auth).toBe("Bearer gho_test_access_token");

    const me = await send("/api/auth/me", session.split(";")[0]);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ success: true, data: { method: "session_cookie" } });
  });

  it("refuses any other GitHub account without issuing a session", async () => {
    githubUserId = ALLOWED_ID + 1;
    const { state, stateCookie } = await begin();
    const res = await send(`/api/auth/github/callback?code=abc&state=${state}`, stateCookie);
    expect(res.headers.get("Location")).toBe("/?auth_error=forbidden");
    expect(setCookies(res).some((c) => c.startsWith("__Host-devflow_session="))).toBe(false);
  });

  it.each([
    ["missing state cookie", (s: string) => ({ query: `code=abc&state=${s}`, cookie: undefined })],
    ["state mismatch", (s: string) => ({ query: `code=abc&state=${s}x`, cookie: "keep" })],
    ["missing code", (s: string) => ({ query: `state=${s}`, cookie: "keep" })],
  ])("rejects %s before contacting GitHub", async (_label, build) => {
    const { state, stateCookie } = await begin();
    const { query, cookie } = build(state);
    const res = await send(`/api/auth/github/callback?${query}`, cookie === "keep" ? stateCookie : cookie);
    expect(res.headers.get("Location")).toBe("/?auth_error=state");
    expect(githubCalls).toEqual([]);
  });

  it("handles the user cancelling on GitHub and a rejected code", async () => {
    const { state, stateCookie } = await begin();
    expect((await send(`/api/auth/github/callback?error=access_denied&state=${state}`, stateCookie)).headers.get("Location")).toBe(
      "/?auth_error=denied",
    );
    tokenResponse = { error: "bad_verification_code" };
    const res = await send(`/api/auth/github/callback?code=expired&state=${state}`, stateCookie);
    expect(res.headers.get("Location")).toBe("/?auth_error=state");
    expect(setCookies(res).some((c) => c.startsWith("__Host-devflow_session="))).toBe(false);
  });

  it.each(["incorrect_client_credentials", "redirect_uri_mismatch"])(
    "reports %s from GitHub as a server misconfiguration, not an expired attempt",
    async (error) => {
      tokenResponse = { error };
      const { state, stateCookie } = await begin();
      const res = await send(`/api/auth/github/callback?code=abc&state=${state}`, stateCookie);
      expect(res.headers.get("Location")).toBe("/?auth_error=not_configured");
      expect(setCookies(res).some((c) => c.startsWith("__Host-devflow_session="))).toBe(false);
    },
  );

  it("reports GitHub outages without leaking details", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("network down");
    });
    const { state, stateCookie } = await begin();
    const res = await send(`/api/auth/github/callback?code=abc&state=${state}`, stateCookie);
    expect(res.headers.get("Location")).toBe("/?auth_error=github_unavailable");
  });

  it("fails closed when the client secret is missing", async () => {
    const { state, stateCookie } = await begin();
    const { GITHUB_OAUTH_CLIENT_SECRET: _omitted, ...withoutSecret } = h.env;
    h = { ...h, env: withoutSecret as typeof h.env };
    const res = await send(`/api/auth/github/callback?code=abc&state=${state}`, stateCookie);
    expect(res.headers.get("Location")).toBe("/?auth_error=not_configured");
    expect(env.ALLOWED_GITHUB_USER_ID).toBe(String(ALLOWED_ID));
  });
});
