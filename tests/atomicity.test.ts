/** v3 task 6: complete_task, split_task and rebalance stay consistent when a step fails or races. */
import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { AppEnv } from "../src/env";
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
  const slug = uniqueSlug("atom");
  const { project: p } = await wf.createProject(h.env, { slug, name: "Atomicity", tasks });
  return { slug, projectId: p.id };
}

/** Coordinator whose file-lock cleanup always fails (DO unavailable). */
function brokenLocks(h: Harness): wf.CoordinatorApi {
  return {
    ...h.coord,
    releaseTaskLease: async () => {
      throw new Error("coordinator unavailable");
    },
    releaseTaskFileLocks: async () => {
      throw new Error("coordinator unavailable");
    },
  };
}

/** D1 wrapper that runs `before` right before the first matching batch, to stage a concurrent change. */
function beforeBatch(
  db: D1Database,
  before: (db: D1Database) => Promise<void>,
  matches: (stmts: D1PreparedStatement[]) => boolean = () => true,
): D1Database {
  let fired = false;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "batch") {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (stmts: D1PreparedStatement[]) => {
        if (!fired && matches(stmts)) {
          fired = true;
          await before(target);
        }
        return target.batch(stmts);
      };
    },
  });
}

const withDb = (h: Harness, db: D1Database): AppEnv => ({ ...h.env, DB: db });

describe("complete_task", () => {
  it("clears the lease in the same write and tolerates a coordinator failure", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "Feature", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });

    const done = await wf.completeTask(h.env, brokenLocks(h), {
      project_slug: slug,
      task: 1,
      agent: "claude",
      status: "REVIEW",
      report: "x",
      pr_url: PR,
    });
    expect(done).toMatchObject({ status: "REVIEW", claimedBy: null, leaseExpiresAt: null, implementedBy: "claude" });
  });
});

describe("split_task", () => {
  it("keeps the parent's lease when the split write loses a race", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Epic", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const racing = beforeBatch(h.env.DB, async (db) => {
      await db.prepare("UPDATE tasks SET updated_at = updated_at + 1 WHERE project_id = ?1 AND seq_num = 1").bind(projectId).run();
    });

    await expect(
      splitTask(withDb(h, racing), h.coord, { project_slug: slug, task: 1, agent: "claude", subtasks: [{ title: "Part", assignee: "codex" }] }),
    ).rejects.toEqual(withCode("conflict"));
    expect(await wf.getTask(h.env, projectId, 1)).toMatchObject({ status: "IN_PROGRESS", claimedBy: "claude" });
  });

  it("numbers children inside the transaction, so a concurrent insert does not collide", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Epic", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const racing = beforeBatch(h.env.DB, async (db) => {
      // Another split took seq 2 after this one read the task list.
      await db.prepare("INSERT INTO tasks (project_id, seq_num, title) VALUES (?1, 2, 'concurrent')").bind(projectId).run();
    });

    const { children } = await splitTask(withDb(h, racing), h.coord, {
      project_slug: slug,
      task: 1,
      agent: "claude",
      subtasks: [{ title: "A", assignee: "codex" }, { title: "B", assignee: "codex" }],
    });
    expect(children.map((c) => c.seq)).toEqual([3, 4]);
  });

  it("succeeds even when the lock cleanup fails after the write", async () => {
    const h = harness();
    const { slug } = await project(h, [{ title: "Epic", assignee: "claude" }]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const { parent } = await splitTask(h.env, brokenLocks(h), {
      project_slug: slug,
      task: 1,
      agent: "claude",
      subtasks: [{ title: "Part", assignee: "codex" }],
    });
    expect(parent).toMatchObject({ status: "BLOCKED", claimedBy: null, leaseExpiresAt: null });
  });
});

describe("rebalance", () => {
  it("moves the task and records its handoff in one transaction", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Build", assignee: "codex" }]);
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    // The handoff insert fails: the assignee change must roll back with it.
    const failing = new Proxy(h.env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) =>
            sql.includes("INSERT INTO task_handoffs") ? { bind: () => target.prepare("SELECT * FROM missing_handoff_table") } : target.prepare(sql);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(rebalanceTasks(withDb(h, failing), { project_slug: slug })).rejects.toThrow(/missing_handoff_table/);
    const task = await wf.getTask(h.env, projectId, 1);
    expect(task.assignee).toBe("codex");
    expect(await wf.listHandoffs(h.env, { taskId: task.id })).toEqual([]);

    const result = await rebalanceTasks(h.env, { project_slug: slug });
    expect(result.moved.map((m) => [m.seq, m.to])).toEqual([[1, "claude"]]);
    expect((await wf.listHandoffs(h.env, { taskId: task.id })).map((x) => [x.fromAgent, x.toAgent, x.kind])).toEqual([["codex", "claude", "rebalance"]]);
  });

  it("writes no handoff when the move loses a race", async () => {
    const h = harness();
    const { slug, projectId } = await project(h, [{ title: "Build", assignee: "codex" }]);
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    // The move batch is the one with two statements (reassignment + handoff).
    const racing = beforeBatch(
      h.env.DB,
      async (db) => {
        await db.prepare("UPDATE tasks SET status = 'IN_PROGRESS', claimed_by = 'codex' WHERE project_id = ?1").bind(projectId).run();
      },
      (stmts) => stmts.length === 2,
    );

    const result = await rebalanceTasks(withDb(h, racing), { project_slug: slug });
    expect(result.moved).toEqual([]);
    const task = await wf.getTask(h.env, projectId, 1);
    expect(task).toMatchObject({ assignee: "codex", claimedBy: "codex" });
    expect(await wf.listHandoffs(h.env, { taskId: task.id })).toEqual([]);
  });
});
