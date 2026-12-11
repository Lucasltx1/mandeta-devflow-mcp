/**
 * Shared memory / ADRs (docs/SPEC.md "Requisitos funcionais" 3).
 * save_memory writes D1 then the `agent-memory` vector (id `m:<memoryId>`); if vectorization fails
 * the row is removed so D1 and Vectorize never disagree. query_memory = semantic search (ranked by
 * score) or, without a query, the most recent memories; both filter by project/category/tags.
 */
import { logger } from "../logger";
import { embedTexts, memoryVectorId, semanticSearch, METADATA_TEXT_CHARS, type MemoryHit } from "../indexing/search";
import { activeTarget, getTarget, nextTarget, type TargetEnv, type TargetName, type VectorTarget } from "../indexing/targets";
import { agentId, oneOf, parseJsonArray, reqInt, reqString, stringArray, withoutCredential } from "./errors";
import { getProject, type WorkflowEnv } from "./workflow";

const log = logger.child({ component: "memory" });

export const MEMORY_CATEGORIES = ["adr", "pitfall", "convention", "handoff"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
const MAX_CONTENT = 20_000;
const EMBED_CHARS = 6_000;

export type MemoryEnv = WorkflowEnv & TargetEnv & { readonly AI: Ai };
const BACKFILL_MAX = 500;

export interface Memory {
  readonly id: number;
  readonly projectId: number;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly tags: string[];
  readonly authorAgent: string;
  readonly vectorId: string | null;
  readonly createdAt: number;
  /** Relevance (cosine) when returned by a semantic query. */
  readonly score?: number;
}

interface MemoryRow {
  id: number;
  project_id: number;
  category: MemoryCategory;
  title: string;
  content: string;
  tags_json: string;
  author_agent: string;
  vector_id: string | null;
  created_at: number;
}

const toMemory = (r: MemoryRow): Memory => ({
  id: r.id,
  projectId: r.project_id,
  category: r.category,
  title: r.title,
  content: r.content,
  tags: parseJsonArray<string>(r.tags_json),
  authorAgent: r.author_agent,
  vectorId: r.vector_id,
  createdAt: r.created_at,
});

const normalizeTags = (tags: string[]): string[] => [...new Set(tags.map((t) => t.toLowerCase()))];

export async function saveMemory(
  env: MemoryEnv,
  input: { project_slug: unknown; category: unknown; title: unknown; content: unknown; tags?: unknown; author_agent: unknown },
): Promise<Memory> {
  const project = await getProject(env, input.project_slug);
  const category = oneOf(input.category, "category", MEMORY_CATEGORIES);
  const title = withoutCredential(reqString(input.title, "title", 300), "title");
  const content = withoutCredential(reqString(input.content, "content", MAX_CONTENT), "content");
  const tags = normalizeTags(stringArray(input.tags, "tags", 20, 50));
  const author = agentId(input.author_agent, "author_agent");

  const row = await env.DB.prepare(
    `INSERT INTO memories (project_id, category, title, content, tags_json, author_agent)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING *`,
  )
    .bind(project.id, category, title, content, JSON.stringify(tags), author)
    .first<MemoryRow>();
  if (row === null) throw new Error("memories insert returned no row");

  const vectorId = memoryVectorId(row.id);
  try {
    await upsertMemoryVectors(env, activeTarget(env), [row]);
    await env.DB.prepare("UPDATE memories SET vector_id = ?1 WHERE id = ?2").bind(vectorId, row.id).run();
  } catch (error) {
    // Keep D1 and Vectorize consistent: a memory that cannot be found semantically is not saved.
    await env.DB.prepare("DELETE FROM memories WHERE id = ?1").bind(row.id).run();
    log.error("memory.vectorize_failed", { memoryId: row.id, error });
    throw error;
  }
  // Blue/green: mirror into the candidate index; a failure there never loses the memory
  // (backfillMemoryVectors repairs the candidate before promotion).
  const candidate = nextTarget(env);
  if (candidate !== null) {
    try {
      await upsertMemoryVectors(env, candidate, [row]);
    } catch (error) {
      log.warn("memory.candidate_write_failed", { memoryId: row.id, error });
    }
  }
  log.info("memory.saved", { memoryId: row.id, projectId: project.id, category });
  return toMemory({ ...row, vector_id: vectorId });
}

function memoryEmbeddingText(row: MemoryRow): string {
  return `${row.category.toUpperCase()}: ${row.title}\n${row.content}`.slice(0, EMBED_CHARS);
}

/** Embeds memories with the target's model and upserts their `agent-memory` vectors. */
async function upsertMemoryVectors(env: MemoryEnv, target: VectorTarget, rows: readonly MemoryRow[]): Promise<void> {
  if (rows.length === 0) return;
  const vectors = await embedTexts(env, rows.map(memoryEmbeddingText), target);
  await target.index.upsert(
    rows.map((row, i) => ({
      id: memoryVectorId(row.id),
      values: vectors[i] ?? [],
      metadata: {
        scope: "agent-memory",
        memory_id: row.id,
        project_id: row.project_id,
        category: row.category,
        title: row.title,
        tags: parseJsonArray<string>(row.tags_json).join(","),
        text: row.content.slice(0, METADATA_TEXT_CHARS),
      },
    })),
  );
}

export interface MemoryBackfillResult {
  readonly target: TargetName;
  readonly processed: number;
  /** Pass as `after_id` to continue; null when every memory has been written. */
  readonly nextCursor: number | null;
}

/**
 * Re-embeds memories (id > afterId, in id order, at most `limit`) into a target index. Used to fill
 * the candidate before promotion, or to repair an index after a rollback.
 */
export async function backfillMemoryVectors(env: MemoryEnv, targetName: TargetName, afterId = 0, limit = BACKFILL_MAX): Promise<MemoryBackfillResult> {
  const target = getTarget(env, targetName);
  const after = reqInt(afterId, "after_id", 0, Number.MAX_SAFE_INTEGER);
  const max = reqInt(limit, "limit", 1, BACKFILL_MAX);
  const { results } = await env.DB.prepare("SELECT * FROM memories WHERE id > ?1 ORDER BY id LIMIT ?2").bind(after, max).all<MemoryRow>();
  await upsertMemoryVectors(env, target, results);
  const last = results[results.length - 1];
  log.info("memory.backfilled", { target: targetName, processed: results.length, after });
  return { target: targetName, processed: results.length, nextCursor: results.length < max || last === undefined ? null : last.id };
}

export interface QueryMemoryInput {
  query?: unknown;
  project_slug?: unknown;
  category?: unknown;
  tags?: unknown;
  limit?: unknown;
}

export async function queryMemory(env: MemoryEnv, input: QueryMemoryInput = {}): Promise<Memory[]> {
  const projectId = input.project_slug === undefined || input.project_slug === null ? null : (await getProject(env, input.project_slug)).id;
  const category = input.category === undefined || input.category === null ? null : oneOf(input.category, "category", MEMORY_CATEGORIES);
  const tags = normalizeTags(stringArray(input.tags, "tags", 20, 50));
  const limit = input.limit === undefined ? 10 : reqInt(input.limit, "limit", 1, 50);
  // The tag filter runs in SQL before the LIMIT: every requested tag must be in tags_json.
  const tagged = async (max: number): Promise<MemoryRow[]> =>
    (
      await env.DB.prepare(
        `SELECT * FROM memories WHERE (?1 IS NULL OR project_id = ?1) AND (?2 IS NULL OR category = ?2)
            AND (SELECT COUNT(DISTINCT t.value) FROM json_each(memories.tags_json) t WHERE t.value IN (SELECT value FROM json_each(?4))) = ?5
          ORDER BY created_at DESC, id DESC LIMIT ?3`,
      )
        .bind(projectId, category, max, JSON.stringify(tags), tags.length)
        .all<MemoryRow>()
    ).results;

  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (query === "") return (await tagged(limit)).map(toMemory);

  if (tags.length > 0) {
    // Vectorize cannot filter by tag, and a top-K cut before the tag filter loses tagged memories.
    // Rank the tagged ones directly: embed the query with them, with the active index's model.
    const rows = await tagged(TAGGED_RANK_CANDIDATES);
    if (rows.length === 0) return [];
    const [q = [], ...vectors] = await embedTexts(env, [query, ...rows.map(memoryEmbeddingText)], activeTarget(env));
    return rows
      .map((row, i) => ({ ...toMemory(row), score: cosine(q, vectors[i] ?? []) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  const hits = (await semanticSearch(env, {
    query,
    scope: "agent-memory",
    topK: Math.min(limit, 20),
    filter: { ...(projectId === null ? {} : { project_id: projectId }), ...(category === null ? {} : { category }) },
  })) as MemoryHit[];
  const ids = hits.map((h) => h.memoryId).filter((id) => id > 0);
  if (ids.length === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT * FROM memories WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(", ")})`,
  )
    .bind(...ids)
    .all<MemoryRow>();
  const rows = new Map(results.map((r) => [r.id, r]));
  // D1 is the source of truth: vectors whose row is gone are dropped; order follows the score.
  return hits
    .flatMap((h) => {
      const row = rows.get(h.memoryId);
      return row === undefined ? [] : [{ ...toMemory(row), score: h.score }];
    })
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, limit);
}

/**
 * Most recent tagged memories ranked per query (one embedding call: the query plus these). Older
 * tagged memories are not considered: accepted limit, see docs/DECISIONS.md (2026-12-07).
 */
const TAGGED_RANK_CANDIDATES = 49;

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    na += (a[i] ?? 0) ** 2;
    nb += (b[i] ?? 0) ** 2;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}
