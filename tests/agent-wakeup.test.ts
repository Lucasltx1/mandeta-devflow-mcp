import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import type { AppEnv } from "../src/env";
import { V3_MAINTENANCE_CRON } from "../src/services/artifact-maintenance";
import { wakeAgents } from "../src/services/wake-agents";
import { setAgentQuota } from "../src/services/rebalancer";
import * as wf from "../src/services/workflow";
import { harness } from "./fakes";
import { readTask, uniqueSlug } from "./helpers";

const HOUR = 60 * 60 * 1000;
const h = harness();

async function profile(agent: string, quota: "available" | "throttled" | "exhausted", cooldown: number | null, error: string | null, updatedAt = Date.now()) {
  await env.DB.prepare("UPDATE agent_profiles SET quota_status = ?1, cooldown_until = ?2, last_quota_error = ?3, updated_at = ?4 WHERE agent_id = ?5")
    .bind(quota, cooldown, error, updatedAt, agent).run();
}

async function project(tasks: wf.NewTaskInput[]) {
  const slug = uniqueSlug("wake");
  const created = await wf.createProject(h.env, { slug, name: "Wake", tasks });
  return { slug, ids: created.tasks.map((task) => task.id) };
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM projects").run();
  for (const agent of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id: agent, quota_status: "available" });
});

describe("wakeAgents", () => {
  it("restores only exhausted families whose cooldown expired and clears their error", async () => {
    const now = Date.now();
    await profile("claude", "exhausted", now - 1, "usage_limit");
    await profile("codex", "exhausted", now + HOUR, "rate_limit");
    await profile("antigravity", "exhausted", null, "unknown");

    const result = await wakeAgents(h.env);

    expect(result.restored).toContain("claude");
    expect(result.restored).not.toContain("codex");
    expect(result.restored).not.toContain("antigravity");
    expect(await env.DB.prepare("SELECT quota_status AS s, cooldown_until AS c, last_quota_error AS e FROM agent_profiles WHERE agent_id = 'claude'").first())
      .toEqual({ s: "available", c: null, e: null });
    expect(await env.DB.prepare("SELECT quota_status AS s, cooldown_until AS c, last_quota_error AS e FROM agent_profiles WHERE agent_id = 'codex'").first())
      .toEqual({ s: "exhausted", c: now + HOUR, e: "rate_limit" });
    expect(await env.DB.prepare("SELECT quota_status AS s, cooldown_until AS c, last_quota_error AS e FROM agent_profiles WHERE agent_id = 'antigravity'").first())
      .toEqual({ s: "exhausted", c: null, e: "unknown" });
  });

  it("does not change throttled profiles, including an old throttle", async () => {
    const old = Date.now() - HOUR;
    await profile("claude", "throttled", null, null, old);

    await wakeAgents(h.env);

    expect(await env.DB.prepare("SELECT quota_status AS s, updated_at AS u FROM agent_profiles WHERE agent_id = 'claude'").first())
      .toEqual({ s: "throttled", u: old });
  });

  it("does not move a pending task owned by a throttled family", async () => {
    const { ids } = await project([{ title: "Waiting", assignee: "claude", weight: "light" }]);
    await profile("claude", "throttled", null, null, Date.now() - HOUR);

    await wakeAgents(h.env);

    expect((await readTask(ids[0]!)).assignee).toBe("claude");
  });

  it("does not move a pending task from an exhausted family without a cooldown", async () => {
    const { ids } = await project([{ title: "Waiting", assignee: "claude", weight: "light" }]);
    await profile("claude", "exhausted", null, "usage_limit");

    await wakeAgents(h.env);

    expect((await readTask(ids[0]!)).assignee).toBe("claude");
  });

  it("does not assign unassigned work when no family is waiting for a cooldown", async () => {
    const { ids } = await project([{ title: "Waiting", assignee: null, weight: "light" }]);

    await wakeAgents(h.env);

    expect((await readTask(ids[0]!)).assignee).toBeNull();
  });

  it("does not move blocked work from an exhausted family without a cooldown", async () => {
    const { ids } = await project([{ title: "Blocked", assignee: "claude", weight: "light" }]);
    await env.DB.prepare("UPDATE tasks SET status = 'BLOCKED' WHERE id = ?1").bind(ids[0]).run();
    await profile("claude", "exhausted", null, "usage_limit");

    await wakeAgents(h.env);

    expect((await readTask(ids[0]!)).assignee).toBe("claude");
  });

  it("moves pending heavy work from an active cooldown to a family whose cooldown expired", async () => {
    const { slug, ids } = await project([
      { title: "Waiting", assignee: "claude", weight: "heavy" },
      { title: "Working", assignee: "claude", weight: "heavy" },
      { title: "PR owner", assignee: "claude", weight: "heavy" },
    ]);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 2, agent: "claude" });
    await env.DB.prepare("UPDATE tasks SET pr_url = 'https://github.com/acme/repo/pull/7' WHERE id = ?1").bind(ids[2]).run();
    await profile("claude", "exhausted", Date.now() + HOUR, "usage_limit");
    await profile("codex", "exhausted", Date.now() - 1, "rate_limit");

    const result = await wakeAgents(h.env);

    expect(result.restored).toContain("codex");
    expect(result.rebalance.moved.map(({ from, to }) => [from, to])).toContainEqual(["claude", "codex"]);
    expect((await readTask(ids[0]!)).assignee).toBe("codex");
    expect(await readTask(ids[1]!)).toMatchObject({ status: "IN_PROGRESS", assignee: "claude", claimed_by: "claude" });
    expect(await readTask(ids[2]!)).toMatchObject({ status: "PENDING", assignee: "claude", claimed_by: null });
  });

  it("can run twice without additional task moves", async () => {
    const { ids } = await project([{ title: "Waiting", assignee: "claude", weight: "heavy" }]);
    await profile("claude", "exhausted", Date.now() + HOUR, "usage_limit");
    await profile("codex", "exhausted", Date.now() - 1, "rate_limit");

    const first = await wakeAgents(h.env);
    const second = await wakeAgents(h.env);

    expect(first.restored).toContain("codex");
    expect(first.rebalance.moved).toHaveLength(1);
    expect(second.restored).toEqual([]);
    expect(second.rebalance.moved).toEqual([]);
    expect((await readTask(ids[0]!)).assignee).toBe("codex");
  });

  it("does not clear a newer quota report that arrives before the conditional update", async () => {
    const old = Date.now() - 1;
    const fresh = Date.now() + HOUR;
    await profile("claude", "exhausted", old, "usage_limit");
    let injected = false;
    const racingDb = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare") return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("UPDATE agent_profiles") || !sql.includes("quota_status = 'available'")) return statement;
          const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => new Proxy(stmt, {
            get(inner, method) {
              if (method === "bind") return (...args: unknown[]) => wrap(inner.bind(...args));
              if (method === "all" && !injected) return async (...args: Parameters<typeof inner.all>) => {
                injected = true;
                await profile("claude", "exhausted", fresh, "rate_limit");
                return inner.all(...args);
              };
              const value: unknown = Reflect.get(inner, method, inner);
              return typeof value === "function" ? value.bind(inner) : value;
            },
          });
          return wrap(statement);
        };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await wakeAgents({ ...h.env, DB: racingDb });

    expect(await env.DB.prepare("SELECT quota_status AS s, cooldown_until AS c, last_quota_error AS e FROM agent_profiles WHERE agent_id = 'claude'").first())
      .toEqual({ s: "exhausted", c: fresh, e: "rate_limit" });
  });

  it("propagates wakeup failures", async () => {
    const failingDb = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare") return (sql: string) => {
          if (sql.includes("UPDATE agent_profiles") && sql.includes("quota_status = 'available'")) throw new Error("database unavailable");
          return target.prepare(sql);
        };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(wakeAgents({ ...h.env, DB: failingDb })).rejects.toThrow("database unavailable");
  });
});

it("keeps maintenance running and surfaces a wakeup failure on the existing scheduled trigger", async () => {
  const ctx = createExecutionContext();
  let maintenanceStarted = false;
  const failingDb = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => {
        if (sql.includes("UPDATE agent_profiles") && sql.includes("quota_status = 'available'")) throw new Error("database unavailable");
        if (sql.includes("INSERT INTO job_leases")) maintenanceStarted = true;
        return target.prepare(sql);
      };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await worker.scheduled(createScheduledController({ cron: V3_MAINTENANCE_CRON, scheduledTime: new Date("2026-12-22T10:17:00Z") }), { ...h.env, DB: failingDb } as AppEnv, ctx);
  await expect(waitOnExecutionContext(ctx)).rejects.toThrow("database unavailable");
  expect(maintenanceStarted).toBe(true);
});
