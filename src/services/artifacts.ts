import {
  ExecutionGatewaySchemas,
  type ExecutionRequest,
  type ExecutionResponse,
} from "../contracts/v3";
import { invalid, ServiceError } from "./errors";

const collect = ExecutionGatewaySchemas.collect_artifacts;
const scopeSchema = collect.response.pick({ version: true, projectId: true, runId: true });
const artifactSchema = collect.response.shape.artifacts.element;
const PAGE_SIZE = 100;
export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
export const MAX_ARTIFACT_STORAGE_BYTES = 9_000_000_000;
/**
 * Reconcile leaves reservations younger than this, so it does not race a request still running.
 * Writes do not rely on it for the quota (see reconcileWrite). Deletes do: R2 has no conditional
 * delete, so an R2 delete delayed by more than this can still remove a newer object.
 */
export const RECONCILE_GRACE_MS = 60 * 60 * 1000;
/** Most keys one deleteRun call handles: 1 + 2 D1 queries per key stays under D1 Free's 50 per invocation. */
export const MAX_DELETE_RUN_KEYS = 20;
const DELETE_RESERVATION = "delete:";
const TOMBSTONE = "v3Tombstone";
const RECONCILE_ATTEMPTS = 2;

type ArtifactScope = ReturnType<typeof scopeSchema.parse>;
type Artifact = ReturnType<typeof artifactSchema.parse>;
type ListRequest = ExecutionRequest<"collect_artifacts">;
type ListResponse = ExecutionResponse<"collect_artifacts">;
type ArtifactBucket = Pick<R2Bucket, "head" | "get" | "list" | "delete"> & {
  put(key: string, body: ArrayBuffer | Uint8Array<ArrayBuffer>, options: R2PutOptions & { onlyIf: R2Conditional }): Promise<R2Object | null>;
};

function validateScope(input: ArtifactScope): ArtifactScope {
  const parsed = scopeSchema.safeParse(input);
  if (!parsed.success) throw invalid("invalid artifact scope");
  return parsed.data;
}

function prefix(scope: ArtifactScope): string {
  return `v3/${scope.projectId}/${scope.runId}/`;
}

function describeObject(object: R2Object, keyPrefix: string): Artifact {
  const parsed = artifactSchema.safeParse({
    artifactId: object.key.slice(keyPrefix.length),
    mediaType: object.httpMetadata?.contentType,
    sizeBytes: object.size,
  });
  if (!object.key.startsWith(keyPrefix) || !parsed.success) {
    throw new ServiceError("conflict", "stored artifact metadata does not match the artifact contract");
  }
  return parsed.data;
}

type StoreOptions = { now?: () => number };
type ReconcileResult =
  | { outcome: "none" | "pending" | "removed" | "unmatched" }
  | { outcome: "settled"; storedBytes: number };
type DeleteRunResult = {
  deletedCount: number;
  releasedBytes: number;
  skipped: { artifactId: string; reason: string }[];
  /** Present when the run has more keys: pass it back to continue. */
  nextCursor?: string;
};
type ReservedRow = { etag: string | null; reservation_id: string; stored_bytes: number; reserved_bytes: number };

/** An empty object that fences a released create: a stale put expecting no object cannot land. */
function isTombstone(object: R2Object): boolean {
  return object.customMetadata?.[TOMBSTONE] === "1";
}

function pendingConflict(): ServiceError {
  return new ServiceError("conflict", "an artifact write is already reserved", { reason: "write_pending" });
}

function validateArtifactId(artifactId: string): string {
  if (!artifactSchema.shape.artifactId.safeParse(artifactId).success) throw invalid("invalid artifact ID");
  return artifactId;
}

async function reserveWrite(db: D1Database, key: string, bytes: number, reservationId: string, reservedAt: number): Promise<{ etag: string | null }> {
  // Check capacity and claim the key in a single statement. The triggers update the
  // total in the same transaction; a concurrent writer sees the committed reservation.
  const reserved = await db.prepare(`
    INSERT INTO v3_artifact_usage (object_key, stored_bytes, etag, reserved_bytes, reservation_id, reserved_at)
    SELECT ?1, COALESCE(old.stored_bytes, 0), old.etag, MAX(0, ?2 - COALESCE(old.stored_bytes, 0)), ?3, ?5
    FROM v3_artifact_quota quota
    LEFT JOIN v3_artifact_usage old ON old.object_key = ?1
    WHERE quota.singleton = 1 AND old.reservation_id IS NULL
      AND quota.accounted_bytes + MAX(0, ?2 - COALESCE(old.stored_bytes, 0)) <= ?4
    ON CONFLICT (object_key) DO UPDATE SET reserved_bytes = excluded.reserved_bytes,
      reservation_id = excluded.reservation_id, reserved_at = excluded.reserved_at
    RETURNING etag
  `).bind(key, bytes, reservationId, MAX_ARTIFACT_STORAGE_BYTES, reservedAt).first<{ etag: string | null }>();
  if (reserved !== null) return reserved;

  const pending = await db.prepare("SELECT 1 AS pending FROM v3_artifact_usage WHERE object_key = ?1 AND reservation_id IS NOT NULL")
    .bind(key).first();
  if (pending) throw pendingConflict();
  throw new ServiceError("conflict", "artifact storage quota exceeded", { reason: "quota_exceeded", limitBytes: MAX_ARTIFACT_STORAGE_BYTES });
}

async function releaseWrite(db: D1Database, key: string, reservationId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM v3_artifact_usage WHERE object_key = ?1 AND reservation_id = ?2 AND etag IS NULL")
      .bind(key, reservationId),
    db.prepare("UPDATE v3_artifact_usage SET reserved_bytes = 0, reservation_id = NULL, reserved_at = NULL WHERE object_key = ?1 AND reservation_id = ?2")
      .bind(key, reservationId),
  ]);
}

/** Locks the key against writes for a delete; also locks keys the service has never written. */
async function reserveDelete(db: D1Database, key: string, reservationId: string, reservedAt: number): Promise<void> {
  const locked = await db.prepare(`
    INSERT INTO v3_artifact_usage (object_key, stored_bytes, etag, reserved_bytes, reservation_id, reserved_at)
    VALUES (?1, 0, NULL, 0, ?2, ?3)
    ON CONFLICT (object_key) DO UPDATE SET reservation_id = excluded.reservation_id, reserved_at = excluded.reserved_at
    WHERE v3_artifact_usage.reservation_id IS NULL
    RETURNING object_key
  `).bind(key, reservationId, reservedAt).first();
  if (locked === null) throw pendingConflict();
}

async function deleteKey(bucket: ArtifactBucket, db: D1Database, key: string, now: () => number): Promise<number> {
  const reservationId = DELETE_RESERVATION + crypto.randomUUID();
  await reserveDelete(db, key, reservationId, now());
  try {
    await bucket.delete(key);
  } catch {
    // The object may or may not be gone. Keep the lock; reconcile settles it after the grace period.
    throw new ServiceError("conflict", "artifact delete outcome is unknown", { reason: "delete_unconfirmed" });
  }
  // The delete trigger releases stored_bytes from the quota in the same statement.
  const removed = await db.prepare("DELETE FROM v3_artifact_usage WHERE object_key = ?1 AND reservation_id = ?2 RETURNING stored_bytes")
    .bind(key, reservationId).first<{ stored_bytes: number }>();
  if (removed === null) throw new ServiceError("conflict", "artifact delete reservation could not be finalized");
  return removed.stored_bytes;
}

function reservationChanged(): ServiceError {
  return new ServiceError("conflict", "artifact reservation changed during reconciliation");
}

/** Deletes the row of a reservation; the delete trigger releases its stored and reserved bytes. */
async function removeReservedRow(db: D1Database, key: string, reservationId: string): Promise<void> {
  const removed = await db.prepare("DELETE FROM v3_artifact_usage WHERE object_key = ?1 AND reservation_id = ?2 RETURNING object_key")
    .bind(key, reservationId).first();
  if (removed === null) throw reservationChanged();
}

/** The next keys of a run after `after`, sorted, from the quota table and from R2 (objects written outside). */
async function runKeysPage(bucket: ArtifactBucket, db: D1Database, keyPrefix: string, after: string | undefined)
  : Promise<{ keys: string[]; more: boolean }> {
  const start = after === undefined ? keyPrefix : keyPrefix + after;
  const accounted = await db.prepare(`
    SELECT object_key FROM v3_artifact_usage
    WHERE substr(object_key, 1, length(?1)) = ?1 AND object_key > ?2 ORDER BY object_key LIMIT ?3
  `).bind(keyPrefix, start, MAX_DELETE_RUN_KEYS + 1).all<{ object_key: string }>();
  const listed = await bucket.list({
    prefix: keyPrefix, limit: MAX_DELETE_RUN_KEYS + 1, ...(after === undefined ? {} : { startAfter: start }),
  });
  const all = [...new Set([...accounted.results.map((row) => row.object_key), ...listed.objects.map((object) => object.key)])].sort();
  return { keys: all.slice(0, MAX_DELETE_RUN_KEYS), more: all.length > MAX_DELETE_RUN_KEYS || listed.truncated };
}

async function settleReservation(db: D1Database, key: string, reservationId: string, object: R2Object, chargedBytes = object.size)
  : Promise<void> {
  const settled = await db.prepare(`
    UPDATE v3_artifact_usage SET stored_bytes = ?3, etag = ?4, reserved_bytes = 0, reservation_id = NULL, reserved_at = NULL
    WHERE object_key = ?1 AND reservation_id = ?2 RETURNING object_key
  `).bind(key, reservationId, chargedBytes, object.etag).first();
  if (settled === null) throw reservationChanged();
}

/** Puts a tombstone where a stale create expects no object, so that create's precondition can never pass. */
function fenceStaleCreate(bucket: ArtifactBucket, key: string, reservationId: string): Promise<R2Object | null> {
  return bucket.put(key, new Uint8Array(0), {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { v3WriteId: reservationId, [TOMBSTONE]: "1" },
    onlyIf: { etagDoesNotMatch: "*" },
  });
}

/**
 * Resolves an unconfirmed write. A failed R2 call propagates and keeps the reservation.
 * - The write landed: charge it.
 * - A create that did not land: fence it with a tombstone, so it can never land later.
 * - An overwrite that did not land: R2 cannot fence it (re-uploading the same bytes keeps the etag,
 *   and etagMatches overrides uploadedBefore), so keep charging the reserved growth until the next
 *   write or delete of the key. A late landing then stays within the quota.
 * - Any other object was written outside the service: release without adopting its bytes.
 */
async function reconcileWrite(bucket: ArtifactBucket, db: D1Database, key: string, row: ReservedRow): Promise<ReconcileResult> {
  for (let attempt = 0; attempt < RECONCILE_ATTEMPTS; attempt += 1) {
    const object = await bucket.head(key);
    if (object?.customMetadata?.v3WriteId === row.reservation_id) {
      await settleReservation(db, key, row.reservation_id, object);
      return isTombstone(object) ? { outcome: "removed" } : { outcome: "settled", storedBytes: object.size };
    }
    if (object === null && row.etag !== null) {
      // The accounted object was removed outside the service; a stale overwrite needs its etag and cannot land.
      await removeReservedRow(db, key, row.reservation_id);
      return { outcome: "removed" };
    }
    if (object !== null && object.etag === row.etag) {
      const chargedBytes = row.stored_bytes + row.reserved_bytes;
      await settleReservation(db, key, row.reservation_id, object, chargedBytes);
      return { outcome: "settled", storedBytes: chargedBytes };
    }
    if (object !== null) {
      // Its presence already fails a stale put's precondition; the key stays deletable.
      await releaseWrite(db, key, row.reservation_id);
      return { outcome: "unmatched" };
    }
    const fenced = await fenceStaleCreate(bucket, key, row.reservation_id);
    if (fenced !== null) {
      await settleReservation(db, key, row.reservation_id, fenced);
      return { outcome: "removed" };
    }
    // The key changed between the read and the fence, perhaps because the stale create just landed: read again.
  }
  throw reservationChanged();
}

/** Internal storage. Callers must authorize project and run before passing their scope. */
export function createArtifactStore(bucket: ArtifactBucket, db: D1Database, options: StoreOptions = {}) {
  const now = options.now ?? Date.now;
  return {
    /** Replaces an existing object with the same artifact ID in this project and run. */
    async put(scope: ArtifactScope, artifactId: string, mediaType: string, body: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<Artifact> {
      const keyPrefix = prefix(validateScope(scope));
      const parsed = artifactSchema.safeParse({ artifactId, mediaType, sizeBytes: body.byteLength });
      if (!parsed.success) throw invalid("invalid artifact ID, media type or size");
      if (body.byteLength > MAX_ARTIFACT_BYTES) throw invalid("artifact exceeds the size limit");

      const key = keyPrefix + parsed.data.artifactId;
      const payload = body.slice(0); // Keep the reserved length stable while the RPCs run.
      const reservationId = crypto.randomUUID();
      const { etag } = await reserveWrite(db, key, payload.byteLength, reservationId, now());
      let object: R2Object | null;
      try {
        object = await bucket.put(key, payload, {
          httpMetadata: { contentType: parsed.data.mediaType },
          customMetadata: { v3WriteId: reservationId },
          onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
        });
      } catch {
        // A rejected RPC can leave the write outcome unknown. Charge the reservation
        // until the matching object is confirmed, so a late write cannot overrun the cap.
        object = await bucket.head(key).catch(() => null);
        if (object?.customMetadata?.v3WriteId !== reservationId) {
          throw new ServiceError("conflict", "artifact write outcome is unknown", { reason: "write_unconfirmed" });
        }
      }
      if (object === null) {
        await releaseWrite(db, key, reservationId);
        throw new ServiceError("conflict", "artifact changed outside the reserved write", { reason: "precondition_failed" });
      }
      if (object.size !== payload.byteLength) {
        throw new ServiceError("conflict", "artifact size differs from its reservation", { reason: "write_unconfirmed" });
      }

      const committed = await db.prepare(`
        UPDATE v3_artifact_usage SET stored_bytes = ?3, etag = ?4, reserved_bytes = 0, reservation_id = NULL
        WHERE object_key = ?1 AND reservation_id = ?2 RETURNING object_key
      `).bind(key, reservationId, object.size, object.etag).first();
      if (committed === null) throw new ServiceError("conflict", "artifact reservation could not be finalized");
      return parsed.data;
    },

    async get(scope: ArtifactScope, artifactId: string): Promise<{ artifact: Artifact; body: ReadableStream } | null> {
      const keyPrefix = prefix(validateScope(scope));
      const object = await bucket.get(keyPrefix + validateArtifactId(artifactId));
      if (object === null) return null;
      if (isTombstone(object)) {
        await object.body.cancel();
        return null;
      }
      return { artifact: describeObject(object, keyPrefix), body: object.body };
    },

    async list(input: ListRequest): Promise<ListResponse> {
      const parsed = collect.request.safeParse(input);
      if (!parsed.success) throw invalid("invalid artifact list request");
      const { version, projectId, runId, cursor } = parsed.data;
      const keyPrefix = prefix({ version, projectId, runId });
      // Use the last listed key as a keyset cursor. R2's opaque cursor need not fit
      // the contract's identifier schema, and startAfter stays within this run's prefix.
      const page = await bucket.list({
        prefix: keyPrefix,
        limit: PAGE_SIZE,
        include: ["httpMetadata", "customMetadata"],
        ...(cursor === undefined ? {} : { startAfter: keyPrefix + cursor }),
      });
      const artifacts = page.objects.filter((object) => !isTombstone(object)).map((object) => describeObject(object, keyPrefix));
      const lastKey = page.objects.at(-1)?.key;
      const nextCursor = page.truncated && lastKey !== undefined ? lastKey.slice(keyPrefix.length) : undefined;
      if (page.truncated && nextCursor === undefined) {
        throw new ServiceError("conflict", "artifact listing returned a truncated page without a usable cursor");
      }
      return collect.response.parse({
        version, projectId, runId, artifacts,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      });
    },

    /**
     * Resolves a write or delete whose outcome was left unknown, once its reservation is older than
     * RECONCILE_GRACE_MS. A write is settled so that a stale put landing later cannot exceed the
     * quota (see reconcileWrite); an outside object is not adopted. A delete is completed, never
     * undone, so the key is not unlocked while the object it targeted still exists.
     */
    async reconcile(scope: ArtifactScope, artifactId: string): Promise<ReconcileResult> {
      const key = prefix(validateScope(scope)) + validateArtifactId(artifactId);
      const row = await db.prepare(
        "SELECT etag, reservation_id, stored_bytes, reserved_bytes, reserved_at FROM v3_artifact_usage WHERE object_key = ?1 AND reservation_id IS NOT NULL",
      ).bind(key).first<ReservedRow & { reserved_at: number | null }>();
      if (row === null) return { outcome: "none" };
      if (row.reserved_at === null) {
        // Reserved before migration 0023, possibly by an isolate still running: start the clock now.
        await db.prepare("UPDATE v3_artifact_usage SET reserved_at = ?3 WHERE object_key = ?1 AND reservation_id = ?2 AND reserved_at IS NULL")
          .bind(key, row.reservation_id, now()).run();
        return { outcome: "pending" };
      }
      if (now() - row.reserved_at < RECONCILE_GRACE_MS) return { outcome: "pending" };
      if (!row.reservation_id.startsWith(DELETE_RESERVATION)) return reconcileWrite(bucket, db, key, row);

      // A failed delete propagates and keeps the lock for a later attempt.
      await bucket.delete(key);
      await removeReservedRow(db, key, row.reservation_id);
      return { outcome: "removed" };
    },

    /** Removes one artifact and releases its accounted bytes. Deleting a missing artifact releases 0. */
    async delete(scope: ArtifactScope, artifactId: string): Promise<{ artifactId: string; releasedBytes: number }> {
      const key = prefix(validateScope(scope)) + validateArtifactId(artifactId);
      return { artifactId, releasedBytes: await deleteKey(bucket, db, key, now) };
    },

    /**
     * Removes the artifacts of one run, at most MAX_DELETE_RUN_KEYS per call; pass nextCursor back to
     * continue. Artifacts with a reservation in progress are skipped and reported.
     */
    async deleteRun(scope: ArtifactScope, cursor?: string): Promise<DeleteRunResult> {
      const keyPrefix = prefix(validateScope(scope));
      const after = cursor === undefined ? undefined : validateArtifactId(cursor);
      const result: DeleteRunResult = { deletedCount: 0, releasedBytes: 0, skipped: [] };
      const page = await runKeysPage(bucket, db, keyPrefix, after);
      for (const key of page.keys) {
        const artifactId = key.slice(keyPrefix.length);
        try {
          result.releasedBytes += await deleteKey(bucket, db, key, now);
          result.deletedCount += 1;
        } catch (error) {
          const reason = error instanceof ServiceError ? error.details?.reason : undefined;
          if (reason !== "write_pending" && reason !== "delete_unconfirmed") throw error;
          result.skipped.push({ artifactId, reason });
        }
      }
      const last = page.keys.at(-1);
      if (page.more && last !== undefined) result.nextCursor = last.slice(keyPrefix.length);
      return result;
    },
  };
}
