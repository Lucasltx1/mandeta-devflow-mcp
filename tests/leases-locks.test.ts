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
