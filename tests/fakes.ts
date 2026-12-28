/**
 * In-memory stand-ins for the remote-only bindings (Workers AI, Vectorize) and a fresh
 * AgentCoordinatorDO instance per harness. D1 and the DO are the real local ones.
 */
import { env } from "cloudflare:workers";
import type { AppEnv } from "../src/env";
import { coordinatorClient } from "../src/index";
import type { CoordinatorApi } from "../src/services/workflow";
import { uniqueSlug } from "./helpers";

export interface StoredVector {
  id: string;
  values: number[];
  metadata: Record<string, unknown>;
}

/** Bag-of-words embedding (1024 dims, L2-normalised) so cosine similarity is meaningful. */
export function embed(text: string): number[] {
  const v = new Array<number>(1024).fill(0);
  const words = text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/\W+/).filter(Boolean);
  for (const w of words) {
    let h = 7;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 1024] = (v[h % 1024] ?? 0) + 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

export interface HarnessOptions {
  readonly vectorizeDown?: boolean;
  /** Raw text the fake LLM returns for the command interpreter fallback. */
  readonly llm?: string;
  /** Stand-in for MCP_RATE_LIMITER; defaults to one that always allows. */
  readonly rateLimiter?: RateLimit;
}

export interface Harness {
  readonly env: AppEnv;
  readonly coord: CoordinatorApi;
  readonly vectors: Map<string, StoredVector>;
  readonly coordinatorInstance: string;
}

export function harness(opts: HarnessOptions = {}): Harness {
  const vectors = new Map<string, StoredVector>();
  const down = (): never => {
    throw new Error("vectorize down");
  };
  const coordinatorInstance = uniqueSlug("coord");
  const namespace = {
    idFromName: () => env.COORDINATOR_DO.idFromName(coordinatorInstance),
    get: (id: DurableObjectId) => env.COORDINATOR_DO.get(id),
  } as unknown as AppEnv["COORDINATOR_DO"];

  const testEnv = {
    ...env,
    COORDINATOR_DO: namespace,
    MCP_RATE_LIMITER: opts.rateLimiter ?? { limit: async () => ({ success: true }) },
    AI: {
      run: async (model: string, input: { text?: string[] }) =>
        model.includes("bge") ? { data: (input.text ?? []).map(embed) } : { response: opts.llm ?? '{"action":"unknown"}' },
    },
    VECTORIZE: {
      upsert: async (vs: StoredVector[]) => {
        if (opts.vectorizeDown === true) down();
        for (const v of vs) vectors.set(v.id, v);
        return { mutationId: "m" };
      },
      deleteByIds: async (ids: string[]) => {
        for (const id of ids) vectors.delete(id);
        return { mutationId: "m" };
      },
      query: async (q: number[], o: { topK: number; filter?: Record<string, unknown> }) => {
        if (opts.vectorizeDown === true) down();
        const matches = [...vectors.values()]
          .filter((v) => Object.entries(o.filter ?? {}).every(([k, val]) => v.metadata[k] === val))
          .map((v) => ({ id: v.id, score: v.values.reduce((s, x, i) => s + x * (q[i] ?? 0), 0), metadata: v.metadata }))
          .sort((a, b) => b.score - a.score)
          .slice(0, o.topK);
        return { count: matches.length, matches };
      },
    },
    INDEX_QUEUE: { sendBatch: async () => undefined },
  } as unknown as AppEnv;

  return { env: testEnv, coord: coordinatorClient(testEnv), vectors, coordinatorInstance };
}

/** Head SHA every fake pull request reports. */
export const PR_HEAD_SHA = "d".repeat(40);

/** Minimal GitHub REST stand-in: records every request so tests can assert no write happened. */
export function fakeGitHub(options: { defaultBranch?: string; files?: Record<string, string> } = {}) {
  const files = options.files ?? {};
  const calls: { method: string; path: string }[] = [];
  const pr = {
    headSha: PR_HEAD_SHA,
    baseSha: "b".repeat(40),
    headRef: "feature/x",
    headRepo: "acme/app" as string | null,
    baseRef: null as string | null,
    state: "open",
    merged: false,
    failWith: null as number | null,
    /** Runs while GitHub answers a pull request read, before the answer (e.g. to expire a lease). */
    onGet: null as (() => Promise<void>) | null,
  };
  const prComments: { number: number; body: string }[] = [];
  /** Set to let commit_files succeed: `files` is what GitHub reports for the commit, null fails that read. */
  const commit = { sha: "e".repeat(40), enabled: false, files: [] as unknown[] | null };
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.hostname !== "api.github.com") throw new Error(`unexpected outbound request to ${url.hostname}`);
    calls.push({ method: request.method, path: url.pathname });
    if (url.pathname === "/repos/acme/app") return json({ default_branch: options.defaultBranch ?? "main" });
    if (url.pathname === "/repos/acme/app/commits") {
      return json([{ sha: "c".repeat(40), html_url: "", commit: { message: "m", author: null } }]);
    }
    const pull = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(url.pathname);
    if (pull !== null && request.method === "GET") {
      if (pr.onGet !== null) await pr.onGet();
      if (pr.failWith !== null) return json({ message: "boom" }, pr.failWith);
      return json({
        number: Number(pull[1]),
        state: pr.state,
        merged: pr.merged,
        head: { sha: pr.headSha, ref: pr.headRef, repo: pr.headRepo === null ? null : { full_name: pr.headRepo } },
        base: { sha: pr.baseSha, ref: pr.baseRef ?? options.defaultBranch ?? "main" },
      });
    }
    const comparison = /^\/repos\/acme\/app\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(url.pathname);
    if (request.method === "GET" && comparison !== null && comparison[1] === pr.baseSha) {
      return new Response("diff for " + comparison[2] + "\n" + "x".repeat(1024));
    }
    const comment = /^\/repos\/acme\/app\/issues\/(\d+)\/comments$/.exec(url.pathname);
    if (comment !== null && request.method === "POST") {
      const { body } = (await request.json()) as { body: string };
      prComments.push({ number: Number(comment[1]), body });
      return json({ id: prComments.length, html_url: `https://github.com/acme/app/pull/${comment[1]}#issuecomment-${prComments.length}` }, 201);
    }
    if (commit.enabled) {
      const route = `${request.method} ${url.pathname.slice("/repos/acme/app".length)}`;
      if (route.startsWith("GET /git/ref/heads/")) return json({ object: { sha: PR_HEAD_SHA } });
      if (route === `GET /git/commits/${PR_HEAD_SHA}`) return json({ tree: { sha: "a".repeat(40) } });
      if (route === "POST /git/trees") return json({ sha: "f".repeat(40) }, 201);
      if (route === "POST /git/commits") return json({ sha: commit.sha, html_url: "https://github.com/acme/app/commit/e" }, 201);
      if (route.startsWith("PATCH /git/refs/heads/")) return json({});
      if (route === `GET /commits/${commit.sha}`) return commit.files === null ? json({ message: "boom" }, 500) : json({ files: commit.files });
    }
    if (url.pathname.startsWith("/repos/acme/app/git/trees/")) {
      const tree = Object.entries(files).map(([path, content], i) => ({
        path,
        type: "blob",
        sha: `${String(i).padStart(2, "0")}${"a".repeat(38)}`,
        size: content.length,
      }));
      return json({ sha: "t", truncated: false, tree });
    }
    return json({ message: "Not Found" }, 404);
  };
  return { fetcher, calls, pr, prComments, commit, writes: () => calls.filter((c) => c.method !== "GET") };
}
