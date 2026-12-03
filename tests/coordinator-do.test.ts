import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { setAgentQuota } from "../src/services/rebalancer";
import {
  DEFAULT_LEASE_TTL_SEC,
  normalizeLockPath,
  pathsOverlap,
  validateAgentId,
  validateTtlSec,
  type AgentCoordinatorDO,
} from "../src/do/coordinator";
import { readTask, seedProject, uniqueSlug } from "./helpers";

// The expiry sweep throttles the holder family (reactive handoff): restore quotas between tests.
afterEach(async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
});

/** A fresh coordinator instance per test: file locks live in that instance's SQLite. */
function coordinator(): DurableObjectStub<AgentCoordinatorDO> {
  return env.COORDINATOR_DO.get(env.COORDINATOR_DO.idFromName(uniqueSlug("coord")));
}

async function expireLease(taskId: number): Promise<void> {
  await env.DB.prepare("UPDATE tasks SET lease_expires_at = ?1 WHERE id = ?2").bind(Date.now() - 1_000, taskId).run();
}

async function expireLock(stub: DurableObjectStub<AgentCoordinatorDO>, path: string): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("UPDATE file_locks SET expires_at = ? WHERE path = ?", Date.now() - 1_000, path);
  });
}

// ---------------------------------------------------------------------------------------------
// Pure validation
// ---------------------------------------------------------------------------------------------

describe("coordinator validation", () => {
  it("normalizes lock paths", () => {
    expect(normalizeLockPath("./src//a\\b.ts/")).toBe("src/a/b.ts");
    expect(normalizeLockPath("  /docs/SPEC.md ")).toBe("docs/SPEC.md");
  });

  it.each([["", "empty"], ["./", "dot only"], ["src/../secrets", "parent segment"], ["a\u0000b", "control char"], [42, "non-string"]])(
    "rejects invalid lock path %j (%s)",
    (raw: unknown, _label: string) => {
      expect(() => normalizeLockPath(raw)).toThrow();
    },
  );

  it("detects overlap for same path, ancestors and descendants only", () => {
    expect(pathsOverlap("src", "src/a.ts")).toBe(true);
    expect(pathsOverlap("src/a.ts", "src")).toBe(true);
    expect(pathsOverlap("src/a.ts", "src/a.ts")).toBe(true);
    expect(pathsOverlap("src/a.ts", "src/ab.ts")).toBe(false);
    expect(pathsOverlap("src2", "src/a.ts")).toBe(false);
  });

  it("validates agent ids and ttl bounds", () => {
    expect(validateAgentId("claude:tests")).toBe("claude:tests");
    expect(() => validateAgentId("")).toThrow();
    expect(() => validateAgentId("a b")).toThrow();
    expect(validateTtlSec(undefined, 900, 30, 3600)).toBe(900);
    expect(() => validateTtlSec(29, 900, 30, 3600)).toThrow();
    expect(() => validateTtlSec(3601, 900, 30, 3600)).toThrow();
    expect(() => validateTtlSec(60.5, 900, 30, 3600)).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Task leases (claim / heartbeat / release / expiry)
// ---------------------------------------------------------------------------------------------

describe("AgentCoordinatorDO task leases", () => {
  it("claims a PENDING task and sets IN_PROGRESS with the default lease", async () => {
    const { taskIds } = await seedProject([{}]);
    const id = taskIds[0] as number;
    const before = Date.now();
    const result = await coordinator().claimTask({ taskId: id, agent: "claude" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lease.claimedBy).toBe("claude");
    expect(result.lease.status).toBe("IN_PROGRESS");
    expect(result.lease.leaseExpiresAt).toBeGreaterThanOrEqual(before + DEFAULT_LEASE_TTL_SEC * 1000);
    expect(await readTask(id)).toMatchObject({ status: "IN_PROGRESS", claimed_by: "claude" });
  });

  it("refuses a second agent while the lease is live, and lets the holder renew", async () => {
    const { taskIds } = await seedProject([{}]);
    const id = taskIds[0] as number;
    const coord = coordinator();
    await coord.claimTask({ taskId: id, agent: "claude", leaseTtlSec: 60 });
    const other = await coord.claimTask({ taskId: id, agent: "codex" });
    expect(other).toMatchObject({ ok: false, reason: "already_claimed", claimedBy: "claude" });
    const renewed = await coord.claimTask({ taskId: id, agent: "claude", leaseTtlSec: 600 });
    expect(renewed.ok).toBe(true);
  });

  it("lets exactly one of many concurrent claimers win", async () => {
    const { taskIds } = await seedProject([{}]);
    const id = taskIds[0] as number;
    const coord = coordinator();
    const agents = ["claude", "codex", "antigravity", "claude:sub1", "codex:sub2"];
    const results = await Promise.all(agents.map((agent) => coord.claimTask({ taskId: id, agent })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "already_claimed")).toHaveLength(agents.length - 1);
  });

  it("lets another agent take over an expired lease only after the reactive handoff", async () => {
    const { taskIds } = await seedProject([{}]);
    const id = taskIds[0] as number;
    const coord = coordinator();
    await coord.claimTask({ taskId: id, agent: "claude", leaseTtlSec: 60 });
    await expireLease(id);
    // First attempt recovers the expired lease (never a silent takeover) and asks for a new claim.
    expect(await coord.claimTask({ taskId: id, agent: "codex" })).toEqual({ ok: false, reason: "lease_recovered", previousHolder: "claude" });
    const handoffs = await env.DB.prepare("SELECT kind, from_agent FROM task_handoffs WHERE task_id = ?1").bind(id).all();
    expect(handoffs.results).toEqual([{ kind: "lease_expired", from_agent: "claude" }]);
    const takeover = await coord.claimTask({ taskId: id, agent: "codex" });
    expect(takeover).toMatchObject({ ok: true, lease: { claimedBy: "codex" } });
  });

  it("the alarm reschedules itself after a failed sweep instead of stopping", async () => {
    const { taskIds } = await seedProject([{}]);
    const id = taskIds[0] as number;
    const coord = coordinator();
    await coord.claimTask({ taskId: id, agent: "claude", leaseTtlSec: 60 });
    await expireLease(id);
    const before = Date.now();
    // D1 batch failing inside the DO makes every recovery throw (poison task); reads still work.
    const next = await runInDurableObject(coord, async (instance, state) => {
      const holder = instance as unknown as { env: typeof env };
      const realEnv = holder.env;
      const db = new Proxy(realEnv.DB, {
        get: (target, prop) => (prop === "batch" ? async () => { throw new Error("d1 down"); } : (Reflect.get(target, prop) as (...args: unknown[]) => unknown).bind(target)),
      });
      holder.env = { ...realEnv, DB: db };
      try {
        await (instance as unknown as { alarm(): Promise<void> }).alarm();
      } finally {
        holder.env = realEnv;
      }
      return state.storage.getAlarm();
    });
    expect(await readTask(id)).toMatchObject({ status: "IN_PROGRESS" }); // the sweep really failed on it
    expect(next).not.toBeNull();
    expect(next as number).toBeGreaterThanOrEqual(before + 50_000);
    await coord.releaseExpiredLeases(); // clean up: recovers it now that D1 works
  });

  it("reports not_found and not_claimable", async () => {
    const { taskIds } = await seedProject([{ status: "COMPLETE" }]);
    const coord = coordinator();
    expect(await coord.claimTask({ taskId: 9_999_999, agent: "claude" })).toEqual({ ok: false, reason: "not_found" });
    expect(await coord.claimTask({ taskId: taskIds[0] as number, agent: "claude" })).toEqual({
      ok: false,
      reason: "not_claimable",
      status: "COMPLETE",
    });
  });

  it("rejects invalid input (ttl out of range, bad agent id)", async () => {
    const { taskIds } = await seedProject([{}]);
    const coord = coordinator();
    // On the instance: a throw crossing the RPC boundary is also logged by workerd as uncaught.
    await runInDurableObject(coord, async (raw) => {
      const instance = raw as unknown as AgentCoordinatorDO; // wrangler vars are literal types; AppEnv uses string
      await expect(instance.claimTask({ taskId: taskIds[0] as number, agent: "claude", leaseTtlSec: 5 })).rejects.toThrow(/ttl/);
      await expect(instance.claimTask({ taskId: taskIds[0] as number, agent: "bad agent" })).rejects.toThrow(/agent/);
    });
    expect(await readTask(taskIds[0] as number)).toMatchObject({ status: "PENDING", claimed_by: null });
  });

  it("heartbeat renews only for the live holder", async () => {
    const { taskIds } = await seedProject([{}]);
    const id = taskIds[0] as number;
    const coord = coordinator();
    const claim = await coord.claimTask({ taskId: id, agent: "claude", leaseTtlSec: 60 });
    if (!claim.ok) throw new Error("claim failed");

    const beat = await coord.heartbeatTask({ taskId: id, agent: "claude", leaseTtlSec: 3600 });
    expect(beat.ok).toBe(true);
    if (beat.ok) expect(beat.lease.leaseExpiresAt).toBeGreaterThan(claim.lease.leaseExpiresAt);

    expect(await coord.heartbeatTask({ taskId: id, agent: "codex" })).toEqual({ ok: false, reason: "not_holder" });
    await expireLease(id);
    expect(await coord.heartbeatTask({ taskId: id, agent: "claude" })).toEqual({ ok: false, reason: "lease_expired" });
  });

  it("releaseExpiredLeases returns expired tasks to PENDING and keeps live ones", async () => {
    const { taskIds } = await seedProject([{}, {}]);
    const [expired, live] = taskIds as [number, number];
    const coord = coordinator();
    await coord.claimTask({ taskId: expired, agent: "claude" });
    await coord.claimTask({ taskId: live, agent: "codex" });
    await expireLease(expired);

    const sweep = await coord.releaseExpiredLeases();
    expect(sweep.releasedTaskIds).toContain(expired);
    expect(sweep.releasedTaskIds).not.toContain(live);
    // Reactive handoff: claude (the holder) is throttled and the heavy task goes to the other heavy agent.
    expect(await readTask(expired)).toEqual({ status: "PENDING", assignee: "codex", claimed_by: null, lease_expires_at: null });
    expect(await readTask(live)).toMatchObject({ status: "IN_PROGRESS", claimed_by: "codex" });
  });

  it("the alarm sweeps expired leases", async () => {
    const { taskIds } = await seedProject([{}]);
    const id = taskIds[0] as number;
    const coord = coordinator();
    await coord.claimTask({ taskId: id, agent: "claude" });
    await expireLease(id);
    expect(await runDurableObjectAlarm(coord)).toBe(true);
    expect(await readTask(id)).toMatchObject({ status: "PENDING", claimed_by: null });
  });

  it("releaseTaskLease drops the lease and that task's locks, only for the holder", async () => {
    const { taskIds } = await seedProject([{}]);
    const id = taskIds[0] as number;
    const coord = coordinator();
    await coord.claimTask({ taskId: id, agent: "claude" });
    await coord.acquireFileLock({ path: "src/a.ts", agent: "claude", taskId: id });
    await coord.acquireFileLock({ path: "src/b.ts", agent: "claude" });

    expect(await coord.releaseTaskLease({ taskId: id, agent: "codex" })).toEqual({ ok: false, reason: "not_holder" });
    expect(await coord.releaseTaskLease({ taskId: id, agent: "claude" })).toEqual({ ok: true });
    expect((await coord.listFileLocks()).map((l) => l.path)).toEqual(["src/b.ts"]);
    expect(await readTask(id)).toMatchObject({ claimed_by: null, lease_expires_at: null });
  });
});

// ---------------------------------------------------------------------------------------------
// File locks
// ---------------------------------------------------------------------------------------------

describe("AgentCoordinatorDO file locks", () => {
  it("grants a lock and reports conflicts on the same path, ancestors and descendants", async () => {
    const coord = coordinator();
    const first = await coord.acquireFileLock({ path: "src/auth.ts", agent: "claude", taskId: 3 });
    expect(first).toMatchObject({ ok: true, renewed: false, lock: { path: "src/auth.ts", holderAgent: "claude", taskId: 3 } });

    for (const path of ["src/auth.ts", "./src//auth.ts", "src", "src/auth.ts/inner"]) {
      const conflict = await coord.acquireFileLock({ path, agent: "codex" });
      expect(conflict).toMatchObject({ ok: false, reason: "conflict", conflict: { holderAgent: "claude", path: "src/auth.ts" } });
    }
    expect((await coord.acquireFileLock({ path: "src/env.ts", agent: "codex" })).ok).toBe(true);
  });

  it("renews the holder's own lock", async () => {
    const coord = coordinator();
    await coord.acquireFileLock({ path: "a.ts", agent: "claude", ttlSec: 60 });
    const again = await coord.acquireFileLock({ path: "a.ts", agent: "claude", ttlSec: 600 });
    expect(again).toMatchObject({ ok: true, renewed: true });
  });

  it("lets exactly one of many concurrent acquirers win", async () => {
    const coord = coordinator();
    const agents = ["claude", "codex", "antigravity", "claude:sub", "codex:sub"];
    const results = await Promise.all(agents.map((agent) => coord.acquireFileLock({ path: "src/index.ts", agent })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("releases only for the holder; releasing a missing lock is a no-op", async () => {
    const coord = coordinator();
    await coord.acquireFileLock({ path: "a.ts", agent: "claude" });
    expect(await coord.releaseFileLock({ path: "a.ts", agent: "codex" })).toEqual({ ok: false, reason: "not_holder", holderAgent: "claude" });
    expect(await coord.releaseFileLock({ path: "a.ts", agent: "claude" })).toEqual({ ok: true, released: true });
    expect(await coord.releaseFileLock({ path: "a.ts", agent: "claude" })).toEqual({ ok: true, released: false });
    expect((await coord.acquireFileLock({ path: "a.ts", agent: "codex" })).ok).toBe(true);
  });

  it("treats expired locks as free and hides them from listings", async () => {
    const coord = coordinator();
    await coord.acquireFileLock({ path: "a.ts", agent: "claude" });
    await expireLock(coord, "a.ts");
    expect(await coord.listFileLocks()).toEqual([]);
    expect(await coord.acquireFileLock({ path: "a.ts", agent: "codex" })).toMatchObject({ ok: true, lock: { holderAgent: "codex" } });
  });

  it("filters listings by agent and rejects invalid lock input", async () => {
    const coord = coordinator();
    await coord.acquireFileLock({ path: "a.ts", agent: "claude" });
    await coord.acquireFileLock({ path: "b.ts", agent: "codex" });
    expect((await coord.listFileLocks({ agent: "codex" })).map((l) => l.path)).toEqual(["b.ts"]);
    await runInDurableObject(coord, async (raw) => {
      const instance = raw as unknown as AgentCoordinatorDO; // wrangler vars are literal types; AppEnv uses string
      await expect(instance.acquireFileLock({ path: "../etc/passwd", agent: "claude" })).rejects.toThrow(/\.\./);
      await expect(instance.acquireFileLock({ path: "c.ts", agent: "claude", ttlSec: 1 })).rejects.toThrow(/ttl/);
    });
  });
});
