import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CONTRACT_VERSION, ExecutionGatewaySchemas } from "../src/contracts/v3";
import {
  createArtifactStore, MAX_ARTIFACT_BYTES, MAX_ARTIFACT_STORAGE_BYTES, MAX_DELETE_RUN_KEYS, RECONCILE_GRACE_MS,
} from "../src/services/artifacts";

const store = createArtifactStore(env.V3_ARTIFACTS, env.DB);
const scope = { version: CONTRACT_VERSION, projectId: "project-a", runId: "run-1" };
const body = new TextEncoder().encode("hello");
const listRequest = { ...scope, requestId: "request-1" };
const mediaType = "text/plain";

async function accountedBytes(): Promise<number> {
  const result = await env.DB.prepare("SELECT accounted_bytes FROM v3_artifact_quota WHERE singleton = 1")
    .first<number>("accounted_bytes");
  if (result === null) throw new Error("artifact quota row missing");
  return result;
}

async function withFreeBytes(bytes: number, run: () => Promise<void>): Promise<void> {
  const key = "test/quota-fixture";
  const occupied = MAX_ARTIFACT_STORAGE_BYTES - (await accountedBytes()) - bytes;
  await env.DB.prepare(
    "INSERT INTO v3_artifact_usage (object_key, stored_bytes, etag, reserved_bytes, reservation_id) VALUES (?1, ?2, 'fixture', 0, NULL)",
  ).bind(key, occupied).run();
  try {
    await run();
  } finally {
    await env.DB.prepare("DELETE FROM v3_artifact_usage WHERE object_key = ?1").bind(key).run();
  }
}

const bucketMethods = {
  head: env.V3_ARTIFACTS.head.bind(env.V3_ARTIFACTS),
  get: env.V3_ARTIFACTS.get.bind(env.V3_ARTIFACTS),
  put: env.V3_ARTIFACTS.put.bind(env.V3_ARTIFACTS),
  list: env.V3_ARTIFACTS.list.bind(env.V3_ARTIFACTS),
  delete: env.V3_ARTIFACTS.delete.bind(env.V3_ARTIFACTS),
};

let clock = Date.now();
const later = () => clock + RECONCILE_GRACE_MS;
const now = () => clock;

/** A bucket whose put lands (or not) and then loses its reply, while the confirming read fails. */
function unconfirmedStore(lands: boolean) {
  return createArtifactStore({
    ...bucketMethods,
    put: async (key, payload, options) => {
      if (lands) await bucketMethods.put(key, payload, options);
      throw new Error("lost reply");
    },
    head: async () => { throw new Error("read failed"); },
  }, env.DB, { now });
}

type PutCall = Parameters<typeof bucketMethods.put>;

/**
 * A put whose request is held and never reaches R2 now, as if delayed in flight, reserved one grace
 * period ago. Replaying the held call later shows whether a stale put could still land.
 */
function heldPutStore(): { store: ReturnType<typeof createArtifactStore>; replay: () => Promise<R2Object | null> } {
  let held: PutCall | undefined;
  const heldStore = createArtifactStore({
    ...bucketMethods,
    put: async (...call) => { held = call; throw new Error("lost reply"); },
    head: async () => { throw new Error("read failed"); },
  }, env.DB, { now: () => clock - RECONCILE_GRACE_MS });
  return {
    store: heldStore,
    replay: async () => {
      if (held === undefined) throw new Error("no held put");
      return bucketMethods.put(...held);
    },
  };
}

async function reservationId(key: string): Promise<string> {
  const id = await env.DB.prepare("SELECT reservation_id FROM v3_artifact_usage WHERE object_key = ?1").bind(key).first<string>("reservation_id");
  if (id === null) throw new Error("no reservation");
  return id;
}

/** Counts D1 statements executed through it, batched ones included. */
function countingDb(db: D1Database): { db: D1Database; count: () => number } {
  let statements = 0;
  const targets = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        if (property === "first" || property === "run" || property === "all" || property === "raw") {
          return (...args: unknown[]) => { statements += 1; return (target[property] as (...a: unknown[]) => unknown)(...args); };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    targets.set(proxy, statement);
    return proxy;
  };
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === "prepare") return (query: string) => wrap(target.prepare(query));
      if (property === "batch") {
        return (list: D1PreparedStatement[]) => {
          statements += list.length;
          return target.batch(list.map((statement) => targets.get(statement) ?? statement));
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy, count: () => statements };
}

async function text(scopeValue: typeof scope, artifactId: string): Promise<string | null> {
  const stored = await store.get(scopeValue, artifactId);
  return stored === null ? null : new Response(stored.body).text();
}

describe("V3 artifact store with local R2", () => {
  it("stores bytes and lists contract metadata", async () => {
    const artifact = await store.put(scope, "result", mediaType, body);
    expect(artifact).toEqual({ artifactId: "result", mediaType, sizeBytes: 5 });

    const stored = await store.get(scope, "result");
    expect(stored?.artifact).toEqual(artifact);
    expect(stored && await new Response(stored.body).text()).toBe("hello");

    const page = await store.list(listRequest);
    expect(ExecutionGatewaySchemas.collect_artifacts.response.parse(page)).toEqual({ ...scope, artifacts: [artifact] });
  });

  it("accepts the size limit and rejects an additional byte before writing", async () => {
    const sizeScope = { ...scope, runId: "size" };
    await expect(store.put(sizeScope, "limit", mediaType, new Uint8Array(MAX_ARTIFACT_BYTES)))
      .resolves.toMatchObject({ sizeBytes: MAX_ARTIFACT_BYTES });
    await expect(store.put(sizeScope, "oversize", mediaType, new Uint8Array(MAX_ARTIFACT_BYTES + 1)))
      .rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.get(sizeScope, "oversize")).resolves.toBeNull();
  });

  it("rejects invalid media types and IDs that could change the key prefix", async () => {
    await expect(store.put(scope, "bad-type", "text/plain; charset=utf-8", body))
      .rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.get(scope, "bad-type")).resolves.toBeNull();
    await expect(store.get(scope, "../run-2/result")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.list({ ...listRequest, cursor: "run-2/result" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("isolates projects and runs, including IDs with a shared prefix", async () => {
    const privateScope = { ...scope, runId: "private" };
    await store.put(privateScope, "private-result", mediaType, body);
    for (const other of [
      { ...privateScope, projectId: "project-a2" },
      { ...privateScope, runId: "private2" },
    ]) {
      await expect(store.get(other, "private-result")).resolves.toBeNull();
      await expect(store.list({ ...other, requestId: "request-2" })).resolves.toEqual({ ...other, artifacts: [] });
    }
  });

  it("resumes within the same run using a contract-compatible cursor", async () => {
    const pageScope = { ...scope, runId: "pages" };
    const request = { ...pageScope, requestId: "request-3" };
    const ids = Array.from({ length: 101 }, (_, index) => `artifact-${String(index).padStart(3, "0")}`);
    for (const id of ids) await store.put(pageScope, id, mediaType, body);

    const first = await store.list(request);
    expect(first.artifacts.map(({ artifactId }) => artifactId)).toEqual(ids.slice(0, 100));
    expect(first.nextCursor).toBe("artifact-099");
    const nextRequest = ExecutionGatewaySchemas.collect_artifacts.request.parse({ ...request, cursor: first.nextCursor });
    const second = await store.list(nextRequest);
    expect(second.artifacts.map(({ artifactId }) => artifactId)).toEqual(ids.slice(100));
    expect(second.nextCursor).toBeUndefined();
  });

  it("returns a typed conflict for incomplete metadata written outside the service", async () => {
    const badScope = { ...scope, runId: "invalid-metadata" };
    const key = "v3/project-a/invalid-metadata/incomplete";
    await env.V3_ARTIFACTS.put(key, body);

    await expect(store.get(badScope, "incomplete")).rejects.toMatchObject({ code: "conflict" });
    await expect(store.list({ ...listRequest, ...badScope })).rejects.toMatchObject({ code: "conflict" });
  });

  it("returns a typed conflict when a truncated page has no keyset cursor", async () => {
    const unavailableCursor = createArtifactStore({
      ...bucketMethods,
      list: async () => ({ objects: [], delimitedPrefixes: [], truncated: true, cursor: "opaque" }),
    }, env.DB);

    await expect(unavailableCursor.list(listRequest)).rejects.toMatchObject({ code: "conflict" });
  });

  it("reserves the global quota before concurrent writes from different projects", async () => {
    const first = { ...scope, runId: "quota-race" };
    const other = { ...first, projectId: "project-b" };
    const secondStore = createArtifactStore(env.V3_ARTIFACTS, env.DB);
    await withFreeBytes(body.byteLength, async () => {
      const outcomes = await Promise.allSettled([
        store.put(first, "out", mediaType, body),
        secondStore.put(other, "out", mediaType, body),
      ]);
      expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      expect(outcomes.find(({ status }) => status === "rejected")).toMatchObject({
        status: "rejected", reason: { code: "conflict", details: { reason: "quota_exceeded" } },
      });
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES);
      expect(await Promise.all([
        env.V3_ARTIFACTS.head("v3/project-a/quota-race/out"),
        env.V3_ARTIFACTS.head("v3/project-b/quota-race/out"),
      ]).then((objects) => objects.filter(Boolean))).toHaveLength(1);
    });
  });

  it("accounts for the replacement size difference, including shrink and growth at the ceiling", async () => {
    const quotaScope = { ...scope, runId: "quota-overwrite" };
    await withFreeBytes(7, async () => {
      await store.put(quotaScope, "result", mediaType, body);
      await store.put(quotaScope, "result", mediaType, new Uint8Array(7));
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES);
      await expect(store.put(quotaScope, "result", mediaType, new Uint8Array(8)))
        .rejects.toMatchObject({ details: { reason: "quota_exceeded" } });
      expect((await store.get(quotaScope, "result"))?.artifact.sizeBytes).toBe(7);

      await store.put(quotaScope, "result", mediaType, new Uint8Array(2));
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES - 5);
      await store.put(quotaScope, "other", mediaType, body);
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES);
    });
  });

  it("releases capacity when R2 rejects the write precondition", async () => {
    const failedScope = { ...scope, runId: "quota-rejected" };
    const rejectedStore = createArtifactStore({ ...bucketMethods, put: async () => null }, env.DB);
    await withFreeBytes(body.byteLength, async () => {
      await expect(rejectedStore.put(failedScope, "result", mediaType, body))
        .rejects.toMatchObject({ details: { reason: "precondition_failed" } });
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES - body.byteLength);
      await expect(store.put(failedScope, "result", mediaType, body)).resolves.toMatchObject({ sizeBytes: body.byteLength });
    });
  });

  it("keeps the reservation after an unconfirmed RPC failure", async () => {
    const failedScope = { ...scope, runId: "quota-unknown" };
    const interruptedStore = createArtifactStore({
      ...bucketMethods,
      put: async () => { throw new Error("interrupted RPC"); },
    }, env.DB);
    await withFreeBytes(body.byteLength, async () => {
      await expect(interruptedStore.put(failedScope, "result", mediaType, body))
        .rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES);
      await expect(store.put(failedScope, "result", mediaType, body))
        .rejects.toMatchObject({ details: { reason: "write_pending" } });
      await expect(store.put({ ...failedScope, projectId: "project-b" }, "result", mediaType, body))
        .rejects.toMatchObject({ details: { reason: "quota_exceeded" } });
    });
  });

  it("settles the reservation when a read confirms the write despite a lost reply", async () => {
    const lostReplyScope = { ...scope, runId: "quota-lost-reply" };
    const lostReplyStore = createArtifactStore({
      ...bucketMethods,
      put: async (key, payload, options) => {
        await bucketMethods.put(key, payload, options);
        throw new Error("lost reply");
      },
    }, env.DB);
    const before = await accountedBytes();
    await expect(lostReplyStore.put(lostReplyScope, "result", mediaType, body))
      .resolves.toMatchObject({ sizeBytes: body.byteLength });
    await expect(store.put(lostReplyScope, "result", mediaType, new Uint8Array(3)))
      .resolves.toMatchObject({ sizeBytes: 3 });
    expect(await accountedBytes()).toBe(before + 3);
  });

  it("refuses to replace an object written outside the service", async () => {
    const outsideScope = { ...scope, runId: "outside-object" };
    await env.V3_ARTIFACTS.put("v3/project-a/outside-object/result", "outside", { httpMetadata: { contentType: mediaType } });
    const before = await accountedBytes();

    await expect(store.put(outsideScope, "result", mediaType, body))
      .rejects.toMatchObject({ details: { reason: "precondition_failed" } });
    expect(await text(outsideScope, "result")).toBe("outside");
    expect(await accountedBytes()).toBe(before);
  });
});

describe("V3 artifact reconciliation and deletion", () => {
  it("settles an unconfirmed write that landed, once the grace period has passed", async () => {
    const landedScope = { ...scope, runId: "reconcile-landed" };
    const before = await accountedBytes();
    await expect(unconfirmedStore(true).put(landedScope, "result", mediaType, body))
      .rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });

    const early = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now });
    await expect(early.reconcile(landedScope, "result")).resolves.toEqual({ outcome: "pending" });
    await expect(store.put(landedScope, "result", mediaType, body)).rejects.toMatchObject({ details: { reason: "write_pending" } });

    const late = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now: later });
    await expect(late.reconcile(landedScope, "result")).resolves.toEqual({ outcome: "settled", storedBytes: 5 });
    expect(await accountedBytes()).toBe(before + 5);
    await expect(late.reconcile(landedScope, "result")).resolves.toEqual({ outcome: "none" });
    await expect(store.put(landedScope, "result", mediaType, new Uint8Array(3))).resolves.toMatchObject({ sizeBytes: 3 });
    expect(await accountedBytes()).toBe(before + 3);
  });

  it("releases an unconfirmed write that never landed", async () => {
    const lostScope = { ...scope, runId: "reconcile-lost" };
    const before = await accountedBytes();
    const held = heldPutStore();
    await expect(held.store.put(lostScope, "result", mediaType, body))
      .rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });
    expect(await accountedBytes()).toBe(before + 5);

    const late = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now });
    await expect(late.reconcile(lostScope, "result")).resolves.toEqual({ outcome: "removed" });
    expect(await accountedBytes()).toBe(before);
    await expect(store.get(lostScope, "result")).resolves.toBeNull();
    await expect(store.list({ ...lostScope, requestId: "request-5" })).resolves.toEqual({ ...lostScope, artifacts: [] });

    // The stale put, landing now, finds the fence and cannot write unaccounted bytes.
    await expect(held.replay()).resolves.toBeNull();
    await expect(store.put(lostScope, "result", mediaType, body)).resolves.toMatchObject({ sizeBytes: 5 });
    expect(await accountedBytes()).toBe(before + 5);
  });

  it("settles a stale put that lands between the read and the fence", async () => {
    const raceScope = { ...scope, runId: "reconcile-fence-race" };
    const key = "v3/project-a/reconcile-fence-race/result";
    const before = await accountedBytes();
    await expect(unconfirmedStore(false).put(raceScope, "result", mediaType, body))
      .rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });
    const staleWriteId = await reservationId(key);
    let landed = false;
    const racing = createArtifactStore({
      ...bucketMethods,
      put: async (target, payload, options) => {
        if (!landed) {
          landed = true;
          await bucketMethods.put(target, body, {
            httpMetadata: { contentType: mediaType }, customMetadata: { v3WriteId: staleWriteId }, onlyIf: { etagDoesNotMatch: "*" },
          });
        }
        return bucketMethods.put(target, payload, options);
      },
    }, env.DB, { now: later });

    await expect(racing.reconcile(raceScope, "result")).resolves.toEqual({ outcome: "settled", storedBytes: 5 });
    expect(await text(raceScope, "result")).toBe("hello");
    expect(await accountedBytes()).toBe(before + 5);
  });

  it("keeps charging the reserved growth of an unconfirmed overwrite that did not land", async () => {
    const overwriteScope = { ...scope, runId: "reconcile-overwrite" };
    await store.put(overwriteScope, "result", mediaType, body);
    const before = await accountedBytes();
    const held = heldPutStore();
    await expect(held.store.put(overwriteScope, "result", mediaType, new Uint8Array(9)))
      .rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });
    expect(await accountedBytes()).toBe(before + 4);

    const late = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now });
    await expect(late.reconcile(overwriteScope, "result")).resolves.toEqual({ outcome: "settled", storedBytes: 9 });
    expect(await accountedBytes()).toBe(before + 4);
    expect(await text(overwriteScope, "result")).toBe("hello");

    // R2 cannot stop the stale overwrite, but its bytes are already charged.
    await expect(held.replay()).resolves.toMatchObject({ size: 9 });
    expect(await accountedBytes()).toBe(before + 4);
    await expect(store.delete(overwriteScope, "result")).resolves.toEqual({ artifactId: "result", releasedBytes: 9 });
    expect(await accountedBytes()).toBe(before - 5);
  });

  it("deletes an artifact and releases exactly its accounted bytes", async () => {
    const deleteScope = { ...scope, runId: "delete-one" };
    const before = await accountedBytes();
    await store.put(deleteScope, "result", mediaType, new Uint8Array(6));
    await store.put(deleteScope, "kept", mediaType, body);

    await expect(store.delete(deleteScope, "result")).resolves.toEqual({ artifactId: "result", releasedBytes: 6 });
    await expect(store.get(deleteScope, "result")).resolves.toBeNull();
    expect(await accountedBytes()).toBe(before + 5);
    await expect(store.delete(deleteScope, "result")).resolves.toEqual({ artifactId: "result", releasedBytes: 0 });
    expect(await accountedBytes()).toBe(before + 5);
    await expect(store.put(deleteScope, "result", mediaType, body)).resolves.toMatchObject({ sizeBytes: 5 });
  });

  it("releases the bytes once when the same artifact is deleted concurrently", async () => {
    const raceScope = { ...scope, runId: "delete-race" };
    await store.put(raceScope, "result", mediaType, new Uint8Array(8));
    const before = await accountedBytes();
    const secondStore = createArtifactStore(env.V3_ARTIFACTS, env.DB);

    const outcomes = await Promise.allSettled([store.delete(raceScope, "result"), secondStore.delete(raceScope, "result")]);
    const released = outcomes.reduce((sum, outcome) => sum + (outcome.status === "fulfilled" ? outcome.value.releasedBytes : 0), 0);
    expect(released).toBe(8);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ details: { reason: "write_pending" } });
    }
    expect(await accountedBytes()).toBe(before - 8);
  });

  it("refuses to delete while a write is pending, and to write while a delete is unconfirmed", async () => {
    const pendingScope = { ...scope, runId: "delete-pending" };
    await expect(unconfirmedStore(false).put(pendingScope, "result", mediaType, body))
      .rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });
    await expect(store.delete(pendingScope, "result")).rejects.toMatchObject({ details: { reason: "write_pending" } });

    const late = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now: later });
    await late.reconcile(pendingScope, "result");
    await store.put(pendingScope, "result", mediaType, body);
    const before = await accountedBytes();
    const failingDelete = createArtifactStore({
      ...bucketMethods,
      delete: async () => { throw new Error("interrupted RPC"); },
    }, env.DB, { now });
    await expect(failingDelete.delete(pendingScope, "result")).rejects.toMatchObject({ details: { reason: "delete_unconfirmed" } });
    await expect(store.put(pendingScope, "result", mediaType, body)).rejects.toMatchObject({ details: { reason: "write_pending" } });
  });

  it("completes an unconfirmed delete instead of unlocking the key while the object still exists", async () => {
    const deleteScope = { ...scope, runId: "reconcile-delete" };
    await store.put(deleteScope, "result", mediaType, body);
    const before = await accountedBytes();
    const failingDelete = createArtifactStore({
      ...bucketMethods,
      delete: async () => { throw new Error("interrupted RPC"); },
    }, env.DB, { now });
    await expect(failingDelete.delete(deleteScope, "result")).rejects.toMatchObject({ details: { reason: "delete_unconfirmed" } });
    expect(await text(deleteScope, "result")).toBe("hello");

    const early = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now });
    await expect(early.reconcile(deleteScope, "result")).resolves.toEqual({ outcome: "pending" });
    await expect(store.put(deleteScope, "result", mediaType, body)).rejects.toMatchObject({ details: { reason: "write_pending" } });

    const late = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now: later });
    await expect(late.reconcile(deleteScope, "result")).resolves.toEqual({ outcome: "removed" });
    await expect(store.get(deleteScope, "result")).resolves.toBeNull();
    expect(await accountedBytes()).toBe(before - 5);
  });

  it("recovers a key locked by an unconfirmed delete of an outside object while the quota is full", async () => {
    const outsideScope = { ...scope, runId: "reconcile-outside-delete" };
    await env.V3_ARTIFACTS.put("v3/project-a/reconcile-outside-delete/result", "outside", { httpMetadata: { contentType: mediaType } });
    const failingDelete = createArtifactStore({
      ...bucketMethods,
      delete: async () => { throw new Error("interrupted RPC"); },
    }, env.DB, { now });
    await withFreeBytes(0, async () => {
      await expect(failingDelete.delete(outsideScope, "result")).rejects.toMatchObject({ details: { reason: "delete_unconfirmed" } });
      const late = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now: later });
      await expect(late.reconcile(outsideScope, "result")).resolves.toEqual({ outcome: "removed" });
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES);
    });
    await expect(store.get(outsideScope, "result")).resolves.toBeNull();
  });

  it("does not adopt an outside object found by reconcile, and keeps the key deletable", async () => {
    const outsideScope = { ...scope, runId: "reconcile-unmatched" };
    await store.put(outsideScope, "result", mediaType, body);
    const before = await accountedBytes();
    await expect(unconfirmedStore(false).put(outsideScope, "result", mediaType, new Uint8Array(9)))
      .rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });
    await env.V3_ARTIFACTS.put("v3/project-a/reconcile-unmatched/result", "outside object", { httpMetadata: { contentType: mediaType } });

    const late = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now: later });
    await expect(late.reconcile(outsideScope, "result")).resolves.toEqual({ outcome: "unmatched" });
    expect(await accountedBytes()).toBe(before);
    await expect(store.delete(outsideScope, "result")).resolves.toEqual({ artifactId: "result", releasedBytes: 5 });
    expect(await accountedBytes()).toBe(before - 5);
    await expect(store.get(outsideScope, "result")).resolves.toBeNull();
  });

  it("starts the grace period for a reservation made before reserved_at existed", async () => {
    const legacyScope = { ...scope, runId: "reconcile-legacy" };
    const key = "v3/project-a/reconcile-legacy/result";
    const before = await accountedBytes();
    await env.DB.prepare(
      "INSERT INTO v3_artifact_usage (object_key, stored_bytes, etag, reserved_bytes, reservation_id) VALUES (?1, 0, NULL, 5, 'legacy')",
    ).bind(key).run();

    const early = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now });
    await expect(early.reconcile(legacyScope, "result")).resolves.toEqual({ outcome: "pending" });
    await expect(early.reconcile(legacyScope, "result")).resolves.toEqual({ outcome: "pending" });
    const late = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now: later });
    await expect(late.reconcile(legacyScope, "result")).resolves.toEqual({ outcome: "removed" });
    expect(await accountedBytes()).toBe(before);
  });

  it("deletes a whole run without touching runs or projects that share its prefix", async () => {
    const runScope = { ...scope, runId: "delete-run" };
    const neighbours = [{ ...runScope, runId: "delete-run2" }, { ...runScope, projectId: "project-a2" }];
    await store.put(runScope, "one", mediaType, body);
    await store.put(runScope, "two", mediaType, new Uint8Array(3));
    await env.V3_ARTIFACTS.put("v3/project-a/delete-run/outside", "outside", { httpMetadata: { contentType: mediaType } });
    for (const neighbour of neighbours) await store.put(neighbour, "one", mediaType, body);
    const before = await accountedBytes();

    await expect(store.deleteRun(runScope)).resolves.toEqual({ deletedCount: 3, releasedBytes: 8, skipped: [] });
    expect(await accountedBytes()).toBe(before - 8);
    await expect(store.list({ ...runScope, requestId: "request-4" })).resolves.toEqual({ ...runScope, artifacts: [] });
    for (const neighbour of neighbours) expect(await text(neighbour, "one")).toBe("hello");
  });

  it("reports pending artifacts that a run deletion skipped", async () => {
    const runScope = { ...scope, runId: "delete-run-pending" };
    await store.put(runScope, "done", mediaType, body);
    await expect(unconfirmedStore(false).put(runScope, "stuck", mediaType, body))
      .rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });

    await expect(store.deleteRun(runScope)).resolves.toEqual({
      deletedCount: 1, releasedBytes: 5, skipped: [{ artifactId: "stuck", reason: "write_pending" }],
    });
  });

  it("validates IDs and scope before reconciling or deleting", async () => {
    await expect(store.delete(scope, "../run-2/result")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.reconcile(scope, "../run-2/result")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.deleteRun({ ...scope, runId: "../x" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.reconcile(scope, "never-written")).resolves.toEqual({ outcome: "none" });
  });

  it("deletes a large run in bounded calls within D1 Free's query limit per invocation", async () => {
    const bigScope = { ...scope, runId: "delete-run-big" };
    const total = MAX_DELETE_RUN_KEYS + 5;
    for (let index = 0; index < total; index += 1) await store.put(bigScope, `a-${String(index).padStart(3, "0")}`, mediaType, body);
    const before = await accountedBytes();

    const counted = countingDb(env.DB);
    const bounded = createArtifactStore(env.V3_ARTIFACTS, counted.db);
    const first = await bounded.deleteRun(bigScope);
    expect(counted.count()).toBeLessThanOrEqual(50);
    expect(first).toMatchObject({ deletedCount: MAX_DELETE_RUN_KEYS, releasedBytes: 5 * MAX_DELETE_RUN_KEYS, skipped: [] });
    expect(first.nextCursor).toBe(`a-${String(MAX_DELETE_RUN_KEYS - 1).padStart(3, "0")}`);

    await expect(bounded.deleteRun(bigScope, first.nextCursor)).resolves.toEqual({ deletedCount: 5, releasedBytes: 25, skipped: [] });
    expect(await accountedBytes()).toBe(before - 5 * total);
    await expect(store.list({ ...bigScope, requestId: "request-6" })).resolves.toEqual({ ...bigScope, artifacts: [] });
  });
});
