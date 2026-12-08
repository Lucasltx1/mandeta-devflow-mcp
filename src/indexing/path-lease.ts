/**
 * Per-path write lease, kept in the target's own bookkeeping row (no extra table).
 *
 * While a writer holds a path, its row has blob_sha = `pending:<uuid>` (PENDING_PREFIX) and
 * last_indexed_at = the lease start; another writer finds it busy and retries later. So writes of
 * one path to one index never interleave, and a writer reads the default branch's HEAD only after
 * taking the lease: the last writer always saw the newest HEAD, and no late delivery can regress
 * the vectors. chunk_count is raised before vectors are written (trackIds) and never lowered until
 * the final write, so every id a failed writer may have left is still tracked and later deleted.
 *
 * A writer that fails expires its lease (last_indexed_at = 0) so the retry can take it at once; one
 * that dies without expiring blocks the path for LEASE_MS. Every step after the lease is
 * conditional on its token: a writer whose lease was taken over stops (PathBusyError).
 */
import { logger } from "../logger";
import { PENDING_MARK, PENDING_PREFIX, type VectorTarget } from "./targets";

const log = logger.child({ component: "indexing" });

/** Longest a Queues consumer invocation may run (Cloudflare Queues limits: 15 min wall time). */
export const MAX_CONSUMER_WALL_MS = 15 * 60_000;
/**
 * How long a lease lasts. Longer than any consumer can run, so a lease is only ever taken over from
 * a writer that is gone, never from one still writing.
 */
export const LEASE_MS = 20 * 60_000;
/** Retry delay when the path was taken between our read and our write (another writer just started). */
const RACE_RETRY_MS = 5_000;

/** The path is being written by another delivery (or this writer lost its lease): retry later. */
export class PathBusyError extends Error {
  constructor(
    readonly path: string,
    readonly table: string,
    /** When the holder's lease ends at the latest: retrying earlier is wasted. */
    readonly retryAfterMs: number = RACE_RETRY_MS,
  ) {
    super(`${table}: '${path}' is being written by another delivery; retry`);
    this.name = "PathBusyError";
  }
}

/** Rows written before leases had a token (blob_sha = 'pending') count as leases too. */
function isLeased(blobSha: string): boolean {
  return blobSha.startsWith(PENDING_MARK);
}

export interface PathLease {
  readonly target: VectorTarget;
  readonly path: string;
  readonly token: string;
  /** The blob indexed before the lease; null for a new path or after a writer that failed midway. */
  readonly prior: string | null;
  /** Vector ids path#0 .. path#(tracked - 1) may exist. */
  readonly tracked: number;
}

export async function acquireLease(db: D1Database, target: VectorTarget, path: string): Promise<PathLease> {
  const now = Date.now();
  const token = `${PENDING_PREFIX}${crypto.randomUUID()}`;
  const existing = await db
    .prepare(`SELECT blob_sha, chunk_count, last_indexed_at FROM ${target.table} WHERE path = ?1`)
    .bind(path)
    .first<{ blob_sha: string; chunk_count: number; last_indexed_at: number }>();
  if (existing === null) {
    const created = await db
      .prepare(
        `INSERT INTO ${target.table} (path, blob_sha, chunk_count, size_bytes, last_indexed_at) VALUES (?1, ?2, 0, 0, ?3)
         ON CONFLICT(path) DO NOTHING RETURNING chunk_count`,
      )
      .bind(path, token, now)
      .first<{ chunk_count: number }>();
    if (created === null) throw new PathBusyError(path, target.table);
    return { target, path, token, prior: null, tracked: 0 };
  }
  const leased = isLeased(existing.blob_sha);
  const endsAt = existing.last_indexed_at + LEASE_MS;
  if (leased && endsAt > now) throw new PathBusyError(path, target.table, endsAt - now);
  const taken = await db
    .prepare(`UPDATE ${target.table} SET blob_sha = ?1, last_indexed_at = ?2 WHERE path = ?3 AND blob_sha = ?4 RETURNING chunk_count`)
    .bind(token, now, path, existing.blob_sha)
    .first<{ chunk_count: number }>();
  if (taken === null) throw new PathBusyError(path, target.table);
  return { target, path, token, prior: leased ? null : existing.blob_sha, tracked: taken.chunk_count };
}

/** Records that ids up to `count` are about to be written; returns the lease with the new bound. */
export async function trackIds(db: D1Database, lease: PathLease, count: number): Promise<PathLease> {
  const row = await db
    .prepare(`UPDATE ${lease.target.table} SET chunk_count = MAX(chunk_count, ?1) WHERE path = ?2 AND blob_sha = ?3 RETURNING chunk_count`)
    .bind(count, lease.path, lease.token)
    .first<{ chunk_count: number }>();
  if (row === null) throw new PathBusyError(lease.path, lease.target.table);
  return { ...lease, tracked: row.chunk_count };
}

/** Ends the lease with the file indexed as `blobSha` (exactly `chunkCount` vectors). */
export async function finishLease(db: D1Database, lease: PathLease, blobSha: string, chunkCount: number, sizeBytes: number): Promise<void> {
  const row = await db
    .prepare(
      `UPDATE ${lease.target.table} SET blob_sha = ?1, chunk_count = ?2, size_bytes = ?3, last_indexed_at = ?4
        WHERE path = ?5 AND blob_sha = ?6 RETURNING path`,
    )
    .bind(blobSha, chunkCount, sizeBytes, Date.now(), lease.path, lease.token)
    .first();
  if (row === null) throw new PathBusyError(lease.path, lease.target.table);
}

/** Ends the lease by dropping the row (its vectors were deleted). */
export async function dropLeasedRow(db: D1Database, lease: PathLease): Promise<void> {
  const row = await db
    .prepare(`DELETE FROM ${lease.target.table} WHERE path = ?1 AND blob_sha = ?2 RETURNING path`)
    .bind(lease.path, lease.token)
    .first();
  if (row === null) throw new PathBusyError(lease.path, lease.target.table);
}

/** Ends the lease leaving the row as it was (the indexed blob is still current). */
export async function releaseUnchanged(db: D1Database, lease: PathLease): Promise<void> {
  if (lease.prior === null) throw new Error("releaseUnchanged needs the prior blob");
  await db
    .prepare(`UPDATE ${lease.target.table} SET blob_sha = ?1 WHERE path = ?2 AND blob_sha = ?3`)
    .bind(lease.prior, lease.path, lease.token)
    .run();
}

/** After a failure: lets the next writer take the path at once. Best effort (never throws). */
export async function expireLease(db: D1Database, lease: PathLease): Promise<void> {
  try {
    await db
      .prepare(`UPDATE ${lease.target.table} SET last_indexed_at = 0 WHERE path = ?1 AND blob_sha = ?2`)
      .bind(lease.path, lease.token)
      .run();
  } catch (error) {
    // The lease then lapses after LEASE_MS.
    log.warn("index.lease_expire_failed", { path: lease.path, table: lease.target.table, error });
  }
}
