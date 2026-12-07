/** Task 18: checkpoints on heartbeat and reactive handoff when a lease expires (docs/SPEC.md v2). */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { CHECKPOINTS_KEPT, MAX_CHECKPOINT_BYTES, countCheckpoints, latestCheckpoint, validateCheckpoint } from "../src/services/checkpoints";
import { getContextPack } from "../src/services/context-pack";
import { ServiceError } from "../src/services/errors";
import { loadRecoveryContext, recoverExpiredLease, recoverExpiredLeases } from "../src/services/lease-recovery";
import { getAgentProfile, setAgentQuota } from "../src/services/rebalancer";
import * as wf from "../src/services/workflow";
import { harness, type Harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const withCode = (code: ServiceError["code"]) => expect.objectContaining({ name: "ServiceError", code });
const CP = { step: "rotas criadas", files_touched: ["src/api.ts"], decisions: ["usar D1"], next_steps: "validar entrada", branch: "feat/api", head_sha: "abc1234" };

afterEach(async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
});

/** A project whose task 1 is claimed by `holder`; returns the lease expiry to drive the clock. */
async function claimed(h: Harness, holder = "claude", task: wf.NewTaskInput = { title: "API", assignee: "claude" }) {
  const slug = uniqueSlug("cp");
  const { project } = await wf.createProject(h.env, { slug, name: "CP", tasks: [task] });
  const { lease } = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: holder, lease_ttl_sec: 60 });
  return { slug, projectId: project.id, taskId: lease.taskId, expiresAt: lease.leaseExpiresAt };
}

describe("validateCheckpoint", () => {
  it("accepts a full checkpoint and fills optional fields", () => {
    expect(validateCheckpoint(CP)).toEqual(CP);
    expect(validateCheckpoint({ step: "só o passo" })).toEqual({ step: "só o passo", files_touched: [], decisions: [], next_steps: null, branch: null, head_sha: null });
  });

  it.each([
    ["not an object", "x"],
    ["array", [CP]],
    ["missing step", { files_touched: [] }],
    ["empty step", { step: " " }],
    ["unknown field", { ...CP, secret: "x" }],
    ["files not array", { step: "s", files_touched: "a.ts" }],
    ["bad branch", { step: "s", branch: "feat x;rm" }],
    ["bad sha", { step: "s", head_sha: "XYZ" }],
  ])("rejects %s", (_label, raw) => {
    expect(() => validateCheckpoint(raw)).toThrow(expect.objectContaining({ code: "invalid_input" }));
  });

  it("enforces the 8 KB limit on the serialized checkpoint", () => {
    const decisions = Array.from({ length: 5 }, () => "d".repeat(1_900));
    expect(() => validateCheckpoint({ step: "s", decisions })).toThrow(new RegExp(`limit is ${MAX_CHECKPOINT_BYTES}`));
    expect(() => validateCheckpoint({ step: "s", decisions: decisions.slice(0, 4) })).not.toThrow();
  });
});

describe("heartbeat_task with checkpoint", () => {
  it("stores a valid checkpoint only after renewing the lease", async () => {
    const h = harness();
    const { slug, taskId } = await claimed(h);
    const beat = await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", checkpoint: CP });
    expect(beat.checkpointId).toBeGreaterThan(0);
    expect(await latestCheckpoint(h.env, taskId)).toMatchObject({ ...CP, agent: "claude" });
    const plain = await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    expect(plain.checkpointId).toBeNull();
  });

  it("refuses an invalid checkpoint without renewing the lease, and stores nothing for a non-holder", async () => {
    const h = harness();
    const { slug, taskId } = await claimed(h);
    const before = (await wf.getTaskById(h.env, taskId)).leaseExpiresAt;
    await expect(wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", checkpoint: { step: "s", x: 1 } })).rejects.toEqual(
      withCode("invalid_input"),
    );
    expect((await wf.getTaskById(h.env, taskId)).leaseExpiresAt).toBe(before);
    await expect(wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "codex", checkpoint: CP })).rejects.toEqual(withCode("conflict"));
    expect(await countCheckpoints(h.env, taskId)).toBe(0);
  });

  it(`keeps only the newest ${CHECKPOINTS_KEPT} checkpoints per task`, async () => {
    const h = harness();
    const { slug, taskId } = await claimed(h);
    for (let i = 1; i <= CHECKPOINTS_KEPT + 3; i++) {
      await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", checkpoint: { step: `passo ${i}` } });
    }
    expect(await countCheckpoints(h.env, taskId)).toBe(CHECKPOINTS_KEPT);
    expect((await latestCheckpoint(h.env, taskId))?.step).toBe(`passo ${CHECKPOINTS_KEPT + 3}`);
  });
});

describe("reactive handoff on lease expiry", () => {
  it("returns the task, hands it off from the last checkpoint, throttles the holder and reassigns", async () => {
    const h = harness();
    const { slug, projectId, taskId, expiresAt } = await claimed(h);
    await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", checkpoint: CP });
    const lease = (await wf.getTaskById(h.env, taskId)).leaseExpiresAt ?? expiresAt;

    expect((await h.coord.releaseExpiredLeases(lease - 1)).releasedTaskIds).not.toContain(taskId); // not yet
    const sweep = await h.coord.releaseExpiredLeases(lease + 1);
    expect(sweep.releasedTaskIds).toContain(taskId);

    expect(await wf.getTask(h.env, projectId, 1)).toMatchObject({ status: "PENDING", assignee: "codex", claimedBy: null, leaseExpiresAt: null });
    const [handoff] = await wf.listHandoffs(h.env, { taskId });
    expect(handoff).toMatchObject({ kind: "lease_expired", fromAgent: "claude", toAgent: "codex", filesTouched: ["src/api.ts"], nextSteps: "validar entrada" });
    expect(handoff?.summary).toContain("rotas criadas");
    expect(handoff?.summary).toContain("feat/api @ abc1234");
    expect((await getAgentProfile(h.env, "claude"))?.quotaStatus).toBe("throttled");
  });

  it("records exactly one handoff when sweeps race on the same lease", async () => {
    const h = harness();
    const { taskId, expiresAt } = await claimed(h);
    const lease = { taskId, holder: "claude", leaseExpiresAt: expiresAt };
    const results = await Promise.all([
      recoverExpiredLease(h.env, lease, expiresAt + 1),
      recoverExpiredLease(h.env, lease, expiresAt + 2),
      h.coord.releaseExpiredLeases(expiresAt + 3),
    ]);
    const winners = [results[0], results[1]].filter((r) => r !== null).length + (results[2].releasedTaskIds.includes(taskId) ? 1 : 0);
    expect(winners).toBe(1);
    expect(await wf.listHandoffs(h.env, { taskId })).toHaveLength(1);
    expect(await recoverExpiredLease(h.env, lease, expiresAt + 10)).toBeNull();
  });

  it("without a compatible agent the task stays PENDING without owner and shows in project_status", async () => {
    const h = harness();
    const { slug, taskId, expiresAt } = await claimed(h);
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    await h.coord.releaseExpiredLeases(expiresAt + 1);
    const [handoff] = await wf.listHandoffs(h.env, { taskId });
    expect(handoff).toMatchObject({ kind: "lease_expired", toAgent: "unassigned" });
    expect(handoff?.summary).toContain("sem checkpoint");
    const status = await wf.projectStatus(h.env, slug);
    expect(status.next).toEqual([expect.objectContaining({ seq: 1, assignee: null })]);
  });

  it("never downgrades an exhausted holder to throttled; light tasks can go to light agents", async () => {
    const h = harness();
    const { taskId, expiresAt } = await claimed(h, "codex", { title: "Docs", assignee: "codex", weight: "light" });
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    await setAgentQuota(h.env, { agent_id: "claude", quota_status: "exhausted" });
    await h.coord.releaseExpiredLeases(expiresAt + 1);
    expect((await wf.getTaskById(h.env, taskId)).assignee).toBe("antigravity");
    expect((await getAgentProfile(h.env, "codex"))?.quotaStatus).toBe("exhausted");
  });

  it("the next agent gets checkpoint and handoff on claim and in the context pack; claim sweeps first", async () => {
    const h = harness();
    const { slug, taskId, expiresAt } = await claimed(h);
    await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", checkpoint: CP });
    // Force expiry in D1 (the clock the claim-time sweep uses is real time).
    await env.DB.prepare("UPDATE tasks SET lease_expires_at = ?1 WHERE id = ?2").bind(Date.now() - 1_000, taskId).run();
    expect(expiresAt).toBeGreaterThan(0);

    await expect(wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" })).rejects.toEqual(withCode("forbidden"));
    const claim = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "codex" });
    expect(claim.task).toMatchObject({ status: "IN_PROGRESS", claimedBy: "codex" });
    expect(claim.checkpoint).toMatchObject({ step: "rotas criadas", agent: "claude" });
    expect(claim.handoff).toMatchObject({ kind: "lease_expired", fromAgent: "claude", toAgent: "codex" });

    const pack = await getContextPack(h.env, h.coord, { project_slug: slug, agent: "codex", task: 1, max_tokens: 4_000 });
    expect(pack.markdown).toContain("Último checkpoint (claude");
    expect(pack.markdown).toContain("Handoff [lease_expired] claude → codex");
  });
});

describe("lease sweep cost", () => {
  /** n light tasks claimed by `holder`, with leases expired at 1..n ms (older than anything else). */
  async function expiredBatch(h: Harness, n: number, holder = "codex", extra: wf.NewTaskInput[] = []) {
    const slug = uniqueSlug("sweep");
    const tasks = Array.from({ length: n }, (_, i) => ({ title: `T${i}`, assignee: holder, weight: "light" as const }));
    const { project } = await wf.createProject(h.env, { slug, name: "Sweep", tasks: [...tasks, ...extra] });
    const ids: number[] = [];
    for (let seq = 1; seq <= n; seq++) ids.push((await wf.claimTask(h.env, h.coord, { project_slug: slug, task: seq, agent: holder })).lease.taskId);
    await env.DB.batch(ids.map((id, i) => env.DB.prepare("UPDATE tasks SET lease_expires_at = ?1 WHERE id = ?2").bind(i + 1, id)));
    return { slug, projectId: project.id, ids };
  }

  /** The harness env with D1 statements counted. */
  function counted(h: Harness) {
    let prepared = 0;
    const db = { prepare: (sql: string) => (prepared++, env.DB.prepare(sql)), batch: (s: D1PreparedStatement[]) => env.DB.batch(s) } as unknown as D1Database;
    return { env: { ...h.env, DB: db }, prepared: () => prepared };
  }

  it("reads a batch with a fixed number of queries; only the per-lease writes grow", async () => {
    const h = harness();
    const perLease: number[] = [];
    for (const n of [2, 6]) {
      await expiredBatch(h, n);
      const c = counted(h);
      const batch = await recoverExpiredLeases(c.env, 1_000_000);
      expect(batch.failures).toEqual([]);
      expect(batch.recoveries.length).toBe(batch.found);
      perLease.push(c.prepared() - 3 * batch.found); // 3 write statements per recovered lease
    }
    expect(perLease[0]).toBe(perLease[1]);
  });

  it("a task completed between the lease scan and the context load is skipped, not a failure", async () => {
    const h = harness();
    const { ids } = await expiredBatch(h, 1);
    const lease = { taskId: ids[0]!, holder: "codex", leaseExpiresAt: 1 };
    const ctx = await loadRecoveryContext(h.env, []); // loaded without the task, as after a concurrent complete
    expect(await recoverExpiredLease(h.env, lease, 1_000_000, ctx)).toBeNull();
  });

  it("routes each lease in a batch with the load left by the previous ones", async () => {
    const h = harness();
    const { ids } = await expiredBatch(h, 2);
    await recoverExpiredLeases(h.env, 1_000_000);
    const owners = await Promise.all(ids.map(async (id) => (await wf.getTaskById(h.env, id)).assignee));
    expect(new Set(owners).size).toBe(2); // claude and antigravity, one each, not both to the first
    expect(owners).not.toContain("codex");
  });

  it("a claim clears at most INLINE_SWEEP_LIMIT expired leases; the alarm sweep takes the rest", async () => {
    const h = harness();
    const n = wf.INLINE_SWEEP_LIMIT + 3;
    const { slug, ids } = await expiredBatch(h, n, "codex", [{ title: "Trigger", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: n + 1, agent: "claude" });
    const status = async () => Promise.all(ids.map(async (id) => (await wf.getTaskById(h.env, id)).status));
    expect((await status()).filter((s) => s === "PENDING")).toHaveLength(wf.INLINE_SWEEP_LIMIT);
    await h.coord.releaseExpiredLeases();
    expect((await status()).every((s) => s === "PENDING")).toBe(true);
  });
});
