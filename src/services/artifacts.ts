import {
  ExecutionGatewaySchemas,
  type ExecutionRequest,
  type ExecutionResponse,
} from "../contracts/v3";
import { logger as rootLogger } from "../logger";
import { invalid, ServiceError } from "./errors";

const log = rootLogger.child({ component: "v3_artifacts" });

/*
 * Every write gets its own R2 key, which is never reused; D1 says which version is live. A put that
 * lands late, or twice, can therefore only touch its own version, never a newer one.
 *
 * A version leaves the accounting only after an empty tombstone replaced its bytes. The tombstone
 * stays forever: a late or repeated put requires an absent object, so it can never land uncharged.
 */
const collect = ExecutionGatewaySchemas.collect_artifacts;
const scopeSchema = collect.response.pick({ version: true, projectId: true, runId: true });
const artifactSchema = collect.response.shape.artifacts.element;
const PAGE_SIZE = 100;
/** Versions one call cleans up. Keeps every method far below D1 Free's 50 queries per invocation. */
const PURGE_BATCH = 100;
/** The sweep records its progress in D1 this often, so a run cut short by a Worker limit still advances. */
const SWEEP_CHUNK = 25;
const RECONCILE_BATCH = 10;
/** The maintenance cron runs once per hour (V3_MAINTENANCE_CRON). */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** Unconfirmed writes per sweep. Each takes 4 queries, and the sweep shares the 50 of one invocation. */
const SWEEP_WRITES = 8;
const READ_ATTEMPTS = 3;
export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
export const MAX_ARTIFACT_STORAGE_BYTES = 9_000_000_000;
/**
 * Reconcile leaves writes younger than this alone, so it does not cancel one that is still running.
 * Correctness does not depend on it: reconciling early only makes that write fail.
 */
export const RECONCILE_GRACE_MS = 60 * 60 * 1000;

type ArtifactScope = ReturnType<typeof scopeSchema.parse>;
type Artifact = ReturnType<typeof artifactSchema.parse>;
type ListRequest = ExecutionRequest<"collect_artifacts">;
type ListResponse = ExecutionResponse<"collect_artifacts">;
type ArtifactBucket = Pick<R2Bucket, "head" | "get"> & {
  put(key: string, body: ArrayBuffer | Uint8Array<ArrayBuffer>, options: R2PutOptions & { onlyIf: R2Conditional }): Promise<R2Object | null>;
  put(key: string, body: Uint8Array<ArrayBuffer>): Promise<R2Object>;
};
type StoreOptions = { now?: () => number };
type ArtifactRef = { runKey: string; artifactId: string };
type VersionRow = { object_key: string; reservation_id: string | null; reserved_at: number };
type UncertainRow = { object_key: string; reservation_id: string; run_key: string; artifact_id: string };
type ArtifactRow = { artifact_id: string; media_type: string; stored_bytes: number };
/** `more`: retired versions are still charged. Free them with `release`. */
type ReleaseResult = { releasedBytes: number; more: boolean };
type ReconcileResult = {
  /** Unconfirmed writes found in R2 and made live. */
  settled: number;
  /** Versions whose bytes are gone from R2 and no longer charged. */
  released: number;
  /** Unconfirmed writes that may still be running. Try again after the grace period. */
  pending: number;
};

export type SweepResult = {
  /** Live artifacts retired for age. Always 0 without a retention period. */
  expired: number;
  /** Unconfirmed writes found in R2 and made live. */
  settled: number;
  /** Versions no longer charged. */
  released: number;
  /** Versions left for the next sweep because R2 or D1 failed. */
  failed: number;
  /** There may be more to do than one sweep handles. */
  more: boolean;
};

function runKeyOf(input: ArtifactScope): string {
  const parsed = scopeSchema.safeParse(input);
  if (!parsed.success) throw invalid("invalid artifact scope");
  return `v3/${parsed.data.projectId}/${parsed.data.runId}/`;
}

function refOf(scope: ArtifactScope, artifactId: string): ArtifactRef {
  const runKey = runKeyOf(scope);
  if (!artifactSchema.shape.artifactId.safeParse(artifactId).success) throw invalid("invalid artifact ID");
  return { runKey, artifactId };
}

function describe(row: ArtifactRow): Artifact {
  return artifactSchema.parse({ artifactId: row.artifact_id, mediaType: row.media_type, sizeBytes: row.stored_bytes });
}

/** The step of a V3 run (v3_runs) that a write belongs to. */
export interface StepHold {
  readonly projectId: string;
  readonly runId: string;
  readonly token: string;
}

async function holdsStep(db: D1Database, { projectId, runId, token }: StepHold, at: number): Promise<boolean> {
  return (await db.prepare(`
    SELECT 1 AS held FROM v3_runs WHERE project_id = ?1 AND run_id = ?2 AND step_token = ?3 AND step_expires_at > ?4
  `).bind(projectId, runId, token, at).first()) !== null;
}

/**
 * Charges the whole write before it starts: the version it replaces is still in R2 until the purge.
 * With `step`, reserves only while the run's step is held. What ends the run later retires the version.
 */
async function reserveWrite(
  db: D1Database, ref: ArtifactRef, objectKey: string, writeId: string, mediaType: string, bytes: number, at: number, step: StepHold | null,
): Promise<void> {
  // Capacity check and insert are one statement, and the triggers update the total with it.
  const reserved = await db.prepare(`
    INSERT INTO v3_artifact_usage
      (object_key, stored_bytes, etag, reserved_bytes, reservation_id, run_key, artifact_id, media_type, write_seq, reserved_at)
    SELECT ?1, 0, NULL, ?2, ?3, ?4, ?5, ?6,
      (SELECT COALESCE(MAX(write_seq), 0) + 1 FROM v3_artifact_usage WHERE run_key = ?4 AND artifact_id = ?5), ?7
    FROM v3_artifact_quota WHERE singleton = 1 AND accounted_bytes + ?2 <= ?8
      AND (?11 IS NULL OR EXISTS (SELECT 1 FROM v3_runs WHERE project_id = ?9 AND run_id = ?10 AND step_token = ?11 AND step_expires_at > ?7))
    RETURNING object_key
  `).bind(
    objectKey, bytes, writeId, ref.runKey, ref.artifactId, mediaType, at, MAX_ARTIFACT_STORAGE_BYTES,
    step?.projectId ?? null, step?.runId ?? null, step?.token ?? null,
  ).first();
  if (reserved === null) {
    if (step !== null && !await holdsStep(db, step, at)) {
      throw new ServiceError("conflict", "the run's step is no longer held by this write", { reason: "step_lost" });
    }
    throw new ServiceError("conflict", "artifact storage quota exceeded", { reason: "quota_exceeded", limitBytes: MAX_ARTIFACT_STORAGE_BYTES });
  }
}

/**
 * Makes a written version live and retires every version reserved before it, in one transaction.
 * Returns whether the version is live, also when a concurrent call committed it first. False means
 * it was retired meanwhile, by a delete or by a write reserved after it.
 */
async function commitWrite(db: D1Database, ref: ArtifactRef, writeId: string, object: R2Object, at: number): Promise<boolean> {
  const [, , live] = await db.batch([
    db.prepare(`
      UPDATE v3_artifact_usage SET retired_at = ?5
      WHERE run_key = ?1 AND artifact_id = ?2 AND retired_at IS NULL AND write_seq < (
        SELECT write_seq FROM v3_artifact_usage WHERE object_key = ?3 AND reservation_id = ?4 AND retired_at IS NULL
      )
    `).bind(ref.runKey, ref.artifactId, object.key, writeId, at),
    db.prepare(`
      UPDATE v3_artifact_usage SET stored_bytes = ?3, etag = ?4, reserved_bytes = 0, reservation_id = NULL
      WHERE object_key = ?1 AND reservation_id = ?2 AND retired_at IS NULL
    `).bind(object.key, writeId, object.size, object.etag),
    db.prepare(`
      SELECT object_key FROM v3_artifact_usage WHERE object_key = ?1 AND reservation_id IS NULL AND retired_at IS NULL
    `).bind(object.key),
  ]);
  return live?.results.length === 1;
}

async function forgetVersions(db: D1Database, objectKeys: string[]): Promise<{ count: number; bytes: number }> {
  // The delete trigger returns the bytes to the quota. A row can only be deleted, and counted, once.
  const removed = await db.prepare(`
    DELETE FROM v3_artifact_usage WHERE object_key IN (SELECT value FROM json_each(?1))
    RETURNING stored_bytes + reserved_bytes AS bytes
  `).bind(JSON.stringify(objectKeys)).all<{ bytes: number }>();
  return { count: removed.results.length, bytes: removed.results.reduce((sum, row) => sum + row.bytes, 0) };
}

/** Empties retired versions in R2, then drops them from the accounting. If R2 fails, they stay charged for a later call. */
async function purge(bucket: ArtifactBucket, db: D1Database, rows: VersionRow[]): Promise<{ count: number; bytes: number }> {
  if (rows.length === 0) return { count: 0, bytes: 0 };
  // Never delete the object: that would let a repeated or late put of this version land again.
  await Promise.all(rows.map((row) => bucket.put(row.object_key, new Uint8Array(0))));
  return forgetVersions(db, rows.map((row) => row.object_key));
}

async function retiredVersions(db: D1Database, runKey: string, artifactId: string | null, limit: number): Promise<VersionRow[]> {
  const rows = await db.prepare(`
    SELECT object_key, reservation_id, reserved_at FROM v3_artifact_usage
    WHERE run_key = ?1 AND (?2 IS NULL OR artifact_id = ?2) AND retired_at IS NOT NULL LIMIT ?3
  `).bind(runKey, artifactId, limit).all<VersionRow>();
  return rows.results;
}

/** Frees up to PURGE_BATCH retired versions of one artifact, or of a whole run. Never touches live ones. */
async function release(bucket: ArtifactBucket, db: D1Database, runKey: string, artifactId: string | null): Promise<ReleaseResult> {
  try {
    const rows = await retiredVersions(db, runKey, artifactId, PURGE_BATCH + 1);
    const { bytes } = await purge(bucket, db, rows.slice(0, PURGE_BATCH));
    return { releasedBytes: bytes, more: rows.length > PURGE_BATCH };
  } catch {
    throw new ServiceError("conflict", "artifacts are deleted but their storage was not released yet", { reason: "release_unconfirmed" });
  }
}

/** Retires the oldest live artifacts written before `cutoff`, up to PURGE_BATCH. */
async function retireOlderThan(db: D1Database, cutoff: number, at: number): Promise<number> {
  const retired = await db.prepare(`
    UPDATE v3_artifact_usage SET retired_at = ?2 WHERE object_key IN (
      SELECT object_key FROM v3_artifact_usage
      WHERE reservation_id IS NULL AND retired_at IS NULL AND reserved_at < ?1
      ORDER BY reserved_at LIMIT ?3
    ) RETURNING object_key
  `).bind(cutoff, at, PURGE_BATCH).all();
  return retired.results.length;
}

/*
 * The queue of the sweep follows the last attempt or, without one, the date of the write or removal.
 * An attempt is marked in the statement that picks the work, right before it starts: what fails goes
 * to the end, and a sweep cut short leaves what it did not reach at the front. `at` identifies the
 * sweep, so that it tries each version once.
 */
async function nextUncertain(db: D1Database, cutoff: number, at: number): Promise<UncertainRow | null> {
  return db.prepare(`
    UPDATE v3_artifact_usage SET attempted_at = ?2 WHERE object_key = (
      SELECT object_key FROM v3_artifact_usage
      WHERE reservation_id IS NOT NULL AND retired_at IS NULL AND reserved_at <= ?1 AND attempted_at IS NOT ?2
      ORDER BY COALESCE(attempted_at, reserved_at) LIMIT 1
    ) RETURNING object_key, reservation_id, run_key, artifact_id
  `).bind(cutoff, at).first<UncertainRow>();
}

/** Up to SWEEP_CHUNK object keys, which the caller tries at the same time. */
async function nextRetired(db: D1Database, at: number): Promise<string[]> {
  const rows = await db.prepare(`
    UPDATE v3_artifact_usage SET attempted_at = ?1 WHERE object_key IN (
      SELECT object_key FROM v3_artifact_usage WHERE retired_at IS NOT NULL AND attempted_at IS NOT ?1
      ORDER BY COALESCE(attempted_at, retired_at) LIMIT ?2
    ) RETURNING object_key
  `).bind(at, SWEEP_CHUNK).all<{ object_key: string }>();
  return rows.results.map((row) => row.object_key);
}

/** Hides one artifact, or a whole run, in one statement, then frees the first batch of its versions. */
async function remove(bucket: ArtifactBucket, db: D1Database, runKey: string, artifactId: string | null, at: number): Promise<ReleaseResult> {
  await db.prepare(`
    UPDATE v3_artifact_usage SET retired_at = ?3
    WHERE run_key = ?1 AND (?2 IS NULL OR artifact_id = ?2) AND retired_at IS NULL
  `).bind(runKey, artifactId, at).run();
  return release(bucket, db, runKey, artifactId);
}

/** Internal storage. Callers must authorize project and run before passing their scope. */
export function createArtifactStore(bucket: ArtifactBucket, db: D1Database, options: StoreOptions = {}) {
  const now = options.now ?? Date.now;

  /** Settles an unconfirmed write that landed; otherwise makes sure it never can and drops it. */
  async function resolveWrite(ref: ArtifactRef, objectKey: string, writeId: string): Promise<"settled" | "released" | "pending"> {
    const object = await bucket.head(objectKey);
    if (object?.customMetadata?.v3WriteId === writeId) {
      return (await commitWrite(db, ref, writeId, object, now())) ? "settled" : "pending";
    }
    if (object === null) {
      const fence = await bucket.put(objectKey, new Uint8Array(0), { onlyIf: { etagDoesNotMatch: "*" } });
      if (fence === null) return "pending"; // It landed just now: the next call settles it.
    } else {
      await bucket.put(objectKey, new Uint8Array(0));
    }
    await forgetVersions(db, [objectKey]);
    return "released";
  }

  return {
    /**
     * Replaces the artifact with the same ID in this project and run. Needs free quota for the whole
     * new version. A step of a run passes its `step`, so that a late attempt writes nothing.
     */
    async put(
      scope: ArtifactScope, artifactId: string, mediaType: string, body: ArrayBuffer | Uint8Array<ArrayBuffer>, step: StepHold | null = null,
    ): Promise<Artifact> {
      const runKey = runKeyOf(scope);
      const parsed = artifactSchema.safeParse({ artifactId, mediaType, sizeBytes: body.byteLength });
      if (!parsed.success) throw invalid("invalid artifact ID, media type or size");
      if (body.byteLength > MAX_ARTIFACT_BYTES) throw invalid("artifact exceeds the size limit");

      const ref: ArtifactRef = { runKey, artifactId: parsed.data.artifactId };
      const payload = body.slice(0); // Keep the reserved length stable while the RPCs run.
      const writeId = crypto.randomUUID();
      const objectKey = `${runKey}${ref.artifactId}/${writeId}`;
      await reserveWrite(db, ref, objectKey, writeId, parsed.data.mediaType, payload.byteLength, now(), step);
      let object: R2Object | null = null;
      let refused = false;
      try {
        object = await bucket.put(objectKey, payload, {
          httpMetadata: { contentType: parsed.data.mediaType },
          customMetadata: { v3WriteId: writeId },
          onlyIf: { etagDoesNotMatch: "*" },
        });
        refused = object === null;
        // A refusal can also mean that this same write landed and was sent twice. Look before releasing it.
        object ??= await bucket.head(objectKey);
      } catch {
        // A rejected RPC leaves the outcome unknown. Unless a read confirms the write, keep it charged for reconcile.
        object = await bucket.head(objectKey).catch(() => null);
      }
      if (object?.customMetadata?.v3WriteId !== writeId) {
        if (!refused || object === null) {
          throw new ServiceError("conflict", "artifact write outcome is unknown", { reason: "write_unconfirmed" });
        }
        // A tombstone or an outside object holds the key, so nothing of this write is in R2.
        await forgetVersions(db, [objectKey]);
        throw new ServiceError("conflict", "artifact changed outside the reserved write", { reason: "precondition_failed" });
      }
      if (object === null || object.size !== payload.byteLength) {
        throw new ServiceError("conflict", "artifact size differs from its reservation", { reason: "write_unconfirmed" });
      }
      if (!await commitWrite(db, ref, writeId, object, now())) {
        throw new ServiceError("conflict", "artifact was deleted or replaced during the write", { reason: "superseded" });
      }
      // The write is done. If freeing the replaced version fails, it stays charged until the next write, delete or reconcile.
      await retiredVersions(db, runKey, ref.artifactId, RECONCILE_BATCH).then((rows) => purge(bucket, db, rows)).catch(() => undefined);
      return parsed.data;
    },

    async get(scope: ArtifactScope, artifactId: string): Promise<{ artifact: Artifact; body: ReadableStream } | null> {
      const ref = refOf(scope, artifactId);
      for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
        const row = await db.prepare(`
          SELECT object_key, artifact_id, media_type, stored_bytes FROM v3_artifact_usage
          WHERE run_key = ?1 AND artifact_id = ?2 AND reservation_id IS NULL AND retired_at IS NULL
        `).bind(ref.runKey, ref.artifactId).first<ArtifactRow & { object_key: string }>();
        if (row === null) return null;
        const object = await bucket.get(row.object_key);
        // Tombstones carry no write ID. The etag would not tell one from an empty artifact.
        const writeId = object?.customMetadata?.v3WriteId;
        if (object && writeId !== undefined && row.object_key.endsWith(`/${writeId}`)) return { artifact: describe(row), body: object.body };
        // A concurrent write or delete can empty the version between the two reads: look again.
        await object?.body.cancel();
      }
      throw new ServiceError("conflict", "stored artifact is missing from the bucket");
    },

    async list(input: ListRequest): Promise<ListResponse> {
      const parsed = collect.request.safeParse(input);
      if (!parsed.success) throw invalid("invalid artifact list request");
      const { version, projectId, runId, cursor, artifactId } = parsed.data;
      if (artifactId !== undefined && cursor !== undefined) {
        throw invalid("cursor cannot be combined with artifactId");
      }
      const runKey = runKeyOf({ version, projectId, runId });
      if (artifactId !== undefined) {
        const rows = await db.prepare(`
          SELECT artifact_id, media_type, stored_bytes FROM v3_artifact_usage
          WHERE run_key = ?1 AND artifact_id = ?2 AND reservation_id IS NULL AND retired_at IS NULL
          LIMIT 1
        `).bind(runKey, artifactId).all<ArtifactRow>();
        return collect.response.parse({
          version, projectId, runId, artifacts: rows.results.map(describe),
        });
      }
      const rows = await db.prepare(`
        SELECT artifact_id, media_type, stored_bytes FROM v3_artifact_usage
        WHERE run_key = ?1 AND artifact_id > ?2 AND reservation_id IS NULL AND retired_at IS NULL
        ORDER BY artifact_id LIMIT ?3
      `).bind(runKey, cursor ?? "", PAGE_SIZE + 1).all<ArtifactRow>();
      const artifacts = rows.results.slice(0, PAGE_SIZE).map(describe);
      const nextCursor = rows.results.length > PAGE_SIZE ? artifacts.at(-1)?.artifactId : undefined;
      return collect.response.parse({
        version, projectId, runId, artifacts,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      });
    },

    /**
     * Resolves what failed calls left behind for one artifact: unconfirmed writes older than
     * RECONCILE_GRACE_MS, and retired versions whose removal from R2 failed. Handles up to
     * RECONCILE_BATCH versions per call, newest first. R2 failures propagate; calling again is safe.
     */
    async reconcile(scope: ArtifactScope, artifactId: string): Promise<ReconcileResult> {
      const ref = refOf(scope, artifactId);
      const rows = await db.prepare(`
        SELECT object_key, reservation_id, reserved_at FROM v3_artifact_usage
        WHERE run_key = ?1 AND artifact_id = ?2 AND reservation_id IS NOT NULL AND retired_at IS NULL
        ORDER BY write_seq DESC LIMIT ?3
      `).bind(ref.runKey, ref.artifactId, RECONCILE_BATCH).all<VersionRow>();
      const result: ReconcileResult = { settled: 0, released: 0, pending: 0 };
      for (const row of rows.results) {
        if (row.reservation_id === null) continue;
        const running = now() - row.reserved_at < RECONCILE_GRACE_MS;
        const outcome = running ? "pending" : await resolveWrite(ref, row.object_key, row.reservation_id);
        result[outcome] += 1;
        if (outcome === "settled") break; // It retired every older version; the purge below takes them.
      }
      const purged = await purge(bucket, db, await retiredVersions(db, ref.runKey, ref.artifactId, RECONCILE_BATCH));
      return { ...result, released: result.released + purged.count };
    },

    /**
     * Removes one artifact, including writes still in progress, and releases its bytes. If `more` is
     * true, or on release_unconfirmed, it is already gone for readers: call `release` to free the
     * rest. Repeating the delete would also remove whatever was written since, so after any other
     * error, whose outcome is unknown, read the artifact first.
     */
    async delete(scope: ArtifactScope, artifactId: string): Promise<ReleaseResult & { artifactId: string }> {
      const ref = refOf(scope, artifactId);
      return { artifactId, ...await remove(bucket, db, ref.runKey, ref.artifactId, now()) };
    },

    /** Same as delete, for every artifact of the run at once. */
    async deleteRun(scope: ArtifactScope): Promise<ReleaseResult> {
      return remove(bucket, db, runKeyOf(scope), null, now());
    },

    /** Frees storage that deletes and replacements in this run left behind. Call again while `more` is true. */
    async release(scope: ArtifactScope): Promise<ReleaseResult> {
      return release(bucket, db, runKeyOf(scope), null);
    },

    /**
     * Continues, across every run, what `release` and `reconcile` do for one: up to SWEEP_WRITES
     * unconfirmed writes older than RECONCILE_GRACE_MS and up to PURGE_BATCH retired versions. One
     * that fails stays charged, does not stop the others and goes to the end of the queue. With
     * `retentionMs`, it first retires up to PURGE_BATCH live artifacts written longer ago than that.
     */
    async sweep(retentionMs: number | null): Promise<SweepResult> {
      const at = now();
      const expired = retentionMs === null ? 0 : await retireOlderThan(db, at - retentionMs, at);
      const result = { expired, settled: 0, released: 0, failed: 0 };

      const settleWrites = async (): Promise<number> => {
        let logged = false;
        for (let tried = 0; tried < SWEEP_WRITES; tried += 1) {
          const row = await nextUncertain(db, at - RECONCILE_GRACE_MS, at);
          if (row === null) return tried;
          try {
            const outcome = await resolveWrite({ runKey: row.run_key, artifactId: row.artifact_id }, row.object_key, row.reservation_id);
            if (outcome !== "pending") result[outcome] += 1;
          } catch (error) {
            if (!logged) log.warn("v3.artifacts.settle_failed", { objectKey: row.object_key, error });
            logged = true;
            result.failed += 1;
          }
        }
        return SWEEP_WRITES;
      };

      const releaseRetired = async (): Promise<number> => {
        let tried = 0;
        const errors: { objectKey: string; error: unknown }[] = [];
        while (tried < PURGE_BATCH) {
          const chunk = await nextRetired(db, at);
          tried += chunk.length;
          const emptied: string[] = [];
          // Never delete the objects: see purge.
          await Promise.all(chunk.map(async (objectKey) => {
            try {
              await bucket.put(objectKey, new Uint8Array(0));
              emptied.push(objectKey);
            } catch (error) {
              errors.push({ objectKey, error });
            }
          }));
          if (emptied.length > 0) result.released += (await forgetVersions(db, emptied)).count;
          if (chunk.length < SWEEP_CHUNK) break;
        }
        result.failed += errors.length;
        // One is enough to find the cause; the count goes in the result.
        if (errors[0] !== undefined) log.warn("v3.artifacts.release_failed", errors[0]);
        return tried;
      };

      // The queues take turns to start, so that calls that never answer in one cannot block the other.
      let [uncertain, retired] = [0, 0];
      if (Math.floor(at / SWEEP_INTERVAL_MS) % 2 === 0) {
        uncertain = await settleWrites();
        retired = await releaseRetired();
      } else {
        retired = await releaseRetired();
        uncertain = await settleWrites();
      }

      const more = expired === PURGE_BATCH || uncertain === SWEEP_WRITES || retired === PURGE_BATCH;
      return { ...result, more };
    },
  };
}
