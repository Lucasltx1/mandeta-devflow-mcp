import assert from "node:assert/strict";
import { test } from "node:test";
import { handleAgents } from "../src/routes/agents.ts";
import { handleDashboard } from "../src/routes/dashboard.ts";
import { createD1RoutingStore, handleRoute } from "../src/routes/route.ts";
import { completeImplementation } from "../src/routes/tasks.ts";
import { quotaPeriod, resetDailyQuota } from "../src/services/quota.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const yesterday = "2026-12-08";
const today = "2026-12-09";
const dayClock = () => new Date("2026-12-08T21:00:00-03:00");
const headers = { Authorization: "Bearer test-admin-token" };

function fixture() {
  const db = new FakeD1();
  const state = new Map<string, string>();
  const env = {
    DB: db, ADMIN_TOKEN: "test-admin-token",
    STATE: { put: async (key: string, value: string) => { state.set(key, value); } },
  } as unknown as WorkerEnv;
  const insert = db.db.prepare(`
    INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota, used_quota, quota_period)
    VALUES (?1, ?1, ?2, '["crud"]', 'heavy', 2, 2, ?3)
  `);
  const seed = (id: string, family: string, period: string | null = yesterday) => insert.run(id, family, period);
  const quota = (id: string) => ({
    ...db.db.prepare("SELECT used_quota, quota_period FROM agents WHERE id = ?").get(id),
  });
  return { db, state, env, seed, quota };
}

test("daily reset uses the UTC date, initializes legacy rows with empty KV, and preserves same-day reservations", async () => {
  const { env, state, seed, quota } = fixture();
  seed("implementer", "codex");
  seed("legacy", "claude", null);
  seed("current", "antigravity", today);
  assert.equal(state.size, 0);
  assert.equal(quotaPeriod(dayClock), today);
  await resetDailyQuota(env, dayClock);
  assert.equal(state.get("quota_period"), today);
  assert.deepEqual(quota("legacy"), { used_quota: 0, quota_period: today });
  assert.deepEqual(quota("implementer"), { used_quota: 0, quota_period: today });
  assert.deepEqual(quota("current"), { used_quota: 2, quota_period: today });

  assert.equal(await createD1RoutingStore(env.DB, today).reserveQuota("implementer"), true);
  await resetDailyQuota(env, dayClock);
  assert.deepEqual(quota("implementer"), { used_quota: 1, quota_period: today });
});

test("POST /route and dashboard use today's effective quota before cron, even with a current KV marker", async () => {
  const { env, state, seed, quota } = fixture();
  seed("a-current", "codex", today);
  seed("b-stale", "claude");
  state.set("quota_period", today);

  const dashboard = await handleDashboard(new Request("http://worker/dashboard/data", { headers }), env, dayClock);
  assert.deepEqual((await dashboard.json()).agents.map((agent) => agent.used_quota), [2, 0]);
  const result = await handleRoute(new Request("http://worker/route", {
    method: "POST", headers, body: JSON.stringify({ title: "Daily", kind: "crud", weight: "light" }),
  }), env, undefined, dayClock);
  assert.equal(result.status, 201);
  assert.equal((await result.json()).implementer.id, "b-stale");
  assert.deepEqual(quota("b-stale"), { used_quota: 1, quota_period: today });
});

test("review assignment debits the new period before cron and remains idempotent", async () => {
  const { db, env, state, seed, quota } = fixture();
  seed("implementer", "codex");
  seed("reviewer", "claude");
  state.set("quota_period", yesterday);
  db.db.prepare(`
    INSERT INTO tasks (id, title, kind, weight, status, assignee_id)
    VALUES ('task', 'Daily', 'crud', 'light', 'assigned', 'implementer')
  `).run();
  for (let i = 0; i < 2; i++) {
    const result = await completeImplementation(env.DB, "task", null, dayClock);
    assert.deepEqual(await result.json(), { task_id: "task", status: "in_review", reviewer_id: "reviewer" });
  }
  await resetDailyQuota(env, dayClock);
  assert.deepEqual(quota("reviewer"), { used_quota: 1, quota_period: today });
});

test("overlapping reset and reservation preserve usage in both write orders and ignore old releases", async () => {
  for (const resetFirst of [true, false]) {
    const { env, seed, quota } = fixture();
    seed("agent", "codex");
    const oldStore = createD1RoutingStore(env.DB, yesterday);
    const store = createD1RoutingStore(env.DB, today);
    const reset = () => resetDailyQuota(env, dayClock);
    const reserve = () => store.reserveQuota("agent");
    const earlyReset = resetFirst ? reset() : undefined;
    const reservation = reserve();
    const [reserved] = await Promise.all([reservation, earlyReset ?? reset()]);
    assert.equal(reserved, true);
    assert.equal(await oldStore.reserveQuota("agent"), false);
    await oldStore.releaseQuota("agent");
    assert.deepEqual(quota("agent"), { used_quota: 1, quota_period: today });
  }
});

test("administrative updates preserve a stale period unless they explicitly set today's usage", async () => {
  const { env, seed, quota } = fixture();
  seed("agent", "codex");
  const update = (usage: { used_quota?: number }) => handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({
      id: "agent", family: "codex", specialties: ["crud"], max_weight: "heavy", daily_quota: 2, ...usage,
    }),
  }), env, dayClock);
  assert.equal((await (await update({})).json()).used_quota, 0);
  assert.deepEqual(quota("agent"), { used_quota: 2, quota_period: yesterday });
  assert.equal((await (await update({ used_quota: 1 })).json()).used_quota, 1);
  await resetDailyQuota(env, dayClock);
  assert.deepEqual(quota("agent"), { used_quota: 1, quota_period: today });
});

test("POST /agents with a lagging clock does not overwrite a newer period's quota", async () => {
  const { env, seed, quota } = fixture();
  seed("ahead", "codex", today);
  const response = await handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({
      id: "ahead", family: "codex", specialties: ["crud"], max_weight: "heavy", daily_quota: 2, used_quota: 0,
    }),
  }), env, () => new Date(`${yesterday}T12:00:00Z`));
  assert.equal(response.status, 200);
  assert.deepEqual(quota("ahead"), { used_quota: 2, quota_period: today });

  await handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({
      id: "ahead", family: "codex", specialties: ["crud"], max_weight: "heavy", daily_quota: 2, used_quota: 0,
    }),
  }), env, dayClock);
  assert.deepEqual(quota("ahead"), { used_quota: 0, quota_period: today });
});
