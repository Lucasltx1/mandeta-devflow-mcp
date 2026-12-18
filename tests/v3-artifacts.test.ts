import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CONTRACT_VERSION, ExecutionGatewaySchemas } from "../src/contracts/v3";
import { createArtifactStore, MAX_ARTIFACT_BYTES } from "../src/services/artifacts";

const store = createArtifactStore(env.V3_ARTIFACTS);
const scope = { version: CONTRACT_VERSION, projectId: "project-a", runId: "run-1" };
const body = new TextEncoder().encode("hello");
const listRequest = { ...scope, requestId: "request-1" };
const mediaType = "text/plain";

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
      get: env.V3_ARTIFACTS.get.bind(env.V3_ARTIFACTS),
      put: env.V3_ARTIFACTS.put.bind(env.V3_ARTIFACTS),
      list: async () => ({ objects: [], delimitedPrefixes: [], truncated: true, cursor: "opaque" }),
    });

    await expect(unavailableCursor.list(listRequest)).rejects.toMatchObject({ code: "conflict" });
  });
});
