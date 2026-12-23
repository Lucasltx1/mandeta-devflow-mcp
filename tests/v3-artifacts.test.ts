import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CONTRACT_VERSION, ExecutionGatewaySchemas } from "../src/contracts/v3";
import {
  createArtifactStore, MAX_ARTIFACT_BYTES, MAX_ARTIFACT_STORAGE_BYTES, RECONCILE_GRACE_MS,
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
    `INSERT INTO v3_artifact_usage
      (object_key, stored_bytes, etag, reserved_bytes, reservation_id, run_key, artifact_id, media_type, write_seq, reserved_at)
    VALUES (?1, ?2, 'fixture', 0, NULL, 'test/', 'quota-fixture', 'text/plain', 1, 0)`,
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
};
type Bucket = Parameters<typeof createArtifactStore>[0];
type Scope = typeof scope;

const storeWith = (overrides: Partial<Bucket>, now: () => number = Date.now) =>
  createArtifactStore({ ...bucketMethods, ...overrides } as Bucket, env.DB, { now });
const later = () => Date.now() + RECONCILE_GRACE_MS;
const lateStore = createArtifactStore(env.V3_ARTIFACTS, env.DB, { now: later });
const failing = async (): Promise<never> => { throw new Error("interrupted RPC"); };
/** A bucket that stores artifacts but fails to empty them. */
const failingCleanup = {
  put: (async (...call: Parameters<typeof bucketMethods.put>) =>
    (call[2] === undefined ? failing() : bucketMethods.put(...call))) as Bucket["put"],
};
const reason = (value: string) => ({ code: "conflict", details: { reason: value } });

/** Starts a put that R2 never answers. `land` sends that same request afterwards, as a late RPC would. */
async function strandedPut(target: Scope, artifactId: string, bytes: Uint8Array<ArrayBuffer>): Promise<() => Promise<R2Object | null>> {
  let send: (() => Promise<R2Object | null>) | undefined;
  const put = async (...call: Parameters<typeof bucketMethods.put>) => {
    send = () => bucketMethods.put(...call);
    throw new Error("lost request");
  };
  await expect(storeWith({ put: put as Bucket["put"] }).put(target, artifactId, mediaType, bytes))
    .rejects.toMatchObject(reason("write_unconfirmed"));
  if (send === undefined) throw new Error("the put never reached the bucket");
  return send;
}

/** Bytes R2 really holds for a run, whatever D1 says. */
async function bytesInR2(target: Scope): Promise<number> {
  const page = await env.V3_ARTIFACTS.list({ prefix: `v3/${target.projectId}/${target.runId}/` });
  if (page.truncated) throw new Error("run too large for this helper");
  return page.objects.reduce((sum, object) => sum + object.size, 0);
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

async function text(target: Scope, artifactId: string): Promise<string | null> {
  const stored = await store.get(target, artifactId);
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

  it("filters by artifactId without nextCursor, returns empty when inactive, and rejects cursor", async () => {
    const filterScope = { ...scope, runId: "filter-id" };
    const req = { ...filterScope, requestId: "request-filter" };
    const a1 = await store.put(filterScope, "alpha", mediaType, body);
    await store.put(filterScope, "beta", mediaType, body);

    const found = await store.list({ ...req, artifactId: "alpha" });
    expect(found).toEqual({ ...filterScope, artifacts: [a1] });
    expect(found.nextCursor).toBeUndefined();

    expect(await store.list({ ...req, artifactId: "missing" })).toEqual({ ...filterScope, artifacts: [] });

    await strandedPut(filterScope, "unconfirmed", body);
    expect(await store.list({ ...req, artifactId: "unconfirmed" })).toEqual({ ...filterScope, artifacts: [] });

    await store.delete(filterScope, "alpha");
    expect(await store.list({ ...req, artifactId: "alpha" })).toEqual({ ...filterScope, artifacts: [] });

    await expect(store.list({ ...req, artifactId: "beta", cursor: "alpha" })).rejects.toMatchObject({ code: "invalid_input" });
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

  it("ignores objects written outside the service", async () => {
    const outside = { ...scope, runId: "outside" };
    await env.V3_ARTIFACTS.put("v3/project-a/outside/result", "outside");
    await env.V3_ARTIFACTS.put("v3/project-a/outside/result/other", "outside");

    await expect(store.get(outside, "result")).resolves.toBeNull();
    await expect(store.list({ ...listRequest, ...outside })).resolves.toEqual({ ...outside, artifacts: [] });
    await store.put(outside, "result", mediaType, body);
    expect(await text(outside, "result")).toBe("hello");
  });

  it("returns a typed conflict when the live object is missing from the bucket", async () => {
    const missing = storeWith({ get: (async () => null) as unknown as Bucket["get"] });
    await store.put({ ...scope, runId: "missing" }, "result", mediaType, body);
    await expect(missing.get({ ...scope, runId: "missing" }, "result")).rejects.toMatchObject({ code: "conflict" });
  });

  it("reads the new version when a replacement removes the old one mid-read", async () => {
    const target = { ...scope, runId: "read-race" };
    await store.put(target, "result", mediaType, new Uint8Array(9));
    let replaced = false;
    const racing = storeWith({
      get: (async (key: string) => {
        if (!replaced) {
          replaced = true;
          await store.put(target, "result", mediaType, body);
        }
        return bucketMethods.get(key);
      }) as unknown as Bucket["get"],
    });
    const stored = await racing.get(target, "result");
    expect(stored?.artifact.sizeBytes).toBe(5);
    expect(stored && await new Response(stored.body).text()).toBe("hello");
  });

  // Codex round 4: an empty artifact has the same etag as its tombstone.
  it("does not serve the tombstone of an empty artifact deleted mid-read", async () => {
    const target = { ...scope, runId: "read-race-empty" };
    await store.put(target, "result", mediaType, new Uint8Array(0));
    await expect(store.get(target, "result")).resolves.toMatchObject({ artifact: { sizeBytes: 0 } });
    const racing = storeWith({
      get: (async (key: string) => {
        await store.delete(target, "result");
        return bucketMethods.get(key);
      }) as unknown as Bucket["get"],
    });
    await expect(racing.get(target, "result")).resolves.toBeNull();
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
      expect(outcomes.find(({ status }) => status === "rejected")).toMatchObject({ status: "rejected", reason: reason("quota_exceeded") });
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES);
      expect(await bytesInR2(first) + await bytesInR2(other)).toBe(body.byteLength);
    });
  });

  it("charges both versions during a replacement, then only the new one", async () => {
    const target = { ...scope, runId: "quota-overwrite" };
    await withFreeBytes(12, async () => {
      await store.put(target, "result", mediaType, body);
      await store.put(target, "result", mediaType, new Uint8Array(7));
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES - 5);
      // Six bytes would fit after the replacement, but not while both versions are in R2.
      await expect(store.put(target, "result", mediaType, new Uint8Array(6))).rejects.toMatchObject(reason("quota_exceeded"));
      expect((await store.get(target, "result"))?.artifact.sizeBytes).toBe(7);
      await store.put(target, "result", mediaType, new Uint8Array(2));
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES - 10);
      expect(await bytesInR2(target)).toBe(2);
    });
  });

  it("refuses to overwrite an outside object on its own key, and releases the reservation", async () => {
    const target = { ...scope, runId: "quota-rejected" };
    let key = "";
    const occupied = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        key = call[0];
        await bucketMethods.put(key, "outside");
        return bucketMethods.put(...call);
      }) as Bucket["put"],
    });
    const before = await accountedBytes();
    await expect(occupied.put(target, "result", mediaType, body)).rejects.toMatchObject(reason("precondition_failed"));
    expect(await accountedBytes()).toBe(before);
    expect(await (await env.V3_ARTIFACTS.get(key))?.text()).toBe("outside");
    await expect(store.get(target, "result")).resolves.toBeNull();
  });

  it.each(["lost reply", "duplicate send"])("confirms with a read a write that landed despite a %s", async (failure) => {
    const target = { ...scope, runId: failure.replace(" ", "-") };
    const unclear = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        await bucketMethods.put(...call);
        if (failure === "duplicate send") return bucketMethods.put(...call);
        throw new Error(failure);
      }) as Bucket["put"],
    });
    const before = await accountedBytes();
    await expect(unclear.put(target, "result", mediaType, body)).resolves.toMatchObject({ sizeBytes: 5 });
    expect(await text(target, "result")).toBe("hello");
    expect(await accountedBytes()).toBe(before + 5);
  });

  it("keeps an unconfirmed write charged without blocking the artifact", async () => {
    const target = { ...scope, runId: "quota-unknown" };
    await withFreeBytes(5, async () => {
      await strandedPut(target, "result", body);
      expect(await accountedBytes()).toBe(MAX_ARTIFACT_STORAGE_BYTES);
      await expect(store.put({ ...target, projectId: "project-b" }, "result", mediaType, body)).rejects.toMatchObject(reason("quota_exceeded"));
    });
    await expect(store.put(target, "result", mediaType, body)).resolves.toMatchObject({ sizeBytes: 5 });
  });
});

describe("V3 artifact reconciliation", () => {
  it("settles an unconfirmed write that landed, once the grace period has passed", async () => {
    const target = { ...scope, runId: "reconcile-landed" };
    const before = await accountedBytes();
    await store.put(target, "result", mediaType, new Uint8Array(3));
    const land = await strandedPut(target, "result", body);
    await land();

    await expect(store.reconcile(target, "result")).resolves.toEqual({ settled: 0, released: 0, pending: 1 });
    expect(await accountedBytes()).toBe(before + 8);
    await expect(lateStore.reconcile(target, "result")).resolves.toEqual({ settled: 1, released: 1, pending: 0 });
    expect(await text(target, "result")).toBe("hello");
    expect(await accountedBytes()).toBe(before + 5);
    await expect(lateStore.reconcile(target, "result")).resolves.toEqual({ settled: 0, released: 0, pending: 0 });
  });

  it("releases a write that never landed, keeps the live version and stops the late put", async () => {
    const target = { ...scope, runId: "reconcile-lost" };
    await store.put(target, "result", mediaType, body);
    const before = await accountedBytes();
    const land = await strandedPut(target, "result", new Uint8Array(9));

    await expect(lateStore.reconcile(target, "result")).resolves.toEqual({ settled: 0, released: 1, pending: 0 });
    await expect(land()).resolves.toBeNull();
    expect(await accountedBytes()).toBe(before);
    expect(await bytesInR2(target)).toBe(5);
    expect(await text(target, "result")).toBe("hello");
  });

  it("releases a write whose key holds an object it did not write, instead of making it live", async () => {
    const target = { ...scope, runId: "reconcile-foreign" };
    const before = await accountedBytes();
    await strandedPut(target, "result", body);
    const key = await env.DB.prepare("SELECT object_key FROM v3_artifact_usage WHERE run_key = ?1")
      .bind(`v3/${target.projectId}/${target.runId}/`).first<string>("object_key");
    if (key === null) throw new Error("reservation row missing");
    await env.V3_ARTIFACTS.put(key, "outside");

    await expect(lateStore.reconcile(target, "result")).resolves.toEqual({ settled: 0, released: 1, pending: 0 });
    await expect(store.list({ ...listRequest, runId: target.runId })).resolves.toMatchObject({ artifacts: [] });
    expect(await accountedBytes()).toBe(before);
    expect(await bytesInR2(target)).toBe(0);
  });

  it("does not release a write that lands between the read and the fence", async () => {
    const target = { ...scope, runId: "reconcile-fence-race" };
    const before = await accountedBytes();
    const land = await strandedPut(target, "result", body);
    const racing = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        await land();
        return bucketMethods.put(...call);
      }) as Bucket["put"],
    }, later);

    await expect(racing.reconcile(target, "result")).resolves.toEqual({ settled: 0, released: 0, pending: 1 });
    await expect(lateStore.reconcile(target, "result")).resolves.toMatchObject({ settled: 1 });
    expect(await text(target, "result")).toBe("hello");
    expect(await accountedBytes()).toBe(before + 5);
  });

  it("does not let an old write replace a newer one, or come back after a delete", async () => {
    const target = { ...scope, runId: "reconcile-order" };
    const before = await accountedBytes();
    const landOld = await strandedPut(target, "result", new Uint8Array(9));
    await landOld();
    await store.put(target, "result", mediaType, body);
    await lateStore.reconcile(target, "result");
    expect(await text(target, "result")).toBe("hello");

    const landDeleted = await strandedPut(target, "result", new Uint8Array(9));
    await landDeleted();
    await store.delete(target, "result");
    await lateStore.reconcile(target, "result");
    await expect(store.get(target, "result")).resolves.toBeNull();
    expect(await accountedBytes()).toBe(before);
    expect(await bytesInR2(target)).toBe(0);
  });

  // Codex round 3, finding 4.
  it("reports success for a write that reconcile committed first", async () => {
    const target = { ...scope, runId: "reconcile-first" };
    const before = await accountedBytes();
    const slow = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        const object = await bucketMethods.put(...call);
        await expect(lateStore.reconcile(target, "result")).resolves.toMatchObject({ settled: 1 });
        return object;
      }) as Bucket["put"],
    });
    await expect(slow.put(target, "result", mediaType, body)).resolves.toMatchObject({ sizeBytes: 5 });
    expect(await text(target, "result")).toBe("hello");
    expect(await accountedBytes()).toBe(before + 5);
  });

  it("settles the newest of several unconfirmed writes that landed", async () => {
    const target = { ...scope, runId: "reconcile-newest" };
    const before = await accountedBytes();
    const landOld = await strandedPut(target, "result", new Uint8Array(9));
    const landNew = await strandedPut(target, "result", body);
    await landNew();
    await landOld();

    await expect(lateStore.reconcile(target, "result")).resolves.toEqual({ settled: 1, released: 1, pending: 0 });
    expect(await text(target, "result")).toBe("hello");
    expect(await accountedBytes()).toBe(before + 5);
    expect(await bytesInR2(target)).toBe(5);
  });

  it("changes nothing when R2 cannot be read", async () => {
    const target = { ...scope, runId: "reconcile-unreadable" };
    await strandedPut(target, "result", body);
    const before = await accountedBytes();
    await expect(storeWith({ head: failing }, later).reconcile(target, "result")).rejects.toThrow("interrupted RPC");
    expect(await accountedBytes()).toBe(before);
  });
});

describe("V3 artifact deletion", () => {
  it("releases exactly the accounted bytes, once", async () => {
    const target = { ...scope, runId: "delete-one" };
    const before = await accountedBytes();
    await store.put(target, "result", mediaType, new Uint8Array(6));
    await store.put(target, "kept", mediaType, body);

    await expect(store.delete(target, "result")).resolves.toEqual({ artifactId: "result", releasedBytes: 6, more: false });
    await expect(store.get(target, "result")).resolves.toBeNull();
    await expect(store.delete(target, "result")).resolves.toEqual({ artifactId: "result", releasedBytes: 0, more: false });
    expect(await accountedBytes()).toBe(before + 5);
    expect(await bytesInR2(target)).toBe(5);
    expect(await text(target, "kept")).toBe("hello");
  });

  it("releases the bytes once under concurrent deletes", async () => {
    const target = { ...scope, runId: "delete-race" };
    const before = await accountedBytes();
    await store.put(target, "result", mediaType, new Uint8Array(8));
    const results = await Promise.all(Array.from({ length: 4 }, () => store.delete(target, "result")));
    expect(results.reduce((sum, { releasedBytes }) => sum + releasedBytes, 0)).toBe(8);
    expect(await accountedBytes()).toBe(before);
  });

  // Codex round 2, finding 1.
  it.each(["delete", "deleteRun"] as const)("keeps a late create out after reconcile and %s", async (operation) => {
    const target = { ...scope, runId: `late-create-${operation}` };
    const before = await accountedBytes();
    const land = await strandedPut(target, "result", body);
    await lateStore.reconcile(target, "result");
    await (operation === "delete" ? store.delete(target, "result") : store.deleteRun(target));

    await expect(land()).resolves.toBeNull();
    expect(await bytesInR2(target)).toBe(0);
    expect(await accountedBytes()).toBe(before);
  });

  // Codex round 3, finding 1.
  it.each(["delete", "deleteRun", "replacement", "reconcile"] as const)("keeps a repeated put out after cleanup by %s", async (cleanup) => {
    const target = { ...scope, runId: `repeated-put-${cleanup}` };
    const before = await accountedBytes();
    let repeat = async (): Promise<R2Object | null> => { throw new Error("no put was sent"); };
    const repeating = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        repeat = () => bucketMethods.put(...call);
        return bucketMethods.put(...call);
      }) as Bucket["put"],
    });
    await repeating.put(target, "result", mediaType, body);
    if (cleanup === "delete") await store.delete(target, "result");
    if (cleanup === "deleteRun") await store.deleteRun(target);
    if (cleanup === "replacement") await store.put(target, "result", mediaType, new Uint8Array(3));
    if (cleanup === "reconcile") {
      await storeWith(failingCleanup).put(target, "result", mediaType, new Uint8Array(3));
      await store.reconcile(target, "result");
    }
    const kept = cleanup === "delete" || cleanup === "deleteRun" ? 0 : 3;

    await expect(repeat()).resolves.toBeNull();
    expect(await bytesInR2(target)).toBe(kept);
    expect(await accountedBytes()).toBe(before + kept);
  });

  // Codex round 2, finding 2.
  it("keeps a late overwrite out after the same bytes are written again", async () => {
    const target = { ...scope, runId: "late-overwrite" };
    const before = await accountedBytes();
    await store.put(target, "result", mediaType, body);
    const land = await strandedPut(target, "result", new Uint8Array(9));
    await store.put(target, "result", mediaType, body);

    await expect(land()).resolves.toBeNull();
    expect(await bytesInR2(target)).toBe(5);
    expect(await accountedBytes()).toBe(before + 5);
    expect(await text(target, "result")).toBe("hello");
  });

  // Codex round 2, finding 3.
  it.each(["delete", "reconcile"] as const)("does not touch a replacement when a %s removes the old version late", async (operation) => {
    const target = { ...scope, runId: `late-delete-${operation}` };
    const before = await accountedBytes();
    await store.put(target, "result", mediaType, new Uint8Array(9));
    await expect(storeWith(failingCleanup).delete(target, "result")).rejects.toMatchObject(reason("release_unconfirmed"));
    await expect(store.get(target, "result")).resolves.toBeNull();
    expect(await accountedBytes()).toBe(before + 9);
    const slow = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        await store.reconcile(target, "result");
        await store.put(target, "result", mediaType, body);
        return bucketMethods.put(...call);
      }) as Bucket["put"],
    });

    await slow[operation](target, "result");
    expect(await text(target, "result")).toBe("hello");
    expect(await accountedBytes()).toBe(before + 5);
  });

  it("makes a write in progress fail when its artifact is deleted, wherever the put is", async () => {
    const target = { ...scope, runId: "delete-in-flight" };
    const before = await accountedBytes();
    const deleteThenLand = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        await store.delete(target, "result");
        return bucketMethods.put(...call);
      }) as Bucket["put"],
    });
    await expect(deleteThenLand.put(target, "result", mediaType, body)).rejects.toMatchObject(reason("precondition_failed"));
    const landThenDelete = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        const object = await bucketMethods.put(...call);
        await store.delete(target, "result");
        return object;
      }) as Bucket["put"],
    });
    await expect(landThenDelete.put(target, "result", mediaType, body)).rejects.toMatchObject(reason("superseded"));

    await expect(store.get(target, "result")).resolves.toBeNull();
    expect(await bytesInR2(target)).toBe(0);
    expect(await accountedBytes()).toBe(before);
  });

  it("does not report a write as stored when a delete hid it but could not free it yet", async () => {
    const target = { ...scope, runId: "delete-unfreed" };
    const before = await accountedBytes();
    const hidden = storeWith({
      put: (async (...call: Parameters<typeof bucketMethods.put>) => {
        const object = await bucketMethods.put(...call);
        await expect(storeWith({ put: failing }).delete(target, "result")).rejects.toMatchObject(reason("release_unconfirmed"));
        return object;
      }) as Bucket["put"],
    });
    await expect(hidden.put(target, "result", mediaType, body)).rejects.toMatchObject(reason("superseded"));
    await expect(store.get(target, "result")).resolves.toBeNull();
    expect(await accountedBytes()).toBe(before + 5);

    await expect(store.delete(target, "result")).resolves.toMatchObject({ releasedBytes: 5 });
    expect(await accountedBytes()).toBe(before);
    expect(await bytesInR2(target)).toBe(0);
  });

  // Codex round 5.
  it.each(["delete", "deleteRun"] as const)("reports that %s took effect when D1 fails right after it", async (operation) => {
    const target = { ...scope, runId: `d1-failure-${operation}` };
    const before = await accountedBytes();
    await store.put(target, "result", mediaType, new Uint8Array(9));
    let statements = 0;
    const db = new Proxy(env.DB, {
      get(source, property) {
        if (property !== "prepare") return Reflect.get(source, property) as unknown;
        return (query: string) => {
          statements += 1;
          return source.prepare(statements === 2 ? "SELECT * FROM missing_table WHERE ?1 = ?2 OR ?3" : query);
        };
      },
    });
    const flaky = createArtifactStore(env.V3_ARTIFACTS, db);

    const removal = operation === "delete" ? flaky.delete(target, "result") : flaky.deleteRun(target);
    await expect(removal).rejects.toMatchObject(reason("release_unconfirmed"));
    await expect(store.get(target, "result")).resolves.toBeNull();
    await store.put({ ...target }, "other", mediaType, body);
    await expect(store.release(target)).resolves.toEqual({ releasedBytes: 9, more: false });
    expect(await text(target, "other")).toBe("hello");
    expect(await accountedBytes()).toBe(before + 5);
  });

  it("keeps a replaced version charged until its removal succeeds", async () => {
    const target = { ...scope, runId: "replace-cleanup" };
    const before = await accountedBytes();
    await store.put(target, "result", mediaType, new Uint8Array(9));
    await expect(storeWith(failingCleanup).put(target, "result", mediaType, body)).resolves.toMatchObject({ sizeBytes: 5 });
    expect(await accountedBytes()).toBe(before + 14);
    await expect(store.reconcile(target, "result")).resolves.toEqual({ settled: 0, released: 1, pending: 0 });
    expect(await accountedBytes()).toBe(before + 5);
    expect(await bytesInR2(target)).toBe(5);
  });

  it("deletes a run without touching runs or projects that share its prefix", async () => {
    const target = { ...scope, runId: "delete-run" };
    const neighbours = [{ ...target, runId: "delete-run2" }, { ...target, projectId: "project-a2" }];
    await store.put(target, "one", mediaType, body);
    await strandedPut(target, "two", new Uint8Array(3));
    for (const neighbour of neighbours) await store.put(neighbour, "one", mediaType, body);
    const before = await accountedBytes();

    await expect(store.deleteRun(target)).resolves.toEqual({ releasedBytes: 8, more: false });
    expect(await accountedBytes()).toBe(before - 8);
    await expect(store.list({ ...listRequest, ...target })).resolves.toEqual({ ...target, artifacts: [] });
    for (const neighbour of neighbours) expect(await text(neighbour, "one")).toBe("hello");
  });

  it("hides a large run at once and frees it in calls within D1 Free's query limit", async () => {
    const target = { ...scope, runId: "delete-run-big" };
    const before = await accountedBytes();
    for (let index = 0; index < 105; index += 1) await store.put(target, `a-${index}`, mediaType, body);
    const counted = countingDb(env.DB);
    const measured = createArtifactStore(env.V3_ARTIFACTS, counted.db);

    await expect(measured.deleteRun(target)).resolves.toEqual({ releasedBytes: 500, more: true });
    expect(counted.count()).toBeLessThanOrEqual(50);
    await expect(store.list({ ...listRequest, ...target })).resolves.toEqual({ ...target, artifacts: [] });
    // Codex round 3, finding 2: freeing the rest must not remove what was written since.
    await store.put(target, "a-0", mediaType, new Uint8Array(9));
    await expect(measured.release(target)).resolves.toEqual({ releasedBytes: 25, more: false });
    expect((await store.get(target, "a-0"))?.artifact.sizeBytes).toBe(9);
    expect(await accountedBytes()).toBe(before + 9);
    expect(await bytesInR2(target)).toBe(9);
  });

  it("keeps reconcile within D1 Free's query limit with many unconfirmed writes", async () => {
    const target = { ...scope, runId: "reconcile-many" };
    const before = await accountedBytes();
    for (let index = 0; index < 12; index += 1) await strandedPut(target, "result", body);
    const counted = countingDb(env.DB);
    const measured = createArtifactStore(env.V3_ARTIFACTS, counted.db, { now: later });
    await expect(measured.reconcile(target, "result")).resolves.toEqual({ settled: 0, released: 10, pending: 0 });
    expect(counted.count()).toBeLessThanOrEqual(50);
    await expect(measured.reconcile(target, "result")).resolves.toEqual({ settled: 0, released: 2, pending: 0 });
    expect(await accountedBytes()).toBe(before);
  });

  it("validates IDs and scope before reconciling or deleting", async () => {
    await expect(store.delete(scope, "../run-2/result")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.reconcile(scope, "../run-2/result")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.deleteRun({ ...scope, runId: "../x" })).rejects.toMatchObject({ code: "invalid_input" });
  });
});

// Codex round 3, finding 3. Runs the real migrations on a renamed copy of the table.
describe("V3 artifact version migration", () => {
  const queries = (name: string, table: string): string[] => {
    const migration = env.TEST_MIGRATIONS?.find((candidate) => candidate.name.startsWith(name));
    if (migration === undefined) throw new Error(`migration ${name} missing`);
    return migration.queries.map((query) => query.replaceAll("v3_artifact", table));
  };
  const migrate = async (name: string, table: string) => {
    await env.DB.batch(queries(name, table).map((query) => env.DB.prepare(query)));
  };

  it.each([["live row", 5, 0, null], ["pending reservation", 0, 5, "write-1"]])("refuses a database with a %s", async (kind, stored, reserved, reservation) => {
    const table = `copy_${kind.replace(" ", "_")}`;
    await migrate("0022_v3_artifact_quota", table);
    await env.DB.prepare(`INSERT INTO ${table}_usage (object_key, stored_bytes, etag, reserved_bytes, reservation_id) VALUES ('k', ?1, 'etag', ?2, ?3)`)
      .bind(stored, reserved, reservation).run();

    await expect(migrate("0023_v3_artifact_versions", table)).rejects.toThrow(/NOT NULL/);
    expect(await env.DB.prepare(`SELECT accounted_bytes FROM ${table}_quota`).first("accounted_bytes")).toBe(5);
  });

  it("accepts an empty table", async () => {
    await migrate("0022_v3_artifact_quota", "copy_empty");
    await expect(migrate("0023_v3_artifact_versions", "copy_empty")).resolves.toBeUndefined();
  });
});
