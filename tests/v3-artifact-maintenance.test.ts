import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { CONTRACT_VERSION } from "../src/contracts/v3";
import type { AppEnv } from "../src/env";
import worker from "../src/index";
import {
  artifactRetentionMs, maintainArtifacts, MAINTENANCE_LEASE_MS, V3_MAINTENANCE_CRON, type MaintenanceEnv,
} from "../src/services/artifact-maintenance";
import { createArtifactStore, RECONCILE_GRACE_MS } from "../src/services/artifacts";
import { harness } from "./fakes";
import { seedProject, testSecrets, uniqueSlug } from "./helpers";

const DAY = 86_400_000;
const body = new TextEncoder().encode("hello");
const mediaType = "text/plain";
type Bucket = Parameters<typeof createArtifactStore>[0];
const real = {
  head: env.V3_ARTIFACTS.head.bind(env.V3_ARTIFACTS),
  get: env.V3_ARTIFACTS.get.bind(env.V3_ARTIFACTS),
  put: env.V3_ARTIFACTS.put.bind(env.V3_ARTIFACTS),
};
const store = createArtifactStore(env.V3_ARTIFACTS, env.DB);
const scopeOf = (projectId = uniqueSlug("maint"), runId = "run-1") => ({ version: CONTRACT_VERSION, projectId, runId });
type Scope = ReturnType<typeof scopeOf>;
const nothing = { expired: 0, settled: 0, released: 0, failed: 0, more: false };

const accounted = async () => (await env.DB.prepare("SELECT accounted_bytes AS n FROM v3_artifact_quota").first<{ n: number }>())?.n;
const artifactIds = async (scope: Scope) => (await store.list({ ...scope, requestId: "r" })).artifacts.map((a) => a.artifactId);

/** Stores with a bucket whose cleanup writes (no options) fail, so deleted bytes stay charged. */
const failingCleanup = createArtifactStore({
  ...real,
  put: (async (...call: Parameters<typeof real.put>) => {
    if (call[2] === undefined) throw new Error("interrupted RPC");
    return real.put(...call);
  }) as Bucket["put"],
}, env.DB);

/** A write whose answer was lost: it reached R2 or not, but D1 still holds the reservation. */
async function uncertainPut(scope: Scope, artifactId: string, lands: boolean): Promise<void> {
  const lossy = createArtifactStore({
    ...real,
    put: (async (...call: Parameters<typeof real.put>) => {
      if (lands) await real.put(...call);
      throw new Error("lost answer");
    }) as Bucket["put"],
    head: async () => { throw new Error("lost answer"); },
  }, env.DB);
  await expect(lossy.put(scope, artifactId, mediaType, body)).rejects.toMatchObject({ details: { reason: "write_unconfirmed" } });
}

const HOUR = 3_600_000;
/** Whole hours after every write here is old enough. Even ones start with the uncertain writes. */
const later = (hours: number) => (Math.floor((Date.now() + RECONCILE_GRACE_MS) / (2 * HOUR)) + 1) * 2 * HOUR + hours * HOUR;

function run(overrides: Partial<MaintenanceEnv> = {}, at = later(0)) {
  return maintainArtifacts({ DB: env.DB, V3_ARTIFACTS: env.V3_ARTIFACTS, ...overrides }, { now: () => at });
}

describe("V3 artifact maintenance", () => {
  beforeEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM v3_artifact_usage"), env.DB.prepare("DELETE FROM job_leases")]);
  });

  it("finishes an interrupted deletion in later runs without removing what was written since", async () => {
    const scope = scopeOf();
    for (let i = 0; i < 105; i += 1) await store.put(scope, `a-${i}`, mediaType, body);
    await expect(failingCleanup.deleteRun(scope)).rejects.toMatchObject({ details: { reason: "release_unconfirmed" } });
    await store.put(scope, "a-0", mediaType, body);
    // Writing a-0 again already freed its old version.
    expect(await accounted()).toBe(525);

    expect(await run()).toEqual({ ...nothing, released: 100, more: true });
    expect(await run()).toEqual({ ...nothing, released: 4 });
    expect(await run()).toEqual(nothing);
    expect(await artifactIds(scope)).toEqual(["a-0"]);
    expect(await accounted()).toBe(5);
  });

  it("settles or drops old uncertain writes of any run and leaves recent ones alone", async () => {
    const [landed, lost] = [scopeOf(), scopeOf()];
    await uncertainPut(landed, "result", true);
    await uncertainPut(lost, "result", false);
    expect(await accounted()).toBe(10);
    expect(await run({}, Date.now())).toEqual(nothing);

    expect(await run()).toEqual({ ...nothing, settled: 1, released: 1 });
    expect(await artifactIds(landed)).toEqual(["result"]);
    expect(await artifactIds(lost)).toEqual([]);
    expect(await accounted()).toBe(5);
  });

  it("does not let an old uncertain write replace a newer version", async () => {
    const scope = scopeOf();
    await uncertainPut(scope, "result", true);
    await store.put(scope, "result", mediaType, new Uint8Array(3));
    await run();
    expect((await store.get(scope, "result"))?.artifact.sizeBytes).toBe(3);
    expect(await accounted()).toBe(3);
  });

  it("keeps empty objects in R2 for everything it releases", async () => {
    const scope = scopeOf();
    await store.put(scope, "result", mediaType, body);
    await expect(failingCleanup.delete(scope, "result")).rejects.toThrow();
    await run();
    const { objects } = await env.V3_ARTIFACTS.list({ prefix: `v3/${scope.projectId}/` });
    expect(objects.map((o) => o.size)).toEqual([0]);
  });

  it("isolates a failing version and retries it later", async () => {
    const scope = scopeOf();
    for (const id of ["a", "b", "c"]) await store.put(scope, id, mediaType, body);
    await expect(failingCleanup.deleteRun(scope)).rejects.toThrow();
    const flaky = { ...real, put: (async (...call: Parameters<typeof real.put>) => {
      if (call[0].includes("/b/")) throw new Error("R2 down");
      return real.put(...call);
    }) as Bucket["put"] } as unknown as R2Bucket;
    expect(await run({ V3_ARTIFACTS: flaky })).toEqual({ ...nothing, released: 2, failed: 1 });
    expect(await accounted()).toBe(5);
    expect(await run({}, later(1))).toEqual({ ...nothing, released: 1 });
  });

  /** A bucket where every call for the artifacts named `stuck-*` fails. */
  const partlyDown = (() => {
    const failing = <A extends [string, ...unknown[]], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      if (args[0].includes("/stuck-")) throw new Error("R2 down");
      return call(...args);
    };
    return { get: real.get, head: failing(real.head), put: failing(real.put as (...args: [string, ...unknown[]]) => Promise<unknown>) } as unknown as R2Bucket;
  })();

  it("reaches an uncertain write behind a full batch that keeps failing", async () => {
    const scope = scopeOf();
    for (let i = 0; i < 8; i += 1) await uncertainPut(scope, `stuck-${i}`, true);
    await env.DB.prepare("UPDATE v3_artifact_usage SET reserved_at = reserved_at - 1000").run();
    await uncertainPut(scope, "healthy", true);

    expect(await run({ V3_ARTIFACTS: partlyDown }, later(1))).toEqual({ ...nothing, failed: 8, more: true });
    expect(await run({ V3_ARTIFACTS: partlyDown }, later(2))).toEqual({ ...nothing, settled: 1, failed: 7, more: true });
    expect(await artifactIds(scope)).toEqual(["healthy"]);
    expect(await accounted()).toBe(45);

    // Nothing was given up: each one is settled once R2 works.
    expect(await run({}, later(3))).toEqual({ ...nothing, settled: 8, more: true });
    expect(await accounted()).toBe(45);
  });

  it("reaches a retired version behind a full batch that keeps failing", async () => {
    const scope = scopeOf();
    for (let i = 0; i < 100; i += 1) await store.put(scope, `stuck-${i}`, mediaType, body);
    await expect(failingCleanup.deleteRun(scope)).rejects.toThrow();
    await env.DB.prepare("UPDATE v3_artifact_usage SET retired_at = retired_at - 1000").run();
    await store.put(scope, "healthy", mediaType, body);
    await expect(failingCleanup.delete(scope, "healthy")).rejects.toThrow();

    expect(await run({ V3_ARTIFACTS: partlyDown }, later(1))).toEqual({ ...nothing, failed: 100, more: true });
    expect(await run({ V3_ARTIFACTS: partlyDown }, later(2))).toEqual({ ...nothing, released: 1, failed: 99, more: true });
    expect(await accounted()).toBe(500);

    expect(await run({}, later(3))).toMatchObject({ released: 100, failed: 0 });
    expect(await accounted()).toBe(0);
  });

  it.each<["head" | "put", number]>([["head", 1], ["put", 25]])("moves on when every run is cut short in its first %s calls", async (method, perRun) => {
    const scope = scopeOf();
    const total = perRun * 4;
    if (method === "head") {
      for (let i = 0; i < total; i += 1) await uncertainPut(scope, `a-${i}`, true);
    } else {
      for (let i = 0; i < total; i += 1) await store.put(scope, `a-${i}`, mediaType, body);
      await expect(failingCleanup.deleteRun(scope)).rejects.toThrow();
    }
    const tried: string[] = [];
    for (let hour = 1; hour <= 4; hour += 1) {
      // The call never answers and the run is abandoned there, as when the Worker is stopped.
      let stop = (): void => undefined;
      const stopped = new Promise<void>((resolve) => { stop = resolve; });
      const hanging = { ...real, [method]: (key: string) => { tried.push(key); stop(); return new Promise(() => undefined); } } as unknown as R2Bucket;
      await Promise.race([run({ V3_ARTIFACTS: hanging }, later(hour)), stopped]);
    }
    expect(tried).toHaveLength(total);
    expect(new Set(tried).size).toBe(total);
    expect(await accounted()).toBe(total * 5);
  });

  it.each<["head" | "put", number]>([["head", 0], ["head", 1], ["put", 0], ["put", 1]])("a %s that never answers does not block the other queue (first hour %i)", async (method, first) => {
    const scope = scopeOf();
    await uncertainPut(scope, "uncertain", true);
    await store.put(scope, "deleted", mediaType, body);
    await expect(failingCleanup.delete(scope, "deleted")).rejects.toThrow();
    await store.put(scope, "live", mediaType, body);
    const stuck = method === "head" ? "uncertain" : "deleted";
    for (let hour = first; hour < first + 2; hour += 1) {
      let stop = (): void => undefined;
      const stopped = new Promise<void>((resolve) => { stop = resolve; });
      const hanging = { ...real, [method]: (...call: Parameters<typeof real.put>) => {
        if (!call[0].includes(`/${stuck}/`)) return (real[method] as typeof real.put)(...call);
        stop();
        return new Promise(() => undefined);
      } } as unknown as R2Bucket;
      await Promise.race([run({ V3_ARTIFACTS: hanging }, later(hour)), stopped]);
    }
    // Only the stuck version is left as it was.
    expect(await accounted()).toBe(method === "head" ? 10 : 15);
    expect(await artifactIds(scope)).toEqual(method === "head" ? ["live"] : ["live", "uncertain"]);

    await run({}, later(first + 2));
    expect(await artifactIds(scope)).toEqual(["live", "uncertain"]);
    expect(await accounted()).toBe(10);
  });

  it("does not let new work overtake a version that failed before", async () => {
    const scope = scopeOf();
    await uncertainPut(scope, "stuck-0", true);
    expect(await run({ V3_ARTIFACTS: partlyDown }, later(1))).toEqual({ ...nothing, failed: 1 });
    for (let i = 0; i < 10; i += 1) await uncertainPut(scope, `new-${i}`, true);
    await env.DB.prepare("UPDATE v3_artifact_usage SET reserved_at = ?1 WHERE artifact_id LIKE 'new-%'").bind(later(2)).run();
    expect(await run({}, later(4))).toEqual({ ...nothing, settled: 8, more: true });
    expect(await artifactIds(scope)).toContain("stuck-0");
  });

  it("keeps the progress of a run that is cut short", async () => {
    const scope = scopeOf();
    for (let i = 0; i < 60; i += 1) await store.put(scope, `a-${i}`, mediaType, body);
    await expect(failingCleanup.deleteRun(scope)).rejects.toThrow();
    let deletes = 0;
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => {
          if (sql.includes("DELETE FROM v3_artifact_usage") && (deletes += 1) === 2) throw new Error("cut short");
          return target.prepare(sql);
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(run({ DB: db })).rejects.toThrow("cut short");
    expect(await accounted()).toBe(35 * 5);
    expect(await run({}, later(1))).toEqual({ ...nothing, released: 35 });
  });

  it.each([0, 1])("stays within D1 Free's 50 queries with the most work one run takes (hour %i)", async (hour) => {
    for (let i = 0; i < 12; i += 1) await uncertainPut(scopeOf(), "result", true);
    const scope = scopeOf();
    for (let i = 0; i < 101; i += 1) await store.put(scope, `a-${i}`, mediaType, body);
    await expect(failingCleanup.deleteRun(scope)).rejects.toThrow();
    let queries = 0;
    const db = new Proxy(env.DB, {
      get(target, property) {
        // Every statement is prepared once and executed once here, batched ones included.
        if (property === "prepare") return (sql: string) => { queries += 1; return target.prepare(sql); };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await run({ DB: db, V3_ARTIFACT_RETENTION_DAYS: "30" }, later(hour))).toEqual({ ...nothing, settled: 8, released: 100, more: true });
    expect(queries).toBeLessThanOrEqual(50);
  });

  it("runs once at a time, and recovers from a run that died", async () => {
    const at = Date.now();
    await env.DB.prepare("INSERT INTO job_leases VALUES ('v3-artifact-maintenance', ?1)").bind(at + MAINTENANCE_LEASE_MS).run();
    expect(await run({}, at)).toBeNull();
    expect(await run({}, at + MAINTENANCE_LEASE_MS)).toEqual(nothing);
    expect(await run({}, at)).toEqual(nothing);
  });

  it("deletes nothing by age unless a retention is configured", async () => {
    const scope = scopeOf();
    await store.put(scope, "old", mediaType, body);
    const inTenYears = Date.now() + 3650 * DAY;
    expect(await run({}, inTenYears)).toEqual(nothing);
    expect(await artifactIds(scope)).toEqual(["old"]);

    expect(await run({ V3_ARTIFACT_RETENTION_DAYS: "30" }, Date.now() + 29 * DAY)).toEqual(nothing);
    expect(await run({ V3_ARTIFACT_RETENTION_DAYS: "30" }, Date.now() + 31 * DAY)).toEqual({ ...nothing, expired: 1, released: 1 });
    expect(await artifactIds(scope)).toEqual([]);
  });

  it.each(["", "0", "-1", "1.5", "3651", "30 days"])("refuses the retention %j instead of guessing", async (value) => {
    expect(() => artifactRetentionMs({ V3_ARTIFACT_RETENTION_DAYS: value })).toThrow(/V3_ARTIFACT_RETENTION_DAYS/);
  });

  it("runs from its own Cron Trigger", async () => {
    const scope = scopeOf();
    await store.put(scope, "result", mediaType, body);
    await expect(failingCleanup.delete(scope, "result")).rejects.toThrow();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: V3_MAINTENANCE_CRON, scheduledTime: new Date("2026-12-22T10:17:00Z") }), harness().env as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(await accounted()).toBe(0);
  });
});

describe("manage_artifacts", () => {
  const AGENT = "test-artifact-agent-bearer-00000000000001";
  const READER = "test-artifact-reader-bearer-0000000000002";
  const appEnv: AppEnv = { ...harness().env, MCP_AGENT_TOKENS: JSON.stringify({ claude: AGENT }), MCP_READ_ONLY_TOKEN: READER };

  async function call(args: Record<string, unknown>, bearer: string = testSecrets.MCP_AUTH_TOKEN): Promise<string> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request("https://devflow.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`, "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage_artifacts", arguments: args } }),
    }) as Parameters<typeof worker.fetch>[0], appEnv, ctx);
    await waitOnExecutionContext(ctx);
    const reply = await response.json<{ result?: { content: { text: string }[] }; error?: { message: string } }>();
    return reply.result?.content[0]?.text ?? reply.error?.message ?? "";
  }

  it("deletes only with confirmation, and only in the given run", async () => {
    const { slug } = await seedProject([]);
    const [target, other] = [scopeOf(slug, "run-1"), scopeOf(slug, "run-2")];
    for (const scope of [target, other]) for (const id of ["a", "b"]) await store.put(scope, id, mediaType, body);
    const base = { project_slug: slug, run_id: "run-1" };

    for (const refused of [
      { ...base, action: "delete_run" },
      { ...base, action: "delete_artifact", artifact_id: "a", confirm: false },
      { ...base, action: "delete_artifact", confirm: true },
      { ...base, action: "delete_run", artifact_id: "a", confirm: true },
      { ...base, action: "reconcile" },
    ]) expect(await call(refused)).toMatch(/^invalid_input:/);
    expect(await artifactIds(target)).toEqual(["a", "b"]);

    expect(JSON.parse(await call({ ...base, action: "delete_artifact", artifact_id: "a", confirm: true })))
      .toMatchObject({ projectId: slug, runId: "run-1", artifactId: "a", releasedBytes: 5, more: false });
    expect(await artifactIds(target)).toEqual(["b"]);
    expect(JSON.parse(await call({ ...base, action: "delete_run", confirm: true }))).toMatchObject({ releasedBytes: 5, more: false });
    expect(await artifactIds(target)).toEqual([]);
    expect(await artifactIds(other)).toEqual(["a", "b"]);
    expect(JSON.parse(await call({ ...base, action: "release" }))).toMatchObject({ releasedBytes: 0, more: false });
    expect(JSON.parse(await call({ ...base, action: "reconcile", artifact_id: "a" }))).toMatchObject({ settled: 0, released: 0, pending: 0 });
    expect(await call({ ...base, project_slug: uniqueSlug("missing"), action: "delete_run", confirm: true })).toMatch(/^not_found:/);
  });

  it("is refused to agents and not offered to the read-only credential", async () => {
    const { slug } = await seedProject([]);
    const scope = scopeOf(slug);
    await store.put(scope, "a", mediaType, body);
    const args = { project_slug: slug, run_id: scope.runId, action: "delete_run", confirm: true };
    expect(await call(args, AGENT)).toMatch(/^forbidden:/);
    expect(await call(args, READER)).toMatch(/not found/i);
    expect(await artifactIds(scope)).toEqual(["a"]);
  });
});
