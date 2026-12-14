/** v3 task 5: quota recovery, lease TTL on heartbeat, lock ownership and renewal. */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { ServiceError } from "../src/services/errors";
import { getAgentProfile, listAgentProfiles, setAgentQuota, THROTTLE_TTL_MS } from "../src/services/rebalancer";
import * as wf from "../src/services/workflow";
import { harness, type Harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const withCode = (code: ServiceError["code"]) => expect.objectContaining({ name: "ServiceError", code });

afterEach(async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
});

async function project(h: Harness, tasks: wf.NewTaskInput[]): Promise<{ slug: string; projectId: number }> {
  const slug = uniqueSlug("lease");
  const { project: p } = await wf.createProject(h.env, { slug, name: "Leases", tasks });
  return { slug, projectId: p.id };
}

describe("throttled quota recovers without the operator", () => {
  it("expires a throttle older than THROTTLE_TTL_MS", async () => {
    await setAgentQuota(env, { agent_id: "codex", quota_status: "throttled" });
    await env.DB.prepare("UPDATE agent_profiles SET updated_at = ?1 WHERE agent_id = 'codex'").bind(Date.now() - THROTTLE_TTL_MS - 1).run();
    const profiles = await listAgentProfiles(env);
    expect(profiles.find((p) => p.agentId === "codex")?.quotaStatus).toBe("available");
  });

  it("keeps a recent throttle and never lifts exhausted", async () => {
    await setAgentQuota(env, { agent_id: "codex", quota_status: "throttled" });
    await setAgentQuota(env, { agent_id: "antigravity", quota_status: "exhausted" });
    await env.DB.prepare("UPDATE agent_profiles SET updated_at = ?1 WHERE agent_id = 'antigravity'").bind(Date.now() - THROTTLE_TTL_MS - 1).run();
    const profiles = await listAgentProfiles(env);
    expect(profiles.find((p) => p.agentId === "codex")?.quotaStatus).toBe("throttled");
    expect(profiles.find((p) => p.agentId === "antigravity")?.quotaStatus).toBe("exhausted");
  });

  it("a claim or heartbeat by the family lifts its throttle", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "codex" }]);
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "throttled" });
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "codex:sub" });
    expect((await getAgentProfile(h.env, "codex"))?.quotaStatus).toBe("available");

    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "throttled" });
    await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "codex:sub" });
    expect((await getAgentProfile(h.env, "codex"))?.quotaStatus).toBe("available");
  });

  it("a claim does not lift exhausted", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "codex" }]);
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "codex" });
    expect((await getAgentProfile(h.env, "codex"))?.quotaStatus).toBe("exhausted");
  });
});

describe("heartbeat lease TTL", () => {
  it("keeps the TTL chosen at claim time when lease_ttl_sec is omitted", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", lease_ttl_sec: 3600 });
    const before = Date.now();
    const beat = await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    expect(beat.leaseExpiresAt).toBeGreaterThanOrEqual(before + 3600 * 1000);
  });

  it("a TTL passed to heartbeat becomes the new default", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", lease_ttl_sec: 3600 });
    await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", lease_ttl_sec: 120 });
    const before = Date.now();
    const beat = await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    expect(beat.leaseExpiresAt).toBeLessThan(before + 900 * 1000);
    expect(beat.leaseExpiresAt).toBeGreaterThanOrEqual(before + 120 * 1000);
  });
});

describe("file locks through the agent boundary", () => {
  it("require the agent to hold the task", async () => {
    const h = harness();
    const { slug } = await project(h, [
      { title: "A", assignee: "claude" },
      { title: "B", assignee: "codex" },
    ]);
    await expect(wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", path: "a.ts" })).rejects.toEqual(
      withCode("forbidden"),
    );
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await expect(wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "codex", path: "a.ts" })).rejects.toEqual(
      withCode("forbidden"),
    );
    const held = await wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", path: "a.ts" });
    expect(held).toMatchObject({ ok: true, lock: { path: "a.ts", holderAgent: "claude" } });
  });

  /** A coordinator that records every lock call, so a test can prove the DO was never reached. */
  const spyCoord = (h: ReturnType<typeof harness>) => {
    const calls: string[] = [];
    const coord: wf.CoordinatorApi = {
      ...h.coord,
      acquireFileLock: async (input) => {
        calls.push(`acquire ${input.path}`);
        return h.coord.acquireFileLock(input);
      },
      releaseFileLock: async (input) => {
        calls.push(`release ${input.path}`);
        return h.coord.releaseFileLock(input);
      },
    };
    return { coord, calls };
  };

  it.each([["../etc/passwd"], ["src/../../x"], ["/"], ["a\u0000b"], [42]])(
    "refuses the invalid path %j as invalid input before reaching the coordinator",
    async (path) => {
      const h = harness();
      const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
      await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
      const { coord, calls } = spyCoord(h);
      await expect(wf.acquireTaskFileLock(h.env, coord, { project_slug: slug, task: 1, agent: "claude", path })).rejects.toEqual(withCode("invalid_input"));
      await expect(wf.releaseTaskFileLock(coord, { agent: "claude", path })).rejects.toEqual(withCode("invalid_input"));
      expect(calls).toEqual([]);
    },
  );

  it("sends the normalized path to the coordinator", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const { coord, calls } = spyCoord(h);
    const held = await wf.acquireTaskFileLock(h.env, coord, { project_slug: slug, task: 1, agent: "claude", path: " ./src//a.ts/ " });
    expect(held).toMatchObject({ ok: true, lock: { path: "src/a.ts" } });
    expect(await wf.releaseTaskFileLock(coord, { agent: "claude", path: "src\\a.ts" })).toMatchObject({ released: true });
    expect(calls).toEqual(["acquire src/a.ts", "release src/a.ts"]);
  });

  it("are renewed by the heartbeat up to the lease expiry", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", lease_ttl_sec: 3600 });
    await wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", path: "a.ts", ttl_sec: 60 });
    const beat = await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const [lock] = await h.coord.listFileLocks({ agent: "claude" });
    expect(lock?.expiresAt).toBe(beat.leaseExpiresAt);
  });

  it("are refused for an expired lease even while the task still shows IN_PROGRESS", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "A", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await env.DB.prepare("UPDATE tasks SET lease_expires_at = ?1 WHERE project_id = ?2").bind(Date.now() - 1, projectId).run();
    const result = await wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", path: "a.ts" });
    expect(result).toEqual({ ok: false, reason: "not_holder" });
    expect(await h.coord.listFileLocks()).toEqual([]);
  });

  it("are refused when a handoff lands between the ownership read and the lock write", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const coord: wf.CoordinatorApi = {
      ...h.coord,
      acquireFileLock: async (input) => {
        await wf.handoffTask(h.env, h.coord, { project_slug: slug, task: 1, from_agent: "claude", to_agent: "codex", summary: "x" });
        return h.coord.acquireFileLock(input);
      },
    };
    const result = await wf.acquireTaskFileLock(h.env, coord, { project_slug: slug, task: 1, agent: "claude", path: "a.ts" });
    expect(result).toEqual({ ok: false, reason: "not_holder" });
    expect(await h.coord.listFileLocks()).toEqual([]);
  });

  it("a heartbeat never revives a lock that already expired", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", lease_ttl_sec: 3600 });
    await wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", path: "a.ts", ttl_sec: 60 });
    const stub = env.COORDINATOR_DO.get(env.COORDINATOR_DO.idFromName(h.coordinatorInstance));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE file_locks SET expires_at = ?", Date.now() - 1);
    });
    await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    expect(await h.coord.listFileLocks()).toEqual([]);
    expect(await h.coord.acquireFileLock({ path: "a.ts", agent: "codex" })).toMatchObject({ ok: true });
  });
});

/**
 * Holds one D1 statement of the coordinator open: the statement runs, then its result waits for
 * `open()`, so another call to the coordinator can land in that window.
 */
async function gateStatement(h: Harness, sqlPrefix: string, onHold: () => void = () => {}): Promise<{ open: () => void }> {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const stub = env.COORDINATOR_DO.get(env.COORDINATOR_DO.idFromName(h.coordinatorInstance));
  await runInDurableObject(stub, (instance) => {
    const real = (instance as unknown as { env: { DB: D1Database } }).env;
    const db = real.DB;
    const wrapped = {
      prepare: (sql: string) => {
        const stmt = db.prepare(sql);
        if (!sql.trimStart().startsWith(sqlPrefix)) return stmt;
        return {
          bind: (...args: unknown[]) => ({
            first: async <T>() => {
              const row = await stmt.bind(...args).first<T>();
              onHold();
              await gate;
              return row;
            },
          }),
        };
      },
      batch: (s: D1PreparedStatement[]) => db.batch(s),
    } as unknown as D1Database;
    (instance as unknown as { env: object }).env = { ...real, DB: wrapped };
  });
  return { open };
}

const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("lock cleanup races (follow-up of #49 and #51)", () => {
  it("a late lock cleanup never deletes the locks of a claim taken while it was checking", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "A", assignee: "claude" }]);
    const { lease } = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await env.DB.prepare("UPDATE tasks SET status = 'PENDING', claimed_by = NULL, lease_expires_at = NULL WHERE id = ?1").bind(lease.taskId).run();

    const { open } = await gateStatement(h, "SELECT 1 AS held");
    const cleanup = h.coord.releaseTaskFileLocks({ taskId: lease.taskId, agent: "claude" }); // sees "not held", then waits
    await tick();
    // Meanwhile the same agent claims the task again and takes a lock for it.
    await env.DB.prepare("UPDATE tasks SET status = 'IN_PROGRESS', claimed_by = 'claude', lease_expires_at = ?1 WHERE id = ?2")
      .bind(Date.now() + 600_000, lease.taskId)
      .run();
    const acquire = h.coord.acquireFileLock({ path: "a.ts", agent: "claude", taskId: lease.taskId, requireHolder: true });
    await tick();
    open();
    await cleanup;
    expect(await acquire).toMatchObject({ ok: true });
    expect((await h.coord.listFileLocks()).map((l) => l.path)).toEqual(["a.ts"]);
    expect(projectId).toBeGreaterThan(0);
  });

  it.each(["handoff", "reset"] as const)(
    "a %s that revokes the lease while a lock is being granted leaves no lock to the old holder",
    async (revoke) => {
      const h = harness();
      const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
      const { lease } = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
      let reads = 0;
      // The grant read "claude holds the lease"; its answer waits while the revocation runs.
      const { open } = await gateStatement(h, "SELECT 1 AS held", () => void reads++);
      const acquire = h.coord.acquireFileLock({ path: "a.ts", agent: "claude", taskId: lease.taskId, requireHolder: true });
      let revocation: Promise<unknown>;
      try {
        // Resolving a test promise from the DO would move this test into the DO's I/O context: poll.
        for (let waited = 0; reads === 0; waited += 5) {
          if (waited > 2_000) throw new Error("the lock grant never read the lease");
          await tick(5);
        }
        revocation =
          revoke === "handoff"
            ? wf.handoffTask(h.env, h.coord, { project_slug: slug, task: 1, from_agent: "claude", to_agent: "codex", summary: "x" })
            : wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, reset: true });
        await tick(); // the revocation's D1 write lands; its lock cleanup now waits for the grant
      } finally {
        open();
      }
      // Linearizable: the grant happened before the revocation, whose cleanup then removes it.
      expect(await acquire).toMatchObject({ ok: true });
      await revocation;
      expect(await h.coord.listFileLocks()).toEqual([]);
      expect(await h.coord.acquireFileLock({ path: "a.ts", agent: "codex" })).toMatchObject({ ok: true });
    },
  );

  it("a heartbeat judges lock expiry at write time, not before its D1 round trip", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "A", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", lease_ttl_sec: 3600 });
    await wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", path: "a.ts", ttl_sec: 60 });
    const stub = env.COORDINATOR_DO.get(env.COORDINATOR_DO.idFromName(h.coordinatorInstance));
    // The lock expires while the heartbeat waits for D1.
    const { open } = await gateStatement(h, "UPDATE tasks SET lease_expires_at");
    const beat = wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await tick();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE file_locks SET expires_at = ?", Date.now());
    });
    await tick();
    open();
    await beat;
    expect(await h.coord.listFileLocks()).toEqual([]);
  });
});
