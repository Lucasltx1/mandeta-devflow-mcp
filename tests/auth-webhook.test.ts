import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configuredBearers,
  ACCESS_JWT_HEADER,
  authErrorResponse,
  authenticate,
  resetJwksCache,
  timingSafeEqualString,
} from "../src/auth";
import { GitHubClient, MAX_PR_PAGE, indexableFileRequests } from "../src/github/client";
import { ProtectedBranchError, type IndexJobMessage } from "../src/github/types";
import { skillContentSha } from "../src/services/skill-format";
import type { SkillFileReader } from "../src/services/skills";
import { coordinatorClient } from "../src/index";
import {
  GITHUB_CALLS_PER_MESSAGE,
  MAX_PUSH_COMMITS,
  buildIndexJobs,
  collectFileChanges,
  handleGithubWebhook,
  verifyWebhookSignature,
} from "../src/github/webhook";
import wranglerConfig from "../wrangler.jsonc?raw";

// ---------------------------------------------------------------------------------------------
// Fixtures (test-only placeholder values; no real credential)
// ---------------------------------------------------------------------------------------------

const ALLOWED = "owner@example.com";
const TEAM = "team.cloudflareaccess.com";
const AUD = "test-aud-0123456789";
const MCP_TOKEN = "t".repeat(40);
const WEBHOOK_SECRET = "w".repeat(40);
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);

const authEnv = {
  ALLOWED_USER_EMAIL: ALLOWED,
  CF_ACCESS_TEAM_DOMAIN: TEAM,
  CF_ACCESS_AUD: AUD,
  MCP_AUTH_TOKEN: MCP_TOKEN,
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
  return new Request("https://devflow.example.com/mcp", { headers });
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
    const result = await authenticate(req({ Authorization: `Bearer ${MCP_TOKEN}` }), authEnv, { now: NOW });
    expect(result).toEqual({ ok: true, principal: { kind: "bearer" } });
  });

  it("compares the bearer token in constant time", async () => {
    const spy = vi.spyOn(crypto.subtle, "timingSafeEqual");
    await authenticate(req({ Authorization: `Bearer ${MCP_TOKEN}` }), authEnv, { now: NOW });
    expect(spy).toHaveBeenCalled();
  });

  it.each([
    ["wrong token", `Bearer ${"x".repeat(40)}`],
    ["token prefix", `Bearer ${MCP_TOKEN.slice(0, 10)}`],
    ["token with suffix", `Bearer ${MCP_TOKEN}x`],
    ["non-bearer scheme", `Basic ${MCP_TOKEN}`],
    ["empty bearer", "Bearer "],
  ])("rejects %s with 401", async (_name, header) => {
    const result = await authenticate(req({ Authorization: header }), authEnv, { now: NOW });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects a request without credentials and advertises Bearer auth", async () => {
    const result = await authenticate(req(), authEnv, { now: NOW });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const response = authErrorResponse(result);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect(await response.text()).not.toContain(MCP_TOKEN);
  });

  it("fails closed (500) when MCP_AUTH_TOKEN is missing or too short", async () => {
    const result = await authenticate(req({ Authorization: "Bearer anything" }), { ...authEnv, MCP_AUTH_TOKEN: "short" }, {
      now: NOW,
    });
    expect(result).toMatchObject({ ok: false, status: 500, error: "auth_not_configured" });
  });

  it("fails closed (500) when ALLOWED_USER_EMAIL is not configured", async () => {
    const result = await authenticate(req({ Authorization: `Bearer ${MCP_TOKEN}` }), { ...authEnv, ALLOWED_USER_EMAIL: "" }, {
      now: NOW,
    });
    expect(result).toMatchObject({ ok: false, status: 500 });
  });
});

describe("authenticate(/mcp) with agent-bound tokens (MCP_AGENT_TOKENS)", () => {
  const CLAUDE_TOKEN = "c".repeat(40);
  const CODEX_TOKEN = "x".repeat(40);
  const agentEnv = { ...authEnv, MCP_AGENT_TOKENS: JSON.stringify({ claude: CLAUDE_TOKEN, codex: CODEX_TOKEN }) };

  it("maps each agent token to its family", async () => {
    expect(await authenticate(req({ Authorization: `Bearer ${CLAUDE_TOKEN}` }), agentEnv, { now: NOW })).toEqual({
      ok: true,
      principal: { kind: "agent_bearer", agent: "claude" },
    });
    expect(await authenticate(req({ Authorization: `Bearer ${CODEX_TOKEN}` }), agentEnv, { now: NOW })).toEqual({
      ok: true,
      principal: { kind: "agent_bearer", agent: "codex" },
    });
  });

  it("accepts token values that contain escaped quotes and colons", async () => {
    const tricky = 'a\\"b": "c' + "z".repeat(40);
    const raw = JSON.stringify({ claude: tricky, codex: CODEX_TOKEN });
    const result = await authenticate(req({ Authorization: `Bearer ${CODEX_TOKEN}` }), { ...authEnv, MCP_AGENT_TOKENS: raw }, { now: NOW });
    expect(result).toEqual({ ok: true, principal: { kind: "agent_bearer", agent: "codex" } });
  });

  it("keeps the operator token as the operator principal", async () => {
    const result = await authenticate(req({ Authorization: `Bearer ${MCP_TOKEN}` }), agentEnv, { now: NOW });
    expect(result).toEqual({ ok: true, principal: { kind: "bearer" } });
  });

  it("rejects an unknown token with 401", async () => {
    const result = await authenticate(req({ Authorization: `Bearer ${"z".repeat(40)}` }), agentEnv, { now: NOW });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it.each([
    ["not JSON", "{claude:"],
    ["an array", JSON.stringify([CLAUDE_TOKEN])],
    ["an empty object", JSON.stringify({})],
    ["a subagent key", JSON.stringify({ "claude:tests": CLAUDE_TOKEN })],
    ["an invalid key", JSON.stringify({ "bad key": CLAUDE_TOKEN })],
    ["a short token", JSON.stringify({ claude: "short" })],
    ["a non-string token", JSON.stringify({ claude: 42 })],
    ["duplicated tokens", JSON.stringify({ claude: CLAUDE_TOKEN, codex: CLAUDE_TOKEN })],
    ["the operator token", JSON.stringify({ claude: MCP_TOKEN })],
    // JSON.parse keeps only the last duplicate: the first value would escape the distinctness check.
    ["a duplicated family key hiding the operator token", `{"claude": "${MCP_TOKEN}", "claude": "${CLAUDE_TOKEN}"}`],
    ["a duplicated family key", `{"claude": "${CLAUDE_TOKEN}", "codex": "${CODEX_TOKEN}", "claude": "${"y".repeat(40)}"}`],
    ["a duplicated escaped family key", `{"claude": "${CLAUDE_TOKEN}", "\\u0063laude": "${CODEX_TOKEN}"}`],
  ])("fails closed (500) when MCP_AGENT_TOKENS is %s", async (_name, raw) => {
    const result = await authenticate(req({ Authorization: `Bearer ${CLAUDE_TOKEN}` }), { ...authEnv, MCP_AGENT_TOKENS: raw }, { now: NOW });
    expect(result).toMatchObject({ ok: false, status: 500, error: "auth_not_configured" });
  });

  it("fails closed (500) when an agent token equals the read-only token", async () => {
    const result = await authenticate(
      req({ Authorization: `Bearer ${CLAUDE_TOKEN}` }),
      { ...agentEnv, MCP_READ_ONLY_TOKEN: CLAUDE_TOKEN },
      { now: NOW },
    );
    expect(result).toMatchObject({ ok: false, status: 500, error: "auth_not_configured" });
  });
});

// ---------------------------------------------------------------------------------------------
// Cloudflare Access JWT (Cf-Access-Jwt-Assertion) locked to ALLOWED_USER_EMAIL
// ---------------------------------------------------------------------------------------------

describe("authenticate with Cf-Access-Jwt-Assertion", () => {
  const run = async (token: string, e = authEnv) =>
    authenticate(req({ [ACCESS_JWT_HEADER]: token }), e, { now: NOW, fetcher: jwksFetcher });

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
    const result = await authenticate(req({ [ACCESS_JWT_HEADER]: await signJwt(baseClaims()) }), authEnv, {
      now: NOW,
      fetcher: failing,
    });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("accepts a Cloudflare Access service token", async () => {
    const token = await signJwt(baseClaims({ email: undefined, common_name: "client-id.access" }));
    expect(await run(token)).toEqual({ ok: true, principal: { kind: "access_service_token", clientId: "client-id.access" } });
  });

  it("prefers the Bearer header over an Access JWT when both are present", async () => {
    const result = await authenticate(
      req({ Authorization: `Bearer ${"x".repeat(40)}`, [ACCESS_JWT_HEADER]: await signJwt(baseClaims()) }),
      authEnv,
      { now: NOW, fetcher: jwksFetcher },
    );
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(jwksFetcher).not.toHaveBeenCalled();
  });

  it("ignores the Access header when Access is not configured (header could be forged)", async () => {
    const result = await run(await signJwt(baseClaims()), noAccessEnv);
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(jwksFetcher).not.toHaveBeenCalled();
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

  async function deliver(
    payload: unknown,
    opts: {
      event?: string;
      signature?: string | null;
      skillFiles?: SkillFileReader;
      defer?: (work: Promise<unknown>) => void;
      reconcile?: () => Promise<{ readonly treeTruncated?: boolean }>;
    } = {},
  ): Promise<Response> {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { "X-GitHub-Event": opts.event ?? "push", "Content-Type": "application/json" };
    const sig = opts.signature === undefined ? await sign(WEBHOOK_SECRET, body) : opts.signature;
    if (sig !== null) headers["X-Hub-Signature-256"] = sig;
    return handleGithubWebhook(new Request("https://devflow.example.com/webhooks/github", { method: "POST", body, headers }), webhookEnv(), opts.skillFiles, opts.defer, opts.reconcile);
  }

  /** A test reader whose existence check follows its file reads (the real one walks the Git tree). */
  const reader = (r: Pick<SkillFileReader, "getRawFile">): SkillFileReader => ({
    getRawFile: r.getRawFile,
    locks: coordinatorClient(env),
    pathExists: async (path, ref) => (await r.getRawFile(path, ref)) !== null,
  });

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

  describe("truncated push (more commits than GitHub sends)", () => {
    const many = (n: number, paths: string[] = []) =>
      Array.from({ length: n }, (_, i) => ({ added: i === 0 ? paths : [], modified: [], removed: [] }));

    it("a push at GitHub's 2048-commit cap reconciles from the tree and says so", async () => {
      const reconcile = vi.fn(async () => ({}));
      const res = await deliver(pushPayload({ commits: many(MAX_PUSH_COMMITS, ["src/a.ts"]) }), { reconcile });
      expect(res.status).toBe(202);
      expect(((await res.json()) as { data: Record<string, unknown> }).data).toMatchObject({ truncated: true });
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(queue.sendBatch).toHaveBeenCalledTimes(1); // the listed paths are still indexed
    });

    it("a truncated push with no listed file changes still reconciles", async () => {
      const reconcile = vi.fn(async () => ({}));
      const res = await deliver(pushPayload({ commits: many(MAX_PUSH_COMMITS) }), { reconcile });
      expect(res.status).toBe(202);
      expect(((await res.json()) as { data: Record<string, unknown> }).data).toMatchObject({ truncated: true });
      expect(reconcile).toHaveBeenCalledTimes(1);
    });

    it("a failing reconcile fails the delivery (GitHub shows it and can redeliver); listed paths are still enqueued", async () => {
      const reconcile = vi.fn(async () => Promise.reject(new Error("github down")));
      const res = await deliver(pushPayload({ commits: many(MAX_PUSH_COMMITS, ["src/a.ts"]) }), { reconcile, defer: () => {} });
      expect(res.status).toBe(502);
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(queue.sendBatch).toHaveBeenCalledTimes(1);
    });

    it("a truncated push also reconciles every active skill against main", async () => {
      const reconcile = vi.fn(async () => ({}));
      const checked: string[] = [];
      const skillFiles: SkillFileReader = {
        getRawFile: async () => null,
        locks: coordinatorClient(env),
        pathExists: async (p) => (checked.push(p), true),
      };
      await env.DB.prepare(
        `INSERT INTO skills (name, version, status, author_agent, description, content, content_sha)
         VALUES ('trunc-skill', '1.0.0', 'ACTIVE', 'grok', 'd', 'c', '${"a".repeat(64)}')`,
      ).run();
      const res = await deliver(pushPayload({ commits: many(MAX_PUSH_COMMITS, ["src/a.ts"]) }), { reconcile, skillFiles });
      expect(res.status).toBe(202);
      expect(checked).toContain("skills/trunc-skill/SKILL.md");
    });

    it("a reconcile that saw a truncated tree fails the delivery: deleted paths stay unknown", async () => {
      const reconcile = vi.fn(async () => ({ treeTruncated: true }));
      const res = await deliver(pushPayload({ commits: many(MAX_PUSH_COMMITS, ["src/a.ts"]) }), { reconcile });
      expect(res.status).toBe(502);
      expect(await res.text()).toContain("reconcile_incomplete");
    });

    it("a truncated push whose skill check fails fails the delivery, even when work could be deferred", async () => {
      const reconcile = vi.fn(async () => ({ treeTruncated: false }));
      const skillFiles: SkillFileReader = {
        getRawFile: async () => null,
        locks: coordinatorClient(env),
        pathExists: async () => Promise.reject(new Error("github down")),
      };
      await env.DB.prepare(
        `INSERT INTO skills (name, version, status, author_agent, description, content, content_sha)
         VALUES ('trunc-fail-skill', '1.0.0', 'ACTIVE', 'grok', 'd', 'c', '${"b".repeat(64)}')`,
      ).run();
      const deferred: Promise<void>[] = [];
      const res = await deliver(pushPayload({ commits: many(MAX_PUSH_COMMITS, ["src/a.ts"]) }), {
        reconcile, skillFiles, defer: (p: Promise<unknown>) => { deferred.push(p as Promise<void>); },
      });
      expect(res.status).toBe(502);
      expect(await res.text()).toContain("skills_reconcile_failed");
      expect(deferred).toEqual([]); // ran before answering, not in the background
    });

    it("a push below the cap does not reconcile", async () => {
      const reconcile = vi.fn(async () => ({}));
      const res = await deliver(pushPayload({ commits: many(MAX_PUSH_COMMITS - 1, ["src/a.ts"]) }), { reconcile });
      expect(((await res.json()) as { data: Record<string, unknown> }).data).not.toHaveProperty("truncated");
      expect(reconcile).not.toHaveBeenCalled();
    });
  });

  describe("skill activation (task 19)", () => {
    async function approvedSkill(): Promise<{ name: string; path: string; content: string }> {
      const name = `wh-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`;
      const content = `---
name: ${name}
description: d
version: 1.0.0
author_agent: grok
---
corpo
`;
      await env.DB.prepare(
        "INSERT INTO skills (name, version, status, author_agent, description, content, content_sha) VALUES (?1, '1.0.0', 'APPROVED', 'grok', 'd', ?2, ?3)",
      )
        .bind(name, content, await skillContentSha(content))
        .run();
      return { name, path: `skills/${name}/SKILL.md`, content };
    }
    const statusOf = async (name: string) =>
      (await env.DB.prepare("SELECT status FROM skills WHERE name = ?1").bind(name).first<{ status: string }>())?.status;

    it("a merge into main with the approved content activates the skill and still indexes", async () => {
      const { name, path, content } = await approvedSkill();
      const reads: string[] = [];
      const skillFiles = reader({
        getRawFile: async (p, ref) => (reads.push(`${p}@${ref}`), p === path ? { bytes: new TextEncoder().encode(content) } : null),
      });
      const res = await deliver(pushPayload({ commits: [{ added: [path], modified: [], removed: [] }] }), { skillFiles });
      expect(res.status).toBe(202);
      expect(reads).toContain(`${path}@main`); // checked at main's HEAD, never the push SHA (it may be stale)
      expect(await statusOf(name)).toBe("ACTIVE");
      expect(queue.sendBatch).toHaveBeenCalledTimes(1);
    });

    it("a failing GitHub read never activates nor breaks the webhook", async () => {
      const { name, path } = await approvedSkill();
      const enqueuedAtRead: number[] = [];
      const skillFiles = reader({
        getRawFile: async () => {
          enqueuedAtRead.push((queue.sendBatch as ReturnType<typeof vi.fn>).mock.calls.length);
          throw new Error("GITHUB_TOKEN missing");
        },
      });
      const res = await deliver(pushPayload({ commits: [{ added: [path], modified: [], removed: [] }] }), { skillFiles });
      expect(res.status).toBe(202);
      expect(await statusOf(name)).toBe("APPROVED");
      expect(queue.sendBatch).toHaveBeenCalledTimes(1);
      // Indexing was already enqueued when the skill checks ran.
      expect(enqueuedAtRead.length).toBeGreaterThan(0);
      expect(enqueuedAtRead.every((n) => n === 1)).toBe(true);
    });

    it("with defer, the 202 goes out before skill activation finishes, and activation still completes", async () => {
      const { name, path, content } = await approvedSkill();
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const skillFiles = reader({
        getRawFile: async (p) => (await gate, p === path ? { bytes: new TextEncoder().encode(content) } : null),
      });
      const deferred: Promise<unknown>[] = [];
      const res = await deliver(pushPayload({ commits: [{ added: [path], modified: [], removed: [] }] }), { skillFiles, defer: (w) => deferred.push(w) });
      expect(res.status).toBe(202);
      expect(queue.sendBatch).toHaveBeenCalledTimes(1);
      expect(deferred).toHaveLength(1);
      expect(await statusOf(name)).toBe("APPROVED"); // still blocked on the GitHub read
      release();
      await Promise.all(deferred);
      expect(await statusOf(name)).toBe("ACTIVE");
    });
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

  const jobCost = (job: IndexJobMessage): number =>
    [...job.upserts, ...job.deletes].reduce((sum, path) => sum + indexableFileRequests(path), 0);

  it("splits jobs by GitHub calls, so deep paths never exceed the budget of one invocation", () => {
    const upserts = Array.from({ length: 38 }, (_, i) => `extensao-mcp/src/routes/f${i}.ts`);
    const deletes = ["gone.ts", "src/gone.ts"];
    const jobs = buildIndexJobs(7, "c".repeat(40), { upserts, deletes });
    for (const job of jobs) expect(jobCost(job)).toBeLessThanOrEqual(GITHUB_CALLS_PER_MESSAGE);
    // Nothing lost, repeated or reordered.
    expect(jobs.flatMap((job) => job.upserts)).toEqual(upserts);
    expect(jobs.flatMap((job) => job.deletes)).toEqual(deletes);
    expect(jobs.every((job) => job.syncRunId === 7)).toBe(true);
  });

  it("the consumer takes one message per invocation, as the budget assumes", () => {
    expect([...wranglerConfig.matchAll(/"max_batch_size":\s*(\d+)/g)].map((m) => m[1])).toEqual(["1"]);
  });

  it("fills a message up to the budget before opening another", () => {
    const perMessage = Math.floor(GITHUB_CALLS_PER_MESSAGE / indexableFileRequests("f.ts"));
    const upserts = Array.from({ length: perMessage + 1 }, (_, i) => `f${i}.ts`);
    expect(buildIndexJobs(7, "c".repeat(40), { upserts, deletes: [] }).map((job) => job.upserts.length)).toEqual([perMessage, 1]);
  });

  it("sends a path that alone exceeds the budget in its own message, and no message without changes", () => {
    const deep = `${"d/".repeat(GITHUB_CALLS_PER_MESSAGE)}f.ts`;
    expect(buildIndexJobs(7, "c".repeat(40), { upserts: ["a.ts", deep, "b.ts"], deletes: [] }).map((job) => job.upserts)).toEqual([["a.ts"], [deep], ["b.ts"]]);
    expect(buildIndexJobs(7, "c".repeat(40), { upserts: [], deletes: [] })).toEqual([]);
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

describe("GitHubClient.listPullRequestFiles", () => {
  const client = (fetcher: typeof fetch) =>
    new GitHubClient({ ...env, GITHUB_TOKEN: "t".repeat(40), GITHUB_REPO_OWNER: "acme", GITHUB_REPO_NAME: "app" } as never, { fetcher });

  it("lists the changed paths of a PR and flags a full page as truncated", async () => {
    const urls: string[] = [];
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `f${i}.ts`, status: "modified" }));
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const one = await client(async (input) => (urls.push(String(input instanceof Request ? input.url : input)), json(page(1)))).listPullRequestFiles(7);
    expect(one).toEqual({ files: [{ path: "f0.ts", status: "modified", previousPath: null }], truncated: false });
    const renamed = await client(async () => json([{ filename: "b.md", status: "renamed", previous_filename: "a.md" }])).listPullRequestFiles(7);
    expect(renamed.files).toEqual([{ path: "b.md", status: "renamed", previousPath: "a.md" }]);
    expect(urls[0]).toBe("https://api.github.com/repos/acme/app/pulls/7/files?per_page=100");
    expect((await client(async () => json(page(100))).listPullRequestFiles(7)).truncated).toBe(true);
    await expect(client(async () => json([])).listPullRequestFiles(0)).rejects.toThrow();
  });
});

describe("GitHubClient.listPrComments", () => {
  const client = (fetcher: typeof fetch) =>
    new GitHubClient({ ...env, GITHUB_TOKEN: "t".repeat(40), GITHUB_REPO_OWNER: "acme", GITHUB_REPO_NAME: "app" } as never, { fetcher });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const page = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => ({ body: `c${from + i}`, html_url: `https://x/c${from + i}`, author_association: "OWNER", updated_at: "2026-01-01T00:00:00Z" }));

  it("reads every page until a short one, keeping body, url and association", async () => {
    const urls: string[] = [];
    const comments = await client(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      urls.push(url.pathname + url.search);
      return json(url.searchParams.get("page") === "1" ? page(100) : [{ body: null, html_url: "https://x/last", author_association: "NONE", updated_at: "2026-01-01T00:00:00Z" }]);
    }).listPrComments(7);
    expect(comments).toHaveLength(101);
    expect(comments[100]).toEqual({ body: "", url: "https://x/last", authorAssociation: "NONE", updatedAt: "2026-01-01T00:00:00Z" });
    expect(urls).toEqual(["/repos/acme/app/issues/7/comments?per_page=100&page=1", "/repos/acme/app/issues/7/comments?per_page=100&page=2"]);
  });

  it("reads exactly 1000 comments, and refuses a listing it cannot finish (absence could not be proven)", async () => {
    const byPage = (limitPages: number) => async (input: RequestInfo | URL) => {
      const n = Number(new URL(String(input instanceof Request ? input.url : input)).searchParams.get("page"));
      return json(n <= limitPages ? page(100, (n - 1) * 100) : []);
    };
    expect(await client(byPage(10)).listPrComments(7)).toHaveLength(1000);
    await expect(client(byPage(11)).listPrComments(7)).rejects.toThrow(/more than 1000 comments/);
    await expect(client(async () => json([])).listPrComments(0)).rejects.toThrow();
  });

  it("deletes one issue comment by id and validates the id", async () => {
    const calls: string[] = [];
    await client(async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      return new Response(null, { status: 204 });
    }).deletePrComment(42);
    expect(calls).toEqual(["DELETE /repos/acme/app/issues/comments/42"]);
    await expect(client(async () => new Response(null, { status: 204 })).deletePrComment(0)).rejects.toThrow();
    await expect(client(async () => new Response("{}", { status: 404 })).deletePrComment(42)).rejects.toThrow();
  });
});

describe("GitHubClient.listPullRequests", () => {
  const client = (fetcher: typeof fetch) =>
    new GitHubClient({ ...env, GITHUB_TOKEN: "t".repeat(40), GITHUB_REPO_OWNER: "acme", GITHUB_REPO_NAME: "app" } as never, { fetcher });
  const pr = (n: number) => ({
    number: n, title: `pr ${n}`, state: "open", html_url: `u${n}`, updated_at: "2026-01-01T00:00:00Z",
    user: { login: "a" }, head: { ref: `h${n}` }, base: { ref: "main" },
  });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

  it("pages: a full page points to the next one, a short page ends the listing", async () => {
    const urls: string[] = [];
    const fetcher = (count: number) => (async (input: RequestInfo | URL) => (urls.push(String(input instanceof Request ? input.url : input)), json(Array.from({ length: count }, (_, i) => pr(i + 1))))) as typeof fetch;

    const first = await client(fetcher(2)).listPullRequests({ limit: 2 });
    expect(first).toMatchObject({ page: 1, nextPage: 2 });
    expect(first.pullRequests.map((p) => p.number)).toEqual([1, 2]);
    expect(new URL(urls[0]!).searchParams.get("page")).toBe("1");
    expect(new URL(urls[0]!).searchParams.get("per_page")).toBe("2");

    const last = await client(fetcher(1)).listPullRequests({ limit: 2, page: 3 });
    expect(last).toMatchObject({ page: 3, nextPage: null });
    expect(new URL(urls[1]!).searchParams.get("page")).toBe("3");
  });

  it("marks pull requests whose head is not a branch of this repository", async () => {
    const heads = [{ ref: "a", repo: { full_name: "Acme/App" } }, { ref: "b", repo: { full_name: "mallory/app" } }, { ref: "c", repo: null }];
    const fetcher = (async () => json(heads.map((head, i) => ({ ...pr(i + 1), head })))) as typeof fetch;
    const { pullRequests } = await client(fetcher).listPullRequests();
    expect(pullRequests.map((p) => [p.head, p.fromFork])).toEqual([["a", false], ["b", true], ["c", true]]);
  });

  it("never points past the last page the tool accepts", async () => {
    const full = (async () => json(Array.from({ length: 2 }, (_, i) => pr(i + 1)))) as typeof fetch;
    expect(await client(full).listPullRequests({ limit: 2, page: MAX_PR_PAGE })).toMatchObject({ page: MAX_PR_PAGE, nextPage: null });
    await expect(client(full).listPullRequests({ page: MAX_PR_PAGE + 1 })).rejects.toThrow(/page/);
  });

  it("rejects an invalid page before calling GitHub", async () => {
    let calls = 0;
    const c = client((async () => (calls++, json([]))) as typeof fetch);
    for (const page of [0, -1, 1.5]) await expect(c.listPullRequests({ page })).rejects.toThrow(/page/);
    expect(calls).toBe(0);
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

describe("configuredBearers (on_behalf_reason check)", () => {
  const OPERATOR = "operator-token-0123456789abcdef0123456789";
  const AGENT = "agent-token-0123456789abcdef0123456789ab";
  it("works for an Access-only install, without MCP_AUTH_TOKEN", () => {
    expect(configuredBearers({ ALLOWED_USER_EMAIL: "o@example.com" } as never)).toEqual([]);
  });
  it("collects what is set and never throws on a malformed MCP_AGENT_TOKENS", () => {
    expect(configuredBearers({ MCP_AUTH_TOKEN: OPERATOR, MCP_AGENT_TOKENS: "{not json" } as never)).toEqual([OPERATOR]);
    // Only values that could ever work as a bearer: a blank or short entry must not block every reason.
    expect(configuredBearers({ MCP_AUTH_TOKEN: "short", MCP_AGENT_TOKENS: JSON.stringify({ codex: AGENT, bad: 7, blank: " ", spaced: `${AGENT} x` }) } as never)).toEqual([AGENT]);
    expect(configuredBearers({ MCP_READ_ONLY_TOKEN: OPERATOR, MCP_AGENT_TOKENS: "[1,2]" } as never)).toEqual([OPERATOR]);
  });
});
