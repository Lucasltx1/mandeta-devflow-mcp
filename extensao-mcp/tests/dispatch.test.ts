import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import worker from "../src/index.ts";
import { handleRoute } from "../src/routes/route.ts";
import { completeImplementation } from "../src/routes/tasks.ts";
import { DISPATCH_CRON, processDispatches } from "../src/services/dispatch.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const endpoint = "https://agent.example.test/webhook";
const secret = "dispatch-test-key";
const task = { task_id: "t", title: "Título da tarefa", kind: "crud", weight: "light" };

function fixture() {
  const db = new FakeD1();
  const resets: string[] = [];
  const env = {
    DB: db, ADMIN_TOKEN: "test-admin-token", DISPATCH_SECRET: secret,
    STATE: { put: async (key: string) => { resets.push(key); } },
  } as unknown as WorkerEnv;
  const seed = (id: string, url: string | null = null) => db.db.prepare(`
    INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota, dispatch_url)
    VALUES (?1, ?1, ?1, '["crud"]', 'heavy', 4, ?2)
  `).run(id, url);
  const deliveries = () => db.db.prepare("SELECT * FROM dispatches ORDER BY role").all()
    .map((row) => ({ ...row }));
  const request = (path: string, body: unknown) => new Request(`https://worker.test${path}`, {
    method: "POST", headers: { Authorization: "Bearer test-admin-token" }, body: JSON.stringify(body),
  });
  const route = () => handleRoute(request("/route", task), env);
  return { db, env, resets, seed, deliveries, request, route };
}

test("agent registration validates, preserves and clears the dispatch URL", async () => {
  const { env, request } = fixture();
  const agent = { id: "a", family: "a", specialties: [], max_weight: "heavy", daily_quota: 4 };
  for (const dispatch_url of [
    "http://agent.test/", "https://user:pass@agent.test/", "https://@agent.test/",
    "https://agent.test@localhost./", "https://a.localhost/", "https://[::1]/",
    "https://127.0.0.1/", "https://0x7f000001/", "https://2130706433/",
    "https://", `https://agent.test/${"x".repeat(2048)}`, 123, {},
  ]) {
    const response = await worker.fetch(request("/agents", { ...agent, dispatch_url }), env);
    assert.equal(response.status, 400, String(dispatch_url));
  }
  for (const [input, expected] of [
    [{ dispatch_url: endpoint }, endpoint], [{}, endpoint], [{ dispatch_url: null }, null],
  ] as const) {
    const response = await worker.fetch(request("/agents", { ...agent, ...input }), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).dispatch_url, expected);
  }
});

test("routing records both configured roles once and skips agents without URLs", async () => {
  const { seed, deliveries, route } = fixture();
  seed("a", endpoint);
  seed("b", endpoint);
  assert.equal((await route()).status, 201);
  // The reviewer is notified when the task enters review, not at routing time.
  assert.deepEqual(deliveries().map((row) => [row.agent_id, row.role, row.status]), [
    ["a", "implementer", "pending"],
  ]);
  assert.equal((await route()).status, 409);
  assert.equal(deliveries().length, 1);
  const partial = fixture();
  partial.seed("a", endpoint);
  partial.seed("b");
  assert.equal((await partial.route()).status, 201);
  assert.deepEqual(partial.deliveries().map((row) => row.role), ["implementer"]);
});

test("refused task insert leaves the dispatch queue empty", async (t) => {
  const { db, seed, deliveries, route } = fixture();
  seed("a", endpoint);
  db.db.exec(`CREATE TRIGGER refuse_assignment BEFORE INSERT ON tasks
    BEGIN SELECT RAISE(IGNORE); END;`);
  t.mock.method(console, "error", () => {});
  assert.equal((await route()).status, 500);
  assert.equal(deliveries().length, 0);
});

test("reviewer assignment enqueues a newly selected agent and dispatches via waitUntil", async (t) => {
  const { env, seed, deliveries, route, request } = fixture();
  seed("a");
  assert.equal((await route()).status, 201);
  assert.equal(deliveries().length, 0);
  seed("b", endpoint);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const work: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => work.push(promise) } as ExecutionContext;
  const complete = () => worker.fetch(request("/tasks/t/complete", {}), env, ctx);
  assert.equal((await complete()).status, 200);
  assert.equal(work.length, 1);
  await Promise.all(work);
  assert.equal((await complete()).status, 200);
  assert.equal(work.length, 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(deliveries().map((row) => [row.agent_id, row.role, row.status]), [
    ["b", "reviewer", "delivered"],
  ]);
});

test("reviewer assignment rolls back if its outbox insert fails", async () => {
  const { env, db, seed, deliveries, route } = fixture();
  seed("a");
  assert.equal((await route()).status, 201);
  seed("b", endpoint);
  db.db.exec(`CREATE TRIGGER refuse_delivery BEFORE INSERT ON dispatches
    BEGIN SELECT RAISE(ABORT, 'delivery refused'); END;`);
  await assert.rejects(completeImplementation(env.DB, "t", null), /delivery refused/);
  assert.equal(db.db.prepare("SELECT status FROM tasks WHERE id = 't'").get()?.status, "assigned");
  assert.equal(db.db.prepare("SELECT used_quota FROM agents WHERE id = 'b'").get()?.used_quota, 0);
  assert.equal(deliveries().length, 0);
});

test("route uses waitUntil to send a verifiable webhook and marks 2xx delivered", async (t) => {
  const { env, seed, deliveries, request } = fixture();
  seed("a", endpoint);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    new Response(null, { status: 202 }));
  const work: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => work.push(promise) } as ExecutionContext;
  assert.equal((await worker.fetch(request("/route", task), env, ctx)).status, 201);
  assert.equal(work.length, 1);
  await Promise.all(work);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  const [delivery] = deliveries();
  const body = init.body as string;
  const headers = new Headers(init.headers);
  assert.equal(url, endpoint);
  assert.equal(init.method, "POST");
  assert.equal(headers.get("Content-Type"), "application/json");
  assert.equal(headers.get("X-Extensao-Delivery"), delivery.id);
  assert.equal(headers.get("X-Extensao-Signature-256"),
    `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  assert.deepEqual(JSON.parse(body), {
    event: "task.assigned", dispatch_id: delivery.id, agent_id: "a", role: "implementer", round: 0,
    task: { id: "t", title: task.title, kind: task.kind, weight: task.weight, pr_url: null },
  });
  assert.equal(delivery.status, "delivered");
});

test("HTTP failure, timeout and redirect back off, then fail on attempt five without leaking data", async (t) => {
  const { env, seed, deliveries, route } = fixture();
  seed("a", endpoint);
  assert.equal((await route()).status, 201);
  const logs = ["log", "warn", "error", "info", "debug"].map((level) => t.mock.method(console, level, () => {}));
  const errors = ["HTTP 503", "TimeoutError", "HTTP 307", "HTTP 503", "HTTP 503"];
  let sentBody = "";
  const timeout = t.mock.method(AbortSignal, "timeout", (_ms: number) =>
    AbortSignal.abort(new DOMException(`${secret} ${task.title}`, "TimeoutError")));
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sentBody = init.body as string;
    assert.equal(init.redirect, "manual");
    if (fetch.mock.callCount() === 1) throw init.signal?.reason;
    if (fetch.mock.callCount() === 2) return new Response(null, { status: 307 });
    return new Response(`${secret} ${sentBody}`, { status: 503 });
  });
  let now = Date.parse(String(deliveries()[0].next_attempt_at));
  const clock = () => new Date(now);
  for (let failure = 1; failure <= 5; failure++) {
    await processDispatches(env, undefined, clock);
    const [row] = deliveries();
    assert.equal(row.attempts, failure);
    assert.equal(row.last_error, errors[failure - 1]);
    assert.equal(row.status, failure === 5 ? "failed" : "pending");
    if (failure < 5) {
      const due = now + 300_000 * 2 ** (failure - 1);
      assert.equal(row.next_attempt_at, new Date(due).toISOString());
      now = due - 1;
      await processDispatches(env, undefined, clock);
      assert.equal(fetch.mock.callCount(), failure);
      now = due;
    }
  }
  now += 86_400_000;
  await processDispatches(env, undefined, clock);
  assert.equal(fetch.mock.callCount(), 5);
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), Array.from({ length: 5 }, () => [10_000]));
  const output = JSON.stringify(logs.flatMap((log) => log.mock.calls.map((call) => call.arguments)));
  assert.ok(!output.includes(secret));
  assert.ok(!output.includes(task.title));
  assert.ok(!output.includes(sentBody));
});

test("concurrent processors send pending and expired deliveries only once each", async (t) => {
  const { db, env, seed, deliveries, route } = fixture();
  seed("a", endpoint);
  seed("b", endpoint);
  assert.equal((await route()).status, 201);
  // A delivery left in 'sending' by a processor that died: its lease expired long ago.
  db.db.exec(`INSERT INTO dispatches (id, task_id, agent_id, role, status, next_attempt_at)
    VALUES ('stale', 't', 'b', 'reviewer', 'sending', '2000-01-01T00:00:00.000Z')`);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    new Response(null, { status: 200 }));
  await Promise.all([processDispatches(env), processDispatches(env)]);
  assert.equal(fetch.mock.callCount(), 2);
  const ids = fetch.mock.calls.map(({ arguments: [, init] }) =>
    new Headers(init.headers).get("X-Extensao-Delivery"));
  assert.deepEqual(ids.sort(), deliveries().map((row) => row.id).sort());
  assert.deepEqual(deliveries().map((row) => row.status), ["delivered", "delivered"]);
});

test("missing signing secret leaves the delivery pending and warns without the payload", async (t) => {
  const { env, seed, deliveries, route } = fixture();
  seed("a", endpoint);
  assert.equal((await route()).status, 201);
  delete env.DISPATCH_SECRET;
  const warn = t.mock.method(console, "warn", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  await processDispatches(env);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(deliveries()[0].status, "pending");
  assert.equal(warn.mock.callCount(), 1);
  const [message] = warn.mock.calls[0].arguments;
  assert.equal(JSON.parse(message).event, "dispatch.secret_missing");
  assert.ok(!message.includes(task.title));
  assert.ok(!message.includes(secret));
});

test("scheduled separates quota reset and webhook dispatch", async (t) => {
  const { env, resets, seed, deliveries, route } = fixture();
  seed("a", endpoint);
  assert.equal((await route()).status, 201);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  await worker.scheduled({ cron: "0 0 * * *" } as ScheduledController, env);
  assert.deepEqual(resets, ["quota_period"]);
  assert.equal(fetch.mock.callCount(), 0);
  await worker.scheduled({ cron: DISPATCH_CRON } as ScheduledController, env);
  assert.deepEqual(resets, ["quota_period"]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(deliveries()[0].status, "delivered");
});

test("each review round notifies the reviewer when review starts and the implementer when changes come back", async (t) => {
  const { env, seed, deliveries, route, request } = fixture();
  seed("a", endpoint);
  seed("b", endpoint);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const rows = () => deliveries().map((row) => [row.agent_id, row.role, row.round])
    .sort((x, y) => String(x).localeCompare(String(y)));
  const flush = () => processDispatches(env);
  const complete = () => worker.fetch(request("/tasks/t/complete", {}), env);
  const verdict = (value: string) => worker.fetch(request("/tasks/t/review", { reviewer_id: "b", verdict: value }), env);

  assert.equal((await route()).status, 201);
  assert.deepEqual(rows(), [["a", "implementer", 0]], "the reviewer is not notified before there is work to review");
  await flush();
  assert.equal((await complete()).status, 200);
  assert.deepEqual(rows(), [["a", "implementer", 0], ["b", "reviewer", 0]]);
  await flush();
  assert.equal((await verdict("changes_requested")).status, 200);
  assert.deepEqual(rows(), [["a", "implementer", 0], ["a", "implementer", 1], ["b", "reviewer", 0]]);
  await flush();
  assert.equal((await complete()).status, 200);
  assert.equal((await complete()).status, 200);
  assert.deepEqual(rows(), [
    ["a", "implementer", 0], ["a", "implementer", 1], ["b", "reviewer", 0], ["b", "reviewer", 1],
  ]);
  assert.equal((await verdict("approved")).status, 200);
  assert.equal(deliveries().length, 4, "approval notifies nobody");
});

test("a processor that read a delivery before another one delivered it does not send it again", async (t) => {
  const { env, seed, deliveries, route } = fixture();
  seed("a", endpoint);
  assert.equal((await route()).status, 201);
  // Processor B reads the pending row, then stalls just before its claim.
  let openGate = () => {};
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  const gated = {
    prepare(sql: string) {
      const statement = env.DB.prepare(sql);
      if (!sql.includes("SET status = 'sending'")) return statement;
      return { bind: (...values: unknown[]) => {
        const bound = statement.bind(...values);
        return { run: async () => { await gate; return bound.run(); } };
      } };
    },
  };
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  // B's clock runs 5 s ahead, a realistic skew, so only the status fence stops it.
  const late = processDispatches({ ...env, DB: gated } as unknown as WorkerEnv, undefined,
    () => new Date(Date.now() + 5_000));
  await processDispatches(env);
  assert.deepEqual(deliveries().map((row) => row.status), ["delivered"]);
  openGate();
  await late;
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(deliveries().map((row) => row.status), ["delivered"]);
});

test("changes_requested schedules the implementer's notification right away", async (t) => {
  const { env, seed, route, request } = fixture();
  seed("a", endpoint);
  seed("b");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  assert.equal((await route()).status, 201);
  await processDispatches(env);
  assert.equal((await worker.fetch(request("/tasks/t/complete", {}), env)).status, 200);
  const work: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => work.push(promise) } as ExecutionContext;
  const response = await worker.fetch(
    request("/tasks/t/review", { reviewer_id: "b", verdict: "changes_requested" }), env, ctx);
  assert.equal(response.status, 200);
  assert.equal(work.length, 1);
  await Promise.all(work);
  assert.equal(fetch.mock.callCount(), 2);
});
