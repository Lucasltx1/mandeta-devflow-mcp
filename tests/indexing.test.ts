import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubClient, indexableFileRequests } from "../src/github/client";
import type { IndexJobMessage } from "../src/github/types";
import { GITHUB_CALLS_PER_MESSAGE } from "../src/github/webhook";
import { MAX_CHUNK_CHARS, MAX_CHUNK_LINES, chunkFile } from "../src/indexing/chunker";
import { MAX_INDEX_FILE_BYTES, checkContent, checkPath, checkSize } from "../src/indexing/filter";
import {
  CandidateWriteError,
  MAX_QUEUE_RETRIES,
  enqueueReindex,
  handleIndexBatch,
  processIndexJob,
  type IndexingEnv,
} from "../src/indexing/queue-consumer";
import { ConfigError } from "../src/env";
import { parseGoldenQueries, scoreHits, vectorEval } from "../src/indexing/eval";
import { LEASE_MS, MAX_CONSUMER_WALL_MS, PathBusyError } from "../src/indexing/path-lease";
import { pipelineFailures } from "../src/services/pipeline-failures";
import { codeVectorIds, getIndexStatus, SearchInputError, semanticSearch } from "../src/indexing/search";
import { parseTargetName } from "../src/indexing/targets";
import { backfillMemoryVectors, saveMemory } from "../src/services/memory";
import { createProject } from "../src/services/workflow";
import goldenFixture from "./fixtures/golden-queries.json";

const enc = new TextEncoder();
const COMMIT = "c".repeat(40);
const bigTs = Array.from({ length: 130 }, (_, i) => `export const v${i} = ${i};`).join("\n");

// ---------------------------------------------------------------------------------------------
// Filter (denylist, size, binary, secret content)
// ---------------------------------------------------------------------------------------------

describe("indexing filter", () => {
  it.each([
    ".env",
    "config/.env.local",
    ".dev.vars",
    "a/b/key.pem",
    "certs/server.key",
    "id_rsa",
    "secrets/db.txt",
    "x/secrets/y.ts",
    "node_modules/a/index.js",
    "dist/app.js",
    ".git/config",
    "img/logo.png",
    "a.zip",
    "package-lock.json",
    "a.min.js",
  ])("denies %s", (path) => {
    expect(checkPath(path).ok).toBe(false);
  });

  it.each(["src/index.ts", "README.md", "docs/env.md", "src/environment.ts", "keyboard.ts"])("allows %s", (path) => {
    expect(checkPath(path).ok).toBe(true);
  });

  it("enforces the per-file size limit at the boundary", () => {
    expect(checkSize(MAX_INDEX_FILE_BYTES).ok).toBe(true);
    expect(checkSize(MAX_INDEX_FILE_BYTES + 1).ok).toBe(false);
  });

  it("rejects binary, non-UTF-8 and secret-looking content", () => {
    expect(checkContent(new Uint8Array([65, 0, 66])).result.ok).toBe(false);
    expect(checkContent(new Uint8Array([0xff, 0xfe, 0x41])).result.ok).toBe(false);
    expect(checkContent(enc.encode("x\n-----BEGIN RSA PRIVATE KEY-----\nabc")).result.ok).toBe(false);
    expect(checkContent(enc.encode(`token = ghp_${"a".repeat(36)}`)).result.ok).toBe(false);
  });

  it("returns the decoded text for clean files", () => {
    expect(checkContent(enc.encode("const a = 1;"))).toEqual({ result: { ok: true }, text: "const a = 1;" });
  });
});

// ---------------------------------------------------------------------------------------------
// Chunker (exact line ranges)
// ---------------------------------------------------------------------------------------------

describe("chunker", () => {
  it("keeps exact 1-based line ranges, provenance and overlap for code", () => {
    const lines = Array.from({ length: 150 }, (_, i) => `line ${i + 1}`);
    const chunks = chunkFile({ path: "src/a.ts", blobSha: "s1", content: `${lines.join("\n")}\n` });
    expect(chunks[0]?.startLine).toBe(1);
    expect(chunks.at(-1)?.endLine).toBe(150);
    for (const c of chunks) {
      expect(c.text).toBe(lines.slice(c.startLine - 1, c.endLine).join("\n"));
      expect(c.endLine - c.startLine + 1).toBeLessThanOrEqual(MAX_CHUNK_LINES);
      expect(c).toMatchObject({ path: "src/a.ts", blobSha: "s1" });
    }
    for (let i = 1; i < chunks.length; i++) expect(chunks[i]!.startLine).toBeLessThanOrEqual(chunks[i - 1]!.endLine);
  });

  it("splits Markdown on headings but not inside code fences", () => {
    const chunks = chunkFile({ path: "README.md", blobSha: "s", content: "# A\ntext\n```\n# not heading\n```\n## B\nmore\n" });
    expect(chunks.map((c) => [c.startLine, c.endLine])).toEqual([
      [1, 5],
      [6, 7],
    ]);
  });

  it("caps very long lines and yields nothing for blank files", () => {
    expect(chunkFile({ path: "a.js", blobSha: "s", content: "x".repeat(10_000) })[0]!.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    expect(chunkFile({ path: "a.js", blobSha: "s", content: "\n\n" })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Pipeline: reindex plan → queue job → D1 + Vectorize (GitHub, AI and Vectorize faked)
// ---------------------------------------------------------------------------------------------

interface StoredVector {
  id: string;
  values: number[];
  metadata: Record<string, unknown>;
}

const blobSha = (s: string): string =>
  `f${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(39, "0")}`;
const b64 = (s: string): string => btoa(String.fromCharCode(...enc.encode(s)));

interface CandidateOptions {
  readonly model?: string;
  readonly failWrites?: boolean;
}

function fakeIndex(store: Map<string, StoredVector>, failWrites = false) {
  const guard = (): void => {
    if (failWrites) throw new Error("candidate index down");
  };
  return {
    upsert: async (vs: StoredVector[]) => {
      guard();
      for (const v of vs) store.set(v.id, v);
      return { mutationId: "m" };
    },
    deleteByIds: async (ids: string[]) => {
      guard();
      for (const id of ids) store.delete(id);
      return { mutationId: "m" };
    },
    query: async (_v: number[], o: { topK: number; filter: { scope: string } }) => {
      const matches = [...store.values()]
        .filter((v) => v.metadata.scope === o.filter.scope)
        .slice(0, o.topK)
        .map((v) => ({ id: v.id, score: 0.9, metadata: v.metadata }));
      return { count: matches.length, matches };
    },
  };
}

interface HarnessOpts {
  aiFail?: boolean;
  next?: CandidateOptions;
  /** Symlinks in the tree (path -> link target); git stores the target text as a 120000 blob. */
  links?: Record<string, string>;
  /** Directories ("" = root) whose tree listing answers 404, as with lost access. */
  deniedTrees?: string[];
  /** Paths whose blob download answers 404 although the tree lists them. */
  missingBlobs?: string[];
  /** Runs before every embedding call (to overlap another delivery with this one). */
  beforeEmbed?: () => Promise<void>;
  /** Root-level files at other refs (an older commit); `files` is the default branch's HEAD. */
  snapshots?: Record<string, Record<string, string>>;
}

function harness(files: Record<string, string>, opts: HarnessOpts = {}) {
  const vectors = new Map<string, StoredVector>();
  const nextVectors = new Map<string, StoredVector>();
  const sent: IndexJobMessage[] = [];
  const requests: string[] = [];
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.pathname);
    if (url.pathname === "/repos/acme/app") return json({ default_branch: "main" });
    if (url.pathname === "/repos/acme/app/commits") return json([{ sha: COMMIT, html_url: "", commit: { message: "m", author: null } }]);
    if (url.pathname.startsWith("/repos/acme/app/git/trees/")) {
      const links = opts.links ?? {};
      const blobs = [
        ...Object.entries(files).map(([path, c]) => ({ path, mode: "100644", c })),
        ...Object.entries(links).map(([path, c]) => ({ path, mode: "120000", c })),
      ];
      if (url.searchParams.has("recursive")) {
        return json({ sha: "t", truncated: false, tree: blobs.map((b) => ({ path: b.path, mode: b.mode, type: "blob", sha: blobSha(b.c), size: b.c.length })) });
      }
      // Non-recursive listing: the root by ref, subtrees by the SHA from their parent ("tree-<dir>").
      const treeSha = decodeURIComponent(url.pathname.slice("/repos/acme/app/git/trees/".length));
      const dir = treeSha.startsWith("tree-") ? treeSha.slice("tree-".length) : "";
      if ((opts.deniedTrees ?? []).includes(dir)) return json({ message: "Not Found" }, 404);
      const snapshot = opts.snapshots?.[treeSha];
      const listed = snapshot === undefined ? blobs : Object.entries(snapshot).map(([path, c]) => ({ path, mode: "100644", c }));
      const prefix = dir === "" ? "" : `${dir}/`;
      const children = new Map<string, { path: string; mode: string; type: string; sha: string; size?: number }>();
      for (const b of listed.filter((x) => x.path.startsWith(prefix))) {
        const [head, ...rest] = b.path.slice(prefix.length).split("/");
        if (head === undefined) continue;
        children.set(head, rest.length > 0 ? { path: head, mode: "040000", type: "tree", sha: `tree-${prefix}${head}` } : { path: head, mode: b.mode, type: "blob", sha: blobSha(b.c), size: b.c.length });
      }
      if (dir !== "" && children.size === 0) return json({ message: "Not Found" }, 404);
      return json({ sha: "t", truncated: false, tree: [...children.values()] });
    }
    const blob = url.pathname.startsWith("/repos/acme/app/git/blobs/") ? [url.pathname, url.pathname.slice("/repos/acme/app/git/blobs/".length)] : null;
    if (blob !== null) {
      const missing = new Set((opts.missingBlobs ?? []).map((path) => blobSha(files[path] ?? "")));
      const known = [...Object.values(files), ...Object.values(opts.links ?? {}), ...Object.values(opts.snapshots ?? {}).flatMap((s) => Object.values(s))];
      const content = missing.has(blob[1] ?? "") ? undefined : known.find((c) => blobSha(c) === blob[1]);
      if (content === undefined) return json({ message: "Not Found" }, 404);
      return json({ encoding: "base64", content: b64(content) });
    }
    const m = /\/contents\/(.+)$/.exec(url.pathname);
    if (m !== null) {
      // Like GitHub: a symlink to a file is followed and served as type=file with the target's bytes.
      const requested = decodeURIComponent(m[1] ?? "");
      const link = opts.links?.[requested];
      const target = link === undefined ? requested : new URL(link, `https://x/${requested}`).pathname.slice(1);
      const content = files[target];
      if (content === undefined) return json({ message: "Not Found" }, 404);
      return json({ type: "file", sha: blobSha(content), size: content.length, encoding: "base64", content: b64(content) });
    }
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;

  const testEnv = {
    ...env,
    AI: {
      run: async (model: string, input: { text: string[] }) => {
        if (opts.beforeEmbed !== undefined) await opts.beforeEmbed();
        if (opts.aiFail === true) throw new Error("AI down");
        const dims = model === "@cf/baai/bge-base-en-v1.5" ? 768 : 1024;
        return { data: input.text.map((s) => Array.from({ length: dims }, (_, i) => ((s.length + i) % 7) / 7)) };
      },
    },
    VECTORIZE: fakeIndex(vectors),
    ...(opts.next === undefined
      ? {}
      : {
          VECTORIZE_NEXT: fakeIndex(nextVectors, opts.next.failWrites === true),
          ...(opts.next.model === undefined ? {} : { EMBEDDING_MODEL_NEXT: opts.next.model }),
        }),
    INDEX_QUEUE: {
      sendBatch: async (batch: { body: IndexJobMessage }[]) => {
        sent.push(...batch.map((b) => b.body));
      },
    },
  } as unknown as IndexingEnv;

  return { env: testEnv, vectors, nextVectors, sent, requests, fetcher, github: new GitHubClient(testEnv, { fetcher }) };
}

async function indexedRows(): Promise<{ path: string; chunk_count: number }[]> {
  return (await env.DB.prepare("SELECT path, chunk_count FROM indexed_files ORDER BY path").all<{ path: string; chunk_count: number }>())
    .results;
}

describe("indexing pipeline", () => {
  // indexed_files is only used by this file; start each test from an empty index.
  beforeEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM indexed_files"), env.DB.prepare("DELETE FROM indexed_files_next")]);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("plans only indexable files and the consumer indexes them with exact provenance", async () => {
    const h = harness({
      "src/a.ts": bigTs,
      "README.md": "# Hi\nok\n",
      ".env": "SECRET=1",
      "keys/x.pem": "k",
      "img.png": "p",
      "leak.ts": "const k = '-----BEGIN PRIVATE KEY-----'",
    });
    const plan = await enqueueReindex(h.env, "full", h.github);
    expect(plan).toMatchObject({ upserts: 3, deletes: 0 });
    expect(h.sent).toHaveLength(1);
    expect([...h.sent[0]!.upserts].sort()).toEqual(["README.md", "leak.ts", "src/a.ts"]);

    // leak.ts passes the path filter but its content is refused before embedding.
    expect(await processIndexJob(h.env, h.github, h.sent[0]!)).toEqual({ indexed: 2, unchanged: 0, skipped: 1, deleted: 0 });
    const rows = await indexedRows();
    expect(rows.map((r) => r.path)).toEqual(["README.md", "src/a.ts"]);
    expect(h.vectors.size).toBe(rows.reduce((n, r) => n + r.chunk_count, 0));
    for (const v of h.vectors.values()) {
      expect(v.values).toHaveLength(1024);
      expect(v.metadata).toMatchObject({ scope: "repo-code" });
      expect(Number(v.metadata.start_line)).toBeGreaterThanOrEqual(1);
      expect(String(v.metadata.blob_sha)).toMatch(/^f/);
      expect(String(v.metadata.path)).not.toContain("leak");
    }
    const status = await getIndexStatus(h.env);
    expect(status.lastSyncRun).toMatchObject({ id: plan.syncRunId, status: "done", filesProcessed: 3 });
  });

  it("a large reindex completes with every message within the GitHub call budget", async () => {
    const files = Object.fromEntries(Array.from({ length: 38 }, (_, i) => [`pkg/src/routes/f${i}.ts`, `export const v${i} = ${i};\n`]));
    const h = harness(files);
    const plan = await enqueueReindex(h.env, "full", h.github);
    expect(h.sent.length).toBeGreaterThan(1);
    for (const job of h.sent) {
      const before = h.requests.length;
      await processIndexJob(h.env, h.github, job);
      const made = h.requests.length - before;
      // The planned cost is what the client really spends.
      expect(made).toBe(job.upserts.reduce((sum, path) => sum + indexableFileRequests(path), 0));
      expect(made).toBeLessThanOrEqual(GITHUB_CALLS_PER_MESSAGE);
    }
    expect((await getIndexStatus(h.env)).lastSyncRun).toMatchObject({ id: plan.syncRunId, status: "done", filesProcessed: 38 });
  });

  it("incremental reindex skips unchanged blobs; deletes remove vectors and the row", async () => {
    const files: Record<string, string> = { "src/a.ts": bigTs, "src/b.ts": "export const b = 1;\n" };
    const h = harness(files);
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    await h.env.DB.prepare(`INSERT INTO sync_runs ("trigger", status, error_message) VALUES ('webhook', 'error', 'boom')`).run();
    expect((await pipelineFailures(h.env)).indexing).toMatchObject({ failedRuns: 1 });
    expect((await enqueueReindex(h.env, "incremental", h.github)).syncRunId).toBeNull();
    // Nothing left to index: the check itself is recorded, and the earlier failure counts as repaired.
    expect((await pipelineFailures(h.env)).indexing).toBeNull();

    const before = h.vectors.size;
    delete files["src/a.ts"]; // deletes are reconciled at HEAD: the file must really be gone
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: [], deletes: ["src/a.ts"] });
    expect((await codeVectorIds("src/a.ts", 10)).filter((id) => h.vectors.has(id))).toEqual([]);
    expect(h.vectors.size).toBeLessThan(before);
    expect((await indexedRows()).map((r) => r.path)).toEqual(["src/b.ts"]);
  });

  it("a delayed message from an older commit never overwrites the newer vectors of a path", async () => {
    const OLD = "0".repeat(40);
    const h = harness({ "a.ts": "export const v = 2;\n" }, { snapshots: { [OLD]: { "a.ts": "export const v = 1;\n" } } });
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: OLD, upserts: ["a.ts"], deletes: [] });
    const row = await env.DB.prepare("SELECT blob_sha FROM indexed_files WHERE path = 'a.ts'").first<{ blob_sha: string }>();
    expect(row?.blob_sha).toBe(blobSha("export const v = 2;\n"));
  });

  it("a delayed delete never removes a path that exists again at HEAD", async () => {
    const OLD = "0".repeat(40);
    const h = harness({ "a.ts": "export const v = 2;\n" }, { snapshots: { [OLD]: {} } });
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["a.ts"], deletes: [] });
    const before = h.vectors.size;
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: OLD, upserts: [], deletes: ["a.ts"] });
    expect((await indexedRows()).map((r) => r.path)).toEqual(["a.ts"]);
    expect(h.vectors.size).toBe(before);
  });

  it("vectors written before a failed bookkeeping write are still tracked and deleted later", async () => {
    const h = harness({ "src/a.ts": bigTs });
    // D1 fails the final bookkeeping write, after Vectorize accepted the file's vectors.
    const failing = {
      ...h.env,
      DB: {
        prepare: (sql: string) => {
          const stmt = env.DB.prepare(sql);
          if (!/UPDATE indexed_files SET blob_sha = \?1, chunk_count = \?2/.test(sql)) return stmt;
          return {
            bind: (...args: unknown[]) => {
              const bound = stmt.bind(...args);
              return {
                first: async () => {
                  if (h.vectors.size > 0) throw new Error("D1 down");
                  return bound.first();
                },
              };
            },
          };
        },
        batch: (s: D1PreparedStatement[]) => env.DB.batch(s),
      } as unknown as D1Database,
    } as IndexingEnv;
    const job = { type: "index_files" as const, syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] };
    await expect(processIndexJob(failing, h.github, job)).rejects.toThrow("D1 down");
    expect(h.vectors.size).toBeGreaterThan(1);
    const pending = await env.DB.prepare("SELECT blob_sha, chunk_count FROM indexed_files WHERE path = 'src/a.ts'").first<{ blob_sha: string; chunk_count: number }>();
    expect(pending?.chunk_count).toBeGreaterThanOrEqual(h.vectors.size); // every written id is tracked
    expect(pending?.blob_sha).not.toBe(blobSha(bigTs)); // and it is never mistaken for an indexed blob

    // A later reconcile that finds the file gone deletes every vector the failed run wrote.
    const gone = harness({});
    const shared = { ...gone.env, VECTORIZE: h.env.VECTORIZE } as IndexingEnv;
    await processIndexJob(shared, gone.github, { ...job, upserts: [], deletes: ["src/a.ts"] });
    expect(h.vectors.size).toBe(0);
    expect(await indexedRows()).toEqual([]);
  });

  it("overlapping deliveries of one path are serialized: the later one waits and then indexes the newest HEAD", async () => {
    const files: Record<string, string> = { "src/a.ts": bigTs };
    const job = (sha: string) => ({ type: "index_files" as const, syncRunId: 0, commitSha: sha, upserts: ["src/a.ts"], deletes: [] });
    const late = job(COMMIT);
    let overlapped: unknown = null;
    let h: ReturnType<typeof harness> | undefined;
    h = harness(files, {
      beforeEmbed: async () => {
        if (overlapped !== null || h === undefined) return;
        overlapped = "running";
        files["src/a.ts"] = "export const tiny = 1;\n"; // HEAD moves while the first delivery embeds
        overlapped = await processIndexJob(h.env, h.github, late).catch((error: unknown) => error);
      },
    });
    await processIndexJob(h.env, h.github, job("1".repeat(40)));
    expect(overlapped).toBeInstanceOf(PathBusyError); // never interleaved with the first write
    await processIndexJob(h.env, h.github, late); // its retry
    const row = await env.DB.prepare("SELECT blob_sha, chunk_count FROM indexed_files WHERE path = 'src/a.ts'").first<{ blob_sha: string; chunk_count: number }>();
    expect(row).toEqual({ blob_sha: blobSha("export const tiny = 1;\n"), chunk_count: 1 });
    expect(h.vectors.size).toBe(1); // the bigger first version left no orphan
  });

  it("a live writer can never lose its lease: it outlasts the longest a consumer may run", () => {
    expect(LEASE_MS).toBeGreaterThan(MAX_CONSUMER_WALL_MS);
  });

  it("a busy path retries when the lease expires, so retries never run out before an abandoned lease does", async () => {
    const h = harness({ "src/a.ts": "x\n" });
    const startedAt = Date.now() - 5 * 60_000; // a writer that died 5 minutes ago
    await env.DB.prepare("INSERT INTO indexed_files (path, blob_sha, chunk_count, size_bytes, last_indexed_at) VALUES ('src/a.ts', 'pending:dead', 2, 0, ?1)")
      .bind(startedAt)
      .run();
    vi.stubGlobal("fetch", h.fetcher);
    const delays: number[] = [];
    const message = {
      id: "busy-1",
      attempts: 1,
      body: { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] },
      ack: () => delays.push(-1),
      retry: (o: { delaySeconds: number }) => delays.push(o.delaySeconds),
    };
    await handleIndexBatch({ messages: [message] } as unknown as MessageBatch<IndexJobMessage>, h.env);
    const remaining = (startedAt + LEASE_MS - Date.now()) / 1000;
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(Math.floor(remaining));
    expect(delays[0]).toBeLessThanOrEqual(Math.ceil(remaining) + 5);
    vi.unstubAllGlobals();
  });

  it("a path busy only on the candidate also retries when the candidate's lease ends", async () => {
    const h = harness({ "src/a.ts": "x\n" }, { next: {} });
    const startedAt = Date.now() - 5 * 60_000; // a target=next writer that died 5 minutes ago
    await env.DB.prepare("INSERT INTO indexed_files_next (path, blob_sha, chunk_count, size_bytes, last_indexed_at) VALUES ('src/a.ts', 'pending:dead', 2, 0, ?1)")
      .bind(startedAt)
      .run();
    vi.stubGlobal("fetch", h.fetcher);
    const delays: number[] = [];
    const message = {
      id: "busy-next-1",
      attempts: 1,
      body: { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] },
      ack: () => delays.push(-1),
      retry: (o: { delaySeconds: number }) => delays.push(o.delaySeconds),
    };
    await handleIndexBatch({ messages: [message] } as unknown as MessageBatch<IndexJobMessage>, h.env);
    const remaining = (startedAt + LEASE_MS - Date.now()) / 1000;
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(Math.floor(remaining));
    expect(delays[0]).toBeLessThanOrEqual(Math.ceil(remaining) + 5);
    expect(await indexedRows()).toEqual([{ path: "src/a.ts", chunk_count: 1 }]); // the active index was written
    vi.unstubAllGlobals();
  });

  it("a legacy 'pending' row (before leases had a token) is never counted, and is taken over once old", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" });
    await env.DB.prepare("INSERT INTO indexed_files (path, blob_sha, chunk_count, size_bytes, last_indexed_at) VALUES ('src/a.ts', 'pending', 3, 9, ?1)")
      .bind(Date.now() - LEASE_MS - 1)
      .run();
    for (const id of await codeVectorIds("src/a.ts", 3)) h.vectors.set(id, { id, values: [], metadata: { scope: "repo-code" } });
    expect(await getIndexStatus(h.env)).toMatchObject({ filesIndexed: 0, chunksTotal: 0 });
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] });
    expect(await indexedRows()).toEqual([{ path: "src/a.ts", chunk_count: 1 }]);
    expect(h.vectors.size).toBe(1); // the legacy intent's extra ids were tracked and deleted
  });

  it("a fresh legacy 'pending' row is a live writer: the path is busy, not taken over", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" });
    await env.DB.prepare("INSERT INTO indexed_files (path, blob_sha, chunk_count, size_bytes, last_indexed_at) VALUES ('src/a.ts', 'pending', 3, 9, ?1)")
      .bind(Date.now() - 60_000)
      .run();
    const job = { type: "index_files" as const, syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] };
    await expect(processIndexJob(h.env, h.github, job)).rejects.toBeInstanceOf(PathBusyError);
    expect(await indexedRows()).toEqual([{ path: "src/a.ts", chunk_count: 3 }]);
  });

  it("a failed write expires its lease, so the retry is not blocked", async () => {
    const h = harness({ "src/a.ts": "x\n" }, { aiFail: true });
    const job = { type: "index_files" as const, syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] };
    await expect(processIndexJob(h.env, h.github, job)).rejects.toThrow("AI down");
    const healthy = harness({ "src/a.ts": "x\n" });
    expect(await processIndexJob(healthy.env, healthy.github, job)).toMatchObject({ indexed: 1 });
  });

  it("removes stale tail vectors when a file shrinks", async () => {
    const files: Record<string, string> = { "src/a.ts": bigTs };
    const h = harness(files);
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    expect(h.vectors.size).toBeGreaterThan(1);
    files["src/a.ts"] = "export const tiny = 1;\n";
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] });
    expect(h.vectors.size).toBe(1);
  });

  it("queue batch retries failures, records the error on the last attempt and acks invalid messages", async () => {
    const h = harness({ "src/a.ts": "x\n" }, { aiFail: true });
    await enqueueReindex(h.env, "full", h.github);
    vi.stubGlobal("fetch", h.fetcher); // handleIndexBatch builds its own GitHubClient on global fetch
    const calls: string[] = [];
    const msg = (attempts: number, body: unknown) => ({
      id: String(attempts),
      attempts,
      body,
      ack: () => calls.push(`ack${attempts}`),
      retry: (o: { delaySeconds: number }) => calls.push(`retry${attempts}:${o.delaySeconds}`),
    });
    await handleIndexBatch(
      { messages: [msg(1, h.sent[0]), msg(4, h.sent[0]), msg(1, { bogus: true })] } as unknown as MessageBatch<IndexJobMessage>,
      h.env,
    );
    expect(calls).toEqual(["retry1:30", "ack4", "ack1"]);
    const run = await env.DB.prepare("SELECT status, error_message FROM sync_runs WHERE id = ?1")
      .bind(h.sent[0]!.syncRunId)
      .first<{ status: string; error_message: string }>();
    expect(run?.status).toBe("error");
    expect(run?.error_message).toMatch(/AI down/);
  });

  it("does not count or reprocess a redelivery before the other jobs in a run complete", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;", "src/b.ts": "export const b = 2;" });
    const plan = await enqueueReindex(h.env, "full", h.github);
    const job = h.sent[0]!;
    await processIndexJob(h.env, h.github, { ...job, upserts: ["src/a.ts"] }, "message-a");
    expect(await processIndexJob(h.env, h.github, { ...job, upserts: ["src/a.ts"] }, "message-a"))
      .toEqual({ indexed: 0, unchanged: 0, skipped: 0, deleted: 0 });
    const progress = () => h.env.DB.prepare("SELECT status, files_processed FROM sync_runs WHERE id = ?1").bind(plan.syncRunId).first();
    expect(await progress()).toMatchObject({ status: "running", files_processed: 1 });
    await processIndexJob(h.env, h.github, { ...job, upserts: ["src/b.ts"] }, "message-b");
    expect(await progress()).toMatchObject({ status: "done", files_processed: 2 });
  });

  it("never follows a symlink, even to a file the filter would allow, and drops its old vectors", async () => {
    // A link with an innocent name pointing into an excluded directory: the Contents API would serve
    // the target's bytes as type=file; the Git tree shows mode 120000 and nothing is downloaded.
    const files: Record<string, string> = { "keys/secret.ts": "export const key = 'top secret';\n", "src/ok.ts": "export const ok = 1;\n" };
    const links: Record<string, string> = { "src/config.ts": "../keys/secret.ts" };
    const h = harness(files, { links });
    // Seed old vectors for the link path, as an earlier (vulnerable) run would have left them.
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/ok.ts"], deletes: [] });
    await env.DB.prepare("INSERT INTO indexed_files (path, blob_sha, chunk_count) VALUES ('src/config.ts', 'old', 1)").run();
    const [oldId] = await codeVectorIds("src/config.ts", 1);
    h.vectors.set(oldId!, { id: oldId!, values: [], metadata: { scope: "repo-code", path: "src/config.ts" } });

    const counts = await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/config.ts"], deletes: [] });
    expect(counts).toMatchObject({ skipped: 1, indexed: 0 });
    expect((await indexedRows()).map((r) => r.path)).toEqual(["src/ok.ts"]);
    expect(h.vectors.has(oldId!)).toBe(false);
    for (const v of h.vectors.values()) expect(String(v.metadata.path)).not.toBe("src/config.ts");
    expect([...h.vectors.values()].some((v) => JSON.stringify(v.metadata).includes("top secret"))).toBe(false);
  });

  it("a 404 that the tree cannot confirm (lost access) throws and keeps the vectors", async () => {
    const files: Record<string, string> = { "src/a.ts": "export const a = 1;\n" };
    const deniedTrees: string[] = [];
    const h = harness(files, { deniedTrees });
    const job = { type: "index_files" as const, syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] };
    await processIndexJob(h.env, h.github, job);
    const before = [...h.vectors.keys()].sort();
    expect(before.length).toBeGreaterThan(0);

    for (const denied of [[""], ["src"]]) {
      deniedTrees.splice(0, deniedTrees.length, ...denied); // the root, then a subtree, answers 404
      await expect(processIndexJob(h.env, h.github, job)).rejects.toThrow(/cannot confirm/);
      expect([...h.vectors.keys()].sort()).toEqual(before);
      expect((await indexedRows()).map((r) => r.path)).toEqual(["src/a.ts"]);
    }
  });

  it("a blob that 404s after the tree confirmed the file throws and keeps the vectors", async () => {
    const files: Record<string, string> = { "src/a.ts": "export const a = 1;\n" };
    const missingBlobs: string[] = [];
    const h = harness(files, { missingBlobs });
    const job = { type: "index_files" as const, syncRunId: 0, commitSha: COMMIT, upserts: ["src/a.ts"], deletes: [] };
    await processIndexJob(h.env, h.github, job);
    const before = [...h.vectors.keys()].sort();
    files["src/a.ts"] = "export const a = 2;\n"; // new blob, so the consumer must download it
    missingBlobs.push("src/a.ts");
    h.requests.length = 0;
    await expect(processIndexJob(h.env, h.github, job)).rejects.toMatchObject({ status: 404 });
    expect(h.requests).toContain(`/repos/acme/app/git/blobs/${blobSha(files["src/a.ts"])}`);
    expect([...h.vectors.keys()].sort()).toEqual(before);
    expect((await indexedRows()).map((r) => r.path)).toEqual(["src/a.ts"]);
  });

  it("finds a file whose name repeats a directory on its path", async () => {
    // The first 'config.ts' is a directory: only the last segment of the path may match a file.
    const files: Record<string, string> = { "src/config.ts/config.ts": "export const c = 1;\n" };
    const h = harness(files);
    const counts = await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/config.ts/config.ts"], deletes: [] });
    expect(counts).toMatchObject({ indexed: 1, skipped: 0 });
    expect((await indexedRows()).map((r) => r.path)).toEqual(["src/config.ts/config.ts"]);
  });

  it("pathExists answers from the tree and throws when absence cannot be confirmed", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" });
    expect(await h.github.pathExists("src/a.ts", "main")).toBe(true);
    expect(await h.github.pathExists("src/b.ts", "main")).toBe(false);
    expect(await h.github.pathExists("lib/x.ts", "main")).toBe(false);
    const denied = harness({ "src/a.ts": "x" }, { deniedTrees: ["src"] });
    await expect(denied.github.pathExists("src/a.ts", "main")).rejects.toThrow();
  });

  it("deletes only when a readable tree proves the path is gone", async () => {
    const files: Record<string, string> = { "src/deep/a.ts": "export const a = 1;\n", "README.md": "# r\n" };
    const h = harness(files);
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/deep/a.ts"], deletes: [] });
    delete files["src/deep/a.ts"]; // the whole src/ directory is gone; the root is still readable
    const counts = await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: ["src/deep/a.ts"], deletes: [] });
    expect(counts).toMatchObject({ deleted: 1 });
    expect(await indexedRows()).toEqual([]);
  });

  it("removes old vectors when a previously indexed file becomes too large", async () => {
    const files = { "src/a.ts": "export const a = 1;" };
    const h = harness(files);
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    expect(h.vectors.size).toBeGreaterThan(0);
    files["src/a.ts"] = "x".repeat(512 * 1024 + 1);
    const repair = await enqueueReindex(h.env, "incremental", h.github);
    expect(repair).toMatchObject({ upserts: 0, deletes: 1 });
    await processIndexJob(h.env, h.github, h.sent[1]!);
    expect(h.vectors.size).toBe(0);
  });

  it("returns references to distinct files without sending their snippets", async () => {
    const h = harness({ "src/a.ts": bigTs, "src/b.ts": "export const b = 2;" });
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    const hits = await semanticSearch(h.env, { query: "export", scope: "repo-code", topK: 2, distinctPaths: true, includeSnippets: false });
    expect(hits).toMatchObject([{ path: "src/a.ts", snippet: "" }, { path: "src/b.ts", snippet: "" }]);
  });

  it("semanticSearch reranks a wider pool of code, and leaves memories in the index order", async () => {
    const h = harness({});
    const asked: number[] = [];
    const matches = [
      ...Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, score: 0.65 - i / 1000, metadata: { path: `docs/D${i}.md`, title: `docs/D${i}.md` } })),
      { id: "s", score: 0.62, metadata: { path: "src/a.ts", title: "src/a.ts" } },
    ];
    const VECTORIZE = {
      query: async (_v: number[], o: { topK: number }) => {
        asked.push(o.topK);
        return { count: matches.length, matches: matches.slice(0, o.topK) };
      },
    } as unknown as VectorizeIndex;
    const searchEnv = { ...h.env, VECTORIZE };

    const code = await semanticSearch(searchEnv, { query: "lock", scope: "repo-code", topK: 3 });
    expect(code.map((c) => c.id)).toEqual(["s", "d0", "d1"]);
    expect(code[0]?.score).toBe(0.62);
    const memories = await semanticSearch(searchEnv, { query: "lock", scope: "agent-memory", topK: 3 });
    expect(memories.map((c) => c.id)).toEqual(["d0", "d1", "d2"]);
    expect(asked).toEqual([50, 3]);
  });

  it("semanticSearch returns path, line range and blob_sha, and validates input", async () => {
    const h = harness({ "src/a.ts": bigTs });
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    const hits = await semanticSearch(h.env, { query: "where is v3", scope: "repo-code", topK: 3 });
    expect(hits).toHaveLength(3);
    const hit = hits[0] as { path: string; startLine: number; endLine: number; blobSha: string; score: number };
    expect(hit.path).toBe("src/a.ts");
    expect(hit.endLine).toBeGreaterThanOrEqual(hit.startLine);
    expect(hit.blobSha).toBe(blobSha(bigTs));
    await expect(semanticSearch(h.env, { query: " ", scope: "repo-code" })).rejects.toThrow();
    await expect(semanticSearch(h.env, { query: "x", scope: "other" as "repo-code" })).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Blue/green: candidate index (VECTORIZE_NEXT), memories, vector_eval
// ---------------------------------------------------------------------------------------------

async function nextRows(): Promise<{ path: string; chunk_count: number }[]> {
  return (
    await env.DB.prepare("SELECT path, chunk_count FROM indexed_files_next ORDER BY path").all<{ path: string; chunk_count: number }>()
  ).results;
}

describe("blue/green candidate index", () => {
  beforeEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM indexed_files"), env.DB.prepare("DELETE FROM indexed_files_next")]);
  });

  it("without a candidate nothing changes and index_status reports none", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" });
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    expect(h.nextVectors.size).toBe(0);
    expect(await nextRows()).toEqual([]);
    expect((await getIndexStatus(h.env)).candidate).toBeNull();
    await expect(enqueueReindex(h.env, "full", h.github, "next")).rejects.toBeInstanceOf(SearchInputError);
  });

  it("writes and deletes in both indexes, each with its own bookkeeping", async () => {
    const files: Record<string, string> = { "src/a.ts": bigTs, "src/b.ts": "export const b = 1;\n" };
    const h = harness(files, { next: {} });
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    expect(h.nextVectors.size).toBe(h.vectors.size);
    expect(await nextRows()).toEqual(await indexedRows());
    const status = await getIndexStatus(h.env);
    expect(status.candidate).toMatchObject({ model: "@cf/baai/bge-m3", dimensions: 1024, filesIndexed: 2, chunksTotal: h.vectors.size });

    delete files["src/a.ts"];
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: [], deletes: ["src/a.ts"] });
    expect((await nextRows()).map((r) => r.path)).toEqual(["src/b.ts"]);
    expect(h.nextVectors.size).toBe(h.vectors.size);
  });

  it("a candidate failure keeps the active index and retries the job; target=next repairs the candidate later", async () => {
    const files = { "src/a.ts": bigTs, "README.md": "# Hi\nok\n" };
    const broken = harness(files, { next: { failWrites: true } });
    await enqueueReindex(broken.env, "full", broken.github);
    await expect(processIndexJob(broken.env, broken.github, broken.sent[0]!)).rejects.toBeInstanceOf(CandidateWriteError);
    expect((await indexedRows()).map((r) => r.path)).toEqual(["README.md", "src/a.ts"]);
    // The candidate only holds write intents: never counted as indexed, always redone.
    const intents = await env.DB.prepare("SELECT DISTINCT blob_sha FROM indexed_files_next").all<{ blob_sha: string }>();
    expect(intents.results.length).toBeGreaterThan(0);
    expect(intents.results.every((r) => r.blob_sha.startsWith("pending:"))).toBe(true);
    expect((await getIndexStatus(broken.env)).candidate).toMatchObject({ filesIndexed: 0, chunksTotal: 0 });

    const healthy = harness(files, { next: {} });
    const plan = await enqueueReindex(healthy.env, "incremental", healthy.github, "next");
    expect(plan.upserts).toBe(2);
    expect(healthy.sent.every((job) => job.target === "next")).toBe(true);
    await processIndexJob(healthy.env, healthy.github, healthy.sent[0]!);
    expect(await nextRows()).toEqual(await indexedRows());
    expect(healthy.vectors.size).toBe(0); // the "next" job never touches the active index
  });

  it("the queue retries a candidate failure, and the last attempt completes the run without failing it", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" }, { next: { failWrites: true } });
    await enqueueReindex(h.env, "full", h.github);
    vi.stubGlobal("fetch", h.fetcher);
    const calls: string[] = [];
    const msg = (attempts: number) => ({
      id: `cand-${attempts}`,
      attempts,
      body: h.sent[0],
      ack: () => calls.push(`ack${attempts}`),
      retry: () => calls.push(`retry${attempts}`),
    });
    await handleIndexBatch({ messages: [msg(1)] } as unknown as MessageBatch<IndexJobMessage>, h.env);
    const run = () => env.DB.prepare("SELECT status, files_processed, error_message FROM sync_runs WHERE id = ?1").bind(h.sent[0]!.syncRunId).first();
    expect(await run()).toMatchObject({ status: "running", files_processed: 0 }); // not counted before the retry
    await handleIndexBatch({ messages: [msg(MAX_QUEUE_RETRIES + 1)] } as unknown as MessageBatch<IndexJobMessage>, h.env);
    expect(calls).toEqual(["retry1", `ack${MAX_QUEUE_RETRIES + 1}`]);
    expect(await run()).toMatchObject({ status: "done", files_processed: 1 }); // the active index is complete
    expect((await run())?.error_message).toMatch(/candidate stale for 1 path\(s\)/); // and the candidate needs a repair
    expect((await getIndexStatus(h.env)).lastSyncRun).toMatchObject({ errorMessage: expect.stringMatching(/candidate stale/) });
    vi.unstubAllGlobals();
  });

  it("a target=next job fails (and retries) when the candidate is down", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" }, { next: { failWrites: true } });
    await enqueueReindex(h.env, "full", h.github, "next");
    await expect(processIndexJob(h.env, h.github, h.sent[0]!)).rejects.toThrow("candidate index down");
  });

  it("embeds the candidate with its own model and searches it on request", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" }, { next: { model: "@cf/baai/bge-base-en-v1.5" } });
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    expect([...h.vectors.values()][0]?.values).toHaveLength(1024);
    expect([...h.nextVectors.values()][0]?.values).toHaveLength(768);
    expect((await getIndexStatus(h.env)).candidate).toMatchObject({ model: "@cf/baai/bge-base-en-v1.5", dimensions: 768 });
    const hits = await semanticSearch(h.env, { query: "a", scope: "repo-code", target: "next" });
    expect(hits.map((x) => (x as { path: string }).path)).toEqual(["src/a.ts"]);
  });

  it("rejects an unknown embedding model and an invalid target", async () => {
    const h = harness({}, { next: { model: "@cf/unknown/model" } });
    await expect(semanticSearch(h.env, { query: "a", scope: "repo-code", target: "next" })).rejects.toBeInstanceOf(ConfigError);
    expect(() => parseTargetName("blue")).toThrow(SearchInputError);
    expect(parseTargetName(undefined)).toBe("active");
  });

  it("memories are mirrored into the candidate and can be backfilled in pages", async () => {
    const broken = harness({}, { next: { failWrites: true } });
    const slug = `bg-${Date.now().toString(36)}`;
    await createProject(broken.env as unknown as Parameters<typeof createProject>[0], { slug, name: "BG" });
    const memEnv = broken.env as unknown as Parameters<typeof saveMemory>[0];
    const first = await saveMemory(memEnv, { project_slug: slug, category: "adr", title: "Usar D1", content: "estado no d1", author_agent: "claude" });
    expect(broken.vectors.has(`m:${first.id}`)).toBe(true); // saved despite the candidate failure
    expect(broken.nextVectors.size).toBe(0);

    const healthy = harness({}, { next: {} });
    const healthyEnv = healthy.env as unknown as Parameters<typeof saveMemory>[0];
    const second = await saveMemory(healthyEnv, { project_slug: slug, category: "pitfall", title: "x", content: "y", author_agent: "codex" });
    expect(healthy.nextVectors.has(`m:${second.id}`)).toBe(true);

    const page1 = await backfillMemoryVectors(healthyEnv, "next", first.id - 1, 1);
    expect(page1).toEqual({ target: "next", processed: 1, nextCursor: first.id });
    expect(healthy.nextVectors.get(`m:${first.id}`)?.metadata).toMatchObject({ scope: "agent-memory", memory_id: first.id, category: "adr" });
    const rest = await backfillMemoryVectors(healthyEnv, "next", second.id, 500);
    expect(rest.nextCursor).toBeNull();
  });
});

describe("blue/green hardening (independent review of task 15)", () => {
  beforeEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM indexed_files"), env.DB.prepare("DELETE FROM indexed_files_next")]);
  });

  it("an invalid EMBEDDING_MODEL_NEXT never breaks active indexing, memories or index_status", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" }, { next: { model: "@cf/unknown/model" } });
    await enqueueReindex(h.env, "full", h.github);
    expect(await processIndexJob(h.env, h.github, h.sent[0]!)).toMatchObject({ indexed: 1 });
    expect((await indexedRows()).map((r) => r.path)).toEqual(["src/a.ts"]);
    expect(h.nextVectors.size).toBe(0);

    const slug = `bgh-${Date.now().toString(36)}`;
    await createProject(h.env as unknown as Parameters<typeof createProject>[0], { slug, name: "BGH" });
    const memEnv = h.env as unknown as Parameters<typeof saveMemory>[0];
    const saved = await saveMemory(memEnv, { project_slug: slug, category: "adr", title: "t", content: "c", author_agent: "claude" });
    expect(h.vectors.has(`m:${saved.id}`)).toBe(true);

    const status = await getIndexStatus(h.env);
    expect(status.candidate).toMatchObject({ error: expect.stringContaining("EMBEDDING_MODEL_NEXT") });
    // Explicit candidate operations still surface the misconfiguration.
    await expect(enqueueReindex(h.env, "full", h.github, "next")).rejects.toBeInstanceOf(ConfigError);
    await expect(vectorEval(h.env, { queries: [{ query: "a", expected_paths: ["src/a.ts"] }] }, async () => [])).rejects.toBeInstanceOf(ConfigError);
  });

  it("full reindex re-embeds even when the bookkeeping already lists the blob (rollback / stale bookkeeping)", async () => {
    const h = harness({ "src/a.ts": bigTs, "src/b.ts": "export const b = 1;\n" });
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    const expected = h.vectors.size;
    h.vectors.clear(); // the index lost its vectors but indexed_files still vouches for them

    expect((await enqueueReindex(h.env, "incremental", h.github)).syncRunId).toBeNull();
    h.sent.length = 0;
    await enqueueReindex(h.env, "full", h.github);
    expect(h.sent.every((job) => job.force === true)).toBe(true);
    expect(await processIndexJob(h.env, h.github, h.sent[0]!)).toMatchObject({ indexed: 2, unchanged: 0 });
    expect(h.vectors.size).toBe(expected);
  });

  it("full reindex of the candidate overrides stale candidate bookkeeping", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" }, { next: {} });
    await env.DB.prepare("INSERT INTO indexed_files_next (path, blob_sha, chunk_count, size_bytes, last_indexed_at) VALUES (?1, ?2, 1, 10, 0)")
      .bind("src/a.ts", blobSha("export const a = 1;\n"))
      .run();
    await enqueueReindex(h.env, "full", h.github, "next");
    expect(await processIndexJob(h.env, h.github, h.sent[0]!)).toMatchObject({ indexed: 1 });
    expect(h.nextVectors.size).toBeGreaterThan(0);
  });

  it("the golden-query fixture is not indexed (it would match its own queries)", () => {
    expect(checkPath("tests/fixtures/golden-queries.json").ok).toBe(false);
  });
});

describe("vector_eval", () => {
  beforeEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM indexed_files"), env.DB.prepare("DELETE FROM indexed_files_next")]);
  });

  it("scores recall@k and reciprocal rank", () => {
    expect(scoreHits(["x", "a", "a", "b"], ["a", "b"], 2)).toEqual({ recall: 0.5, reciprocalRank: 0.5 });
    expect(scoreHits(["a", "b"], ["a", "b"], 5)).toEqual({ recall: 1, reciprocalRank: 1 });
    expect(scoreHits(["x"], ["a"], 5)).toEqual({ recall: 0, reciprocalRank: 0 });
  });

  it("validates golden queries, and the repository fixture is valid", () => {
    expect(() => parseGoldenQueries([])).toThrow(SearchInputError);
    expect(() => parseGoldenQueries([{ query: "q", expected_paths: [] }])).toThrow(SearchInputError);
    expect(() => parseGoldenQueries([{ query: " ", expected_paths: ["a"] }])).toThrow(SearchInputError);
    expect(() => parseGoldenQueries(Array.from({ length: 51 }, () => ({ query: "q", expected_paths: ["a"] })))).toThrow(SearchInputError);
    const fixture = parseGoldenQueries(goldenFixture);
    expect(fixture.length).toBeGreaterThanOrEqual(10);
    expect(fixture.every((q) => q.expectedPaths.every((p) => /^(src|scripts)\//.test(p)))).toBe(true);
  });

  it("compares active and candidate and reports the delta", async () => {
    const broken = harness({ "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" }, { next: { failWrites: true } });
    await enqueueReindex(broken.env, "full", broken.github);
    await expect(processIndexJob(broken.env, broken.github, broken.sent[0]!)).rejects.toBeInstanceOf(CandidateWriteError); // candidate stays empty
    const queries = [{ query: "onde fica a", expected_paths: ["src/a.ts"] }];
    const report = await vectorEval(broken.env, { k: 5, queries }, async () => {
      throw new Error("must not load defaults when queries are given");
    });
    expect(report).toMatchObject({ k: 5, queryCount: 1, active: { target: "active", recallAtK: 1 }, candidate: { target: "next", recallAtK: 0, mrr: 0 } });
    expect(report.delta).toEqual({ recallAtK: -1, mrr: -report.active.mrr });
  });

  it("without a candidate evaluates only the active index and loads default queries", async () => {
    const h = harness({ "src/a.ts": "export const a = 1;\n" });
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    const report = await vectorEval(h.env, {}, async () => ({ queries: [{ query: "a", expected_paths: ["src/a.ts"] }] }));
    expect(report).toMatchObject({ k: 5, candidate: null, delta: null, active: { recallAtK: 1, mrr: 1 } });
    await expect(vectorEval(h.env, { k: 0, queries: [{ query: "a", expected_paths: ["x"] }] }, async () => null)).rejects.toBeInstanceOf(SearchInputError);
  });
});
