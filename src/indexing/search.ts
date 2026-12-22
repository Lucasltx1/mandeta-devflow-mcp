/**
 * Embeddings (Workers AI @cf/baai/bge-m3, 1024 dims) and semantic search over Vectorize, segmented
 * by the `scope` metadata (`repo-code` | `agent-memory`). Also index_status for the panel/MCP.
 */
import type { Chunk } from "./chunker";
import { rankCodeHits } from "./ranking";
import { getTarget, inspectCandidate, PENDING_MARK, type TargetEnv, type TargetName } from "./targets";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const EMBED_BATCH_SIZE = 50;
export const MAX_TOP_K = 20;
/** Code hits fetched to rerank. 50 is the most Vectorize returns with metadata. */
const CODE_POOL = 50;
/** Snippet stored in vector metadata (Vectorize caps metadata at 10 KiB per vector). */
export const METADATA_TEXT_CHARS = 1_500;
const MAX_QUERY_CHARS = 2_000;

export type VectorScope = "repo-code" | "agent-memory";

export class SearchInputError extends Error {
  override readonly name = "SearchInputError";
}

interface AiEnv {
  readonly AI: Ai;
}
/** Model + output size to embed with (a VectorTarget satisfies it). */
export interface EmbeddingSpec {
  readonly model: string;
  readonly dimensions: number;
}
const DEFAULT_SPEC: EmbeddingSpec = { model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS };

// ---------------------------------------------------------------------------------------------
// Vector ids (deterministic, <= 64 bytes, so a file's vectors can be deleted without a lookup)
// ---------------------------------------------------------------------------------------------

async function sha1Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** `c:<sha1(path)>:<index>` (max 50 chars). */
export async function codeVectorId(path: string, chunkIndex: number): Promise<string> {
  return `c:${await sha1Hex(path)}:${chunkIndex}`;
}

export async function codeVectorIds(path: string, count: number, from = 0): Promise<string[]> {
  const hash = await sha1Hex(path);
  return Array.from({ length: Math.max(0, count - from) }, (_, i) => `c:${hash}:${from + i}`);
}

export function memoryVectorId(memoryId: number): string {
  return `m:${memoryId}`;
}

// ---------------------------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------------------------

/** Embeds texts in batches of EMBED_BATCH_SIZE; validates the returned shape. */
export async function embedTexts(env: AiEnv, texts: readonly string[], spec: EmbeddingSpec = DEFAULT_SPEC): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    // The model id comes from the EMBEDDING_MODELS allowlist (targets.ts), not from user input.
    const output = (await (env.AI.run as (model: string, input: { text: string[] }) => Promise<unknown>)(spec.model, { text: batch })) as {
      data?: unknown;
    };
    const data = output.data;
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new Error(`embedding model returned ${Array.isArray(data) ? data.length : "no"} vectors for ${batch.length} inputs`);
    }
    for (const vector of data) {
      if (!Array.isArray(vector) || vector.length !== spec.dimensions) {
        throw new Error(`embedding has unexpected dimensions (expected ${spec.dimensions} from ${spec.model})`);
      }
      vectors.push(vector as number[]);
    }
  }
  return vectors;
}

export function chunkMetadata(chunk: Chunk): Record<string, string | number> {
  return {
    scope: "repo-code",
    path: chunk.path,
    start_line: chunk.startLine,
    end_line: chunk.endLine,
    blob_sha: chunk.blobSha,
    text: chunk.text.slice(0, METADATA_TEXT_CHARS),
  };
}

// ---------------------------------------------------------------------------------------------
// Semantic search
// ---------------------------------------------------------------------------------------------

export interface CodeHit {
  readonly scope: "repo-code";
  readonly id: string;
  readonly score: number;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly blobSha: string;
  readonly snippet: string;
}

export interface MemoryHit {
  readonly scope: "agent-memory";
  readonly id: string;
  readonly score: number;
  readonly memoryId: number;
  readonly projectId: number | null;
  readonly category: string;
  readonly title: string;
  readonly snippet: string;
}

export type SearchHit = CodeHit | MemoryHit;

export interface SemanticSearchInput {
  readonly query: string;
  readonly scope: VectorScope;
  readonly topK?: number;
  readonly distinctPaths?: boolean;
  readonly includeSnippets?: boolean;
  /** Extra exact-match metadata filters (e.g. { category: "adr" } or { project_id: 1 }). */
  readonly filter?: Readonly<Record<string, string | number>>;
  /** Index to search (default: the active one). */
  readonly target?: TargetName;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));

/** Best `topK` code hits in reranked order (ranking.ts), optionally one per file. */
function selectCodeHits(query: string, hits: readonly CodeHit[], topK: number, distinctPaths: boolean): CodeHit[] {
  const ranked = rankCodeHits(query, hits);
  if (!distinctPaths) return ranked.slice(0, topK);
  const paths = new Set<string>();
  return ranked.filter((hit) => !paths.has(hit.path) && paths.add(hit.path)).slice(0, topK);
}

function toHit(match: VectorizeMatch, scope: VectorScope): SearchHit {
  const m = (match.metadata ?? {}) as Record<string, unknown>;
  if (scope === "repo-code") {
    return {
      scope,
      id: match.id,
      score: match.score,
      path: str(m.path),
      startLine: num(m.start_line),
      endLine: num(m.end_line),
      blobSha: str(m.blob_sha),
      snippet: str(m.text),
    };
  }
  return {
    scope,
    id: match.id,
    score: match.score,
    memoryId: num(m.memory_id),
    projectId: m.project_id === undefined ? null : num(m.project_id),
    category: str(m.category),
    title: str(m.title),
    snippet: str(m.text),
  };
}

export async function semanticSearch(env: AiEnv & TargetEnv, input: SemanticSearchInput): Promise<SearchHit[]> {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (query === "" || query.length > MAX_QUERY_CHARS) {
    throw new SearchInputError(`query must have 1-${MAX_QUERY_CHARS} characters`);
  }
  if (input.scope !== "repo-code" && input.scope !== "agent-memory") {
    throw new SearchInputError("scope must be repo-code or agent-memory");
  }
  const topK = Math.min(Math.max(Math.trunc(input.topK ?? 8), 1), MAX_TOP_K);
  const target = getTarget(env, input.target ?? "active");
  const [vector] = await embedTexts(env, [query], target);
  const result = await target.index.query(vector ?? [], {
    topK: input.scope === "repo-code" ? CODE_POOL : topK,
    returnMetadata: "all",
    filter: { ...(input.filter ?? {}), scope: input.scope },
  });
  const hits = result.matches.map((match) => toHit(match, input.scope));
  const selected =
    input.scope === "repo-code"
      ? selectCodeHits(query, hits.filter((hit) => hit.scope === "repo-code"), topK, input.distinctPaths === true)
      : hits;
  return input.includeSnippets === false ? selected.map((hit) => ({ ...hit, snippet: "" })) : selected;
}

// ---------------------------------------------------------------------------------------------
// Index status
// ---------------------------------------------------------------------------------------------

export interface IndexStatus {
  readonly filesIndexed: number;
  readonly chunksTotal: number;
  readonly lastIndexedAt: number | null;
  readonly lastSyncRun: {
    readonly id: number;
    readonly trigger: string;
    readonly commitSha: string | null;
    readonly status: string;
    readonly filesTotal: number;
    readonly filesProcessed: number;
    readonly errorMessage: string | null;
    readonly startedAt: number;
    readonly finishedAt: number | null;
  } | null;
  /**
   * Candidate index (VECTORIZE_NEXT) while a blue/green change is in progress, else null. A bound
   * but misconfigured candidate (e.g. unknown EMBEDDING_MODEL_NEXT) reports `{ error }` instead.
   */
  readonly candidate:
    | {
        readonly model: string;
        readonly dimensions: number;
        readonly filesIndexed: number;
        readonly chunksTotal: number;
        readonly lastIndexedAt: number | null;
      }
    | { readonly error: string }
    | null;
}

type Totals = { files?: number; chunks?: number; last?: number | null };
const TOTALS_SQL = (table: "indexed_files" | "indexed_files_next"): string =>
  `SELECT COUNT(*) AS files, COALESCE(SUM(chunk_count), 0) AS chunks, MAX(last_indexed_at) AS last FROM ${table}
    WHERE blob_sha NOT LIKE '${PENDING_MARK}%'`; // a write in flight (or failed midway) is not indexed yet

export async function getIndexStatus(env: { readonly DB: D1Database } & TargetEnv): Promise<IndexStatus> {
  const [totals, run, nextTotals] = await env.DB.batch([
    env.DB.prepare(TOTALS_SQL("indexed_files")),
    env.DB.prepare(
      `SELECT id, "trigger", commit_sha, status, files_total, files_processed, error_message, started_at, finished_at
         FROM sync_runs ORDER BY started_at DESC, id DESC LIMIT 1`,
    ),
    env.DB.prepare(TOTALS_SQL("indexed_files_next")),
  ]);
  const t = (totals?.results[0] ?? {}) as Totals;
  const { target: next, error: candidateError } = inspectCandidate(env);
  const n = (nextTotals?.results[0] ?? {}) as Totals;
  const candidate: IndexStatus["candidate"] =
    candidateError !== null
      ? { error: candidateError }
      : next === null
        ? null
        : { model: next.model, dimensions: next.dimensions, filesIndexed: n.files ?? 0, chunksTotal: n.chunks ?? 0, lastIndexedAt: n.last ?? null };
  const r = run?.results[0] as
    | {
        id: number;
        trigger: string;
        commit_sha: string | null;
        status: string;
        files_total: number;
        files_processed: number;
        error_message: string | null;
        started_at: number;
        finished_at: number | null;
      }
    | undefined;
  return {
    filesIndexed: t.files ?? 0,
    chunksTotal: t.chunks ?? 0,
    lastIndexedAt: t.last ?? null,
    lastSyncRun:
      r === undefined
        ? null
        : {
            id: r.id,
            trigger: r.trigger,
            commitSha: r.commit_sha,
            status: r.status,
            filesTotal: r.files_total,
            filesProcessed: r.files_processed,
            errorMessage: r.error_message,
            startedAt: r.started_at,
            finishedAt: r.finished_at,
          },
    candidate,
  };
}
