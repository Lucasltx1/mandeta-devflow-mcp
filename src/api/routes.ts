/**
 * Panel REST API (docs/SPEC.md "Webhooks, Auth & API do Painel"). Envelope:
 * { success, data, error }. Every route except login/logout requires a panel principal
 * (Cloudflare Access JWT for ALLOWED_USER_EMAIL or the 30-day session cookie).
 *
 * CSRF: state-changing requests must be same-origin (Origin / Sec-Fetch-Site) and JSON
 * (Content-Type: application/json), on top of the SameSite=Lax cookie.
 */
import {
  authenticate,
  authErrorResponse,
  buildClearSessionCookie,
  buildSessionCookie,
  verifyPanelLogin,
  type Principal,
} from "../auth";
import { GITHUB_CALLBACK_PATH, finishGithubLogin, startGithubLogin } from "../auth-github";
import { ConfigError, type AppEnv } from "../env";
import { GitHubApiError, GitHubInputError, GitHubRateLimitError, ProtectedBranchError } from "../github/types";
import { enqueueReindex } from "../indexing/queue-consumer";
import { getIndexStatus, SearchInputError, semanticSearch } from "../indexing/search";
import { logger } from "../logger";
import { executeCommand } from "../services/command-interpreter";
import { SERVICE_ERROR_STATUS, ServiceError, invalid } from "../services/errors";
import { queryMemory, saveMemory } from "../services/memory";
import { listAgentProfiles, rebalanceTask, setAgentQuota } from "../services/rebalancer";
import * as workflow from "../services/workflow";

const log = logger.child({ component: "api" });

export const MAX_JSON_BODY_BYTES = 1024 * 1024;
const PANEL_AGENT = "user";

export interface ApiDeps {
  readonly env: AppEnv;
  readonly coord: workflow.CoordinatorApi;
}

// ---------------------------------------------------------------------------------------------
// Responses and errors
// ---------------------------------------------------------------------------------------------

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export function ok(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ success: true, data, error: null }), { status, headers: { ...BASE_HEADERS, ...extraHeaders } });
}

export function fail(status: number, error: string, details?: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ success: false, data: details ?? null, error }), {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

/** Maps known errors to HTTP; anything unexpected is logged and returned as an opaque 500. */
export function errorResponse(error: unknown): Response {
  if (error instanceof ServiceError) return fail(SERVICE_ERROR_STATUS[error.code], error.message, error.details);
  if (error instanceof ProtectedBranchError) return fail(403, error.message);
  if (error instanceof GitHubRateLimitError) {
    return fail(429, error.message, { resetAt: error.resetAt }, { "Retry-After": String(Math.max(1, Math.ceil((error.resetAt - Date.now()) / 1000))) });
  }
  if (error instanceof GitHubInputError || error instanceof SearchInputError) return fail(400, error.message);
  if (error instanceof GitHubApiError) return fail(502, `GitHub request failed (HTTP ${error.status})`);
  if (error instanceof ConfigError) {
    log.error("api.misconfigured", { error });
    return fail(500, "server_not_configured");
  }
  log.error("api.unhandled", { error });
  return fail(500, "internal_error");
}

// ---------------------------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------------------------

/** Same-origin check for state-changing requests. */
export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (origin !== null) return origin === new URL(request.url).origin;
  const site = request.headers.get("Sec-Fetch-Site");
  return site === null || site === "same-origin" || site === "none";
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get("Content-Type") ?? "";
  if (!type.toLowerCase().startsWith("application/json")) throw invalid("Content-Type must be application/json");
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) throw invalid("body too large");
  const text = await request.text();
  if (text.length > MAX_JSON_BODY_BYTES) throw invalid("body too large");
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid("body must be a JSON object");
  return parsed as Record<string, unknown>;
}

const param = (url: URL, name: string): string | undefined => {
  const value = url.searchParams.get(name);
  return value === null || value.trim() === "" ? undefined : value.trim();
};

function principalInfo(principal: Principal): { email: string | null; method: string; expiresAt: number | null } {
  switch (principal.kind) {
    case "access_user":
      return { email: principal.email, method: "cloudflare_access", expiresAt: null };
    case "session":
      return { email: principal.email, method: "session_cookie", expiresAt: principal.expiresAt };
    default:
      return { email: null, method: principal.kind, expiresAt: null };
  }
}

// ---------------------------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------------------------

async function login(request: Request, env: AppEnv): Promise<Response> {
  const body = await readJson(request);
  const result = await verifyPanelLogin(env, body.email, body.key);
  if (!result.ok) return authErrorResponse(result, "panel");
  const cookie = await buildSessionCookie(env);
  log.info("auth.login_ok");
  return ok(principalInfo(result.principal), 200, { "Set-Cookie": cookie });
}

async function dashboard(url: URL, { env, coord }: ApiDeps): Promise<Response> {
  const projects = await workflow.listProjects(env);
  const slug = param(url, "project") ?? projects[0]?.slug;
  const selected = slug === undefined ? null : await workflow.projectStatus(env, slug);
  const [handoffs, profiles, locks, memories, index] = await Promise.all([
    workflow.listHandoffs(env, { limit: 20 }),
    listAgentProfiles(env),
    coord.listFileLocks(),
    queryMemory(env, { limit: 10, ...(slug === undefined ? {} : { project_slug: slug }) }),
    getIndexStatus(env),
  ]);
  const openByAgent = new Map<string, number>();
  for (const t of selected?.tasks ?? []) {
    if (t.assignee !== null && t.status !== "COMPLETE") openByAgent.set(t.assignee, (openByAgent.get(t.assignee) ?? 0) + 1);
  }
  return ok({
    projects: projects.map((p) => ({ id: p.id, slug: p.slug, name: p.name, summary: p.summary, createdAt: p.created_at })),
    project: selected,
    handoffs,
    agents: profiles.map((p) => ({ ...p, openTasks: openByAgent.get(p.agentId) ?? 0 })),
    locks,
    memories,
    index,
    repo: { owner: env.GITHUB_REPO_OWNER, name: env.GITHUB_REPO_NAME, defaultBranch: env.GITHUB_DEFAULT_BRANCH },
  });
}

function positiveId(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw invalid("id must be a positive integer");
  return id;
}

type Route = {
  readonly method: "GET" | "POST";
  readonly pattern: RegExp;
  readonly handle: (ctx: { request: Request; url: URL; match: RegExpExecArray; deps: ApiDeps; principal: Principal }) => Promise<Response>;
};

const ROUTES: readonly Route[] = [
  {
    method: "GET",
    pattern: /^\/api\/auth\/me$/,
    handle: async ({ principal }) => ok(principalInfo(principal)),
  },
  { method: "GET", pattern: /^\/api\/dashboard$/, handle: ({ url, deps }) => dashboard(url, deps) },
  {
    method: "POST",
    pattern: /^\/api\/command$/,
    handle: async ({ request, deps }) => {
      const body = await readJson(request);
      return ok(await executeCommand(deps.env, deps.coord, { text: body.text, project_slug: body.project_slug, confirm: body.confirm, agent: PANEL_AGENT }));
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/agents\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,99})\/quota$/,
    handle: async ({ request, match, deps }) => {
      const body = await readJson(request);
      return ok(await setAgentQuota(deps.env, { agent_id: decodeURIComponent(match[1] ?? ""), quota_status: body.quota_status, rebalance: body.rebalance }));
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/tasks\/(\d+)\/rebalance$/,
    handle: async ({ request, match, deps }) => {
      const body = await readJson(request);
      return ok(await rebalanceTask(deps.env, { task_id: positiveId(match[1]), ...(body.to_agent === undefined ? {} : { to_agent: body.to_agent }) }));
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/memories$/,
    handle: async ({ url, deps }) => {
      const tags = param(url, "tags");
      const limit = param(url, "limit");
      return ok(
        await queryMemory(deps.env, {
          ...(param(url, "q") === undefined ? {} : { query: param(url, "q") }),
          ...(param(url, "project") === undefined ? {} : { project_slug: param(url, "project") }),
          ...(param(url, "category") === undefined ? {} : { category: param(url, "category") }),
          ...(tags === undefined ? {} : { tags: tags.split(",").map((t) => t.trim()).filter(Boolean) }),
          ...(limit === undefined ? {} : { limit: Number(limit) }),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/memories$/,
    handle: async ({ request, deps }) => {
      const body = await readJson(request);
      const memory = await saveMemory(deps.env, {
        project_slug: body.project_slug,
        category: body.category,
        title: body.title,
        content: body.content,
        tags: body.tags,
        author_agent: PANEL_AGENT,
      });
      return ok(memory, 201);
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/index\/reindex$/,
    handle: async ({ request, deps }) => {
      const body = await readJson(request);
      const mode = body.mode ?? "incremental";
      if (mode !== "full" && mode !== "incremental") throw invalid("mode must be full or incremental");
      return ok(await enqueueReindex(deps.env, mode), 202);
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/index\/search$/,
    handle: async ({ request, deps }) => {
      const body = await readJson(request);
      const scope = body.scope ?? "repo-code";
      if (scope !== "repo-code" && scope !== "agent-memory") throw invalid("scope must be repo-code or agent-memory");
      return ok(
        await semanticSearch(deps.env, {
          query: typeof body.query === "string" ? body.query : "",
          scope,
          ...(typeof body.top_k === "number" ? { topK: body.top_k } : {}),
        }),
      );
    },
  },
  { method: "GET", pattern: /^\/api\/index\/status$/, handle: async ({ deps }) => ok(await getIndexStatus(deps.env)) },
];

/** Entry point for every `/api/*` request. */
export async function handleApi(request: Request, deps: ApiDeps): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  try {
    if (method !== "GET" && method !== "HEAD" && !isSameOrigin(request)) {
      log.warn("api.cross_origin_blocked", { path: url.pathname, method });
      return fail(403, "cross_origin_request_blocked");
    }

    // Public auth endpoints (login is rate-limited only by the 32+ char master key; see report).
    if (url.pathname === "/api/auth/login") return method === "POST" ? await login(request, deps.env) : fail(405, "method_not_allowed");
    if (url.pathname === "/api/auth/github/login") return method === "GET" ? startGithubLogin(request, deps.env) : fail(405, "method_not_allowed");
    if (url.pathname === GITHUB_CALLBACK_PATH) return method === "GET" ? await finishGithubLogin(request, deps.env) : fail(405, "method_not_allowed");
    if (url.pathname === "/api/auth/logout") {
      return method === "POST" ? ok({ loggedOut: true }, 200, { "Set-Cookie": buildClearSessionCookie() }) : fail(405, "method_not_allowed");
    }

    const auth = await authenticate(request, deps.env, "panel");
    if (!auth.ok) return authErrorResponse(auth, "panel");

    const candidates = ROUTES.filter((r) => r.pattern.test(url.pathname));
    if (candidates.length === 0) return fail(404, "not_found");
    const route = candidates.find((r) => r.method === method || (method === "HEAD" && r.method === "GET"));
    if (route === undefined) return fail(405, "method_not_allowed", null, { Allow: [...new Set(candidates.map((r) => r.method))].join(", ") });
    const match = route.pattern.exec(url.pathname);
    if (match === null) return fail(404, "not_found");
    return await route.handle({ request, url, match, deps, principal: auth.principal });
  } catch (error) {
    return errorResponse(error);
  }
}
