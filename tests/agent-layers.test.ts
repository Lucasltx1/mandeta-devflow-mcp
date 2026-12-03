/** Task 17: agent tiers, task weight, probation review and split_task (docs/SPEC.md v2). */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { ServiceError } from "../src/services/errors";
import { getAgentProfile, rebalanceTasks, setAgentQuota, setAgentTier } from "../src/services/rebalancer";
import { reviewTask, type PullRequestPort } from "../src/services/review";
import { MAX_SUBTASKS, splitTask } from "../src/services/split";
import { agentFamily, agentTier, canTake } from "../src/services/tiers";
import * as wf from "../src/services/workflow";
import { harness, type Harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const withCode = (code: ServiceError["code"]) => expect.objectContaining({ name: "ServiceError", code });
const noPulls: PullRequestPort = {
  getPullRequestHead: async () => {
    throw new Error("no PR expected");
  },
  commentPr: async () => {
    throw new Error("no PR expected");
  },
};

// Profiles are global to the D1 instance: restore quotas and tiers touched here.
afterEach(async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
  await setAgentTier(env, { agent_id: "antigravity", tier: "light" });
  await setAgentTier(env, { agent_id: "grok", tier: "probation" });
});

async function project(h: Harness, tasks: wf.NewTaskInput[]): Promise<{ slug: string; projectId: number }> {
  const slug = uniqueSlug("tier");
  const { project: p } = await wf.createProject(h.env, { slug, name: "Tiers", tasks });
  return { slug, projectId: p.id };
}

const sub = (title: string, extra: Record<string, unknown> = {}) => ({ title, ...extra });

describe("tiers", () => {
  it("derives the family and maps tier x weight", async () => {
    expect(agentFamily("claude:tests")).toBe("claude");
    expect(agentFamily("codex.reviewer")).toBe("codex");
    expect(canTake("heavy", "heavy")).toBe(true);
    expect(canTake("light", "heavy")).toBe(false);
    expect(canTake("probation", "light")).toBe(true);
    expect(await agentTier(env, "claude:tests")).toBe("heavy");
    expect(await agentTier(env, "antigravity")).toBe("light");
    expect(await agentTier(env, "never-seen-agent")).toBe("probation");
  });

  it("set_agent_tier sets the family tier, keeps built-in capabilities and validates input", async () => {
    const profile = await setAgentTier(env, { agent_id: "grok:fast", tier: "light" });
    expect(profile).toMatchObject({ agentId: "grok", tier: "light" });
    await setAgentTier(env, { agent_id: "antigravity", tier: "probation" });
    expect(await getAgentProfile(env, "antigravity")).toMatchObject({ tier: "probation", capabilities: ["ui", "docs", "build"] });
    await expect(setAgentTier(env, { agent_id: "grok", tier: "admin" })).rejects.toEqual(withCode("invalid_input"));
    await expect(setAgentTier(env, { agent_id: "", tier: "heavy" })).rejects.toEqual(withCode("invalid_input"));
  });

  it("new tasks are heavy unless declared light; update_task changes the weight", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "A" }, { title: "B", weight: "light" }]);
    expect((await wf.getTask(h.env, projectId, 1)).weight).toBe("heavy");
    expect((await wf.getTask(h.env, projectId, 2)).weight).toBe("light");
    await expect(wf.createProject(h.env, { slug: uniqueSlug("bad"), name: "x", tasks: [{ title: "A", weight: "medium" }] })).rejects.toEqual(
      withCode("invalid_input"),
    );
    expect((await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, weight: "light" })).weight).toBe("light");
  });
});

describe("routing by tier", () => {
  it("light and probation agents cannot claim heavy tasks; auto-claim skips them", async () => {
    const h = harness();
    const { slug } = await project(h, [
      { title: "Heavy", assignee: "antigravity" },
      { title: "Light", assignee: "antigravity", weight: "light" },
      { title: "Grok heavy", assignee: "grok" },
    ]);
    await expect(wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "antigravity" })).rejects.toEqual(withCode("forbidden"));
    const auto = await wf.claimTask(h.env, h.coord, { project_slug: slug, agent: "antigravity" });
    expect(auto.task).toMatchObject({ seq: 2, status: "IN_PROGRESS", claimedBy: "antigravity" });
    await expect(wf.claimTask(h.env, h.coord, { project_slug: slug, agent: "grok" })).rejects.toEqual(withCode("not_found"));
    await expect(wf.claimTask(h.env, h.coord, { project_slug: slug, task: 3, agent: "grok" })).rejects.toEqual(withCode("forbidden"));
  });

  it("handoff refuses a heavy task to a light agent", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Heavy", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await expect(
      wf.handoffTask(h.env, h.coord, { project_slug: slug, task: 1, from_agent: "claude", to_agent: "antigravity", summary: "x" }),
    ).rejects.toEqual(withCode("forbidden"));
    expect((await wf.getTask(h.env, projectId, 1)).claimedBy).toBe("claude");
  });

  it("rebalance never moves a heavy task to a light agent", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [
      { title: "Heavy build", assignee: "codex" },
      { title: "Light build", assignee: "codex", weight: "light" },
    ]);
    await setAgentQuota(h.env, { agent_id: "claude", quota_status: "exhausted" });
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    const result = await rebalanceTasks(h.env, { project_slug: slug });
    expect(result.moved.map((m) => [m.seq, m.to])).toEqual([[2, "antigravity"]]);
    expect(result.unassignable.map((u) => u.seq)).toEqual([1]);
    expect((await wf.getTask(h.env, projectId, 1)).assignee).toBe("codex");
  });
});

describe("probation", () => {
  it("COMPLETE without a PR goes to REVIEW and only a heavy agent of another family closes it", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Light", assignee: "grok", weight: "light" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "grok" });
    const done = await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "grok", status: "COMPLETE", report: "feito" });
    expect(done).toMatchObject({ status: "REVIEW", implementedBy: "grok" });

    await setAgentTier(env, { agent_id: "antigravity", tier: "light" });
    await expect(reviewTask(h.env, noPulls, { project_slug: slug, task: 1, agent: "antigravity", verdict: "APPROVED" })).rejects.toEqual(
      withCode("forbidden"),
    );
    await expect(reviewTask(h.env, noPulls, { project_slug: slug, task: 1, agent: "grok:other", verdict: "APPROVED" })).rejects.toEqual(
      withCode("forbidden"),
    );
    const ok = await reviewTask(h.env, noPulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED" });
    expect(ok).toMatchObject({ task: { status: "COMPLETE" }, comment: null });
    expect((await wf.getTask(h.env, projectId, 1)).status).toBe("COMPLETE");
  });

  it("a light (non-probation) agent may still complete directly", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "Light", assignee: "antigravity", weight: "light" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "antigravity" });
    const done = await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "antigravity", status: "COMPLETE", report: "ok" });
    expect(done.status).toBe("COMPLETE");
  });
});

describe("split_task", () => {
  it("splits into light children, blocks the parent and resumes it when every child is COMPLETE", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Epic", assignee: "claude" }, { title: "After", assignee: "claude", depends_on: [1] }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const { parent, children } = await splitTask(h.env, h.coord, {
      project_slug: slug,
      task: 1,
      agent: "claude",
      subtasks: [sub("Part A", { assignee: "antigravity" }), sub("Part B", { assignee: "grok" })],
    });
    expect(parent).toMatchObject({ status: "BLOCKED", assignee: "claude", claimedBy: null });
    expect(children.map((c) => [c.seq, c.weight, c.parentTaskId, c.status])).toEqual([
      [3, "light", parent.id, "PENDING"],
      [4, "light", parent.id, "PENDING"],
    ]);

    await expect(wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, reset: true })).rejects.toEqual(withCode("conflict"));
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 3, agent: "antigravity" });
    await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 3, agent: "antigravity", status: "COMPLETE", report: "a" });
    expect((await wf.getTask(h.env, projectId, 1)).status).toBe("BLOCKED");

    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 4, agent: "grok" });
    await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 4, agent: "grok", status: "COMPLETE", report: "b" });
    expect((await wf.getTask(h.env, projectId, 1)).status).toBe("BLOCKED"); // grok's child is in REVIEW
    await reviewTask(h.env, noPulls, { project_slug: slug, task: 4, agent: "codex", verdict: "APPROVED" });
    expect(await wf.getTask(h.env, projectId, 1)).toMatchObject({ status: "PENDING", assignee: "claude" });

    const resumed = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    expect(resumed.task.status).toBe("IN_PROGRESS");
  });

  it("refuses non-heavy agents, too many children, grandchildren, a second split and non-owners", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "Epic", assignee: "claude" }, { title: "Other", assignee: "codex" }]);
    await expect(splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "antigravity", subtasks: [sub("x")] })).rejects.toEqual(
      withCode("forbidden"),
    );
    const tooMany = Array.from({ length: MAX_SUBTASKS + 1 }, (_, i) => sub(`p${i}`));
    await expect(splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: tooMany })).rejects.toEqual(
      withCode("invalid_input"),
    );
    await expect(splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: [] })).rejects.toEqual(
      withCode("invalid_input"),
    );
    await expect(splitTask(h.env, h.coord, { project_slug: slug, task: 2, agent: "claude", subtasks: [sub("x")] })).rejects.toEqual(
      withCode("forbidden"),
    );
    await expect(
      splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: [sub("x", { depends_on: [1] })] }),
    ).rejects.toEqual(withCode("invalid_input"));
    await expect(
      splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: [sub("x", { weight: "heavy", assignee: "antigravity" })] }),
    ).rejects.toEqual(withCode("invalid_input"));

    const exact = Array.from({ length: MAX_SUBTASKS }, (_, i) => sub(`p${i}`, { assignee: "claude" }));
    const { children } = await splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: exact });
    expect(children).toHaveLength(MAX_SUBTASKS);
    const child = children[0]!;
    await expect(splitTask(h.env, h.coord, { project_slug: slug, task: child.seq, agent: "claude", subtasks: [sub("y")] })).rejects.toEqual(
      withCode("invalid_input"),
    );
    await expect(splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: [sub("z")] })).rejects.toEqual(
      withCode("conflict"),
    );
  });
});
