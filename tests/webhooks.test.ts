import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { beforeEach, describe, it } from "node:test";
import { handleGitHubWebhook } from "../src/routes/webhooks.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const secret = "fixture-webhook";
const prUrl = "https://github.com/example/project/pull/7";
let db: FakeD1;
let dbCalls: number;
let env: WorkerEnv;

beforeEach(() => {
  db = new FakeD1();
  dbCalls = 0;
  const counted = { prepare: (sql: string) => { dbCalls++; return db.prepare(sql); }, batch: db.batch.bind(db) };
  env = { DB: counted, GITHUB_WEBHOOK_SECRET: secret } as unknown as WorkerEnv;
  const insert = db.db.prepare(`
    INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota)
    VALUES (?, ?, ?, '[]', 'heavy', 10)
  `);
  insert.run("author", "Author", "codex");
  insert.run("reviewer", "Reviewer", "claude");
});

function sign(body: string, key = secret) {
  return `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
}

function deliver(body: string, headers: Record<string, string> = {}, method = "POST") {
  return handleGitHubWebhook(new Request("https://worker.test/webhooks/github", {
    method,
    body: method === "POST" ? body : undefined,
    headers: { "X-GitHub-Event": "pull_request", "X-Hub-Signature-256": sign(body), ...headers },
  }), env);
}

function prEvent(action: string, pullRequest: Record<string, unknown> = { html_url: prUrl, draft: false }) {
  return JSON.stringify({ action, pull_request: pullRequest });
}

describe("HMAC signature validation", () => {
  it("rejects non-POST methods with 405", async () => {
    const response = await deliver("", {}, "GET");
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("Allow"), "POST");
  });

  it("returns 503 without reading the body when the secret is not configured", async () => {
    env = { ...env, GITHUB_WEBHOOK_SECRET: "" } as WorkerEnv;
    assert.equal((await deliver(prEvent("opened"))).status, 503);
  });

  const malformed: Array<[string, Record<string, string>]> = [
    ["missing header", { "X-Hub-Signature-256": "" }],
    ["sha1 prefix", { "X-Hub-Signature-256": sign("x").replace("sha256=", "sha1=") }],
    ["no prefix", { "X-Hub-Signature-256": sign("x").slice("sha256=".length) }],
    ["short digest", { "X-Hub-Signature-256": sign("x").slice(0, -2) }],
    ["long digest", { "X-Hub-Signature-256": `${sign("x")}00` }],
    ["non-hex digest", { "X-Hub-Signature-256": `sha256=${"z".repeat(64)}` }],
  ];
  for (const [name, headers] of malformed) {
    it(`rejects a ${name} with 401 before touching D1`, async () => {
      assert.equal((await deliver(prEvent("opened"), headers)).status, 401);
      assert.equal(dbCalls, 0);
    });
  }

  it("rejects a signature made with another secret", async () => {
    const body = prEvent("opened");
    assert.equal((await deliver(body, { "X-Hub-Signature-256": sign(body, "other") })).status, 401);
    assert.equal(dbCalls, 0);
  });

  it("rejects a body altered after signing", async () => {
    const body = prEvent("opened");
    assert.equal((await deliver(`${body} `, { "X-Hub-Signature-256": sign(body) })).status, 401);
    assert.equal(dbCalls, 0);
  });

  it("accepts an uppercase hex digest", async () => {
    const body = prEvent("closed");
    const upper = `sha256=${sign(body).slice("sha256=".length).toUpperCase()}`;
    assert.equal((await deliver(body, { "X-Hub-Signature-256": upper })).status, 202);
  });
});

describe("authenticated payload handling", () => {
  it("ignores events other than pull_request", async () => {
    const response = await deliver(prEvent("opened"), { "X-GitHub-Event": "push" });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: "ignored" });
    assert.equal(dbCalls, 0);
  });

  const invalid: Array<[string, string]> = [
    ["invalid JSON", "{not json"],
    ["JSON array", "[]"],
    ["missing pull_request", JSON.stringify({ action: "opened" })],
    ["non-GitHub PR URL", prEvent("opened", { html_url: "https://evil.test/a/b/pull/1", draft: false })],
    ["non-boolean draft", prEvent("opened", { html_url: prUrl, draft: "false" })],
    ["non-string action", JSON.stringify({ action: 1, pull_request: { html_url: prUrl, draft: false } })],
  ];
  for (const [name, body] of invalid) {
    it(`rejects ${name} with 400`, async () => {
      assert.equal((await deliver(body)).status, 400);
    });
  }

  it("rejects a body that is not valid UTF-8", async () => {
    const bytes = new Uint8Array([0xff, 0xfe, 0x7b]);
    const signature = `sha256=${createHmac("sha256", secret).update(bytes).digest("hex")}`;
    const response = await handleGitHubWebhook(new Request("https://worker.test/webhooks/github", {
      method: "POST", body: bytes,
      headers: { "X-GitHub-Event": "pull_request", "X-Hub-Signature-256": signature },
    }), env);
    assert.equal(response.status, 400);
  });

  for (const action of ["closed", "edited", "labeled"]) {
    it(`ignores the ${action} action`, async () => {
      assert.equal((await deliver(prEvent(action))).status, 202);
      assert.equal(dbCalls, 0);
    });
  }

  it("ignores draft pull requests", async () => {
    assert.equal((await deliver(prEvent("opened", { html_url: prUrl, draft: true }))).status, 202);
    assert.equal(dbCalls, 0);
  });

  it("ignores a valid event whose PR is not linked to any task", async () => {
    const response = await deliver(prEvent("opened"));
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: "ignored" });
  });
});

describe("linked pull request transitions", () => {
  function linkTask(id: string, status = "assigned", assignee: string | null = "author", link = prUrl) {
    db.db.prepare(`
      INSERT INTO tasks (id, title, kind, weight, status, assignee_id, pr_url)
      VALUES (?, ?, 'crud', 'heavy', ?, ?, ?)
    `).run(id, id, status, assignee, link);
  }

  function task(id: string) {
    return db.db.prepare("SELECT status, reviewer_id FROM tasks WHERE id = ?").get(id);
  }

  function used(agentId: string) {
    return db.db.prepare("SELECT used_quota FROM agents WHERE id = ?").get(agentId)?.used_quota;
  }

  for (const action of ["opened", "reopened", "synchronize", "ready_for_review"]) {
    it(`moves the linked task to in_review with a cross-family reviewer on ${action}`, async () => {
      linkTask("T-1");
      const response = await deliver(prEvent(action));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { task_id: "T-1", status: "in_review", reviewer_id: "reviewer" });
      assert.deepEqual({ ...task("T-1") }, { status: "in_review", reviewer_id: "reviewer" });
      assert.equal(used("reviewer"), 1);
      assert.equal(used("author"), 0);
    });
  }

  it("charges the reviewer once when the same delivery is replayed", async () => {
    linkTask("T-1");
    const body = prEvent("synchronize");
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await (await deliver(body)).json(), { task_id: "T-1", status: "in_review", reviewer_id: "reviewer" });
    }
    assert.equal(used("reviewer"), 1);
  });

  it("queues the review instead of using a same-family agent when other families lack quota", async () => {
    db.db.prepare(`
      INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota)
      VALUES ('peer', 'Peer', 'codex', '["crud"]', 'heavy', 10)
    `).run();
    db.db.prepare("UPDATE agents SET used_quota = daily_quota, quota_period = date('now') WHERE id = 'reviewer'").run();
    linkTask("T-1");

    const response = await deliver(prEvent("opened"));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { task_id: "T-1", status: "review_pending", reviewer_id: null });
    assert.deepEqual({ ...task("T-1") }, { status: "review_pending", reviewer_id: null });
    assert.equal(used("peer"), 0);
  });

  it("assigns a pending review once a cross-family reviewer regains quota", async () => {
    linkTask("T-1", "review_pending");
    const response = await deliver(prEvent("synchronize"));
    assert.deepEqual(await response.json(), { task_id: "T-1", status: "in_review", reviewer_id: "reviewer" });
  });

  it("ignores a PR URL linked to more than one task without changing either", async () => {
    linkTask("T-1");
    linkTask("T-2");
    const response = await deliver(prEvent("opened"));
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: "ignored" });
    assert.equal(task("T-1")?.status, "assigned");
    assert.equal(task("T-2")?.status, "assigned");
    assert.equal(used("reviewer"), 0);
  });

  for (const [name, status, assignee] of [
    ["an unassigned task", "pending", null],
    ["a finished task", "done", "author"],
  ] as const) {
    it(`refuses to start review for ${name} with 409`, async () => {
      linkTask("T-1", status, assignee);
      assert.equal((await deliver(prEvent("opened"))).status, 409);
      assert.equal(task("T-1")?.status, status);
      assert.equal(used("reviewer"), 0);
    });
  }
});
