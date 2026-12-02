import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCESS_JWT_HEADER,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SEC,
  authErrorResponse,
  authenticate,
  buildSessionCookie,
  createSessionToken,
  resetJwksCache,
  timingSafeEqualString,
  verifyPanelLogin,
} from "../src/auth";
import { GitHubClient } from "../src/github/client";
import { ProtectedBranchError, type IndexJobMessage } from "../src/github/types";
import {
  FILES_PER_MESSAGE,
  buildIndexJobs,
  collectFileChanges,
  handleGithubWebhook,
  verifyWebhookSignature,
} from "../src/github/webhook";

// ---------------------------------------------------------------------------------------------
// Fixtures (test-only placeholder values; no real credential)
// ---------------------------------------------------------------------------------------------

const ALLOWED = "owner@example.com";
const TEAM = "team.cloudflareaccess.com";
const AUD = "test-aud-0123456789";
const MCP_TOKEN = "t".repeat(40);
const SESSION_SECRET = "s".repeat(40);
const MASTER_KEY = "m".repeat(40);
const WEBHOOK_SECRET = "w".repeat(40);
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);

const authEnv = {
  ALLOWED_USER_EMAIL: ALLOWED,
  CF_ACCESS_TEAM_DOMAIN: TEAM,
  CF_ACCESS_AUD: AUD,
  MCP_AUTH_TOKEN: MCP_TOKEN,
  SESSION_SECRET,
  PANEL_MASTER_KEY: MASTER_KEY,
};
const noAccessEnv = { ...authEnv, CF_ACCESS_TEAM_DOMAIN: "", CF_ACCESS_AUD: "" };

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (value: unknown): string => b64url(enc.encode(JSON.stringify(value)));

let signingKey: CryptoKeyPair;
let foreignKey: CryptoKeyPair;
let jwks: { keys: JsonWebKey[] };

async function rsaKeyPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
}

async function signJwt(
  claims: Record<string, unknown>,
  options: { key?: CryptoKey; kid?: string; alg?: string } = {},
): Promise<string> {
  const header = b64urlJson({ alg: options.alg ?? "RS256", kid: options.kid ?? "k1", typ: "JWT" });
  const payload = b64urlJson(claims);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", options.key ?? signingKey.privateKey, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

const baseClaims = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  aud: [AUD],
  iss: `https://${TEAM}`,
  exp: NOW_SEC + 600,
  iat: NOW_SEC,
  email: ALLOWED,
  ...overrides,
});

const jwksFetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
  Response.json(jwks),
) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

function req(headers: Record<string, string> = {}): Request {
  return new Request("https://devflow.example.com/api/status", { headers });
}

beforeAll(async () => {
  signingKey = await rsaKeyPair();
  foreignKey = await rsaKeyPair();
  const jwk = (await crypto.subtle.exportKey("jwk", signingKey.publicKey)) as JsonWebKey;
  jwks = { keys: [{ ...jwk, kid: "k1", kty: "RSA" } as JsonWebKey] };
});

beforeEach(() => {
  resetJwksCache();
  jwksFetcher.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------
// Constant-time comparison + MCP bearer
// ---------------------------------------------------------------------------------------------

describe("timingSafeEqualString", () => {
  it("returns true only for identical strings, regardless of length differences", async () => {
    expect(await timingSafeEqualString("abc", "abc")).toBe(true);
    expect(await timingSafeEqualString("abc", "abd")).toBe(false);
    expect(await timingSafeEqualString("abc", "abcd")).toBe(false);
    expect(await timingSafeEqualString("", "x")).toBe(false);
  });

  it("delegates to crypto.subtle.timingSafeEqual on fixed-length digests", async () => {
    const spy = vi.spyOn(crypto.subtle, "timingSafeEqual");
    await timingSafeEqualString("short", "a much longer value");
    expect(spy).toHaveBeenCalledTimes(1);
    const [a, b] = spy.mock.calls[0] as [ArrayBuffer, ArrayBuffer];
    expect(a.byteLength).toBe(32);
    expect(b.byteLength).toBe(32);
  });
});

describe("authenticate(/mcp) with Bearer token", () => {
  it("accepts the exact MCP_AUTH_TOKEN", async () => {
    const result = await authenticate(req({ Authorization: `Bearer ${MCP_TOKEN}` }), authEnv, "mcp", { now: NOW });
    expect(result).toEqual({ ok: true, principal: { kind: "bearer" } });
  });

  it("compares the bearer token in constant time", async () => {
    const spy = vi.spyOn(crypto.subtle, "timingSafeEqual");
    await authenticate(req({ Authorization: `Bearer ${MCP_TOKEN}` }), authEnv, "mcp", { now: NOW });
    expect(spy).toHaveBeenCalled();
  });

  it.each([
    ["wrong token", `Bearer ${"x".repeat(40)}`],
    ["token prefix", `Bearer ${MCP_TOKEN.slice(0, 10)}`],
    ["token with suffix", `Bearer ${MCP_TOKEN}x`],
    ["non-bearer scheme", `Basic ${MCP_TOKEN}`],
    ["empty bearer", "Bearer "],
  ])("rejects %s with 401", async (_name, header) => {
    const result = await authenticate(req({ Authorization: header }), authEnv, "mcp", { now: NOW });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects a request without credentials and advertises Bearer auth", async () => {
    const result = await authenticate(req(), authEnv, "mcp", { now: NOW });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const response = authErrorResponse(result, "mcp");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect(await response.text()).not.toContain(MCP_TOKEN);
  });

  it("fails closed (500) when MCP_AUTH_TOKEN is missing or too short", async () => {
    const result = await authenticate(req({ Authorization: "Bearer anything" }), { ...authEnv, MCP_AUTH_TOKEN: "short" }, "mcp", {
      now: NOW,
    });
    expect(result).toMatchObject({ ok: false, status: 500, error: "auth_not_configured" });
  });

  it("fails closed (500) when ALLOWED_USER_EMAIL is not configured", async () => {
    const result = await authenticate(req({ Authorization: `Bearer ${MCP_TOKEN}` }), { ...authEnv, ALLOWED_USER_EMAIL: "" }, "mcp", {
      now: NOW,
    });
    expect(result).toMatchObject({ ok: false, status: 500 });
  });
});

// ---------------------------------------------------------------------------------------------
// Cloudflare Access JWT (Cf-Access-Jwt-Assertion) locked to ALLOWED_USER_EMAIL
// ---------------------------------------------------------------------------------------------

describe("authenticate with Cf-Access-Jwt-Assertion", () => {
  const run = async (token: string, surface: "panel" | "mcp" = "panel", e = authEnv) =>
    authenticate(req({ [ACCESS_JWT_HEADER]: token }), e, surface, { now: NOW, fetcher: jwksFetcher });

  it("accepts a valid JWT for ALLOWED_USER_EMAIL and fetches the team JWKS", async () => {
    const result = await run(await signJwt(baseClaims()));
    expect(result).toEqual({ ok: true, principal: { kind: "access_user", email: ALLOWED } });
    expect(String(jwksFetcher.mock.calls[0]?.[0])).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
  });

  it("matches the allowed email case-insensitively", async () => {
    const result = await run(await signJwt(baseClaims({ email: "Owner@Example.COM" })));
    expect(result.ok).toBe(true);
  });

  it("returns 403 for a validly signed JWT of another email (no self-registration)", async () => {
    const result = await run(await signJwt(baseClaims({ email: "intruder@example.com" })));
    expect(result).toEqual({ ok: false, status: 403, error: "forbidden" });
  });

  it("returns 403 for another email on /mcp too", async () => {
    const result = await run(await signJwt(baseClaims({ email: "intruder@example.com" })), "mcp");
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it.each<[string, Record<string, unknown>]>([
    ["wrong audience", { aud: ["other-aud"] }],
    ["wrong issuer", { iss: "https://evil.cloudflareaccess.com" }],
    ["expired token", { exp: NOW_SEC - 3600 }],
    ["missing exp", { exp: undefined }],
    ["not yet valid", { nbf: NOW_SEC + 3600 }],
    ["no identity claim", { email: undefined }],
  ])("returns 401 for %s", async (_name, overrides) => {
    const result = await run(await signJwt(baseClaims(overrides)));
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("returns 401 for a JWT signed by an unknown key", async () => {
    const result = await run(await signJwt(baseClaims(), { key: foreignKey.privateKey }));
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("returns 401 for alg=none / non-RS256 tokens", async () => {
    const good = await signJwt(baseClaims());
    const [, payload] = good.split(".");
    const none = `${b64urlJson({ alg: "none", kid: "k1" })}.${payload}.`;
    expect(await run(none)).toMatchObject({ ok: false, status: 401 });
    expect(await run(await signJwt(baseClaims(), { alg: "HS256" }))).toMatchObject({ ok: false, status: 401 });
  });

  it("returns 401 for a tampered payload", async () => {
    const [h, , s] = (await signJwt(baseClaims())).split(".");
    const forged = `${h}.${b64urlJson(baseClaims({ email: ALLOWED, exp: NOW_SEC + 999_999 }))}.${s}`;
    expect(await run(forged)).toMatchObject({ ok: false, status: 401 });
  });

  it("returns 401 (not 500) when the JWKS endpoint fails", async () => {
    const failing = vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const result = await authenticate(req({ [ACCESS_JWT_HEADER]: await signJwt(baseClaims()) }), authEnv, "panel", {
      now: NOW,
      fetcher: failing,
    });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("accepts a service token only on /mcp, never on the panel", async () => {
    const token = await signJwt(baseClaims({ email: undefined, common_name: "client-id.access" }));
    expect(await run(token, "mcp")).toEqual({ ok: true, principal: { kind: "access_service_token", clientId: "client-id.access" } });
    expect(await run(token, "panel")).toMatchObject({ ok: false, status: 403 });
  });

  it("ignores the Access header when Access is not configured (header could be forged)", async () => {
    const result = await run(await signJwt(baseClaims()), "panel", noAccessEnv);
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(jwksFetcher).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Single-user login + 30-day HttpOnly session cookie
// ---------------------------------------------------------------------------------------------

describe("panel login and session cookie", () => {
  it("issues an HttpOnly; Secure; SameSite=Lax cookie valid for 30 days", async () => {
    const cookie = await buildSessionCookie(authEnv, NOW);
    expect(SESSION_TTL_SEC).toBe(30 * 24 * 60 * 60);
    expect(cookie.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);
    expect(cookie).toContain(`Max-Age=${SESSION_TTL_SEC}`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain(SESSION_SECRET);
  });

  const cookieHeader = async (nowMs: number, email = ALLOWED, secret = SESSION_SECRET): Promise<string> => {
    const { token } = await createSessionToken(secret, email, nowMs);
    return `other=1; ${SESSION_COOKIE_NAME}=${token}`;
  };

  it("authenticates the panel with a fresh session cookie", async () => {
    const result = await authenticate(req({ Cookie: await cookieHeader(NOW) }), noAccessEnv, "panel", { now: NOW });
    expect(result).toMatchObject({ ok: true, principal: { kind: "session", email: ALLOWED } });
  });

  it("keeps the session valid for the whole 30 days without re-login", async () => {
    const at = NOW + (SESSION_TTL_SEC - 60) * 1000;
    const result = await authenticate(req({ Cookie: await cookieHeader(NOW) }), noAccessEnv, "panel", { now: at });
    expect(result.ok).toBe(true);
  });

  it("rejects the session after 30 days", async () => {
    const at = NOW + (SESSION_TTL_SEC + 1) * 1000;
    const result = await authenticate(req({ Cookie: await cookieHeader(NOW) }), noAccessEnv, "panel", { now: at });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects a cookie signed with another secret or tampered", async () => {
    const forged = await cookieHeader(NOW, ALLOWED, "x".repeat(40));
    expect(await authenticate(req({ Cookie: forged }), noAccessEnv, "panel", { now: NOW })).toMatchObject({ status: 401 });

    const { token } = await createSessionToken(SESSION_SECRET, ALLOWED, NOW);
    const [v, email, exp, sig] = token.split(".");
    const extended = `${v}.${email}.${Number(exp) + 86_400}.${sig}`;
    const result = await authenticate(req({ Cookie: `${SESSION_COOKIE_NAME}=${extended}` }), noAccessEnv, "panel", { now: NOW });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("returns 403 for a validly signed session of another email", async () => {
    const result = await authenticate(req({ Cookie: await cookieHeader(NOW, "intruder@example.com") }), noAccessEnv, "panel", {
      now: NOW,
    });
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("does not accept the session cookie on /mcp", async () => {
    const result = await authenticate(req({ Cookie: await cookieHeader(NOW) }), noAccessEnv, "mcp", { now: NOW });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("logs in only with ALLOWED_USER_EMAIL + master key", async () => {
    expect((await verifyPanelLogin(authEnv, " OWNER@example.com ", MASTER_KEY)).ok).toBe(true);
    expect(await verifyPanelLogin(authEnv, "intruder@example.com", MASTER_KEY)).toMatchObject({ ok: false, status: 403 });
    expect(await verifyPanelLogin(authEnv, ALLOWED, "wrong-key")).toMatchObject({ ok: false, status: 403 });
    expect(await verifyPanelLogin(authEnv, undefined, undefined)).toMatchObject({ ok: false, status: 403 });
  });

  it("fails closed (500) when the master key or session secret is not configured", async () => {
    expect(await verifyPanelLogin({ ...authEnv, PANEL_MASTER_KEY: "" }, ALLOWED, "")).toMatchObject({ status: 500 });
    expect(await verifyPanelLogin({ ...authEnv, SESSION_SECRET: "short" }, ALLOWED, MASTER_KEY)).toMatchObject({ status: 500 });
  });
});

// ---------------------------------------------------------------------------------------------
// GitHub webhook HMAC-SHA256
// ---------------------------------------------------------------------------------------------

async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

describe("verifyWebhookSignature", () => {
  const body = '{"zen":"ok"}';

  it("accepts the correct sha256 HMAC (case-insensitive hex)", async () => {
    const header = await sign(WEBHOOK_SECRET, body);
    expect(await verifyWebhookSignature(WEBHOOK_SECRET, enc.encode(body), header)).toBe(true);
    expect(await verifyWebhookSignature(WEBHOOK_SECRET, enc.encode(body), header.toUpperCase().replace("SHA256", "sha256"))).toBe(true);
  });

  it.each([
    ["missing header", null],
    ["sha1 scheme", "sha1=0123456789abcdef0123456789abcdef01234567"],
    ["truncated hex", "sha256=abcd"],
    ["non-hex", `sha256=${"z".repeat(64)}`],
  ])("rejects %s", async (_name, header) => {
    expect(await verifyWebhookSignature(WEBHOOK_SECRET, enc.encode(body), header)).toBe(false);
  });

  it("rejects a signature made with another secret or over another body", async () => {
    expect(await verifyWebhookSignature(WEBHOOK_SECRET, enc.encode(body), await sign("o".repeat(40), body))).toBe(false);
    expect(await verifyWebhookSignature(WEBHOOK_SECRET, enc.encode(`${body} `), await sign(WEBHOOK_SECRET, body))).toBe(false);
  });
});

describe("handleGithubWebhook", () => {
  const AFTER = "a".repeat(40);
  const sent: IndexJobMessage[][] = [];
  const queue = {
    sendBatch: vi.fn(async (msgs: Iterable<{ body: IndexJobMessage }>) => {
      sent.push([...msgs].map((m) => m.body));
    }),
  } as unknown as Queue<IndexJobMessage>;
  const webhookEnv = () => ({
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_REPO_OWNER: "acme",
    GITHUB_REPO_NAME: "widgets",
    GITHUB_DEFAULT_BRANCH: "main",
    DB: env.DB,
    INDEX_QUEUE: queue,
  });

  const pushPayload = (overrides: Record<string, unknown> = {}) => ({
    ref: "refs/heads/main",
    after: AFTER,
    repository: { full_name: "acme/widgets" },
    commits: [{ added: ["src/a.ts"], modified: ["README.md"], removed: [] }],
    ...overrides,
  });

  async function deliver(payload: unknown, opts: { event?: string; signature?: string | null } = {}): Promise<Response> {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { "X-GitHub-Event": opts.event ?? "push", "Content-Type": "application/json" };
    const sig = opts.signature === undefined ? await sign(WEBHOOK_SECRET, body) : opts.signature;
    if (sig !== null) headers["X-Hub-Signature-256"] = sig;
    return handleGithubWebhook(new Request("https://devflow.example.com/webhooks/github", { method: "POST", body, headers }), webhookEnv());
  }

  const syncRunCount = async (): Promise<number> =>
    (await env.DB.prepare("SELECT count(*) AS n FROM sync_runs WHERE commit_sha = ?1").bind(AFTER).first<{ n: number }>())?.n ?? 0;

  beforeEach(() => {
    sent.length = 0;
    (queue.sendBatch as ReturnType<typeof vi.fn>).mockClear();
  });

  it("returns 401 for a missing or invalid signature without touching D1 or the queue", async () => {
    const before = await syncRunCount();
    expect((await deliver(pushPayload(), { signature: null })).status).toBe(401);
    expect((await deliver(pushPayload(), { signature: await sign("o".repeat(40), "{}") })).status).toBe(401);
    expect(await syncRunCount()).toBe(before);
    expect(queue.sendBatch).not.toHaveBeenCalled();
  });

  it("returns 500 (fail closed) when GITHUB_WEBHOOK_SECRET is not configured", async () => {
    const body = JSON.stringify(pushPayload());
    const res = await handleGithubWebhook(
      new Request("https://x/webhooks/github", { method: "POST", body, headers: { "X-Hub-Signature-256": await sign(WEBHOOK_SECRET, body) } }),
      { ...webhookEnv(), GITHUB_WEBHOOK_SECRET: "" },
    );
    expect(res.status).toBe(500);
  });

  it("answers ping with 200 and ignores other events with 202", async () => {
    expect((await deliver({ zen: "hi" }, { event: "ping" })).status).toBe(200);
    const res = await deliver({ action: "opened" }, { event: "issues" });
    expect(res.status).toBe(202);
    expect(queue.sendBatch).not.toHaveBeenCalled();
  });

  it("records a webhook sync_run and enqueues index jobs for a push to the default branch", async () => {
    const res = await deliver(pushPayload());
    expect(res.status).toBe(202);
    const body = (await res.json()) as { data: { syncRunId: number; upserts: number } };
    expect(body.data.upserts).toBe(2);
    const run = await env.DB.prepare('SELECT "trigger", status, files_total FROM sync_runs WHERE id = ?1')
      .bind(body.data.syncRunId)
      .first<{ trigger: string; status: string; files_total: number }>();
    expect(run).toEqual({ trigger: "webhook", status: "queued", files_total: 2 });
    expect(sent.flat()).toEqual([
      { type: "index_files", syncRunId: body.data.syncRunId, commitSha: AFTER, upserts: ["src/a.ts", "README.md"], deletes: [] },
    ]);
  });

  it.each([
    ["another branch", { ref: "refs/heads/feature/x" }],
    ["another repository", { repository: { full_name: "evil/widgets" } }],
    ["branch deletion", { deleted: true }],
  ])("ignores a push to %s (202, nothing enqueued)", async (_name, overrides) => {
    const res = await deliver(pushPayload(overrides));
    expect(res.status).toBe(202);
    expect(queue.sendBatch).not.toHaveBeenCalled();
  });

  it("rejects an invalid `after` sha with 400", async () => {
    expect((await deliver(pushPayload({ after: "not-a-sha" }))).status).toBe(400);
  });
});

describe("collectFileChanges / buildIndexJobs", () => {
  it("keeps the last action per path and drops unsafe paths", () => {
    const changes = collectFileChanges([
      { added: ["a.ts", "../etc/passwd"], modified: [], removed: [] },
      { added: [], modified: [], removed: ["a.ts", "b.ts"] },
      { added: ["b.ts"], modified: [42], removed: [] },
    ]);
    expect(changes).toEqual({ upserts: ["b.ts"], deletes: ["a.ts"] });
  });

  it(`splits jobs into messages of at most ${FILES_PER_MESSAGE} paths`, () => {
    const upserts = Array.from({ length: FILES_PER_MESSAGE + 3 }, (_, i) => `f${i}.ts`);
    const jobs = buildIndexJobs(7, "c".repeat(40), { upserts, deletes: ["gone.ts"] });
    expect(jobs).toHaveLength(2);
    expect(jobs[0]?.upserts).toHaveLength(FILES_PER_MESSAGE);
    expect(jobs[1]).toMatchObject({ upserts: upserts.slice(FILES_PER_MESSAGE), deletes: ["gone.ts"], syncRunId: 7 });
  });
});

// ---------------------------------------------------------------------------------------------
// Guardrail: no direct writes to the default branch
// ---------------------------------------------------------------------------------------------

describe("GitHubClient default-branch guardrail", () => {
  const ghEnv = { GITHUB_TOKEN: "g".repeat(40), GITHUB_REPO_OWNER: "acme", GITHUB_REPO_NAME: "widgets", GITHUB_DEFAULT_BRANCH: "main" };

  function fakeGitHub(repoDefaultBranch = "main") {
    const calls: { method: string; url: string }[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      if (method === "GET" && url.endsWith("/repos/acme/widgets")) return Response.json({ default_branch: repoDefaultBranch });
      if (method === "GET" && url.includes("/git/ref/heads/")) return Response.json({ object: { sha: "b".repeat(40) } });
      if (method === "POST" && url.endsWith("/git/refs")) return Response.json({ ref: "ok" }, { status: 201 });
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    return { client: new GitHubClient(ghEnv, { fetcher }), calls };
  }

  const writes = (calls: { method: string }[]) => calls.filter((c) => c.method !== "GET");

  it.each(["main", "MAIN", "refs/heads/main"])("blocks create_branch on the default branch (%s)", async (name) => {
    const { client, calls } = fakeGitHub();
    const attempt = client.createBranch(name);
    await expect(attempt).rejects.toSatisfy((e: unknown) => e instanceof ProtectedBranchError || (e as Error).name === "GitHubInputError");
    expect(writes(calls)).toEqual([]);
  });

  it("blocks commit_files and open_pull_request(head=default) before any write", async () => {
    const { client, calls } = fakeGitHub();
    await expect(client.commitFiles({ branch: "main", message: "x", files: [{ path: "a.ts", content: "1" }] })).rejects.toBeInstanceOf(
      ProtectedBranchError,
    );
    await expect(client.openPullRequest({ head: "main", title: "x" })).rejects.toBeInstanceOf(ProtectedBranchError);
    expect(writes(calls)).toEqual([]);
  });

  it("also protects the repository's real default branch when it differs from the configured one", async () => {
    const { client, calls } = fakeGitHub("develop");
    await expect(client.commitFiles({ branch: "develop", message: "x", files: [{ path: "a.ts", content: "1" }] })).rejects.toBeInstanceOf(
      ProtectedBranchError,
    );
    await expect(client.assertWritableBranch("main")).rejects.toBeInstanceOf(ProtectedBranchError);
    expect(writes(calls)).toEqual([]);
  });

  it("allows creating a work branch", async () => {
    const { client, calls } = fakeGitHub();
    const result = await client.createBranch("feature/tests");
    expect(result.branch).toBe("feature/tests");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("GitHubClient default fetcher", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the global fetch unbound, as workerd requires (regression: Illegal invocation in production)", async () => {
    // Mirrors workerd: the real fetch throws when invoked with a `this` other than globalThis.
    const brandedFetch = function (this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      expect(String(input instanceof Request ? input.url : input)).toBe("https://api.github.com/repos/acme/app");
      return Promise.resolve(new Response(JSON.stringify({ default_branch: "main" }), { status: 200 }));
    };
    vi.stubGlobal("fetch", brandedFetch);
    const client = new GitHubClient({ ...env, GITHUB_TOKEN: "t".repeat(40), GITHUB_REPO_OWNER: "acme", GITHUB_REPO_NAME: "app" } as never);
    await expect(client.getDefaultBranch()).resolves.toBe("main");
  });
});
