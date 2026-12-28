/** Task 2 of automacao-mcp: quota-exhausted report, release of held tasks and automatic re-routing. */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { ServiceError } from "../src/services/errors";
import { MAX_COOLDOWN_MS, MAX_QUOTA_ERROR, OMITTED_QUOTA_ERROR, reportQuotaExhausted } from "../src/services/quota-exhausted";
import { getAgentProfile, listAgentProfiles, setAgentQuota } from "../src/services/rebalancer";
import * as wf from "../src/services/workflow";
import { harness, type Harness } from "./fakes";
import { readTask, testSecrets, uniqueSlug } from "./helpers";

const withCode = (code: ServiceError["code"]) => expect.objectContaining({ name: "ServiceError", code });
const HOUR = 60 * 60 * 1000;
const CLAUDE_TOKEN = "claude-agent-token-0123456789abcdef-xyz";
const READER_TOKEN = "reader-token-distinct-0123456789abcdefgh";
let h: Harness;

const resetQuotas = async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
};
beforeEach(async () => {
  // The report covers every project of the family, so tasks left by another test would be moved too.
  await env.DB.prepare("DELETE FROM projects").run();
  await resetQuotas();
  h = harness();
});
afterEach(resetQuotas);

async function project(tasks: wf.NewTaskInput[]): Promise<{ slug: string; ids: number[] }> {
  const slug = uniqueSlug("quota");
  const created = await wf.createProject(h.env, { slug, name: "Quota", tasks });
  return { slug, ids: created.tasks.map((t) => t.id) };
}
const storedError = async (): Promise<string | null | undefined> =>
  (await env.DB.prepare("SELECT last_quota_error AS e FROM agent_profiles WHERE agent_id = 'claude'").first<{ e: string | null }>())?.e;
const claim = (slug: string, task: number, agent: string) => wf.claimTask(h.env, h.coord, { project_slug: slug, task, agent });

describe("reportQuotaExhausted", () => {
  it("records the cooldown and re-routes the held task, which the new agent can claim with the checkpoint", async () => {
    const { slug, ids } = await project([{ title: "API", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", checkpoint: { step: "rotas criadas" } });
    const cooldown = Date.now() + HOUR;

    const result = await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: cooldown, error: "429 usage limit" });

    expect(result.profile).toMatchObject({ agentId: "claude", quotaStatus: "exhausted", cooldownUntil: cooldown });
    expect(await storedError()).toBe("429 usage limit");
    expect(result.releasedTaskIds).toEqual(ids);
    expect(result.moved).toMatchObject([{ taskId: ids[0], from: "claude", to: "codex" }]);
    expect(await readTask(ids[0]!)).toEqual({ status: "PENDING", assignee: "codex", claimed_by: null, lease_expires_at: null });
    const next = await claim(slug, 1, "codex");
    expect(next.checkpoint).toMatchObject({ step: "rotas criadas" });
    expect(next.handoff).toMatchObject({ fromAgent: "claude", toAgent: "codex" });
  });

  it("releases every task held by the family and its subagents, and no one else's", async () => {
    const { slug, ids } = await project([
      { title: "A", assignee: "claude" }, { title: "B", assignee: "claude" }, { title: "C", assignee: "codex" }, { title: "D", assignee: "claude" },
    ]);
    await claim(slug, 1, "claude");
    await claim(slug, 2, "claude:tests");
    await claim(slug, 3, "codex");

    const result = await reportQuotaExhausted(h.env, h.coord, { agent: "claude:tests", cooldown_until: Date.now() + HOUR });

    expect(result.profile.agentId).toBe("claude");
    expect([...result.releasedTaskIds].sort()).toEqual([ids[0], ids[1]].sort());
    for (const i of [0, 1, 3]) expect(await readTask(ids[i]!)).toMatchObject({ status: "PENDING", assignee: "codex" });
    expect(await readTask(ids[2]!)).toMatchObject({ status: "IN_PROGRESS", claimed_by: "codex" });
  });

  it("does not mistake a family that shares a prefix or matches a LIKE wildcard", async () => {
    const { slug, ids } = await project([{ title: "A", assignee: "ab-c" , weight: "light" }, { title: "B", assignee: "abxc", weight: "light" }]);
    await claim(slug, 1, "ab-c");
    await claim(slug, 2, "abxc");
    await reportQuotaExhausted(h.env, h.coord, { agent: "ab_c", cooldown_until: Date.now() + HOUR });
    for (const id of ids) expect((await readTask(id)).status).toBe("IN_PROGRESS");
    await env.DB.prepare("DELETE FROM agent_profiles WHERE agent_id IN ('ab_c', 'ab-c', 'abxc')").run();
  });

  it("keeps the task queued for its owner when no eligible agent is available", async () => {
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    const { slug, ids } = await project([{ title: "Heavy", assignee: "claude", weight: "heavy" }]);
    await claim(slug, 1, "claude");

    const result = await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR });

    expect(result.moved).toEqual([]);
    expect(result.waiting).toEqual([{ taskId: ids[0], seq: 1, kind: "build", from: "claude" }]);
    expect(await readTask(ids[0]!)).toMatchObject({ status: "PENDING", assignee: "claude", claimed_by: null });
  });

  it("frees the holder's file locks and refuses its later completion", async () => {
    const { slug, ids } = await project([{ title: "A", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    await wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", path: "src/quota.ts" });
    await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR });
    expect(await h.coord.listFileLocks({ agent: "claude" })).toEqual([]);
    await expect(wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" })).rejects.toEqual(withCode("conflict"));
    await expect(wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "COMPLETE", report: "late" })).rejects.toBeInstanceOf(ServiceError);
    expect((await wf.getTaskById(h.env, ids[0]!)).status).toBe("PENDING");
  });

  it("can be repeated: the newest cooldown wins and nothing is moved twice", async () => {
    const { slug } = await project([{ title: "A", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR });
    const later = Date.now() + 2 * HOUR;
    const again = await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: later });
    expect(again).toMatchObject({ releasedTaskIds: [], moved: [], profile: { cooldownUntil: later } });
    expect(await storedError()).toBeNull();
  });

  it("leaves tasks in review alone", async () => {
    const { ids } = await project([{ title: "A", assignee: "claude" }]);
    await env.DB.prepare("UPDATE tasks SET status = 'REVIEW' WHERE id = ?1").bind(ids[0]).run();
    await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR });
    expect(await readTask(ids[0]!)).toMatchObject({ status: "REVIEW", assignee: "claude" });
  });

  it("never stores a credential from the provider message and bounds its length", async () => {
    const stored = async (error: string) => {
      await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR, error });
      return storedError();
    };
    for (const leaked of [`limit for ghp_${"a".repeat(36)}`, `${"x".repeat(MAX_QUOTA_ERROR)} ${testSecrets.MCP_AUTH_TOKEN}`]) {
      expect(await stored(leaked)).toBe(OMITTED_QUOTA_ERROR);
    }
    expect(await stored("y".repeat(MAX_QUOTA_ERROR + 50))).toHaveLength(MAX_QUOTA_ERROR);
  });

  it.each([
    ["missing", () => undefined],
    ["not a number", () => "tomorrow"],
    ["in the past", () => Date.now() - 1],
    ["in seconds", () => Math.floor(Date.now() / 1000) + 3600],
    ["too far", () => Date.now() + MAX_COOLDOWN_MS + HOUR],
  ])("rejects a cooldown that is %s without changing the profile", async (_label, value) => {
    await expect(reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: value() })).rejects.toEqual(withCode("invalid_input"));
    expect((await getAgentProfile(h.env, "claude"))?.quotaStatus).toBe("available");
  });

  it("set_agent_quota replaces the reported cooldown", async () => {
    await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR, error: "429" });
    const { profile } = await setAgentQuota(h.env, { agent_id: "claude", quota_status: "exhausted" });
    expect(profile).toMatchObject({ quotaStatus: "exhausted", cooldownUntil: null });
    expect(await storedError()).toBeNull();
  });
});

describe("review findings on the quota fallback", () => {
  const report = (agent = "claude", target: Harness = h) =>
    reportQuotaExhausted(target.env, target.coord, { agent, cooldown_until: Date.now() + HOUR });

  it("a family cannot claim during its reported cooldown, even when the claim had already read the task", async () => {
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    const { slug, ids } = await project([{ title: "A", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    const { profile } = await report();

    // Straight to the coordinator: what a claim that passed the service checks before the report does.
    expect(await h.coord.claimTask({ taskId: ids[0]!, agent: "claude:tests", expectedAssignee: "claude" })).toEqual({
      ok: false, reason: "quota_exhausted", cooldownUntil: profile.cooldownUntil,
    });
    await expect(claim(slug, 1, "claude")).rejects.toEqual(withCode("conflict"));
    expect((await readTask(ids[0]!)).status).toBe("PENDING");

    await env.DB.prepare("UPDATE agent_profiles SET cooldown_until = ?1 WHERE agent_id = 'claude'").bind(Date.now() - 1).run();
    expect((await claim(slug, 1, "claude")).task.status).toBe("IN_PROGRESS");
  });

  it("keeps a task whose PR is open with the family that owns the branch", async () => {
    const { slug, ids } = await project([{ title: "Rework", assignee: "claude" }, { title: "Held rework", assignee: "claude" }, { title: "No PR", assignee: "claude" }]);
    await env.DB.prepare("UPDATE tasks SET pr_url = 'https://github.com/acme/app/pull/12' WHERE id IN (?1, ?2)").bind(ids[0], ids[1]).run();
    await claim(slug, 2, "claude");

    const result = await report();

    expect(result.moved.map((m) => m.taskId)).toEqual([ids[2]]);
    expect(result.waiting.map((w) => w.taskId)).toEqual([ids[0], ids[1]]);
    for (const id of [ids[0]!, ids[1]!]) expect(await readTask(id)).toMatchObject({ status: "PENDING", assignee: "claude" });
  });

  it("stores the provider message but never returns it", async () => {
    const opaque = "limit reached for service credential Zx81-opaque-value";
    const result = await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR, error: opaque });
    expect(await storedError()).toBe(opaque);
    expect(JSON.stringify([result, await listAgentProfiles(h.env), await getAgentProfile(h.env, "claude")])).not.toContain("Zx81");
  });

  it("does not hand a task to a family that ran out after being chosen, and picks another one", async () => {
    const { slug, ids } = await project([{ title: "Light", assignee: "claude", weight: "light" }]);
    await claim(slug, 1, "claude");
    let raced = false;
    // Exhausts the chosen family right before the first reassignment is written.
    const DB = new Proxy(env.DB, {
      get(db, key) {
        if (key === "prepare") {
          return (sql: string) => {
            if (sql.includes("'rebalance'")) raced = true;
            return db.prepare(sql);
          };
        }
        if (key === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (raced) await db.prepare("UPDATE agent_profiles SET quota_status = 'exhausted' WHERE agent_id = 'codex'").run();
            return db.batch(statements);
          };
        }
        const value: unknown = Reflect.get(db, key, db);
        return typeof value === "function" ? value.bind(db) : value;
      },
    });

    const result = await report("claude", { ...h, env: { ...h.env, DB } });

    expect(raced).toBe(true);
    expect(result.moved.map((m) => m.to)).not.toContain("codex");
    expect((await readTask(ids[0]!)).assignee).toBe("antigravity");
  });

  it("reports a failed lock cleanup, and repeating the report frees the files for the new holder", async () => {
    const { slug } = await project([{ title: "A", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    const lock = (agent: string) => wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent, path: "src/quota.ts" });
    await lock("claude");
    const coord = { ...h.coord, releaseTaskFileLocks: async () => { throw new Error("rpc down"); } };

    expect((await reportQuotaExhausted(h.env, coord, { agent: "claude", cooldown_until: Date.now() + HOUR })).locksReleased).toBe(false);
    await claim(slug, 1, "codex");
    expect(await lock("codex")).toMatchObject({ ok: false, reason: "conflict", conflict: { holderAgent: "claude" } });

    expect((await report()).locksReleased).toBe(true);
    expect(await lock("codex")).toMatchObject({ ok: true });
  });
});

describe("POST /api/agents/:id/quota-exhausted", () => {
  async function post(id: string, body: unknown, token: string | null = CLAUDE_TOKEN, method = "POST"): Promise<Response> {
    const ctx = createExecutionContext();
    const request = new Request(`https://devflow.test/api/agents/${id}/quota-exhausted`, {
      method,
      headers: { "Content-Type": "application/json", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
      ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const workerEnv = { ...h.env, MCP_AGENT_TOKENS: JSON.stringify({ claude: CLAUDE_TOKEN }), MCP_READ_ONLY_TOKEN: READER_TOKEN };
    const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], workerEnv, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  const valid = () => ({ cooldownUntil: Date.now() + HOUR, error: "429" });

  it.each([["its own family", CLAUDE_TOKEN], ["the operator", testSecrets.MCP_AUTH_TOKEN]])("lets %s report and re-routes the task", async (_who, token) => {
    const { slug, ids } = await project([{ title: "A", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    const body = valid();
    const res = await post("claude", body, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true, error: null, data: { profile: { quotaStatus: "exhausted", cooldownUntil: body.cooldownUntil }, releasedTaskIds: ids, moved: [{ to: "codex" }] },
    });
  });

  it("refuses other families, read-only and missing credentials without changing anything", async () => {
    expect((await post("codex", valid())).status).toBe(403);
    expect((await post("claude", valid(), READER_TOKEN)).status).toBe(403);
    expect((await post("claude", valid(), null)).status).toBe(401);
    for (const id of ["claude", "codex"]) expect((await getAgentProfile(h.env, id))?.quotaStatus).toBe("available");
  });

  it("validates method, path and body", async () => {
    expect((await post("claude", null, CLAUDE_TOKEN, "GET")).status).toBe(405);
    expect((await post("%E0%A4%A", valid())).status).toBe(404);
    for (const body of ["{", {}, { cooldownUntil: "x" }, { ...valid(), extra: 1 }, { cooldownUntil: 1 }]) {
      expect((await post("claude", body)).status).toBe(400);
    }
    expect((await post("claude", { ...valid(), error: "x".repeat(70_000) })).status).toBe(413);
  });
});
