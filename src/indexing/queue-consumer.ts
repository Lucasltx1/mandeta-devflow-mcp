/**
 * INDEX_QUEUE consumer and reindex producer (docs/SPEC.md "Arquitetura": Queues).
 *
 * Per message (IndexJobMessage): deletes vectors of removed paths, and for each upserted path runs
 * filter → download → content check → chunk → embed → Vectorize upsert, then records the file in
 * the target's bookkeeping table and advances sync_runs. Unchanged blobs (same blob_sha in that
 * table) are skipped, so retries and duplicate deliveries are idempotent.
 *
 * Every path is reconciled against the default branch's HEAD, never the job's commit: messages can
 * arrive late or out of order, and an old one must not bring back old vectors or delete new ones.
 * Writes of one path are serialized per index by a lease (path-lease.ts), and HEAD is read under
 * it, so overlapping deliveries cannot interleave either; a busy path retries (PathBusyError).
 *
 * Blue/green (targets.ts): a job with target "all" writes the active index and, while it is bound,
 * the candidate (VECTORIZE_NEXT). A candidate failure never stops the active writes; the job then
 * throws CandidateWriteError so the queue retries it, and the last attempt completes the run (the
 * active index is whole) with error_message naming the stale candidate; its failed paths stay as
 * expired leases, which index_status does not count. A job with target "next" fills only the
 * candidate, and its failures retry like any job.
 *
 * Bookkeeping tracks vector ids before they are written (trackIds), so a D1 failure after Vectorize
 * accepted the vectors never leaves untracked ones.
 */
import { GitHubClient } from "../github/client";
import { GitHubInputError, GitHubRateLimitError, type GitHubEnv, type IndexJobMessage } from "../github/types";
import { buildIndexJobs, type FileChanges } from "../github/webhook";
import { logger } from "../logger";
import { chunkFile, embeddingText, type Chunk } from "./chunker";
import { checkContent, checkPath, checkSize, MAX_INDEX_FILE_BYTES } from "./filter";
import { chunkMetadata, codeVectorIds, embedTexts } from "./search";
import {
  acquireLease,
  dropLeasedRow,
  expireLease,
  finishLease,
  PathBusyError,
  releaseUnchanged,
  trackIds,
  type PathLease,
} from "./path-lease";
import { getTarget, writeTargets, type TargetEnv, type TargetName, type VectorTarget } from "./targets";

/** Matches wrangler.jsonc queues.consumers[0].max_retries. */
export const MAX_QUEUE_RETRIES = 3;
const MAX_RETRY_DELAY_SEC = 3_600;
const DEFAULT_RETRY_DELAY_SEC = 30;
const VECTOR_WRITE_BATCH = 500;
const QUEUE_BATCH_LIMIT = 100;

const log = logger.child({ component: "indexing" });

export type IndexingEnv = GitHubEnv &
  TargetEnv & {
    readonly DB: D1Database;
    readonly AI: Ai;
    readonly INDEX_QUEUE: Queue<IndexJobMessage>;
  };

type FileOutcome = "indexed" | "unchanged" | "skipped" | "deleted";
type JobScope = NonNullable<IndexJobMessage["target"]>;

/** The candidate failed for these paths while the active index was written: retry the job. */
export class CandidateWriteError extends Error {
  constructor(
    readonly paths: readonly string[],
    /** Set when a failure was a busy path: retry once its lease can end, not sooner. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(`candidate index write failed for ${paths.length} path(s)`);
    this.name = "CandidateWriteError";
  }
}

/** The indexes a job writes, whether candidate failures are isolated, and where they are collected. */
interface JobTargets {
  readonly targets: readonly VectorTarget[];
  readonly isolateCandidate: boolean;
  readonly candidateFailures: Set<string>;
  readonly candidateRetryAfterMs: { value: number | null };
}

/** Collects an isolated candidate failure, keeping the longest wait a busy path asked for. */
function candidateFailed(jt: JobTargets, path: string, error: unknown): void {
  log.warn("index.candidate_write_failed", { path, error });
  jt.candidateFailures.add(path);
  if (error instanceof PathBusyError) jt.candidateRetryAfterMs.value = Math.max(jt.candidateRetryAfterMs.value ?? 0, error.retryAfterMs);
}

function jobTargets(env: IndexingEnv, scope: JobScope): JobTargets {
  const candidateFailures = new Set<string>();
  const candidateRetryAfterMs = { value: null };
  return scope === "next"
    ? { targets: [getTarget(env, "next")], isolateCandidate: false, candidateFailures, candidateRetryAfterMs }
    : { targets: writeTargets(env), isolateCandidate: true, candidateFailures, candidateRetryAfterMs };
}

/**
 * Leases `path` on every target of the job (active first). A candidate that cannot be leased is
 * collected as a candidate failure when isolated; any other failure expires what was taken.
 */
async function leaseTargets(env: IndexingEnv, jt: JobTargets, path: string): Promise<PathLease[]> {
  const leases: PathLease[] = [];
  for (const target of jt.targets) {
    try {
      leases.push(await acquireLease(env.DB, target, path));
    } catch (error) {
      if (target.name === "next" && jt.isolateCandidate) {
        candidateFailed(jt, path, error);
        continue;
      }
      await Promise.all(leases.map((lease) => expireLease(env.DB, lease)));
      throw error;
    }
  }
  return leases;
}

/**
 * Runs `fn` on each lease in order. Each lease is closed by `fn` or, if it throws, expired; an
 * isolated candidate failure is collected, any other failure expires the leases left and rethrows.
 */
async function eachLease(env: IndexingEnv, jt: JobTargets, leases: readonly PathLease[], fn: (lease: PathLease) => Promise<void>): Promise<void> {
  for (const [i, lease] of leases.entries()) {
    try {
      await fn(lease);
    } catch (error) {
      await expireLease(env.DB, lease);
      if (lease.target.name === "next" && jt.isolateCandidate) {
        candidateFailed(jt, lease.path, error);
        continue;
      }
      await Promise.all(leases.slice(i + 1).map((rest) => expireLease(env.DB, rest)));
      throw error;
    }
  }
}

async function deleteVectors(target: VectorTarget, path: string, count: number, from = 0): Promise<void> {
  const ids = await codeVectorIds(path, count, from);
  for (let i = 0; i < ids.length; i += VECTOR_WRITE_BATCH) {
    await target.index.deleteByIds(ids.slice(i, i + VECTOR_WRITE_BATCH));
  }
}

/** Deletes every vector the path may have in this target, then its row. */
async function removeUnderLease(env: IndexingEnv, lease: PathLease): Promise<void> {
  await deleteVectors(lease.target, lease.path, lease.tracked);
  await dropLeasedRow(env.DB, lease);
}

async function removeEverywhere(env: IndexingEnv, jt: JobTargets, leases: readonly PathLease[], outcome: "deleted" | "skipped", reason?: string): Promise<FileOutcome> {
  if (outcome === "skipped") log.info("index.file_skipped", { path: leases[0]?.path, reason });
  await eachLease(env, jt, leases, (lease) => removeUnderLease(env, lease));
  return outcome;
}

interface DownloadedFile {
  readonly blobSha: string;
  readonly sizeBytes: number;
}

async function writeUnderLease(env: IndexingEnv, leased: PathLease, file: DownloadedFile, chunks: readonly Chunk[]): Promise<void> {
  // Ids are tracked before they are written, so a failure from here on leaves none untracked.
  const lease = await trackIds(env.DB, leased, chunks.length);
  const { target, path } = lease;
  if (chunks.length > 0) {
    const vectors = await embedTexts(env, chunks.map(embeddingText), target);
    const ids = await codeVectorIds(path, chunks.length);
    const payload = chunks.map((chunk, i) => ({ id: ids[i] ?? "", values: vectors[i] ?? [], metadata: chunkMetadata(chunk) }));
    for (let i = 0; i < payload.length; i += VECTOR_WRITE_BATCH) {
      await target.index.upsert(payload.slice(i, i + VECTOR_WRITE_BATCH));
    }
  }
  if (lease.tracked > chunks.length) await deleteVectors(target, path, lease.tracked, chunks.length); // stale tail
  await finishLease(env.DB, lease, file.blobSha, chunks.length, file.sizeBytes);
}

// ---------------------------------------------------------------------------------------------
// Per-file pipeline (lease, read HEAD, download and chunk once, embed and write per target)
// ---------------------------------------------------------------------------------------------

async function indexFile(env: IndexingEnv, github: GitHubClient, jt: JobTargets, path: string, ref: string, force: boolean): Promise<FileOutcome> {
  const leases = await leaseTargets(env, jt, path);
  if (leases.length === 0) return "unchanged"; // only an isolated candidate, and it was busy (collected)
  const byPath = checkPath(path);
  if (!byPath.ok) return removeEverywhere(env, jt, leases, "skipped", byPath.reason);

  // Read under the lease: a later writer of this path reads a HEAD at least as new as this one.
  // From the Git tree: symlinks and submodules are skipped (never followed), and an unconfirmed 404
  // throws so the message retries instead of deleting vectors.
  let resolved: Awaited<ReturnType<GitHubClient["getIndexableFile"]>>;
  try {
    resolved = await github.getIndexableFile(path, ref, MAX_INDEX_FILE_BYTES);
  } catch (error) {
    if (error instanceof GitHubInputError) return removeEverywhere(env, jt, leases, "skipped", "not_indexable");
    await Promise.all(leases.map((lease) => expireLease(env.DB, lease)));
    throw error;
  }
  if (resolved.kind === "absent") return removeEverywhere(env, jt, leases, "deleted"); // gone at HEAD
  if (resolved.kind === "not_regular") return removeEverywhere(env, jt, leases, "skipped", `not_regular_file_${resolved.mode}`);
  if (resolved.kind === "too_large") return removeEverywhere(env, jt, leases, "skipped", "too_large");
  const file = resolved;
  const bySize = checkSize(file.sizeBytes);
  if (!bySize.ok) return removeEverywhere(env, jt, leases, "skipped", bySize.reason);

  const stale = leases.filter((lease) => force || lease.prior !== file.blobSha);
  const current = leases.filter((lease) => !stale.includes(lease));
  if (stale.length === 0) {
    await eachLease(env, jt, current, (lease) => releaseUnchanged(env.DB, lease));
    return "unchanged";
  }
  const { result, text } = checkContent(file.bytes);
  // Refused content leaves no vectors anywhere, also where the blob was already indexed.
  if (!result.ok || text === null) return removeEverywhere(env, jt, leases, "skipped", result.ok ? "unreadable" : result.reason);
  await eachLease(env, jt, current, (lease) => releaseUnchanged(env.DB, lease));
  const chunks = chunkFile({ path, blobSha: file.blobSha, content: text });
  const downloaded = { blobSha: file.blobSha, sizeBytes: file.sizeBytes };
  await eachLease(env, jt, stale, (lease) => writeUnderLease(env, lease, downloaded, chunks));
  return "indexed";
}

// ---------------------------------------------------------------------------------------------
// Job + batch handling
// ---------------------------------------------------------------------------------------------

async function markRunning(env: IndexingEnv, syncRunId: number): Promise<void> {
  await env.DB.prepare("UPDATE sync_runs SET status = 'running' WHERE id = ?1 AND status = 'queued'").bind(syncRunId).run();
}

async function advanceRun(env: IndexingEnv, syncRunId: number, processed: number, deliveryId?: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE sync_runs
          SET files_processed = MIN(files_total, files_processed + ?1),
              completed_delivery_ids = CASE WHEN ?3 IS NULL THEN completed_delivery_ids
                                            ELSE json_insert(completed_delivery_ids, '$[#]', ?3) END
        WHERE id = ?2 AND status IN ('queued', 'running')
          AND (?3 IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(completed_delivery_ids) WHERE value = ?3))`,
    ).bind(processed, syncRunId, deliveryId ?? null),
    env.DB.prepare(
      "UPDATE sync_runs SET status = 'done', finished_at = ?1 WHERE id = ?2 AND status = 'running' AND files_processed >= files_total",
    ).bind(Date.now(), syncRunId),
  ]);
}

/** The run still completes (the active index is whole), but says the candidate needs a repair. */
async function markCandidateStale(env: IndexingEnv, syncRunId: number, paths: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE sync_runs SET error_message = SUBSTR(COALESCE(error_message || '; ', '') || ?1, 1, 500) WHERE id = ?2`,
  )
    .bind(`candidate stale for ${paths} path(s): run trigger_reindex(target=next) before promoting`, syncRunId)
    .run();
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
    typeof b.commitSha === "string" && Array.isArray(b.upserts) && Array.isArray(b.deletes) &&
    (b.target === undefined || b.target === "all" || b.target === "next") &&
    (b.force === undefined || typeof b.force === "boolean")
  );
}

export async function processIndexJob(
  env: IndexingEnv, github: GitHubClient, job: IndexJobMessage, deliveryId?: string,
): Promise<Record<FileOutcome, number>> {
  const counts: Record<FileOutcome, number> = { indexed: 0, unchanged: 0, skipped: 0, deleted: 0 };
  if (deliveryId !== undefined) {
    const completed = await env.DB.prepare(
      "SELECT 1 FROM sync_runs, json_each(completed_delivery_ids) WHERE sync_runs.id = ?1 AND value = ?2",
    ).bind(job.syncRunId, deliveryId).first();
    if (completed !== null) return counts;
  }
  const jt = jobTargets(env, job.target ?? "all");
  await markRunning(env, job.syncRunId);
  // HEAD, not job.commitSha: a deleted path that is back is indexed, an upserted one that is gone is removed.
  const head = env.GITHUB_DEFAULT_BRANCH;
  for (const path of [...job.deletes, ...job.upserts]) counts[await indexFile(env, github, jt, path, head, job.force === true)]++;
  if (jt.candidateFailures.size > 0) throw new CandidateWriteError([...jt.candidateFailures], jt.candidateRetryAfterMs.value);
  await advanceRun(env, job.syncRunId, job.upserts.length + job.deletes.length, deliveryId);
  return counts;
}

function retryDelaySec(error: unknown): number {
  const busyMs = error instanceof PathBusyError ? error.retryAfterMs : error instanceof CandidateWriteError ? error.retryAfterMs : null;
  if (busyMs !== null) return Math.min(Math.max(Math.ceil(busyMs / 1000), 1), MAX_RETRY_DELAY_SEC);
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
      const counts = await processIndexJob(env, github, job, message.id);
      log.info("index.job_done", { syncRunId: job.syncRunId, attempt: message.attempts, ...counts });
      message.ack();
    } catch (error) {
      if (message.attempts > MAX_QUEUE_RETRIES && error instanceof CandidateWriteError) {
        // The active index is whole: count the job, and leave the candidate to target=next reindex.
        log.error("index.candidate_stale", { syncRunId: job.syncRunId, paths: error.paths, hint: "trigger_reindex(target=next)" });
        await markCandidateStale(env, job.syncRunId, error.paths.length);
        await advanceRun(env, job.syncRunId, job.upserts.length + job.deletes.length, message.id);
        message.ack();
      } else if (message.attempts > MAX_QUEUE_RETRIES) {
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
 *
 * `target` "active" plans against indexed_files and writes every bound index; "next" plans against
 * indexed_files_next and writes only the candidate (to fill or repair it during blue/green).
 */
export async function enqueueReindex(
  env: IndexingEnv,
  mode: ReindexMode,
  github = new GitHubClient(env),
  targetName: TargetName = "active",
): Promise<ReindexResult> {
  if (mode !== "full" && mode !== "incremental") throw new GitHubInputError("mode must be full or incremental");
  const target = getTarget(env, targetName);
  const branch = await github.getDefaultBranch();
  const head = (await github.recentCommits({ ref: branch, limit: 1 }))[0];
  if (head === undefined) throw new GitHubInputError(`branch '${branch}' has no commits`);
  const tree = await github.getTree({ ref: head.sha });
  if (tree.truncated) log.warn("index.tree_truncated", { commitSha: head.sha });

  const { results } = await env.DB.prepare(`SELECT path, blob_sha FROM ${target.table}`).all<{ path: string; blob_sha: string }>();
  const indexed = new Map(results.map((r) => [r.path, r.blob_sha]));

  const eligible = new Set<string>();
  const upserts: string[] = [];
  for (const entry of tree.entries) {
    if (entry.type !== "blob") continue;
    if (!checkPath(entry.path).ok || !checkSize(entry.size ?? 0).ok) continue;
    eligible.add(entry.path);
    if (mode === "incremental" && indexed.get(entry.path) === entry.sha) continue;
    upserts.push(entry.path);
  }
  // Also purge files that are now filtered out (e.g. denylist tightened) but still indexed.
  const deletes = [...indexed.keys()].filter((path) => !eligible.has(path));
  // A truncated tree would make every missing path look deleted; never delete on partial data.
  const changes: FileChanges = { upserts, deletes: tree.truncated ? [] : deletes };
  const total = changes.upserts.length + changes.deletes.length;
  if (total === 0) {
    // The active index matches the head: record it, so earlier failed runs count as repaired (pipeline_failures).
    if (mode === "incremental" && targetName === "active" && !tree.truncated) {
      await env.DB.prepare(
        `INSERT INTO sync_runs ("trigger", commit_sha, status, finished_at) VALUES ('manual', ?1, 'done', ?2)`,
      )
        .bind(head.sha, Date.now())
        .run();
    }
    return { syncRunId: null, commitSha: head.sha, upserts: 0, deletes: 0, messages: 0, treeTruncated: tree.truncated };
  }

  const run = await env.DB.prepare(
    `INSERT INTO sync_runs ("trigger", commit_sha, status, files_total) VALUES ('manual', ?1, 'queued', ?2) RETURNING id`,
  )
    .bind(head.sha, total)
    .first<{ id: number }>();
  if (run === null) throw new Error("sync_runs insert returned no row");

  const planned = buildIndexJobs(run.id, head.sha, changes);
  // "full" really rebuilds: bookkeeping may vouch for vectors the index no longer has (rollback,
  // stale candidate bookkeeping), so full jobs re-embed every file.
  const jobs: IndexJobMessage[] = planned.map((job) => ({
    ...job,
    ...(targetName === "next" ? { target: "next" as const } : {}),
    ...(mode === "full" ? { force: true } : {}),
  }));
  try {
    for (let i = 0; i < jobs.length; i += QUEUE_BATCH_LIMIT) {
      await env.INDEX_QUEUE.sendBatch(jobs.slice(i, i + QUEUE_BATCH_LIMIT).map((body) => ({ body })));
    }
  } catch (error) {
    await failRun(env, run.id, "failed to enqueue index jobs");
    throw error;
  }
  log.info("index.reindex_enqueued", { mode, target: targetName, syncRunId: run.id, upserts: upserts.length, deletes: changes.deletes.length });
  return {
    syncRunId: run.id,
    commitSha: head.sha,
    upserts: changes.upserts.length,
    deletes: changes.deletes.length,
    messages: jobs.length,
    treeTruncated: tree.truncated,
  };
}
