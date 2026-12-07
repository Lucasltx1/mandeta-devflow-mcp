/** v3 task 3: state-machine guards for handoff, reset, assignee changes and rebalance. */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { ServiceError } from "../src/services/errors";
import { rebalanceTasks, setAgentQuota } from "../src/services/rebalancer";
import { splitTask } from "../src/services/split";
import * as wf from "../src/services/workflow";
import { harness, type Harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const PR = "https://github.com/acme/app/pull/42";
const withCode = (code: ServiceError["code"]) => expect.objectContaining({ name: "ServiceError", code });

afterEach(async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
});

async function project(h: Harness, tasks: wf.NewTaskInput[]): Promise<{ slug: string; projectId: number }> {
  const slug = uniqueSlug("sm");
  const { project: p } = await wf.createProject(h.env, { slug, name: "State machine", tasks });
  return { slug, projectId: p.id };
}

describe("handoff_task status guard", () => {
  it("refuses a task in REVIEW, so the implementer cannot skip the review", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Feature", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "REVIEW", report: "x", pr_url: PR });

    await expect(
      wf.handoffTask(h.env, h.coord, { project_slug: slug, task: 1, from_agent: "claude", to_agent: "codex", summary: "x" }),
    ).rejects.toEqual(withCode("conflict"));
    expect(await wf.getTask(h.env, projectId, 1)).toMatchObject({ status: "REVIEW", assignee: "claude" });
  });

  it("refuses a BLOCKED split parent with open children", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Epic", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: [{ title: "Part", assignee: "codex" }] });

    await expect(
      wf.handoffTask(h.env, h.coord, { project_slug: slug, task: 1, from_agent: "claude", to_agent: "codex", summary: "x" }),
    ).rejects.toEqual(withCode("conflict"));
    expect((await wf.getTask(h.env, projectId, 1)).status).toBe("BLOCKED");
  });

  it("still hands off PENDING and IN_PROGRESS tasks", async () => {
    const h = harness();
    const { slug } = await project(h, [
      { title: "Pending", assignee: "claude" },
      { title: "Running", assignee: "claude" },
    ]);
    const pending = await wf.handoffTask(h.env, h.coord, { project_slug: slug, task: 1, from_agent: "claude", to_agent: "codex", summary: "x" });
    expect(pending.task).toMatchObject({ status: "PENDING", assignee: "codex" });

    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 2, agent: "claude" });
    const running = await wf.handoffTask(h.env, h.coord, { project_slug: slug, task: 2, from_agent: "claude", to_agent: "codex", summary: "x" });
    expect(running.task).toMatchObject({ status: "PENDING", assignee: "codex", claimedBy: null });
  });
});

describe("update_task reset", () => {
  it("clears the review state of a task sent back from REVIEW", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Feature", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "REVIEW", report: "x", pr_url: PR });
    await env.DB.prepare("UPDATE tasks SET review_feedback = 'fix it', review_rounds = 1, reviewed_at = 1 WHERE project_id = ?1 AND seq_num = 1")
      .bind(projectId)
      .run();

    const reset = await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, reset: true });
    expect(reset).toMatchObject({ status: "PENDING", claimedBy: null, report: null, reviewFeedback: null, reviewRounds: 0, implementedBy: null });
    const row = await env.DB.prepare("SELECT reviewed_at FROM tasks WHERE id = ?1").bind(reset.id).first<{ reviewed_at: number | null }>();
    expect(row?.reviewed_at).toBeNull();
  });

  it("releases the claimant's file locks and clears the lease", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "Feature", assignee: "claude", files: ["a.ts"] }]);
    const { task } = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await h.coord.acquireFileLock({ path: "a.ts", agent: "claude", taskId: task.id });

    // The cleanup runs only after the reset is stored (a rejected reset keeps the locks; see atomicity.test.ts).
    const holderAtCleanup: (string | null)[] = [];
    const coord: wf.CoordinatorApi = {
      ...h.coord,
      releaseTaskFileLocks: async (input) => {
        holderAtCleanup.push((await wf.getTask(h.env, task.projectId, 1)).claimedBy);
        return h.coord.releaseTaskFileLocks(input);
      },
    };
    const reset = await wf.updateTask(h.env, coord, { project_slug: slug, task: 1, reset: true });
    expect(reset).toMatchObject({ status: "PENDING", claimedBy: null, leaseExpiresAt: null });
    expect(holderAtCleanup).toEqual([null]);
    expect(await h.coord.listFileLocks()).toEqual([]);
  });

  it("fails with conflict when the task changed after it was read", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Feature", assignee: "claude" }]);
    const racing: Harness = {
      ...h,
      env: {
        ...h.env,
        DB: new Proxy(h.env.DB, {
          get(target, prop, receiver) {
            if (prop !== "prepare") return Reflect.get(target, prop, receiver);
            return (sql: string) => {
              // A concurrent claim lands in the same millisecond: updated_at does not change.
              if (sql.startsWith("UPDATE tasks SET") && sql.includes("status = ?")) {
                return {
                  bind: (...args: unknown[]) => ({
                    run: async () => {
                      await target
                        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', claimed_by = 'claude' WHERE project_id = ?1")
                        .bind(projectId)
                        .run();
                      return target.prepare(sql).bind(...args).run();
                    },
                  }),
                };
              }
              return target.prepare(sql);
            };
          },
        }),
      },
    };
    await expect(wf.updateTask(racing.env, racing.coord, { project_slug: slug, task: 1, reset: true })).rejects.toEqual(withCode("conflict"));
    expect(await wf.getTask(h.env, projectId, 1)).toMatchObject({ status: "IN_PROGRESS", claimedBy: "claude" });
  });
});

describe("update_task assignee change", () => {
  it("is refused while the task is claimed", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Feature", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await expect(wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, assignee: "codex" })).rejects.toEqual(withCode("conflict"));
    expect((await wf.getTask(h.env, projectId, 1)).assignee).toBe("claude");
  });

  it("is allowed together with reset, which drops the claim", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "Feature", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const moved = await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, assignee: "codex", reset: true });
    expect(moved).toMatchObject({ assignee: "codex", status: "PENDING", claimedBy: null });
  });
});

describe("rebalance and split parents", () => {
  it("never moves a BLOCKED parent whose children are still open", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Epic", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await splitTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: [{ title: "Part", assignee: "codex" }] });

    await setAgentQuota(h.env, { agent_id: "claude", quota_status: "exhausted" });
    const result = await rebalanceTasks(h.env, { project_slug: slug });
    expect(result.moved.map((m) => m.seq)).not.toContain(1);
    expect((await wf.getTask(h.env, projectId, 1)).assignee).toBe("claude");
  });
});
