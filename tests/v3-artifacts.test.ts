import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CONTRACT_VERSION, ExecutionGatewaySchemas } from "../src/contracts/v3";
import { createArtifactStore, MAX_ARTIFACT_BYTES, MAX_ARTIFACT_STORAGE_BYTES } from "../src/services/artifacts";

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
  await env.DB.prepare("INSERT INTO v3_artifact_usage VALUES (?1, ?2, 'fixture', 0, NULL)").bind(key, occupied).run();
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
};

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
});
