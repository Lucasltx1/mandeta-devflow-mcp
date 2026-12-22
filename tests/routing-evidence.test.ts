/** Outside the live queue, families that have shown they can run work are suggested before idle registrations. */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configureAgentProfile, pollExecutor, rebalanceTasks, recommendAgents, setAgentQuota, type AgentRecommendation } from "../src/services/rebalancer";
import { recoverExpiredLeases } from "../src/services/lease-recovery";
import { reviewTask, type PullRequestPort } from "../src/services/review";
import * as wf from "../src/services/workflow";
import { harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const noPulls: PullRequestPort = {
  getPullRequestHead: async () => {
    throw new Error("no PR expected");
  },
  commentPr: async () => {
    throw new Error("no PR expected");
  },
};

const IDLE = "aaa-idle";
const LIVE = "zzz-live";

const register = (agent_id: string) =>
  configureAgentProfile(env, { agent_id, display_name: agent_id, capabilities: ["ui", "docs"], routing_enabled: true, priority_order: 1 });

const docsRanking = async (): Promise<string[]> =>
  ((await recommendAgents(env, { capability: "docs", weight: "light", limit: 10 })) as AgentRecommendation[]).map((r) => r.agentId);

/** antigravity delivered one task and still has another open, so load alone would rank it last. */
async function antigravityWithHistory(): Promise<string> {
  const slug = uniqueSlug("evidence");
  await wf.createProject(env, {
    slug,
    name: "Evidence",
    tasks: [
      { title: "Done", assignee: "antigravity", weight: "light" },
      { title: "Open", assignee: "antigravity", weight: "light" },
      { title: "Screen", assignee: "codex", weight: "light", kind: "ui" },
    ],
  });
  await env.DB.prepare(
    `UPDATE tasks SET status = 'COMPLETE', implemented_by = 'antigravity:docs'
      WHERE seq_num = 1 AND project_id = (SELECT id FROM projects WHERE slug = ?1)`,
  ).bind(slug).run();
  return slug;
}

beforeEach(async () => {
  await register(IDLE);
});

afterEach(async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
  await env.DB.batch([
    env.DB.prepare("DELETE FROM executor_presence"),
    env.DB.prepare("DELETE FROM agent_profiles WHERE agent_id IN (?1, ?2)").bind(IDLE, LIVE),
  ]);
});

describe("routing by evidence", () => {
  it("recommends a family with completed work before one that never ran", async () => {
    await antigravityWithHistory();
    expect(await docsRanking()).toEqual(["antigravity", IDLE]);
  });

  it("counts a live executor as evidence, and stops when its presence expires", async () => {
    await register(LIVE);
    const slug = await antigravityWithHistory();
    await pollExecutor(env, slug, LIVE, true);
    expect(await docsRanking()).toEqual([LIVE, "antigravity", IDLE]);

    await env.DB.prepare("UPDATE executor_presence SET expires_at = 1").run();
    expect(await docsRanking()).toEqual(["antigravity", IDLE, LIVE]);
  });

  it("still offers a family without evidence when nobody else can take the work", async () => {
    await antigravityWithHistory();
    await setAgentQuota(env, { agent_id: "antigravity", quota_status: "exhausted" });
    expect(await docsRanking()).toEqual([IDLE]);
  });

  it("does not count work waiting for review as load, until changes are requested", async () => {
    const project_slug = uniqueSlug("review-load");
    await wf.createProject(env, { slug: project_slug, name: "Load", tasks: [{ title: "T", assignee: "codex" }] });
    const openTasks = async () =>
      ((await recommendAgents(env, { capability: "build", weight: "heavy", limit: 10 })) as AgentRecommendation[]).find((r) => r.agentId === "codex")?.openTasks ?? 0;
    const setStatus = (status: string) =>
      env.DB.prepare("UPDATE tasks SET status = ?2 WHERE project_id = (SELECT id FROM projects WHERE slug = ?1)").bind(project_slug, status).run();
    await setStatus("COMPLETE");
    const others = await openTasks();

    const added: Record<string, number> = {};
    for (const status of ["PENDING", "IN_PROGRESS", "BLOCKED", "REVIEW"]) {
      await setStatus(status);
      added[status] = (await openTasks()) - others;
    }
    expect(added).toEqual({ PENDING: 1, IN_PROGRESS: 1, BLOCKED: 1, REVIEW: 0 });

    const h = harness();
    await reviewTask(h.env, noPulls, { project_slug, task: 1, agent: "claude", verdict: "CHANGES_REQUESTED", feedback: "Add the test." });
    expect((await openTasks()) - others).toBe(1);
  });

  it("rebalances to a family with completed work", async () => {
    const h = harness();
    const slug = await antigravityWithHistory();
    await setAgentQuota(env, { agent_id: "codex", quota_status: "exhausted" });
    const { moved } = await rebalanceTasks(h.env, { project_slug: slug });
    expect(moved.map((m) => [m.seq, m.to])).toEqual([[3, "antigravity"]]);
  });

  it("hands an expired lease to a family with completed work", async () => {
    const h = harness();
    const slug = await antigravityWithHistory();
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 3, agent: "codex" });
    await env.DB.prepare("UPDATE tasks SET lease_expires_at = 1 WHERE claimed_by = 'codex'").run();
    const { recoveries } = await recoverExpiredLeases(h.env, Date.now());
    expect(recoveries.map((r) => r.to)).toEqual(["antigravity"]);
  });

  it("prefers a proven builder to an idle docs family for a documentation-only task", async () => {
    const h = harness();
    const slug = uniqueSlug("evidence-docs");
    await wf.createProject(env, {
      slug,
      name: "Docs",
      tasks: [
        { title: "Done", assignee: "claude" },
        { title: "Readme", assignee: "codex", weight: "light", files: ["README.md"] },
      ],
    });
    await env.DB.prepare("UPDATE tasks SET status = 'COMPLETE' WHERE seq_num = 1 AND project_id = (SELECT id FROM projects WHERE slug = ?1)").bind(slug).run();
    for (const agent_id of ["codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "exhausted" });
    const { moved } = await rebalanceTasks(h.env, { project_slug: slug });
    expect(moved.map((m) => [m.seq, m.to])).toEqual([[2, "claude"]]);
  });
});
