import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleAgents } from "../src/routes/agents.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const headers = { Authorization: "Bearer test-admin-token" };
let d1: FakeD1;
let env: WorkerEnv;

beforeEach(() => {
  d1 = new FakeD1();
  env = { DB: d1, ADMIN_TOKEN: "test-admin-token" } as unknown as WorkerEnv;
});

function register(id: string, family: string, extra: Record<string, unknown> = {}) {
  return handleAgents(new Request("http://worker/agents", {
    method: "POST", headers,
    body: JSON.stringify({ id, family, specialties: ["crud"], max_weight: "heavy", daily_quota: 5, ...extra }),
  }), env);
}

function task(id: string, status: string, assignee: string | null, reviewer: string | null = null) {
  d1.db.prepare(`
    INSERT INTO tasks (id, title, kind, weight, status, assignee_id, reviewer_id)
    VALUES (?, ?, 'crud', 'heavy', ?, ?, ?)
  `).run(id, id, status, assignee, reviewer);
}

function stored(id: string) {
  return { ...d1.db.prepare("SELECT family, daily_quota FROM agents WHERE id = ?").get(id) };
}

describe("POST /agents family changes", () => {
  beforeEach(async () => {
    assert.equal((await register("impl", "codex")).status, 200);
    assert.equal((await register("rev", "claude")).status, 200);
  });

  for (const status of ["pending", "assigned", "review_pending", "in_review"]) {
    it(`refuses to change the implementer's family while a task is ${status}`, async () => {
      task("T-1", status, "impl", status === "in_review" ? "rev" : null);
      const response = await register("impl", "claude", { daily_quota: 9 });
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: "Agent family cannot change while it has tasks in progress" });
      assert.deepEqual(stored("impl"), { family: "codex", daily_quota: 5 });
    });
  }

  it("refuses to change the reviewer's family while it reviews a task", async () => {
    task("T-1", "in_review", "impl", "rev");
    const response = await register("rev", "codex");
    assert.equal(response.status, 409);
    assert.deepEqual(stored("rev"), { family: "claude", daily_quota: 5 });
  });

  it("still updates other fields while tasks are in progress if the family is unchanged", async () => {
    task("T-1", "in_review", "impl", "rev");
    const response = await register("rev", "claude", { daily_quota: 7 });
    assert.equal(response.status, 200);
    assert.deepEqual(stored("rev"), { family: "claude", daily_quota: 7 });
  });

  it("treats a differently cased or padded family as the same family", async () => {
    task("T-1", "assigned", "impl");
    const response = await register("impl", "  Codex ", { daily_quota: 6 });
    assert.equal(response.status, 200);
    assert.deepEqual(stored("impl"), { family: "codex", daily_quota: 6 });
  });

  it("compares a stored legacy family canonically, so re-registering it is not a change", async () => {
    d1.db.prepare("UPDATE agents SET family = ' Codex' WHERE id = 'impl'").run();
    task("T-1", "assigned", "impl");
    const response = await register("impl", "codex");
    assert.equal(response.status, 200);
    assert.equal(stored("impl").family, "codex");
  });

  it("compares non-ASCII legacy families with the same normalization the Worker uses", async () => {
    // SQLite lower() only folds ASCII, so the canonical form must come from normalizeFamily.
    d1.db.prepare("UPDATE agents SET family = 'Équipe' WHERE id = 'impl'").run();
    task("T-1", "assigned", "impl");
    const response = await register("impl", "Équipe", { daily_quota: 8 });
    assert.equal(response.status, 200);
    assert.deepEqual(stored("impl"), { family: "équipe", daily_quota: 8 });
    assert.equal((await register("impl", "codex")).status, 409);
  });

  it("refuses when the family changed between reading it and writing", async () => {
    task("T-1", "assigned", "impl");
    const original = d1.prepare.bind(d1);
    d1.prepare = (sql: string) => {
      // Another request moves the stored family after this one read it.
      if (/INSERT INTO agents/.test(sql)) d1.db.prepare("UPDATE agents SET family = 'antigravity' WHERE id = 'impl'").run();
      return original(sql);
    };
    const response = await register("impl", "codex");
    assert.equal(response.status, 409);
    assert.equal(stored("impl").family, "antigravity");
  });

  it("accepts the update when a concurrent request already stored the requested family", async () => {
    const original = d1.prepare.bind(d1);
    d1.prepare = (sql: string) => {
      // After this request read 'codex', another one stores 'claude' and a task gets linked.
      if (/INSERT INTO agents/.test(sql)) {
        d1.db.prepare("UPDATE agents SET family = 'claude' WHERE id = 'impl'").run();
        task("T-1", "assigned", "impl");
      }
      return original(sql);
    };
    const response = await register("impl", "claude", { daily_quota: 4 });
    assert.equal(response.status, 200);
    assert.deepEqual(stored("impl"), { family: "claude", daily_quota: 4 });
  });

  it("allows a family change when the agent has no tasks in progress", async () => {
    const response = await register("impl", "antigravity");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).family, "antigravity");
  });

  it("allows a family change when the agent's tasks are all finished", async () => {
    task("T-1", "done", "impl", "rev");
    const response = await register("rev", "codex");
    assert.equal(response.status, 200);
    assert.deepEqual(stored("rev"), { family: "codex", daily_quota: 5 });
  });

  it("ignores in-progress tasks of other agents", async () => {
    assert.equal((await register("other", "antigravity")).status, 200);
    task("T-1", "in_review", "rev", "other");
    const response = await register("impl", "antigravity");
    assert.equal(response.status, 200);
  });

  it("checks tasks in the same statement that writes the agent", async () => {
    // A task linked after the request was parsed but before the write must still block it:
    // the guard lives in the upsert itself, so there is no read-then-write window to slip into.
    const original = d1.prepare.bind(d1);
    d1.prepare = (sql: string) => {
      if (/INSERT INTO agents/.test(sql)) task("T-late", "assigned", "impl");
      return original(sql);
    };
    const response = await register("impl", "claude");
    assert.equal(response.status, 409);
    assert.equal(stored("impl").family, "codex");
  });
});

describe("POST /agents registration", () => {
  it("still registers a new agent", async () => {
    const response = await register("new", "Copilot");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).family, "copilot");
  });
});
