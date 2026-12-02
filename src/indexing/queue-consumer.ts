/**
 * INDEX_QUEUE consumer and reindex producer (docs/SPEC.md "Arquitetura": Queues).
 *
 * Per message (IndexJobMessage): deletes vectors of removed paths, and for each upserted path runs
 * filter → download → content check → chunk → embed (bge-m3) → Vectorize upsert, then records
 * indexed_files and advances sync_runs. Unchanged blobs (same blob_sha) are skipped, so retries
 * and duplicate deliveries are idempotent.
 */
import { GitHubClient } from "../github/client";
import { GitHubInputError, GitHubRateLimitError, type GitHubEnv, type IndexJobMessage } from "../github/types";
import { buildIndexJobs, type FileChanges } from "../github/webhook";
import { logger } from "../logger";
import { chunkFile, embeddingText } from "./chunker";
import { checkContent, checkPath, checkSize, MAX_INDEX_FILE_BYTES } from "./filter";
import { chunkMetadata, codeVectorIds, embedTexts } from "./search";

/** Matches wrangler.jsonc queues.consumers[0].max_retries. */
export const MAX_QUEUE_RETRIES = 3;
const MAX_RETRY_DELAY_SEC = 3_600;
const DEFAULT_RETRY_DELAY_SEC = 30;
const VECTOR_WRITE_BATCH = 500;
const QUEUE_BATCH_LIMIT = 100;

const log = logger.child({ component: "indexing" });

export type IndexingEnv = GitHubEnv & {
  readonly DB: D1Database;
  readonly AI: Ai;
  readonly VECTORIZE: VectorizeIndex;
  readonly INDEX_QUEUE: Queue<IndexJobMessage>;
};

type FileOutcome = "indexed" | "unchanged" | "skipped" | "deleted";

// ---------------------------------------------------------------------------------------------
// Vector + D1 bookkeeping
// ---------------------------------------------------------------------------------------------

async function deleteVectors(env: IndexingEnv, path: string, count: number, from = 0): Promise<void> {
  const ids = await codeVectorIds(path, count, from);
  for (let i = 0; i < ids.length; i += VECTOR_WRITE_BATCH) {
    await env.VECTORIZE.deleteByIds(ids.slice(i, i + VECTOR_WRITE_BATCH));
  }
}

async function getIndexedFile(env: IndexingEnv, path: string): Promise<{ blob_sha: string; chunk_count: number } | null> {
  return env.DB.prepare("SELECT blob_sha, chunk_count FROM indexed_files WHERE path = ?1")
    .bind(path)
    .first<{ blob_sha: string; chunk_count: number }>();
}

async function removeFromIndex(env: IndexingEnv, path: string): Promise<FileOutcome> {
  const existing = await getIndexedFile(env, path);
  if (existing !== null) {
    await deleteVectors(env, path, existing.chunk_count);
    await env.DB.prepare("DELETE FROM indexed_files WHERE path = ?1").bind(path).run();
  }
  return "deleted";
}

/** Skips a file that must not be indexed, purging any vectors it had from an earlier run. */
async function skipFile(env: IndexingEnv, path: string, reason: string): Promise<FileOutcome> {
  log.info("index.file_skipped", { path, reason });
  await removeFromIndex(env, path);
  return "skipped";
}

// ---------------------------------------------------------------------------------------------
// Per-file pipeline
// ---------------------------------------------------------------------------------------------

async function indexFile(env: IndexingEnv, github: GitHubClient, path: string, ref: string): Promise<FileOutcome> {
  const byPath = checkPath(path);
  if (!byPath.ok) return skipFile(env, path, byPath.reason);

  let file: Awaited<ReturnType<GitHubClient["getRawFile"]>>;
  try {
    file = await github.getRawFile(path, ref, MAX_INDEX_FILE_BYTES);
  } catch (error) {
    if (error instanceof GitHubInputError) return skipFile(env, path, "not_indexable");
    throw error;
  }
  if (file === null) return removeFromIndex(env, path); // gone at this ref

  const bySize = checkSize(file.sizeBytes);
  if (!bySize.ok) return skipFile(env, path, bySize.reason);

  const existing = await getIndexedFile(env, path);
  if (existing !== null && existing.blob_sha === file.blobSha) return "unchanged";

  const { result, text } = checkContent(file.bytes);
  if (!result.ok || text === null) return skipFile(env, path, result.ok ? "unreadable" : result.reason);

  const chunks = chunkFile({ path, blobSha: file.blobSha, content: text });
  if (chunks.length > 0) {
    const vectors = await embedTexts(env, chunks.map(embeddingText));
    const ids = await codeVectorIds(path, chunks.length);
    const payload = chunks.map((chunk, i) => ({ id: ids[i] ?? "", values: vectors[i] ?? [], metadata: chunkMetadata(chunk) }));
    for (let i = 0; i < payload.length; i += VECTOR_WRITE_BATCH) {
      await env.VECTORIZE.upsert(payload.slice(i, i + VECTOR_WRITE_BATCH));
    }
  }
  if (existing !== null && existing.chunk_count > chunks.length) {
    await deleteVectors(env, path, existing.chunk_count, chunks.length); // stale tail of a shrunk file
  }
  await env.DB.prepare(
    `INSERT INTO indexed_files (path, blob_sha, chunk_count, size_bytes, last_indexed_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(path) DO UPDATE SET blob_sha = excluded.blob_sha, chunk_count = excluded.chunk_count,
       size_bytes = excluded.size_bytes, last_indexed_at = excluded.last_indexed_at`,
  )
    .bind(path, file.blobSha, chunks.length, file.sizeBytes, Date.now())
    .run();
  return "indexed";
}

// ---------------------------------------------------------------------------------------------
// Job + batch handling
// ---------------------------------------------------------------------------------------------

async function markRunning(env: IndexingEnv, syncRunId: number): Promise<void> {
  await env.DB.prepare("UPDATE sync_runs SET status = 'running' WHERE id = ?1 AND status = 'queued'").bind(syncRunId).run();
}

async function advanceRun(env: IndexingEnv, syncRunId: number, processed: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE sync_runs SET files_processed = MIN(files_total, files_processed + ?1) WHERE id = ?2 AND status IN ('queued', 'running')",
    ).bind(processed, syncRunId),
    env.DB.prepare(
      "UPDATE sync_runs SET status = 'done', finished_at = ?1 WHERE id = ?2 AND status = 'running' AND files_processed >= files_total",
    ).bind(Date.now(), syncRunId),
  ]);
}

async function failRun(env: IndexingEnv, syncRunId: number, message: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE sync_runs SET status = 'error', error_message = ?1, finished_at = ?2 WHERE id = ?3 AND status IN ('queued', 'running')",
  )
    .bind(message.slice(0, 500), Date.now(), syncRunId)
    .run();
}

function isIndexJob(body: unknown): body is IndexJobMessage {
  const b = body as Partial<IndexJobMessage> | null;
  return (
    typeof b === "object" && b !== null && b.type === "index_files" && Number.isSafeInteger(b.syncRunId) &&
    typeof b.commitSha === "string" && Array.isArray(b.upserts) && Array.isArray(b.deletes)
  );
}

export async function processIndexJob(env: IndexingEnv, github: GitHubClient, job: IndexJobMessage): Promise<Record<FileOutcome, number>> {
  await markRunning(env, job.syncRunId);
  const counts: Record<FileOutcome, number> = { indexed: 0, unchanged: 0, skipped: 0, deleted: 0 };
  for (const path of job.deletes) counts[await removeFromIndex(env, path)]++;
  for (const path of job.upserts) counts[await indexFile(env, github, path, job.commitSha)]++;
  await advanceRun(env, job.syncRunId, job.upserts.length + job.deletes.length);
  return counts;
}

function retryDelaySec(error: unknown): number {
  if (error instanceof GitHubRateLimitError) {
    return Math.min(Math.max(Math.ceil((error.resetAt - Date.now()) / 1000), 1), MAX_RETRY_DELAY_SEC);
  }
  return DEFAULT_RETRY_DELAY_SEC;
}

/** Queue handler: ack on success, retry with backoff, mark the sync run as error on the last attempt. */
export async function handleIndexBatch(batch: MessageBatch<unknown>, env: IndexingEnv): Promise<void> {
  const github = new GitHubClient(env);
  for (const message of batch.messages) {
    if (!isIndexJob(message.body)) {
      log.error("index.invalid_message", { messageId: message.id });
      message.ack();
      continue;
    }
    const job = message.body;
    try {
      const counts = await processIndexJob(env, github, job);
      log.info("index.job_done", { syncRunId: job.syncRunId, attempt: message.attempts, ...counts });
      message.ack();
    } catch (error) {
      if (message.attempts > MAX_QUEUE_RETRIES) {
        log.error("index.job_failed", { syncRunId: job.syncRunId, attempt: message.attempts, error });
        await failRun(env, job.syncRunId, error instanceof Error ? error.message : "indexing failed");
        message.ack();
      } else {
        const delaySeconds = retryDelaySec(error);
        log.warn("index.job_retry", { syncRunId: job.syncRunId, attempt: message.attempts, delaySeconds, error });
        message.retry({ delaySeconds });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Producer: full / incremental reindex (trigger_reindex, POST /api/index/reindex)
// ---------------------------------------------------------------------------------------------

export type ReindexMode = "full" | "incremental";

export interface ReindexResult {
  readonly syncRunId: number | null;
  readonly commitSha: string;
  readonly upserts: number;
  readonly deletes: number;
  readonly messages: number;
  readonly treeTruncated: boolean;
}

/**
 * Plans a reindex of the default branch from its git tree. `incremental` only enqueues blobs whose
 * sha differs from indexed_files; `full` enqueues every indexable blob. Paths indexed before but
 * absent from the tree are always deleted. Filtering by path/size happens here, before enqueueing.
 */
export async function enqueueReindex(env: IndexingEnv, mode: ReindexMode, github = new GitHubClient(env)): Promise<ReindexResult> {
  if (mode !== "full" && mode !== "incremental") throw new GitHubInputError("mode must be full or incremental");
  const branch = await github.getDefaultBranch();
  const head = (await github.recentCommits({ ref: branch, limit: 1 }))[0];
  if (head === undefined) throw new GitHubInputError(`branch '${branch}' has no commits`);
  const tree = await github.getTree({ ref: head.sha });
  if (tree.truncated) log.warn("index.tree_truncated", { commitSha: head.sha });

  const { results } = await env.DB.prepare("SELECT path, blob_sha FROM indexed_files").all<{ path: string; blob_sha: string }>();
  const indexed = new Map(results.map((r) => [r.path, r.blob_sha]));

  const inTree = new Set<string>();
  const upserts: string[] = [];
  for (const entry of tree.entries) {
    if (entry.type !== "blob") continue;
    inTree.add(entry.path);
    if (!checkPath(entry.path).ok || !checkSize(entry.size ?? 0).ok) continue;
    if (mode === "incremental" && indexed.get(entry.path) === entry.sha) continue;
    upserts.push(entry.path);
  }
  // Also purge files that are now filtered out (e.g. denylist tightened) but still indexed.
  const deletes = [...indexed.keys()].filter(
    (path) => !inTree.has(path) || !checkPath(path).ok,
  );
  // A truncated tree would make every missing path look deleted; never delete on partial data.
  const changes: FileChanges = { upserts, deletes: tree.truncated ? [] : deletes };
  const total = changes.upserts.length + changes.deletes.length;
  if (total === 0) {
    return { syncRunId: null, commitSha: head.sha, upserts: 0, deletes: 0, messages: 0, treeTruncated: tree.truncated };
  }

  const run = await env.DB.prepare(
    `INSERT INTO sync_runs ("trigger", commit_sha, status, files_total) VALUES ('manual', ?1, 'queued', ?2) RETURNING id`,
  )
    .bind(head.sha, total)
    .first<{ id: number }>();
  if (run === null) throw new Error("sync_runs insert returned no row");

  const jobs = buildIndexJobs(run.id, head.sha, changes);
  try {
    for (let i = 0; i < jobs.length; i += QUEUE_BATCH_LIMIT) {
      await env.INDEX_QUEUE.sendBatch(jobs.slice(i, i + QUEUE_BATCH_LIMIT).map((body) => ({ body })));
    }
  } catch (error) {
    await failRun(env, run.id, "failed to enqueue index jobs");
    throw error;
  }
  log.info("index.reindex_enqueued", { mode, syncRunId: run.id, upserts: upserts.length, deletes: changes.deletes.length });
  return {
    syncRunId: run.id,
    commitSha: head.sha,
    upserts: changes.upserts.length,
    deletes: changes.deletes.length,
    messages: jobs.length,
    treeTruncated: tree.truncated,
  };
}
