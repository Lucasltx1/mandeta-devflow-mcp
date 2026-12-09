import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const task = { title: "Add login", kind: "crud", weight: "light" };

function fixture() {
  const db = new FakeD1();
  const env = { DB: db, ADMIN_TOKEN: "test-admin-token", DISPATCH_SECRET: "k" } as unknown as WorkerEnv;
  const seed = (id: string, family: string, used = 0) => db.db.prepare(`
    INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota, used_quota, quota_period, dispatch_url)
    VALUES (?1, ?1, ?2, '["crud"]', 'heavy', 4, ?3, date('now'), 'https://agent.example.test/hook')
  `).run(id, family, used);
  const route = (body: unknown, token = "test-admin-token") => worker.fetch(new Request("https://worker.test/route", {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }), env);
  const count = (table: string) => Number(db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n);
  const usage = () => db.db.prepare("SELECT id, used_quota FROM agents ORDER BY id").all().map((row) => ({ ...row }));
  return { seed, route, count, usage };
}

test("dry_run suggests an implementer and a reviewer of another family and writes nothing", async () => {
  const { seed, route, count, usage } = fixture();
  seed("claude-1", "claude");
  seed("codex-1", "codex", 1);
  const before = usage();

  const response = await route({ ...task, dry_run: true });

  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, any>;
  assert.equal(body.dry_run, true);
  assert.equal(body.task_id, undefined);
  assert.equal(body.implementer.id, "claude-1");
  assert.equal(body.review.status, "assigned");
  assert.equal(body.review.reviewer.id, "codex-1");
  assert.notEqual(body.review.reviewer.family, body.implementer.family);
  for (const table of ["tasks", "routing_logs", "quotas", "dispatches"]) assert.equal(count(table), 0, table);
  assert.deepEqual(usage(), before);
});

test("dry_run with a single family queues the review", async () => {
  const { seed, route } = fixture();
  seed("claude-1", "claude");
  const body = await (await route({ ...task, dry_run: true })).json() as Record<string, any>;
  assert.deepEqual(body.review, { status: "queued", reviewer: null });
});

test("dry_run answers 503 when no agent has quota, still without writing", async () => {
  const { seed, route, count } = fixture();
  seed("claude-1", "claude", 4);
  assert.equal((await route({ ...task, dry_run: true })).status, 503);
  assert.equal(count("tasks"), 0);
});

test("dry_run false routes as before", async () => {
  const { seed, route, count } = fixture();
  seed("claude-1", "claude");
  assert.equal((await route({ ...task, dry_run: false })).status, 201);
  assert.equal(count("tasks"), 1);
});

test("dry_run validates its input and still requires the admin token", async () => {
  const { seed, route, count } = fixture();
  seed("claude-1", "claude");
  for (const body of [
    { ...task, dry_run: "yes" },
    { ...task, dry_run: 1 },
    { ...task, dry_run: true, task_id: "t-1" },
    { ...task, dry_run: true, pr_url: "https://github.com/acme/app/pull/1" },
  ]) {
    assert.equal((await route(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await route({ ...task, dry_run: true }, "wrong")).status, 401);
  assert.equal(count("tasks"), 0);
});

test("dry_run never suggests a reviewer of the implementer's family, even with a better score", async () => {
  const { seed, route } = fixture();
  seed("claude-1", "claude");
  seed("claude-2", "claude");
  seed("codex-1", "codex", 3);
  const body = await (await route({ ...task, dry_run: true })).json() as Record<string, any>;
  assert.equal(body.implementer.family, "claude");
  assert.equal(body.review.reviewer.id, "codex-1");
});
