import assert from "node:assert/strict";
import { test } from "node:test";
import { handleAgents } from "../src/routes/agents.ts";
import { handleDashboard } from "../src/routes/dashboard.ts";
import { createD1RoutingStore, handleRoute } from "../src/routes/route.ts";
import { completeImplementation } from "../src/routes/tasks.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const today = "2026-12-09";
const clock = () => new Date(`${today}T12:00:00Z`);
const headers = { Authorization: "Bearer test-admin-token" };

function fixture() {
  const db = new FakeD1();
  const env = { DB: db, ADMIN_TOKEN: "test-admin-token" } as unknown as WorkerEnv;
  const seed = (id: string, family: string, dailyQuota = 3, used = 0, period: string | null = today) =>
    db.db.prepare(`
      INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota, used_quota, quota_period)
      VALUES (?1, ?1, ?2, '["crud"]', 'heavy', ?3, ?4, ?5)
    `).run(id, family, dailyQuota, used, period);
  const history = (id: string) => db.db.prepare(
    "SELECT period, used, daily_limit FROM quotas WHERE agent_id = ? ORDER BY period",
  ).all(id).map((row) => ({ ...row }));
  const live = (id: string) => ({
    ...db.db.prepare("SELECT used_quota, quota_period FROM agents WHERE id = ?").get(id),
  });
  return { db, env, seed, history, live };
}

test("a reservation records today's usage in the same transaction", async () => {
  const { env, seed, history } = fixture();
  seed("a", "codex");
  const store = createD1RoutingStore(env.DB, today);
  assert.equal(await store.reserveQuota("a"), true);
  assert.equal(await store.reserveQuota("a"), true);
  assert.deepEqual(history("a"), [{ period: today, used: 2, daily_limit: 3 }]);
});

test("a refused reservation does not touch the history", async () => {
  const { env, seed, history } = fixture();
  seed("full", "codex", 1, 1);
  assert.equal(await createD1RoutingStore(env.DB, today).reserveQuota("full"), false);
  assert.deepEqual(history("full"), []);
});

test("a release lowers the recorded usage, and an old-period release does nothing", async () => {
  const { env, seed, history } = fixture();
  seed("a", "codex");
  const store = createD1RoutingStore(env.DB, today);
  await store.reserveQuota("a");
  await store.reserveQuota("a");
  await store.releaseQuota("a");
  assert.deepEqual(history("a"), [{ period: today, used: 1, daily_limit: 3 }]);
  await createD1RoutingStore(env.DB, "2026-12-08").releaseQuota("a");
  assert.deepEqual(history("a"), [{ period: today, used: 1, daily_limit: 3 }]);
});

test("the first debit of a new day starts a new history row and keeps the old one", async () => {
  const { db, env, seed, history } = fixture();
  seed("a", "codex", 3, 2, "2026-12-08");
  db.db.prepare("INSERT INTO quotas (agent_id, period, used, daily_limit) VALUES ('a', '2026-12-08', 2, 3)").run();
  assert.equal(await createD1RoutingStore(env.DB, today).reserveQuota("a"), true);
  assert.deepEqual(history("a"), [
    { period: "2026-12-08", used: 2, daily_limit: 3 },
    { period: today, used: 1, daily_limit: 3 },
  ]);
});

test("a reviewer debit records the reviewer's usage only when the review is awarded", async () => {
  const { db, env, seed, history } = fixture();
  seed("impl", "codex");
  seed("rev", "claude");
  db.db.prepare(`
    INSERT INTO tasks (id, title, kind, weight, status, assignee_id)
    VALUES ('t', 't', 'crud', 'light', 'assigned', 'impl')
  `).run();
  const first = await completeImplementation(env.DB, "t", null, clock);
  assert.equal((await first.json()).reviewer_id, "rev");
  await completeImplementation(env.DB, "t", null, clock);
  assert.deepEqual(history("rev"), [{ period: today, used: 1, daily_limit: 3 }]);
});

test("POST /route records the implementer's and reviewer's usage", async () => {
  const { env, seed, history, live } = fixture();
  seed("impl", "codex");
  seed("rev", "claude");
  const response = await handleRoute(new Request("http://worker/route", {
    method: "POST", headers, body: JSON.stringify({ title: "x", kind: "crud", weight: "light" }),
  }), env, undefined, clock);
  assert.equal(response.status, 201);
  const body = await response.json();
  for (const id of [body.implementer.id, body.reviewer?.id].filter(Boolean)) {
    assert.deepEqual(history(id), [{ period: today, used: live(id).used_quota, daily_limit: 3 }]);
  }
});

test("an administrative usage or limit change is mirrored in today's row", async () => {
  const { env, seed, history } = fixture();
  seed("a", "codex");
  const response = await handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({ id: "a", family: "codex", specialties: ["crud"], max_weight: "heavy", daily_quota: 5, used_quota: 2 }),
  }), env, clock);
  assert.equal(response.status, 200);
  assert.deepEqual(history("a"), [{ period: today, used: 2, daily_limit: 5 }]);
});

test("a refused administrative update (family change with work in progress) leaves the history alone", async () => {
  const { db, env, seed, history } = fixture();
  seed("a", "codex");
  db.db.prepare(`
    INSERT INTO tasks (id, title, kind, weight, status, assignee_id)
    VALUES ('t', 't', 'crud', 'light', 'assigned', 'a')
  `).run();
  const response = await handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({ id: "a", family: "claude", specialties: ["crud"], max_weight: "heavy", daily_quota: 5, used_quota: 2 }),
  }), env, clock);
  assert.equal(response.status, 409);
  assert.deepEqual(history("a"), []);
});

test("concurrent reservations keep history and live usage equal", async () => {
  const { env, seed, history, live } = fixture();
  seed("a", "codex", 5);
  const store = createD1RoutingStore(env.DB, today);
  const results = await Promise.all(Array.from({ length: 8 }, () => store.reserveQuota("a")));
  assert.equal(results.filter(Boolean).length, 5);
  assert.deepEqual(history("a"), [{ period: today, used: live("a").used_quota, daily_limit: 5 }]);
  assert.equal(live("a").used_quota, 5);
});

test("dashboard returns at most the last 7 days of history per agent", async () => {
  const { db, env, seed } = fixture();
  seed("a", "codex");
  const insert = db.db.prepare("INSERT INTO quotas (agent_id, period, used, daily_limit) VALUES ('a', ?, ?, 3)");
  for (let day = 1; day <= 9; day++) insert.run(`2026-12-0${day}`, day % 3);
  const response = await handleDashboard(new Request("http://worker/dashboard/data", { headers }), env, clock);
  const { quota_history } = await response.json();
  assert.deepEqual(quota_history.map((row: { period: string }) => row.period),
    ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"]);
  assert.deepEqual(quota_history[0], { agent_id: "a", period: "2026-12-03", used: 0, daily_limit: 3 });
});

test("a limit change after today's first debit updates the existing history row", async () => {
  const { env, seed, history } = fixture();
  seed("a", "codex");
  assert.equal(await createD1RoutingStore(env.DB, today).reserveQuota("a"), true);
  const response = await handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({ id: "a", family: "codex", specialties: ["crud"], max_weight: "heavy", daily_quota: 9 }),
  }), env, clock);
  assert.equal(response.status, 200);
  assert.deepEqual(history("a"), [{ period: today, used: 1, daily_limit: 9 }]);
});

test("an administrative update before today's first debit never rewrites a previous day", async () => {
  const { db, env, seed, history } = fixture();
  seed("a", "codex", 3, 1, "2026-12-08");
  db.db.prepare("INSERT INTO quotas (agent_id, period, used, daily_limit) VALUES ('a', '2026-12-08', 1, 3)").run();
  const response = await handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({ id: "a", family: "codex", specialties: ["crud"], max_weight: "heavy", daily_quota: 9 }),
  }), env, () => new Date(`${today}T00:00:01Z`));
  assert.equal(response.status, 200);
  assert.deepEqual(history("a"), [{ period: "2026-12-08", used: 1, daily_limit: 3 }]);
  assert.equal(await createD1RoutingStore(env.DB, today).reserveQuota("a"), true);
  assert.deepEqual(history("a"), [
    { period: "2026-12-08", used: 1, daily_limit: 3 },
    { period: today, used: 1, daily_limit: 9 },
  ]);
});

test("an administrative update with a lagging clock does not write history for the newer day", async () => {
  const { env, seed, history } = fixture();
  seed("a", "codex", 3, 2, today);
  await handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({ id: "a", family: "codex", specialties: ["crud"], max_weight: "heavy", daily_quota: 7 }),
  }), env, () => new Date("2026-12-08T23:59:59Z"));
  assert.deepEqual(history("a"), []);
});
