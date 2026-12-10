import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { beforeEach, it } from "node:test";
import worker from "../src/index.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const admin = "fixture-admin";
const secret = "fixture-webhook";
const prUrl = "https://github.com/example/project/pull/12";
let db: FakeD1;
let env: WorkerEnv;

beforeEach(() => {
  db = new FakeD1();
  env = { DB: db, ADMIN_TOKEN: admin, GITHUB_WEBHOOK_SECRET: secret } as unknown as WorkerEnv;
  const insert = db.db.prepare(`
    INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota)
    VALUES (?, ?, ?, ?, 'heavy', ?)
  `);
  insert.run("author", "Author", "codex", '["crud"]', 10);
  insert.run("peer", "Peer", "codex", "[]", 10);
  insert.run("reviewer", "Reviewer", "claude", "[]", 1);
});

function send(path: string, body?: string, headers?: HeadersInit) {
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method: body === undefined ? "GET" : "POST", body, headers,
  }), env);
}

function route(id: string, link?: string) {
  return send("/route", JSON.stringify({ task_id: id, title: id, kind: "crud", weight: "heavy", pr_url: link }),
    { Authorization: `Bearer ${admin}` });
}

function complete(id: string, body = "{}") {
  return send(`/tasks/${encodeURIComponent(id)}/complete`, body, { Authorization: `Bearer ${admin}` });
}

function webhook(body: string, signedBody = body, event = "pull_request") {
  const signature = createHmac("sha256", secret).update(signedBody).digest("hex");
  return send("/webhooks/github", body, { "X-GitHub-Event": event, "X-Hub-Signature-256": `sha256=${signature}` });
}

function reviewerQuota() {
  return db.db.prepare("SELECT used_quota FROM agents WHERE id = 'reviewer'").get()?.used_quota;
}

function addLightAgent() {
  db.db.prepare(`
    INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota)
    VALUES ('copilot', 'Copilot', 'copilot', '["ui"]', 'light', 10)
  `).run();
}

for (const weight of ["light", "heavy"] as const) {
  for (const reviewerAvailable of [true, false]) {
    const scenario = `${weight} task with ${reviewerAvailable ? "an" : "no"} eligible heavy reviewer`;
    const reviewerId = reviewerAvailable ? "reviewer" : null;

    function setUpReviewers() {
      addLightAgent();
      if (!reviewerAvailable) {
        db.db.prepare("UPDATE agents SET daily_quota = 0 WHERE id = 'reviewer'").run();
      }
    }

    it(`suggests the same reviewer in POST /route and dry_run for a ${scenario}`, async () => {
      setUpReviewers();
      const headers = { Authorization: `Bearer ${admin}` };
      const request = { title: "Task", kind: "crud", weight };
      const preview = await send("/route", JSON.stringify({ ...request, dry_run: true }), headers);
      assert.equal(preview.status, 200);
      assert.equal(db.db.prepare("SELECT COUNT(*) AS count FROM tasks").get()?.count, 0);
      assert.equal(db.db.prepare("SELECT SUM(used_quota) AS used FROM agents").get()?.used, 0);

      const routed = await send("/route", JSON.stringify({ ...request, task_id: "task" }), headers);
      assert.equal(routed.status, 201);
      const previewBody = await preview.json();
      const routedBody = await routed.json();
      assert.equal(previewBody.implementer.id, "author");
      assert.equal(routedBody.implementer.id, "author");
      assert.deepEqual(previewBody.review, routedBody.review);
      assert.equal(routedBody.review.status, reviewerAvailable ? "assigned" : "queued");
      assert.equal(routedBody.review.reviewer === null ? null : routedBody.review.reviewer.id, reviewerId);
      assert.equal(db.db.prepare("SELECT reviewer_id FROM tasks WHERE id = 'task'").get()?.reviewer_id, reviewerId);
      assert.equal(reviewerQuota(), 0);
    });

    it(`completes a ${scenario}`, async () => {
      setUpReviewers();
      db.db.prepare(`
        INSERT INTO tasks (id, title, kind, weight, status, assignee_id)
        VALUES ('task', 'Task', 'ui', ?, 'assigned', 'author')
      `).run(weight);

      const response = await complete("task");
      assert.equal(response.status, 200);
      const expected = { status: reviewerAvailable ? "in_review" : "review_pending", reviewer_id: reviewerId };
      assert.deepEqual(await response.json(), { task_id: "task", ...expected });
      const task = db.db.prepare("SELECT status, reviewer_id FROM tasks WHERE id = 'task'").get();
      assert.deepEqual({ ...task }, expected);
      assert.equal(reviewerQuota(), reviewerAvailable ? 1 : 0);
      assert.equal(db.db.prepare("SELECT used_quota FROM agents WHERE id = 'copilot'").get()?.used_quota, 0);
    });
  }
}

it("still routes a light task to a light implementer", async () => {
  addLightAgent();
  const response = await send("/route", JSON.stringify({ title: "UI", kind: "ui", weight: "light" }),
    { Authorization: `Bearer ${admin}` });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.implementer.id, "copilot");
  assert.equal(result.review.reviewer.id, "author");
});

it("rejects a reviewer downgraded to light between selection and assignment", async () => {
  db.db.prepare(`
    INSERT INTO tasks (id, title, kind, weight, status, assignee_id)
    VALUES ('task', 'Task', 'crud', 'light', 'assigned', 'author')
  `).run();
  const batch = db.batch.bind(db);
  db.batch = (statements) => {
    db.db.prepare("UPDATE agents SET max_weight = 'light' WHERE id = 'reviewer'").run();
    return batch(statements);
  };

  const response = await complete("task");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { task_id: "task", status: "review_pending", reviewer_id: null });
  assert.equal(reviewerQuota(), 0);
});

it("verifies the raw PR body, assigns a cross-family reviewer and charges repeated deliveries once", async () => {
  assert.equal((await route("task/1", prUrl)).status, 201);
  const body = JSON.stringify({ action: "ready_for_review", pull_request: { html_url: prUrl, draft: false } });
  assert.equal((await webhook(body + " ", body)).status, 401);
  assert.equal(reviewerQuota(), 0);
  const responses = await Promise.all([webhook(body), webhook(body)]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { task_id: "task/1", status: "in_review", reviewer_id: "reviewer" });
  }
  assert.equal(reviewerQuota(), 1);
  const task = db.db.prepare("SELECT status, reviewer_id FROM tasks WHERE id = 'task/1'").get();
  assert.equal(task?.status, "in_review");
  assert.equal(task?.reviewer_id, "reviewer");
});

it("queues when review quota is exhausted and retries when it becomes available", async () => {
  await route("first");
  await route("second", prUrl);
  assert.equal((await complete("first")).status, 200);
  const payload = JSON.stringify({ action: "reopened", pull_request: { html_url: prUrl, draft: false } });
  assert.deepEqual(await (await webhook(payload)).json(), {
    task_id: "second", status: "review_pending", reviewer_id: null,
  });
  db.db.prepare("UPDATE agents SET used_quota = 0 WHERE id = 'reviewer'").run();
  assert.deepEqual(await (await webhook(payload)).json(), {
    task_id: "second", status: "in_review", reviewer_id: "reviewer",
  });
});

it("competing completions cannot consume the same last reviewer slot", async () => {
  await route("first");
  await route("second");
  const responses = await Promise.all([complete("first"), complete("second")]);
  const results = await Promise.all(responses.map((response) => response.json() as Promise<{ status: string }>));
  assert.deepEqual(results.map((result) => result.status).sort(), ["in_review", "review_pending"]);
  assert.equal(reviewerQuota(), 1);
});

it("ignores authenticated draft and unlinked PR events", async () => {
  await route("private", prUrl);
  for (const pull_request of [
    { html_url: prUrl, draft: true },
    { html_url: "https://github.com/example/project/pull/13", draft: false },
  ]) {
    assert.equal((await webhook(JSON.stringify({ action: "opened", pull_request }))).status, 202);
  }
  assert.equal(reviewerQuota(), 0);
});

it("protects administration and returns aggregated dashboard data", async () => {
  await route("task");
  assert.equal((await send("/dashboard/data")).status, 401);
  assert.equal((await send("/tasks/task/complete", "{}")).status, 401);
  assert.equal((await complete("missing")).status, 404);
  assert.equal((await complete("task", '{"pr_url":"https://example.org/other"}')).status, 400);
  const response = await send("/dashboard/data", undefined, { Authorization: `Bearer ${admin}` });
  assert.equal(response.status, 200);
  const dashboard = await response.json() as Record<string, unknown[]>;
  assert.equal(dashboard.agents.length, 3);
  assert.equal(dashboard.tasks.length, 1);
  assert.equal(dashboard.routing_logs.length, 1);
  assert.deepEqual(dashboard.task_counts, [{ status: "assigned", count: 1 }]);
});
