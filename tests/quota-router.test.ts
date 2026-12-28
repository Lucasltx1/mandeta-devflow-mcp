/** Task 2 of automacao-mcp: quota-exhausted report, release of held tasks and automatic re-routing. */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { ServiceError } from "../src/services/errors";
import { MAX_COOLDOWN_MS, MAX_QUOTA_ERROR, OMITTED_QUOTA_ERROR, reportQuotaExhausted } from "../src/services/quota-exhausted";
import { getAgentProfile, setAgentQuota } from "../src/services/rebalancer";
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
const claim = (slug: string, task: number, agent: string) => wf.claimTask(h.env, h.coord, { project_slug: slug, task, agent });

describe("reportQuotaExhausted", () => {
  it("records the cooldown and re-routes the held task, which the new agent can claim with the checkpoint", async () => {
    const { slug, ids } = await project([{ title: "API", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    await wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", checkpoint: { step: "rotas criadas" } });
    const cooldown = Date.now() + HOUR;

    const result = await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: cooldown, error: "429 usage limit" });

    expect(result.profile).toMatchObject({ agentId: "claude", quotaStatus: "exhausted", cooldownUntil: cooldown, lastQuotaError: "429 usage limit" });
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
    const { slug } = await project([{ title: "A", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    await wf.acquireTaskFileLock(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", path: "src/quota.ts" });
    await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR });
    expect(await h.coord.listFileLocks({ agent: "claude" })).toEqual([]);
    await expect(wf.heartbeatTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" })).rejects.toEqual(withCode("conflict"));
  });

  it("can be repeated: the newest cooldown wins and nothing is moved twice", async () => {
    const { slug } = await project([{ title: "A", assignee: "claude" }]);
    await claim(slug, 1, "claude");
    await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR });
    const later = Date.now() + 2 * HOUR;
    const again = await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: later });
    expect(again).toMatchObject({ releasedTaskIds: [], moved: [], profile: { cooldownUntil: later, lastQuotaError: null } });
  });

  it("leaves tasks in review alone", async () => {
    const { ids } = await project([{ title: "A", assignee: "claude" }]);
    await env.DB.prepare("UPDATE tasks SET status = 'REVIEW' WHERE id = ?1").bind(ids[0]).run();
    await reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR });
    expect(await readTask(ids[0]!)).toMatchObject({ status: "REVIEW", assignee: "claude" });
  });

  it("never stores a credential from the provider message and bounds its length", async () => {
    const report = (error: string) => reportQuotaExhausted(h.env, h.coord, { agent: "claude", cooldown_until: Date.now() + HOUR, error });
    for (const leaked of [`limit for ghp_${"a".repeat(36)}`, `${"x".repeat(MAX_QUOTA_ERROR)} ${testSecrets.MCP_AUTH_TOKEN}`]) {
      expect((await report(leaked)).profile.lastQuotaError).toBe(OMITTED_QUOTA_ERROR);
    }
    expect((await report("y".repeat(MAX_QUOTA_ERROR + 50))).profile.lastQuotaError).toHaveLength(MAX_QUOTA_ERROR);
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
    expect(profile).toMatchObject({ quotaStatus: "exhausted", cooldownUntil: null, lastQuotaError: null });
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
