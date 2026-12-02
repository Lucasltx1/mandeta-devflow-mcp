/**
 * Panel REST API end-to-end through the Worker's real fetch handler: single-email login, 30-day
 * session cookie, CSRF guard and every /api route. AI, Vectorize and the GitHub API are faked.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { setAgentQuota } from "../src/services/rebalancer";
import * as wf from "../src/services/workflow";
import { fakeGitHub, harness, type Harness } from "./fakes";
import { testSecrets, uniqueSlug } from "./helpers";

const ORIGIN = "https://devflow.test";
const MASTER_KEY = testSecrets.PANEL_MASTER_KEY;
const ALLOWED = env.ALLOWED_USER_EMAIL;

let h: Harness;
let gh: ReturnType<typeof fakeGitHub>;
let sessionCookie = "";

interface Envelope<T = unknown> {
  success: boolean;
  data: T;
  error: string | null;
}

async function send(request: Request): Promise<Response> {
  // Test requests carry no edge `cf` metadata; the handler never reads it.
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], h.env);
}

function api(path: string, init: { method?: string; body?: unknown; cookie?: string | null; headers?: Record<string, string> } = {}): Promise<Response> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const cookie = init.cookie === undefined ? sessionCookie : init.cookie;
  if (cookie !== null && cookie !== "") headers.Cookie = cookie;
  if (method !== "GET") {
    headers.Origin ??= ORIGIN;
    headers["Content-Type"] ??= "application/json";
  }
  return send(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(init.body === undefined ? {} : { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) }),
    }),
  );
}

async function data<T>(res: Response, status = 200): Promise<T> {
  const body = (await res.json()) as Envelope<T>;
  expect(res.status, JSON.stringify(body)).toBe(status);
  expect(body.success).toBe(status < 400);
  return body.data;
}

const login = (email: string, key: string) => api("/api/auth/login", { body: { email, key }, cookie: null });

beforeAll(async () => {
  h = harness();
  const res = await login(ALLOWED, MASTER_KEY);
  expect(res.status).toBe(200);
  sessionCookie = (res.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
});

beforeEach(() => {
  h = harness();
  gh = fakeGitHub({ files: { "src/a.ts": "export const a = 1;\n", ".env": "SECRET=1" } });
  vi.stubGlobal("fetch", gh.fetcher);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
});

// ---------------------------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------------------------

describe("panel auth", () => {
  it("requires a session for every route except login/logout", async () => {
    for (const path of ["/api/auth/me", "/api/dashboard", "/api/memories", "/api/index/status"]) {
      expect((await api(path, { cookie: null })).status, path).toBe(401);
    }
  });

  it("logs in only the allowed email with the master key (403 otherwise)", async () => {
    expect((await login("intruder@example.com", MASTER_KEY)).status).toBe(403);
    expect((await login(ALLOWED, `${MASTER_KEY}x`)).status).toBe(403);
    expect((await login(ALLOWED, "")).status).toBe(403);
    expect((await api("/api/auth/login", { body: "{not json", cookie: null })).status).toBe(400);
  });

  it("issues a 30-day HttpOnly Secure SameSite=Lax __Host- cookie, case-insensitive on email", async () => {
    const res = await login(ALLOWED.toUpperCase(), MASTER_KEY);
    expect(res.status).toBe(200);
    const cookie = res.headers.get("Set-Cookie") ?? "";
    expect(cookie).toMatch(/^__Host-devflow_session=/);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=2592000"]) expect(cookie).toContain(attr);
    expect(cookie).not.toContain("Domain=");
    expect(cookie).not.toContain(MASTER_KEY);
  });

  it("/api/auth/me identifies the session and rejects tampered cookies", async () => {
    const me = await data<{ email: string; method: string; expiresAt: number }>(await api("/api/auth/me"));
    expect(me).toMatchObject({ email: ALLOWED, method: "session_cookie" });
    expect(me.expiresAt).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
    expect((await api("/api/auth/me", { cookie: `${sessionCookie}x` })).status).toBe(401);
    expect((await api("/api/auth/me", { cookie: "__Host-devflow_session=v1.forged.sig" })).status).toBe(401);
  });

  it("logout clears the cookie", async () => {
    const res = await api("/api/auth/logout", { method: "POST", body: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toMatch(/__Host-devflow_session=; Max-Age=0/);
  });
});

describe("CSRF and routing guards", () => {
  it("blocks cross-origin and cross-site state changes, and non-JSON bodies", async () => {
    const body = { text: "o que falta?" };
    expect((await api("/api/command", { body, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await api("/api/command", { body, headers: { Origin: "", "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
    expect((await api("/api/command", { body: "text=status", headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status).toBe(400);
  });

  it("answers 404 for unknown routes and 405 with Allow for wrong methods", async () => {
    expect((await api("/api/nope")).status).toBe(404);
    const res = await api("/api/dashboard", { method: "DELETE" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
  });

  it("serves the static panel from assets for non-API paths", async () => {
    const res = await api("/", { cookie: null });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/<html/i);
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });
});

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

async function seedProject(): Promise<{ slug: string; projectId: number }> {
  const slug = uniqueSlug("api");
  const { project } = await wf.createProject(h.env, {
    slug,
    name: "Api",
    tasks: [
      { title: "UI", kind: "ui", assignee: "codex" },
      { title: "Tests", kind: "test", assignee: "codex" },
      { title: "Bootstrap", assignee: "claude" },
    ],
  });
  return { slug, projectId: project.id };
}

describe("/api/command", () => {
  it("executes reads and previews then confirms sensitive actions", async () => {
    const { slug, projectId } = await seedProject();
    expect(await data(await api("/api/command", { body: { text: "o que falta fazer?", project_slug: slug } }))).toMatchObject({
      status: "done",
      intent: { action: "project_status" },
    });

    const text = "codex sem token, passa tudo para o claude";
    const preview = await data<{ status: string; preview: { rebalance: { moved: { projectId: number; to: string }[] } } }>(
      await api("/api/command", { body: { text, project_slug: slug } }),
    );
    expect(preview.status).toBe("needs_confirmation");
    expect(preview.preview.rebalance.moved.filter((m) => m.projectId === projectId).map((m) => m.to)).toEqual(["claude", "claude"]);
    expect((await wf.getTask(h.env, projectId, 1)).assignee).toBe("codex");

    expect(await data(await api("/api/command", { body: { text, project_slug: slug, confirm: true } }))).toMatchObject({ status: "done" });
    expect((await wf.getTask(h.env, projectId, 1)).assignee).toBe("claude");
  });

  it("rejects an empty command with 400", async () => {
    expect((await api("/api/command", { body: { text: "" } })).status).toBe(400);
  });
});

describe("/api/dashboard", () => {
  it("aggregates projects, tasks, handoffs, agents, locks, memories and index status", async () => {
    const { slug } = await seedProject();
    await h.coord.acquireFileLock({ path: "src/ui.ts", agent: "codex" });
    const dash = await data<{
      projects: { slug: string }[];
      project: { project: { slug: string }; tasks: unknown[] };
      handoffs: unknown[];
      agents: { agentId: string; quotaStatus: string; openTasks: number }[];
      locks: { path: string }[];
      memories: unknown[];
      index: { filesIndexed: number; chunksTotal: number };
      repo: { owner: string; name: string; defaultBranch: string };
    }>(await api(`/api/dashboard?project=${slug}`));
    expect(dash.projects.map((p) => p.slug)).toContain(slug);
    expect(dash.project.project.slug).toBe(slug);
    expect(dash.project.tasks).toHaveLength(3);
    expect(dash.agents.find((a) => a.agentId === "codex")).toMatchObject({ quotaStatus: "available", openTasks: 2 });
    expect(dash.locks.map((l) => l.path)).toEqual(["src/ui.ts"]);
    expect(Array.isArray(dash.handoffs) && Array.isArray(dash.memories)).toBe(true);
    expect(dash.index).toMatchObject({ filesIndexed: expect.any(Number), chunksTotal: expect.any(Number) });
    expect(dash.repo).toEqual({ owner: "acme", name: "app", defaultBranch: "main" });
  });

  it("returns 404 for an unknown project", async () => {
    expect((await api("/api/dashboard?project=does-not-exist")).status).toBe(404);
  });
});

describe("/api/agents/:id/quota and /api/tasks/:id/rebalance", () => {
  it("sets quota with rebalance and validates the status", async () => {
    const { projectId } = await seedProject();
    const res = await data<{ profile: { quotaStatus: string }; rebalance: { moved: { projectId: number }[] } }>(
      await api("/api/agents/codex/quota", { body: { quota_status: "exhausted", rebalance: true } }),
    );
    expect(res.profile.quotaStatus).toBe("exhausted");
    expect(res.rebalance.moved.filter((m) => m.projectId === projectId)).toHaveLength(2);
    expect((await api("/api/agents/codex/quota", { body: { quota_status: "full" } })).status).toBe(400);
    // Unknown ids get a profile (subagents like claude:tests); malformed ids never reach the handler.
    expect(await data(await api("/api/agents/claude:tests/quota", { body: { quota_status: "throttled" } }))).toMatchObject({
      profile: { agentId: "claude:tests", quotaStatus: "throttled" },
    });
    expect((await api("/api/agents/bad%20agent/quota", { body: { quota_status: "available" } })).status).toBe(404);
  });

  it("moves a single task, refusing unavailable targets and bad ids", async () => {
    const { projectId } = await seedProject();
    const task = await wf.getTask(h.env, projectId, 1);
    expect(await data(await api(`/api/tasks/${task.id}/rebalance`, { body: { to_agent: "antigravity" } }))).toMatchObject({
      taskId: task.id,
      to: "antigravity",
    });
    await setAgentQuota(env, { agent_id: "claude", quota_status: "exhausted" });
    expect((await api(`/api/tasks/${task.id}/rebalance`, { body: { to_agent: "claude" } })).status).toBe(409);
    expect((await api("/api/tasks/abc/rebalance", { body: {} })).status).toBe(404);
    expect((await api("/api/tasks/99999999/rebalance", { body: {} })).status).toBe(404);
  });
});

describe("/api/memories", () => {
  it("creates (authored by the panel user) and lists with filters", async () => {
    const { slug } = await seedProject();
    const created = await data<{ id: number; authorAgent: string; tags: string[] }>(
      await api("/api/memories", {
        body: { project_slug: slug, category: "convention", title: "Commits em inglês", content: "mensagens de commit em inglês", tags: ["Git"] },
      }),
      201,
    );
    expect(created).toMatchObject({ authorAgent: "user", tags: ["git"] });

    const listed = await data<{ id: number }[]>(await api(`/api/memories?project=${slug}&category=convention&tags=git`));
    expect(listed.map((m) => m.id)).toEqual([created.id]);
    const searched = await data<{ id: number }[]>(await api(`/api/memories?project=${slug}&q=${encodeURIComponent("idioma do commit")}`));
    expect(searched[0]?.id).toBe(created.id);
    expect((await api("/api/memories", { body: { project_slug: slug, category: "nota", title: "x", content: "y" } })).status).toBe(400);
  });
});

describe("/api/index/*", () => {
  it("reports status, searches and schedules a reindex of indexable files only", async () => {
    expect(await data(await api("/api/index/status"))).toMatchObject({ filesIndexed: expect.any(Number) });

    const { slug } = await seedProject();
    await data(await api("/api/memories", { body: { project_slug: slug, category: "adr", title: "Fila", content: "indexacao via queues" } }), 201);
    const hits = await data<{ score: number }[]>(await api("/api/index/search", { body: { query: "indexacao queues", scope: "agent-memory", top_k: 1 } }));
    expect(hits).toHaveLength(1);
    expect((await api("/api/index/search", { body: { query: "x", scope: "everything" } })).status).toBe(400);
    expect((await api("/api/index/search", { body: { query: "" } })).status).toBe(400);

    const plan = await data<{ syncRunId: number; upserts: number; deletes: number }>(await api("/api/index/reindex", { body: { mode: "full" } }), 202);
    expect(plan.upserts).toBe(1); // .env is never planned
    expect(plan.syncRunId).toBeGreaterThan(0);
    expect((await api("/api/index/reindex", { body: { mode: "everything" } })).status).toBe(400);
    expect(gh.writes()).toEqual([]);
  });
});

describe("/webhooks/github through the router", () => {
  async function signed(body: string, secret: string): Promise<string> {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
    return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  it("accepts a correctly signed ping and rejects a bad signature", async () => {
    const body = JSON.stringify({ zen: "hi" });
    const good = await signed(body, testSecrets.GITHUB_WEBHOOK_SECRET);
    const req = (sig: string) =>
      new Request(`${ORIGIN}/webhooks/github`, { method: "POST", body, headers: { "X-GitHub-Event": "ping", "X-Hub-Signature-256": sig } });
    expect((await send(req(good))).status).toBe(200);
    expect((await send(req(`${good.slice(0, -1)}0`))).status).toBe(401);
  });
});
