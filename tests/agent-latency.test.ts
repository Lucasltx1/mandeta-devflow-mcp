/** Work time per family: recorded from claim to delivery, shown by agent_stats, used as a routing tie-break. */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recoverExpiredLeases } from "../src/services/lease-recovery";
import { configureAgentProfile, pollExecutor, pickTarget, recommendAgents, setAgentQuota, type AgentRecommendation } from "../src/services/rebalancer";
import { agentStats } from "../src/services/stats";
import * as wf from "../src/services/workflow";
import { harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const MINUTE = 60_000;
const FAST = "aaa-fast";
const SLOW = "aaa-slow";

const runs = async () =>
  (await env.DB.prepare("SELECT agent_family AS family, weight, finished_at - started_at AS ms FROM task_runs ORDER BY id").all<{ family: string; weight: string; ms: number }>()).results;

async function record(family: string, weight: "light" | "heavy", minutes: readonly number[]): Promise<void> {
  if (minutes.length === 0) return;
  const slug = uniqueSlug("runs");
  await wf.createProject(env, { slug, name: "Runs", tasks: [{ title: "T", assignee: "claude" }] });
  const task = await env.DB.prepare("SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id WHERE p.slug = ?1").bind(slug).first<{ id: number }>();
  await env.DB.batch(
    minutes.map((m) =>
      env.DB.prepare("INSERT INTO task_runs (task_id, agent_family, weight, started_at, finished_at) VALUES (?1, ?2, ?3, 0, ?4)").bind(task?.id, family, weight, m * MINUTE),
    ),
  );
}

const backdateClaim = (agent: string, minutes: number) =>
  env.DB.prepare("UPDATE tasks SET claimed_at = claimed_at - ?2 WHERE claimed_by = ?1").bind(agent, minutes * MINUTE).run();

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare("DELETE FROM task_runs"), env.DB.prepare("DELETE FROM executor_presence")]);
});

describe("recording", () => {
  async function claimed(agent = "codex:tests", weight: "light" | "heavy" = "heavy") {
    const h = harness();
    const project_slug = uniqueSlug("latency");
    await wf.createProject(env, { slug: project_slug, name: "Latency", tasks: [{ title: "T", assignee: agent, weight }] });
    const ref = { project_slug, task: 1, agent };
    await wf.claimTask(h.env, h.coord, ref);
    return { h, ref };
  }

  it("records the time from claim to delivery under the family, and a renewal does not restart it", async () => {
    const { h, ref } = await claimed();
    await backdateClaim(ref.agent, 30);
    await wf.claimTask(h.env, h.coord, ref);
    await wf.completeTask(h.env, h.coord, { ...ref, status: "REVIEW", report: "done" });

    const [run, ...rest] = await runs();
    expect(rest).toEqual([]);
    expect(run).toMatchObject({ family: "codex", weight: "heavy" });
    expect(run?.ms).toBeGreaterThanOrEqual(30 * MINUTE);
    expect(run?.ms).toBeLessThan(31 * MINUTE);
  });

  it("counts a rework round apart, without the time spent in review", async () => {
    const { h, ref } = await claimed();
    await backdateClaim(ref.agent, 30);
    await wf.completeTask(h.env, h.coord, { ...ref, status: "REVIEW", report: "done" });
    await env.DB.prepare("UPDATE tasks SET status = 'PENDING' WHERE project_id = (SELECT id FROM projects WHERE slug = ?1)").bind(ref.project_slug).run();
    await wf.claimTask(h.env, h.coord, ref);
    await wf.completeTask(h.env, h.coord, { ...ref, status: "REVIEW", report: "again" });
    expect((await runs()).map((run) => run.ms >= 30 * MINUTE)).toEqual([true, false]);
  });

  it("records nothing for BLOCKED, for an expired lease or for a refused completion", async () => {
    const blocked = await claimed();
    await wf.completeTask(blocked.h.env, blocked.h.coord, { ...blocked.ref, status: "BLOCKED", report: "stuck" });
    const refused = await claimed();
    await expect(wf.completeTask(refused.h.env, refused.h.coord, { ...refused.ref, agent: "claude", status: "REVIEW", report: "x" })).rejects.toThrow();
    await env.DB.prepare("UPDATE tasks SET lease_expires_at = 1 WHERE claimed_by = ?1").bind(refused.ref.agent).run();
    await recoverExpiredLeases(refused.h.env, Date.now());
    expect(await runs()).toEqual([]);
  });

  it("records nothing when the claim is older than the measurement", async () => {
    const { h, ref } = await claimed();
    await env.DB.prepare("UPDATE tasks SET claimed_at = NULL WHERE claimed_by = ?1").bind(ref.agent).run();
    await wf.claimTask(h.env, h.coord, ref);
    await wf.completeTask(h.env, h.coord, { ...ref, status: "REVIEW", report: "done" });
    expect(await runs()).toEqual([]);
  });
});

describe("agent_stats", () => {
  it("shows the median per weight, and null without runs", async () => {
    await record("codex", "heavy", [10, 500, 20, 40]);
    const [stats] = await agentStats(env, { agent: "codex" });
    expect(stats?.workTime).toEqual({ light: { runs: 0, medianMs: null }, heavy: { runs: 4, medianMs: 30 * MINUTE } });
  });

  it("lists a measured family that has no profile and no task of its own", async () => {
    await record("ghost", "light", [5]);
    expect((await agentStats(env)).map((s) => s.agent)).toContain("ghost");
  });

  it("uses only the latest runs, so an old slow period fades", async () => {
    await record("codex", "light", [...Array<number>(20).fill(300), ...Array<number>(20).fill(5)]);
    const [stats] = await agentStats(env, { agent: "codex" });
    expect(stats?.workTime.light).toEqual({ runs: 20, medianMs: 5 * MINUTE });
  });
});

describe("routing", () => {
  const ranking = async (extra: object = {}) =>
    ((await recommendAgents(env, { capability: "docs", weight: "light", limit: 10, ...extra })) as AgentRecommendation[]).map((r) => r.agentId).filter((id) => id === FAST || id === SLOW);

  // SLOW has the better priority, so it leads unless its work time counts against it.
  beforeEach(async () => {
    for (const [agent_id, priority_order] of [[SLOW, 1], [FAST, 2]] as const) {
      await configureAgentProfile(env, { agent_id, display_name: agent_id, capabilities: ["docs"], routing_enabled: true, priority_order });
    }
  });
  afterEach(async () => {
    // Open tasks count as load in the next test's ranking.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM tasks WHERE assignee IN (?1, ?2)").bind(FAST, SLOW),
      env.DB.prepare("DELETE FROM agent_profiles WHERE agent_id IN (?1, ?2)").bind(FAST, SLOW),
    ]);
  });

  it("puts a clearly slower family after the others, in the shortlist and in the live queue", async () => {
    await record(FAST, "light", [20, 20, 20]);
    await record(SLOW, "light", [90, 90, 90]);
    expect(await ranking()).toEqual([FAST, SLOW]);

    const project_slug = uniqueSlug("live");
    await wf.createProject(env, { slug: project_slug, name: "Live", tasks: [] });
    for (const family of [FAST, SLOW]) await pollExecutor(env, project_slug, family, true);
    expect(await ranking({ project_slug })).toEqual([FAST, SLOW]);
  });

  it("dispatches a waiting task to the faster family", async () => {
    await record(FAST, "light", [20, 20, 20]);
    await record(SLOW, "light", [90, 90, 90]);
    const project_slug = uniqueSlug("poll");
    await wf.createProject(env, { slug: project_slug, name: "Poll", tasks: [{ title: "Readme", weight: "light", files: ["README.md"] }] }, true);
    await pollExecutor(env, project_slug, SLOW, true);
    expect((await pollExecutor(env, project_slug, FAST)).ready).toEqual([1]);
  });

  it("compares only families that can take the task", async () => {
    const GONE = "aaa-gone";
    await configureAgentProfile(env, { agent_id: GONE, display_name: GONE, capabilities: ["docs"], routing_enabled: true });
    await setAgentQuota(env, { agent_id: GONE, quota_status: "exhausted" });
    await record(GONE, "light", [10, 10, 10]);
    await record(FAST, "light", [40, 40, 40]);
    await record(SLOW, "light", [150, 150, 150]);
    const order = await ranking();
    await env.DB.prepare("DELETE FROM agent_profiles WHERE agent_id = ?1").bind(GONE).run();
    expect(order).toEqual([FAST, SLOW]);
  });

  it("does not measure the candidates against the family that is losing the task", () => {
    const profile = (agentId: string, priorityOrder: number, minutes: number) => ({
      agentId, priorityOrder, displayName: agentId, capabilities: ["build"], quotaStatus: "available" as const, tier: "light" as const,
      maxContextTokens: null, routingEnabled: true, updatedAt: 0,
      workTime: { light: { runs: 3, medianMs: minutes * MINUTE }, heavy: { runs: 0, medianMs: null } },
    });
    const profiles = [profile("owner", 1, 10), profile(SLOW, 2, 150), profile(FAST, 3, 40)];
    expect(pickTarget({ files: [], assignee: "owner", kind: "build", weight: "light" }, profiles, new Map())?.agentId).toBe(FAST);
  });

  it.each([
    ["a small difference", [20, 20, 20], [40, 40, 40]],
    ["too few runs", [20, 20, 20], [900, 900]],
    ["nobody to compare with", [], [900, 900, 900]],
    ["a family that claims only when the work is done", [0, 0, 0], [25, 25, 25]],
  ])("keeps the usual order with %s", async (_case, fast, slow) => {
    await record(FAST, "light", fast);
    await record(SLOW, "light", slow);
    expect(await ranking()).toEqual([SLOW, FAST]);
  });

  it("does not hold heavy work against a family when the task is light", async () => {
    await record(FAST, "light", [20, 20, 20]);
    await record(SLOW, "light", [20, 20, 20]);
    await record(FAST, "heavy", [20, 20, 20]);
    await record(SLOW, "heavy", [900, 900, 900]);
    expect(await ranking()).toEqual([SLOW, FAST]);
  });

  it("still prefers the lower load", async () => {
    await record(FAST, "light", [20, 20, 20]);
    await record(SLOW, "light", [90, 90, 90]);
    await wf.createProject(env, { slug: uniqueSlug("load"), name: "Load", tasks: [{ title: "Open", assignee: FAST, weight: "light" }] });
    expect(await ranking()).toEqual([SLOW, FAST]);
  });
});

describe("time without a live lease", () => {
  async function expired() {
    const h = harness();
    const project_slug = uniqueSlug("expired");
    await wf.createProject(env, { slug: project_slug, name: "Expired", tasks: [{ title: "T", assignee: "codex" }] });
    const ref = { project_slug, task: 1, agent: "codex" };
    const { task } = await wf.claimTask(h.env, h.coord, ref);
    await env.DB.prepare("UPDATE tasks SET claimed_at = claimed_at - ?2, lease_expires_at = 1 WHERE id = ?1").bind(task.id, 30 * MINUTE).run();
    return { h, ref, taskId: task.id };
  }

  it("records nothing when the operator delivers after the lease ran out", async () => {
    const { h, ref } = await expired();
    expect((await wf.completeTask(h.env, h.coord, { ...ref, status: "REVIEW", report: "done" })).status).toBe("REVIEW");
    expect(await runs()).toEqual([]);
  });

  it("starts again when the holder claims its own expired lease", async () => {
    const { h, ref, taskId } = await expired();
    expect((await h.coord.claimTask({ taskId, agent: "codex" })).ok).toBe(true);
    await wf.completeTask(h.env, h.coord, { ...ref, status: "REVIEW", report: "done" });
    const [run] = await runs();
    expect(run?.ms).toBeLessThan(MINUTE);
  });
});
