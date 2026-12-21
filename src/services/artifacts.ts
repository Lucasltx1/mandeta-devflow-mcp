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
 * A reservation younger than this may belong to an RPC still in flight, so reconcile leaves it.
 * R2 offers no conditional delete and no way to cancel a put already sent, so this age is the
 * only fence against a stale mutation: an R2 RPC delayed by more than this can still land.
 */
export const RECONCILE_GRACE_MS = 60 * 60 * 1000;
const DELETE_RESERVATION = "delete:";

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
};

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
    db.prepare("UPDATE v3_artifact_usage SET reserved_bytes = 0, reservation_id = NULL WHERE object_key = ?1 AND reservation_id = ?2")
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

async function runKeys(bucket: ArtifactBucket, db: D1Database, keyPrefix: string): Promise<string[]> {
  const keys = new Set<string>();
  const accounted = await db.prepare("SELECT object_key FROM v3_artifact_usage WHERE substr(object_key, 1, length(?1)) = ?1")
    .bind(keyPrefix).all<{ object_key: string }>();
  for (const row of accounted.results) keys.add(row.object_key);
  // Also remove objects written outside the service, which the quota table does not know.
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: keyPrefix, ...(cursor === undefined ? {} : { cursor }) });
    for (const object of page.objects) keys.add(object.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return [...keys].sort();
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
      return object === null ? null : { artifact: describeObject(object, keyPrefix), body: object.body };
    },

    async list(input: ListRequest): Promise<ListResponse> {
      const parsed = collect.request.safeParse(input);
      if (!parsed.success) throw invalid("invalid artifact list request");
      const { version, projectId, runId, cursor } = parsed.data;
      const keyPrefix = prefix({ version, projectId, runId });
      // Use the last artifact ID as a keyset cursor. R2's opaque cursor need not fit
      // the contract's identifier schema, and startAfter stays within this run's prefix.
      const page = await bucket.list({
        prefix: keyPrefix,
        limit: PAGE_SIZE,
        include: ["httpMetadata"],
        ...(cursor === undefined ? {} : { startAfter: keyPrefix + cursor }),
      });
      const artifacts = page.objects.map((object) => describeObject(object, keyPrefix));
      const nextCursor = page.truncated ? artifacts.at(-1)?.artifactId : undefined;
      if (page.truncated && nextCursor === undefined) {
        throw new ServiceError("conflict", "artifact listing returned a truncated page without a usable cursor");
      }
      return collect.response.parse({
        version, projectId, runId, artifacts,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      });
    },

    /**
     * Resolves a write or delete whose outcome was left unknown, once its reservation is older
     * than RECONCILE_GRACE_MS. A delete is completed, never undone, so the key is not unlocked while
     * an old delete could still remove a newer object. A write is settled only against an object
     * that is either that write or the version already accounted; any other object is not adopted.
     */
    async reconcile(scope: ArtifactScope, artifactId: string): Promise<ReconcileResult> {
      const key = prefix(validateScope(scope)) + validateArtifactId(artifactId);
      const row = await db.prepare(
        "SELECT etag, reservation_id, reserved_at FROM v3_artifact_usage WHERE object_key = ?1 AND reservation_id IS NOT NULL",
      ).bind(key).first<{ etag: string | null; reservation_id: string; reserved_at: number | null }>();
      if (row === null) return { outcome: "none" };
      if (row.reserved_at === null) {
        // Reserved before migration 0023, possibly by an isolate still running: start the clock now.
        await db.prepare("UPDATE v3_artifact_usage SET reserved_at = ?3 WHERE object_key = ?1 AND reservation_id = ?2 AND reserved_at IS NULL")
          .bind(key, row.reservation_id, now()).run();
        return { outcome: "pending" };
      }
      if (now() - row.reserved_at < RECONCILE_GRACE_MS) return { outcome: "pending" };

      if (row.reservation_id.startsWith(DELETE_RESERVATION)) {
        // A failed delete propagates and keeps the lock for a later attempt.
        await bucket.delete(key);
        await removeReservedRow(db, key, row.reservation_id);
        return { outcome: "removed" };
      }

      // A failed read leaves the outcome unknown, so it propagates and nothing changes.
      const object = await bucket.head(key);
      if (object === null) {
        await removeReservedRow(db, key, row.reservation_id);
        return { outcome: "removed" };
      }
      if (object.customMetadata?.v3WriteId === row.reservation_id || (row.etag !== null && object.etag === row.etag)) {
        // The reserved write landed, or the accounted version is untouched. Either fits the reservation.
        const settled = await db.prepare(`
          UPDATE v3_artifact_usage SET stored_bytes = ?3, etag = ?4, reserved_bytes = 0, reservation_id = NULL, reserved_at = NULL
          WHERE object_key = ?1 AND reservation_id = ?2 RETURNING object_key
        `).bind(key, row.reservation_id, object.size, object.etag).first();
        if (settled === null) throw reservationChanged();
        return { outcome: "settled", storedBytes: object.size };
      }
      // An object written outside the service. Release the reservation without adopting its bytes;
      // the key stays deletable, and delete removes the object.
      await db.batch([
        db.prepare("DELETE FROM v3_artifact_usage WHERE object_key = ?1 AND reservation_id = ?2 AND etag IS NULL").bind(key, row.reservation_id),
        db.prepare("UPDATE v3_artifact_usage SET reserved_bytes = 0, reservation_id = NULL, reserved_at = NULL WHERE object_key = ?1 AND reservation_id = ?2")
          .bind(key, row.reservation_id),
      ]);
      return { outcome: "unmatched" };
    },

    /** Removes one artifact and releases its accounted bytes. Deleting a missing artifact releases 0. */
    async delete(scope: ArtifactScope, artifactId: string): Promise<{ artifactId: string; releasedBytes: number }> {
      const key = prefix(validateScope(scope)) + validateArtifactId(artifactId);
      return { artifactId, releasedBytes: await deleteKey(bucket, db, key, now) };
    },

    /** Removes every artifact of one run. Artifacts with a reservation in progress are skipped and reported. */
    async deleteRun(scope: ArtifactScope): Promise<DeleteRunResult> {
      const keyPrefix = prefix(validateScope(scope));
      const result: DeleteRunResult = { deletedCount: 0, releasedBytes: 0, skipped: [] };
      for (const key of await runKeys(bucket, db, keyPrefix)) {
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
      return result;
    },
  };
}
