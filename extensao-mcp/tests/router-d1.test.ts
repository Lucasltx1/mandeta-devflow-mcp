// POST /route end to end over the D1 store (node:sqlite with the real migrations).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, it } from "node:test";
import { handleAgents } from "../src/routes/agents.ts";
import { createD1RoutingStore, handleRoute } from "../src/routes/route.ts";
import { ReviewerFamilyConflictError } from "../src/services/router.ts";
import type { WorkerEnv } from "../src/types.ts";
import { FakeD1 } from "./d1.ts";

const TOKEN = "test-admin-token";

interface Seed {
  id: string;
  family: string;
  specialties?: string[];
  max_weight?: "light" | "heavy";
  daily_quota?: number;
  used_quota?: number;
  active?: 0 | 1;
}

let d1: FakeD1;
let env: WorkerEnv;

beforeEach(() => {
  d1 = new FakeD1();
  env = { DB: d1, ADMIN_TOKEN: TOKEN } as unknown as WorkerEnv;
});

function seed(...agents: Seed[]): void {
  const insert = d1.db.prepare(`INSERT INTO agents
    (id, name, family, specialties, max_weight, daily_quota, used_quota, active, quota_period)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, date('now'))`);
  for (const a of agents) {
    insert.run(a.id, a.id, a.family, JSON.stringify(a.specialties ?? []), a.max_weight ?? "heavy",
      a.daily_quota ?? 10, a.used_quota ?? 0, a.active ?? 1);
  }
}

function post(body: unknown, token: string | null = TOKEN): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return handleRoute(new Request("http://worker/route", {
    method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body),
  }), env);
}

function used(id: string): number {
  return (d1.db.prepare("SELECT used_quota FROM agents WHERE id = ?").get(id) as { used_quota: number }).used_quota;
}

function count(table: "tasks" | "routing_logs"): number {
  return (d1.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

const task = { title: "Build CRUD", kind: "crud", weight: "light" } as const;

describe("POST /route over D1", () => {
  it("routes by specialty, reserves quota, records task and log, proposes another family", async () => {
    seed(
      { id: "codex-1", family: "codex", specialties: ["crud"], max_weight: "light" },
      { id: "codex-2", family: "codex" },
      { id: "claude-1", family: "claude", used_quota: 2 },
    );
    const res = await post({ ...task, task_id: "T-1" });
    assert.equal(res.status, 201);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.task_id, "T-1");
    assert.equal(body.implementer.id, "codex-1");
    assert.equal(body.review.status, "assigned");
    assert.equal(body.review.reviewer.family, "claude");

    assert.equal(used("codex-1"), 1);
    assert.equal(used("claude-1"), 2, "reviewer quota is only spent when the review is assigned");
    const row = d1.db.prepare("SELECT * FROM tasks WHERE id = 'T-1'").get() as Record<string, unknown>;
    assert.equal(row.status, "assigned");
    assert.equal(row.assignee_id, "codex-1");
    assert.equal(row.reviewer_id, "claude-1");
    assert.equal(row.kind, "crud");
    const log = d1.db.prepare("SELECT * FROM routing_logs WHERE task_id = 'T-1'").get() as Record<string, unknown>;
    assert.equal(log.selected_agent_id, "codex-1");
    assert.equal(log.score, body.implementer.score);
    assert.match(String(log.reason), /specialty match/);
  });

  it("generates a task id when none is given", async () => {
    seed({ id: "a", family: "codex" });
    const body = await (await post(task)).json() as Record<string, any>;
    assert.match(body.task_id, /^[0-9a-f-]{36}$/);
    assert.equal(count("tasks"), 1);
  });

  it("queues the review instead of using the same family", async () => {
    seed({ id: "codex-1", family: "codex" }, { id: "codex-2", family: "codex" },
      { id: "claude-1", family: "claude", daily_quota: 1, used_quota: 1 });
    const res = await post({ ...task, task_id: "Q" });
    assert.equal(res.status, 201);
    const body = await res.json() as Record<string, any>;
    assert.deepEqual(body.review, { status: "queued", reviewer: null });
    const row = d1.db.prepare("SELECT reviewer_id FROM tasks WHERE id = 'Q'").get() as Record<string, unknown>;
    assert.equal(row.reviewer_id, null);
  });

  it("concurrent routes never push an agent past its daily quota", async () => {
    seed(
      { id: "a-last-slot", family: "codex", used_quota: 9 },
      { id: "b-last-slot", family: "claude", used_quota: 9 },
      { id: "c-backup", family: "copilot", daily_quota: 100, used_quota: 95 },
    );
    const results = await Promise.all([1, 2, 3, 4].map((n) => post({ ...task, task_id: `C-${n}` })));
    assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201]);
    assert.equal(used("a-last-slot"), 10);
    assert.equal(used("b-last-slot"), 10);
    assert.equal(used("c-backup"), 97);
    assert.equal(count("tasks"), 4);
  });

  it("answers 503 and records nothing when no agent can take the task", async () => {
    seed({ id: "light", family: "codex", max_weight: "light" },
      { id: "off", family: "claude", active: 0 }, { id: "spent", family: "copilot", daily_quota: 2, used_quota: 2 });
    const res = await post({ ...task, weight: "heavy" });
    assert.equal(res.status, 503);
    assert.equal(count("tasks"), 0);
    assert.equal(count("routing_logs"), 0);
    assert.equal(used("spent"), 2);
  });

  it("a duplicate task id answers 409 and gives the reserved quota back", async () => {
    seed({ id: "a", family: "codex" });
    assert.equal((await post({ ...task, task_id: "D" })).status, 201);
    const res = await post({ ...task, task_id: "D" });
    assert.equal(res.status, 409);
    assert.equal(used("a"), 1);
    assert.equal(count("routing_logs"), 1);
  });

  it("an unexpected storage failure answers 500 and gives the quota back", async () => {
    seed({ id: "a", family: "codex" });
    d1.db.exec("DROP TABLE routing_logs");
    const original = console.error;
    console.error = () => {};
    try {
      const res = await post({ ...task, task_id: "E" });
      assert.equal(res.status, 500);
    } finally {
      console.error = original;
    }
    assert.equal(used("a"), 0);
    assert.equal(count("tasks"), 0, "the batch is all or nothing");
  });

  it("requires the admin bearer token before touching quota", async () => {
    seed({ id: "a", family: "codex" });
    assert.equal((await post(task, null)).status, 401);
    assert.equal((await post(task, "wrong")).status, 401);
    env = { DB: d1 } as unknown as WorkerEnv;
    assert.equal((await post(task, "undefined")).status, 401, "no ADMIN_TOKEN configured means closed");
    assert.equal(used("a"), 0);
  });

  it("rejects other methods and invalid bodies", async () => {
    seed({ id: "a", family: "codex" });
    assert.equal((await handleRoute(new Request("http://worker/route"), env)).status, 405);
    for (const body of ["not json", [], { ...task, weight: "medium" }, { ...task, title: " " }]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body));
    }
    assert.equal(used("a"), 0);
  });
});

describe("reviewer family re-checked at write time", () => {
  // Runs `change` (like a concurrent POST /agents) after the registry was read but
  // before the first write, then lets the real D1 store write.
  function storeChangingFamiliesBeforeFirstWrite(change: () => unknown) {
    const store = createD1RoutingStore(env.DB);
    let changed = false;
    return {
      ...store,
      async recordRoute(record: Parameters<typeof store.recordRoute>[0]) {
        if (!changed) {
          changed = true;
          await change();
        }
        return store.recordRoute(record);
      },
    };
  }

  // The same write a concurrent POST /agents would make.
  async function putAgent(id: string, family: string): Promise<void> {
    const res = await handleAgents(new Request("http://worker/agents", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ id, family, specialties: [], max_weight: "heavy", daily_quota: 10 }),
    }), env);
    assert.equal(res.status, 200);
  }

  function setFamily(id: string, family: string): void {
    d1.db.prepare("UPDATE agents SET family = ? WHERE id = ?").run(family, id);
  }

  function storedPair(taskId: string): { assignee: string; reviewer: string | null } {
    const row = d1.db.prepare(`SELECT a.family AS assignee, r.family AS reviewer FROM tasks t
      JOIN agents a ON a.id = t.assignee_id LEFT JOIN agents r ON r.id = t.reviewer_id
      WHERE t.id = ?`).get(taskId) as { assignee: string; reviewer: string | null };
    return { ...row };
  }

  it("re-selects a reviewer of another family when the proposed one joins the implementer's family", async () => {
    seed({ id: "codex-1", family: "codex", specialties: ["crud"] },
      { id: "claude-1", family: "claude" }, { id: "copilot-1", family: "copilot", used_quota: 5 });
    const store = storeChangingFamiliesBeforeFirstWrite(() => setFamily("claude-1", "codex"));
    const res = await handleRoute(new Request("http://worker/route", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ ...task, task_id: "R-1" }),
    }), env, store);
    assert.equal(res.status, 201);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.review.reviewer.id, "copilot-1");
    assert.deepEqual(storedPair("R-1"), { assignee: "codex", reviewer: "copilot" });
    assert.equal(count("routing_logs"), 1);
    assert.equal(used("codex-1"), 1);
  });

  it("queues the review when the only other family disappears mid-route", async () => {
    seed({ id: "codex-1", family: "codex", specialties: ["crud"] }, { id: "claude-1", family: "claude" });
    // Case, tabs and spaces around the name still mean the same family.
    const store = storeChangingFamiliesBeforeFirstWrite(() => putAgent("claude-1", "\tCodex\t"));
    const res = await handleRoute(new Request("http://worker/route", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ ...task, task_id: "R-2" }),
    }), env, store);
    assert.equal(res.status, 201);
    assert.deepEqual((await res.json() as Record<string, any>).review, { status: "queued", reviewer: null });
    assert.deepEqual(storedPair("R-2"), { assignee: "codex", reviewer: null });
    assert.equal(count("routing_logs"), 1);
  });

  it("a family re-registered with tabs through POST /agents cannot pair with the implementer", async () => {
    seed({ id: "codex-1", family: "codex", specialties: ["crud"] },
      { id: "claude-1", family: "claude" }, { id: "copilot-1", family: "copilot", used_quota: 5 });
    const store = storeChangingFamiliesBeforeFirstWrite(() => putAgent("claude-1", "\t CODEX\n"));
    const res = await handleRoute(new Request("http://worker/route", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ ...task, task_id: "R-3" }),
    }), env, store);
    assert.equal(res.status, 201);
    assert.equal((await res.json() as Record<string, any>).review.reviewer.id, "copilot-1");
    assert.deepEqual(storedPair("R-3"), { assignee: "codex", reviewer: "copilot" });
  });

  it("when the implementer changes family mid-route, the response and log show the family written", async () => {
    seed({ id: "impl", family: "claude", specialties: ["crud"] },
      { id: "codex-2", family: "codex" }, { id: "claude-2", family: "claude", used_quota: 1 });
    const store = storeChangingFamiliesBeforeFirstWrite(() => putAgent("impl", "codex"));
    const res = await handleRoute(new Request("http://worker/route", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ ...task, task_id: "R-4" }),
    }), env, store);
    assert.equal(res.status, 201);
    const body = await res.json() as Record<string, any>;
    assert.deepEqual(storedPair("R-4"), { assignee: "codex", reviewer: "claude" });
    assert.equal(body.implementer.id, "impl");
    assert.equal(body.implementer.family, "codex");
    assert.equal(body.review.reviewer.id, "claude-2");
    assert.equal(body.review.reviewer.family, "claude");
    const log = d1.db.prepare("SELECT reason FROM routing_logs WHERE task_id = 'R-4'").get() as { reason: string };
    assert.match(log.reason, /reviewer claude-2 \(claude\)/);
  });

  it("a legacy family the migration could not normalize is never routed to", async () => {
    // U+00A0 survives SQLite's trim in migration 0002; such a row must not be paired.
    seed({ id: "claude-1", family: "claude", specialties: ["crud"] },
      { id: "codex-legacy", family: "codex " }, { id: "copilot-1", family: "copilot", used_quota: 5 });
    const store = storeChangingFamiliesBeforeFirstWrite(() => putAgent("claude-1", "codex"));
    const res = await handleRoute(new Request("http://worker/route", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ ...task, task_id: "L-1" }),
    }), env, store);
    assert.equal(res.status, 201);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.implementer.id, "claude-1");
    assert.equal(body.review.reviewer.id, "copilot-1");
    assert.deepEqual(storedPair("L-1"), { assignee: "codex", reviewer: "copilot" });
  });

  it("a legacy agent is not picked as implementer either, until re-registered", async () => {
    seed({ id: "codex-legacy", family: " Codex ", specialties: ["crud"] });
    assert.equal((await post({ ...task, task_id: "L-2" })).status, 503);
    assert.equal(used("codex-legacy"), 0);
    await putAgent("codex-legacy", " Codex ");
    assert.equal((await post({ ...task, task_id: "L-3" })).status, 201);
  });

  it("a legacy family with non-ASCII capitals (left by SQLite's lower) is skipped too", async () => {
    seed({ id: "upper", family: "ĆLAUDE", specialties: ["crud"] });
    assert.equal((await post({ ...task, task_id: "L-4" })).status, 503);
    await putAgent("upper", "ĆLAUDE");
    assert.equal((await post({ ...task, task_id: "L-5" })).status, 201);
  });

  it("the store refuses a same-family pair, also when the implementer changed family, and writes nothing", async () => {
    seed({ id: "codex-1", family: "codex" }, { id: "claude-1", family: "claude" });
    const store = createD1RoutingStore(env.DB);
    const [implementer, reviewer] = await store.listActiveAgents();
    const record = {
      taskId: "S", request: { taskId: "S", title: "t", kind: "crud", weight: "light" as const, tags: [] },
      implementer: { agent: implementer!, score: 1, reason: "r" },
      reviewer: { agent: reviewer!, score: 1, reason: "r" },
    };
    setFamily("codex-1", "claude");
    await assert.rejects(store.recordRoute(record), ReviewerFamilyConflictError);
    assert.equal(count("tasks"), 0);
    assert.equal(count("routing_logs"), 0);
    setFamily("codex-1", "codex");
    await store.recordRoute(record);
    assert.deepEqual(storedPair("S"), { assignee: "codex", reviewer: "claude" });
  });
});

describe("family normalization", () => {
  it("POST /agents stores the family trimmed and lower-cased", async () => {
    const res = await handleAgents(new Request("http://worker/agents", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ id: "x", family: "\t Ćlaude\u00a0\n", specialties: [], max_weight: "light", daily_quota: 1 }),
    }), env);
    assert.equal(res.status, 200);
    assert.equal((await res.json() as Record<string, any>).family, "ćlaude");
    assert.equal((d1.db.prepare("SELECT family FROM agents WHERE id = 'x'").get() as { family: string }).family, "ćlaude");
  });

  it("migration 0002 normalizes families already registered", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
    const insert = db.prepare(`INSERT INTO agents (id, name, family, max_weight, daily_quota)
      VALUES (?, ?, ?, 'heavy', 1)`);
    insert.run("a", "a", "\tCodex\r\n");
    insert.run("b", "b", " claude ");
    insert.run("c", "c", "copilot");
    db.exec(readFileSync(new URL("../migrations/0002_normalize_agent_family.sql", import.meta.url), "utf8"));
    const rows = db.prepare("SELECT id, family FROM agents ORDER BY id").all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [{ id: "a", family: "codex" }, { id: "b", family: "claude" }, { id: "c", family: "copilot" }]);
  });
});

describe("D1 routing store", () => {
  it("reserveQuota is false once the quota is used up or the agent is inactive", async () => {
    seed({ id: "a", family: "codex", daily_quota: 1 }, { id: "off", family: "codex", active: 0 });
    const store = createD1RoutingStore(env.DB);
    assert.equal(await store.reserveQuota("a"), true);
    assert.equal(await store.reserveQuota("a"), false);
    assert.equal(await store.reserveQuota("off"), false);
    assert.equal(used("a"), 1);
  });

  it("releaseQuota never goes below zero", async () => {
    seed({ id: "a", family: "codex" });
    const store = createD1RoutingStore(env.DB);
    await store.releaseQuota("a");
    assert.equal(used("a"), 0);
  });

  it("listActiveAgents parses specialties and skips inactive agents", async () => {
    seed({ id: "a", family: "codex", specialties: ["ui", "docs"] }, { id: "off", family: "codex", active: 0 });
    const agents = await createD1RoutingStore(env.DB).listActiveAgents();
    assert.deepEqual(agents.map((a) => [a.id, a.specialties, a.active]), [["a", ["ui", "docs"], true]]);
  });
});
