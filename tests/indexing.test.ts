import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../src/github/client";
import type { IndexJobMessage } from "../src/github/types";
import { MAX_CHUNK_CHARS, MAX_CHUNK_LINES, chunkFile } from "../src/indexing/chunker";
import { MAX_INDEX_FILE_BYTES, checkContent, checkPath, checkSize } from "../src/indexing/filter";
import { enqueueReindex, handleIndexBatch, processIndexJob, type IndexingEnv } from "../src/indexing/queue-consumer";
import { codeVectorIds, getIndexStatus, semanticSearch } from "../src/indexing/search";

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

function harness(files: Record<string, string>, opts: { aiFail?: boolean } = {}) {
  const vectors = new Map<string, StoredVector>();
  const sent: IndexJobMessage[] = [];
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/repos/acme/app") return json({ default_branch: "main" });
    if (url.pathname === "/repos/acme/app/commits") return json([{ sha: COMMIT, html_url: "", commit: { message: "m", author: null } }]);
    if (url.pathname.startsWith("/repos/acme/app/git/trees/")) {
      return json({
        sha: "t",
        truncated: false,
        tree: Object.entries(files).map(([path, c]) => ({ path, type: "blob", sha: blobSha(c), size: c.length })),
      });
    }
    const m = /\/contents\/(.+)$/.exec(url.pathname);
    if (m !== null) {
      const content = files[decodeURIComponent(m[1] ?? "")];
      if (content === undefined) return json({ message: "Not Found" }, 404);
      return json({ type: "file", sha: blobSha(content), size: content.length, encoding: "base64", content: b64(content) });
    }
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;

  const testEnv = {
    ...env,
    AI: {
      run: async (_model: string, input: { text: string[] }) => {
        if (opts.aiFail === true) throw new Error("AI down");
        return { data: input.text.map((s) => Array.from({ length: 1024 }, (_, i) => ((s.length + i) % 7) / 7)) };
      },
    },
    VECTORIZE: {
      upsert: async (vs: StoredVector[]) => {
        for (const v of vs) vectors.set(v.id, v);
        return { mutationId: "m" };
      },
      deleteByIds: async (ids: string[]) => {
        for (const id of ids) vectors.delete(id);
        return { mutationId: "m" };
      },
      query: async (_v: number[], o: { topK: number; filter: { scope: string } }) => {
        const matches = [...vectors.values()]
          .filter((v) => v.metadata.scope === o.filter.scope)
          .slice(0, o.topK)
          .map((v) => ({ id: v.id, score: 0.9, metadata: v.metadata }));
        return { count: matches.length, matches };
      },
    },
    INDEX_QUEUE: {
      sendBatch: async (batch: { body: IndexJobMessage }[]) => {
        sent.push(...batch.map((b) => b.body));
      },
    },
  } as unknown as IndexingEnv;

  return { env: testEnv, vectors, sent, fetcher, github: new GitHubClient(testEnv, { fetcher }) };
}

async function indexedRows(): Promise<{ path: string; chunk_count: number }[]> {
  return (await env.DB.prepare("SELECT path, chunk_count FROM indexed_files ORDER BY path").all<{ path: string; chunk_count: number }>())
    .results;
}

describe("indexing pipeline", () => {
  // indexed_files is only used by this file; start each test from an empty index.
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM indexed_files").run();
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

  it("incremental reindex skips unchanged blobs; deletes remove vectors and the row", async () => {
    const h = harness({ "src/a.ts": bigTs, "src/b.ts": "export const b = 1;\n" });
    await enqueueReindex(h.env, "full", h.github);
    await processIndexJob(h.env, h.github, h.sent[0]!);
    expect((await enqueueReindex(h.env, "incremental", h.github)).syncRunId).toBeNull();

    const before = h.vectors.size;
    await processIndexJob(h.env, h.github, { type: "index_files", syncRunId: 0, commitSha: COMMIT, upserts: [], deletes: ["src/a.ts"] });
    expect((await codeVectorIds("src/a.ts", 10)).filter((id) => h.vectors.has(id))).toEqual([]);
    expect(h.vectors.size).toBeLessThan(before);
    expect((await indexedRows()).map((r) => r.path)).toEqual(["src/b.ts"]);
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
