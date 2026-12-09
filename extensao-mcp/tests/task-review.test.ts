import assert from "node:assert/strict";
import { beforeEach, it, mock } from "node:test";
import worker from "../src/index.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const admin = "fixture-admin";
const reviewPath = "/tasks/task/review";
const approval = { reviewer_id: "reviewer", verdict: "approved" };
const changes = { reviewer_id: "reviewer", verdict: "changes_requested" };
let db: FakeD1;
let env: WorkerEnv;

beforeEach(() => {
  db = new FakeD1();
  env = { DB: db, ADMIN_TOKEN: admin } as unknown as WorkerEnv;
  db.db.exec(`
    INSERT INTO agents (id, name, family, max_weight, daily_quota)
    VALUES ('author', 'Author', 'codex', 'heavy', 10),
           ('peer', 'Peer', 'codex', 'heavy', 10),
           ('reviewer', 'Reviewer', 'claude', 'heavy', 10);
    INSERT INTO tasks (id, title, kind, weight, status, assignee_id, reviewer_id)
    VALUES ('task', 'Task', 'crud', 'heavy', 'in_review', 'author', 'reviewer');
  `);
});

function send(path: string, body?: string, authorized = true) {
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    body,
    headers: authorized ? { Authorization: `Bearer ${admin}` } : undefined,
  }), env);
}

function review(body: unknown, path = reviewPath) {
  return send(path, JSON.stringify(body));
}

function task() {
  const row = db.db.prepare("SELECT status, assignee_id, reviewer_id FROM tasks WHERE id = 'task'").get();
  return { ...row };
}

function reviews() {
  return db.db.prepare("SELECT task_id, reviewer_id, verdict, note FROM task_reviews ORDER BY id")
    .all().map((row) => ({ ...row }));
}

it("approves the task and allows both agents to change family", async () => {
  const note = "Ready to ship";
  const response = await review({ ...approval, note });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { task_id: "task", status: "done", reviewer_id: "reviewer" });
  assert.deepEqual(task(), { status: "done", assignee_id: "author", reviewer_id: "reviewer" });
  assert.deepEqual(reviews(), [{ task_id: "task", ...approval, note }]);
  for (const id of ["author", "reviewer"]) {
    const update = await send("/agents", JSON.stringify({
      id, family: "antigravity", specialties: [], max_weight: "heavy", daily_quota: 10,
    }));
    assert.equal(update.status, 200);
    assert.equal((await update.json() as { family: string }).family, "antigravity");
  }
});

it("returns the task to its implementer and assigns a cross-family reviewer on completion", async () => {
  const response = await review(changes);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { task_id: "task", status: "assigned", reviewer_id: null });
  assert.deepEqual(task(), { status: "assigned", assignee_id: "author", reviewer_id: null });
  assert.deepEqual(reviews(), [{ task_id: "task", ...changes, note: null }]);

  const completed = await send("/tasks/task/complete", "{}");
  assert.equal(completed.status, 200);
  assert.deepEqual(await completed.json(), { task_id: "task", status: "in_review", reviewer_id: "reviewer" });
  assert.equal((await review(approval)).status, 200);
  assert.deepEqual(reviews(), [
    { task_id: "task", ...changes, note: null },
    { task_id: "task", ...approval, note: null },
  ]);
});

it("rejects a different reviewer without changing the task or recording a verdict", async () => {
  const before = task();
  assert.equal((await review({ ...approval, reviewer_id: "peer" })).status, 409);
  assert.deepEqual(task(), before);
  assert.deepEqual(reviews(), []);
});

it("rejects a verdict outside in_review even if the reviewer matches", async () => {
  db.db.exec("UPDATE tasks SET status = 'done' WHERE id = 'task'");
  const before = task();
  assert.equal((await review(changes)).status, 409);
  assert.deepEqual(task(), before);
  assert.deepEqual(reviews(), []);
});

it("returns 404 for a missing task without recording a verdict", async () => {
  assert.equal((await review(approval, "/tasks/missing/review")).status, 404);
  assert.deepEqual(reviews(), []);
});

it("rejects invalid IDs and review bodies", async () => {
  const before = task();
  for (const body of [
    null, [], {}, "approved",
    { ...approval, reviewer_id: 1 },
    { ...approval, reviewer_id: "" },
    { ...approval, reviewer_id: " " },
    { ...approval, reviewer_id: "r".repeat(129) },
    { reviewer_id: "reviewer" },
    { ...approval, verdict: "APPROVED" },
    { ...approval, verdict: "approved " },
    { ...approval, note: null },
    { ...approval, note: 1 },
    { ...approval, note: "n".repeat(2001) },
  ]) {
    assert.equal((await review(body)).status, 400);
  }
  assert.equal((await send(reviewPath, "{")).status, 400);
  assert.equal((await review(approval, "/tasks/%/review")).status, 400);
  assert.deepEqual(task(), before);
  assert.deepEqual(reviews(), []);
});

it("requires Bearer authentication and POST", async () => {
  const unauthorized = await send(reviewPath, JSON.stringify(approval), false);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("WWW-Authenticate"), "Bearer");
  const wrongMethod = await send(reviewPath);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "POST");
  assert.deepEqual(reviews(), []);
});

it("applies and logs only one of two simultaneous verdicts", async () => {
  const verdicts = [approval, changes];
  const responses = await Promise.all(verdicts.map((verdict) => review(verdict)));
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  const winner = verdicts[responses.findIndex((response) => response.status === 200)];
  assert.equal(task().status, winner.verdict === "approved" ? "done" : "assigned");
  assert.deepEqual(reviews(), [{ task_id: "task", ...winner, note: null }]);
});

it("rolls back the verdict when the audit insert fails and hides the database error", async () => {
  const before = task();
  db.db.exec(`
    CREATE TRIGGER reject_review_log BEFORE INSERT ON task_reviews
    BEGIN
      SELECT RAISE(ABORT, 'internal audit error');
    END;
  `);
  const logged = mock.method(console, "error", () => {});
  const response = await review(approval);
  logged.mock.restore();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Task review could not be saved" });
  assert.equal(logged.mock.callCount(), 1);
  const entry = JSON.parse(logged.mock.calls[0].arguments[0] as string);
  assert.equal(entry.event, "task.review_failed");
  assert.match(entry.error, /internal audit error/);
  assert.deepEqual(task(), before);
  assert.deepEqual(reviews(), []);
});
