import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseRouteRequest,
  routeTask,
  selectAgent,
  selectReviewer,
  TaskConflictError,
  type RouteRecord,
  type RouteRequest,
  type RoutingAgent,
  type RoutingStore,
} from "../src/services/router.ts";

function agent(overrides: Partial<RoutingAgent> & Pick<RoutingAgent, "id" | "family">): RoutingAgent {
  return {
    specialties: [],
    max_weight: "heavy",
    daily_quota: 10,
    used_quota: 0,
    active: true,
    ...overrides,
  };
}

function request(overrides: Partial<RouteRequest> = {}): RouteRequest {
  return { taskId: null, title: "Task", kind: "ui", weight: "light", tags: [], ...overrides };
}

class MemoryStore implements RoutingStore {
  readonly records: RouteRecord[] = [];
  readonly released: string[] = [];
  agents: RoutingAgent[];
  failRecordWith: Error | null = null;
  /** Agent ids whose reservation fails, simulating a concurrent route taking the last unit. */
  racedIds = new Set<string>();

  constructor(agents: RoutingAgent[]) {
    this.agents = agents;
  }

  async listActiveAgents() {
    return this.agents.filter((a) => a.active).map((a) => ({ ...a }));
  }

  async reserveQuota(agentId: string) {
    const target = this.agents.find((a) => a.id === agentId);
    if (!target || this.racedIds.has(agentId) || target.used_quota >= target.daily_quota) return false;
    this.agents = this.agents.map((a) => a.id === agentId ? { ...a, used_quota: a.used_quota + 1 } : a);
    return true;
  }

  async releaseQuota(agentId: string) {
    this.released.push(agentId);
    this.agents = this.agents.map((a) => a.id === agentId ? { ...a, used_quota: a.used_quota - 1 } : a);
  }

  async recordRoute(record: RouteRecord) {
    if (this.failRecordWith) throw this.failRecordWith;
    this.records.push(record);
  }

  used(agentId: string) {
    return this.agents.find((a) => a.id === agentId)?.used_quota;
  }
}

describe("selectAgent", () => {
  it("prefers specialty match over lower quota usage", () => {
    const agents = [
      agent({ id: "idle", family: "codex", specialties: ["docs"], used_quota: 0 }),
      agent({ id: "ui-busy", family: "antigravity", specialties: ["ui"], used_quota: 8 }),
    ];
    assert.equal(selectAgent(agents, request({ kind: "ui" }))?.agent.id, "ui-busy");
  });

  it("matches specialties through tags, case-insensitively", () => {
    const agents = [
      agent({ id: "a", family: "codex" }),
      agent({ id: "b", family: "claude", specialties: ["Security"] }),
    ];
    const selection = selectAgent(agents, request({ kind: "crud", tags: ["security"] }));
    assert.equal(selection?.agent.id, "b");
    assert.match(selection!.reason, /specialty match \(security\)/);
  });

  it("chooses the lowest relative quota usage among equal matches", () => {
    const agents = [
      agent({ id: "big", family: "claude", specialties: ["ui"], daily_quota: 100, used_quota: 40 }),
      agent({ id: "small", family: "codex", specialties: ["ui"], daily_quota: 10, used_quota: 5 }),
      agent({ id: "fresh", family: "copilot", specialties: ["ui"], daily_quota: 4, used_quota: 1 }),
    ];
    assert.equal(selectAgent(agents, request())?.agent.id, "fresh");
  });

  it("ranks close quota ratios before rounding the published score", () => {
    const agents = [
      agent({ id: "a", family: "claude", daily_quota: 100_000, used_quota: 50_001 }),
      agent({ id: "b", family: "codex", daily_quota: 100_000, used_quota: 50_000 }),
    ];
    assert.equal(selectAgent(agents, request())?.agent.id, "b");
  });

  it("never routes heavy tasks to light-only agents", () => {
    const agents = [agent({ id: "light", family: "antigravity", specialties: ["ui"], max_weight: "light" })];
    assert.equal(selectAgent(agents, request({ weight: "heavy" })), null);
  });

  it("prefers a light agent for a light task when specialty ties", () => {
    const agents = [
      agent({ id: "heavy", family: "claude", specialties: ["ui"] }),
      agent({ id: "light", family: "antigravity", specialties: ["ui"], max_weight: "light", used_quota: 5 }),
    ];
    assert.equal(selectAgent(agents, request())?.agent.id, "light");
  });

  it("skips inactive and exhausted agents, including zero quota", () => {
    const agents = [
      agent({ id: "off", family: "claude", specialties: ["ui"], active: false }),
      agent({ id: "full", family: "codex", specialties: ["ui"], used_quota: 10 }),
      agent({ id: "zero", family: "copilot", specialties: ["ui"], daily_quota: 0 }),
    ];
    assert.equal(selectAgent(agents, request()), null);
  });

  it("falls back to a non-specialist when no specialist is available", () => {
    const agents = [agent({ id: "generalist", family: "codex" })];
    assert.equal(selectAgent(agents, request())?.agent.id, "generalist");
  });

  it("breaks exact ties deterministically by id", () => {
    const agents = [agent({ id: "b", family: "codex" }), agent({ id: "a", family: "claude" })];
    assert.equal(selectAgent(agents, request())?.agent.id, "a");
  });
});

describe("selectReviewer", () => {
  for (const weight of ["light", "heavy"] as const) {
    it(`requires a heavy reviewer for a ${weight} task`, () => {
      const implementer = agent({ id: "claude", family: "claude" });
      const lightSpecialist = agent({
        id: "copilot", family: "copilot", max_weight: "light", specialties: ["ui"],
      });
      const heavyReviewer = agent({ id: "codex", family: "codex" });
      assert.equal(selectReviewer([lightSpecialist, heavyReviewer], request({ weight }), implementer)?.agent.id,
        heavyReviewer.id);
      assert.equal(selectReviewer([lightSpecialist], request({ weight }), implementer), null);
    });
  }

  it("never picks a reviewer from the implementer's family", () => {
    const implementer = agent({ id: "claude-main", family: "claude", specialties: ["ui"] });
    const agents = [
      implementer,
      agent({ id: "claude-sub", family: "CLAUDE ", specialties: ["ui"] }),
      agent({ id: "codex", family: "codex", used_quota: 9 }),
    ];
    assert.equal(selectReviewer(agents, request(), implementer)?.agent.id, "codex");
  });

  it("returns null (review queued) when only the same family has quota", () => {
    const implementer = agent({ id: "claude-main", family: "claude" });
    const agents = [
      implementer,
      agent({ id: "claude-sub", family: "claude" }),
      agent({ id: "codex", family: "codex", used_quota: 10 }),
    ];
    assert.equal(selectReviewer(agents, request(), implementer), null);
  });
});

describe("routeTask", () => {
  it("reserves implementer quota and records a cross-family reviewer", async () => {
    const store = new MemoryStore([
      agent({ id: "claude", family: "claude", specialties: ["tests"] }),
      agent({ id: "codex", family: "codex" }),
    ]);
    const result = await routeTask(store, request({ kind: "tests", weight: "heavy" }), () => "generated");

    assert.ok(result.ok);
    assert.equal(result.taskId, "generated");
    assert.equal(result.implementer.agent.id, "claude");
    assert.equal(result.reviewer?.agent.id, "codex");
    assert.equal(store.used("claude"), 1);
    assert.equal(store.used("codex"), 0, "reviewer quota is not consumed at routing time");
    assert.equal(store.records.length, 1);
  });

  it("uses the caller's task id when provided", async () => {
    const store = new MemoryStore([agent({ id: "a", family: "codex" })]);
    const result = await routeTask(store, request({ taskId: "T-1" }), () => "unused");
    assert.ok(result.ok);
    assert.equal(result.taskId, "T-1");
  });

  it("queues the review when no other family is available", async () => {
    const store = new MemoryStore([agent({ id: "solo", family: "codex" })]);
    const result = await routeTask(store, request(), () => "t");
    assert.ok(result.ok);
    assert.equal(result.reviewer, null);
    assert.equal(store.records[0]?.reviewer, null);
  });

  it("falls through to the next candidate when a reservation loses a race", async () => {
    const store = new MemoryStore([
      agent({ id: "best", family: "claude", specialties: ["ui"] }),
      agent({ id: "next", family: "codex", specialties: ["ui"], used_quota: 3 }),
    ]);
    store.racedIds.add("best");
    const result = await routeTask(store, request(), () => "t");
    assert.ok(result.ok);
    assert.equal(result.implementer.agent.id, "next");
  });

  it("returns no_agent_available without recording anything", async () => {
    const store = new MemoryStore([agent({ id: "full", family: "codex", used_quota: 10 })]);
    const result = await routeTask(store, request(), () => "t");
    assert.deepEqual(result, { ok: false, reason: "no_agent_available" });
    assert.equal(store.records.length, 0);
  });

  it("releases the reserved quota when recording fails", async () => {
    const store = new MemoryStore([agent({ id: "a", family: "codex" })]);
    store.failRecordWith = new TaskConflictError("T-1");
    await assert.rejects(routeTask(store, request({ taskId: "T-1" }), () => "t"), TaskConflictError);
    assert.deepEqual(store.released, ["a"]);
    assert.equal(store.used("a"), 0);
  });
});

describe("parseRouteRequest", () => {
  it("normalizes kind and tags", () => {
    const parsed = parseRouteRequest({ title: " Login ", kind: " UI ", weight: "light", tags: ["A11y", "a11y"] });
    assert.deepEqual(parsed, {
      ok: true,
      value: { taskId: null, title: "Login", kind: "ui", weight: "light", tags: ["a11y"] },
    });
  });

  const invalid: Array<[string, unknown]> = [
    ["non-object", []],
    ["null body", null],
    ["missing title", { kind: "ui", weight: "light" }],
    ["blank kind", { title: "x", kind: "  ", weight: "light" }],
    ["unknown weight", { title: "x", kind: "ui", weight: "medium" }],
    ["non-string tag", { title: "x", kind: "ui", weight: "light", tags: [1] }],
    ["too many tags", { title: "x", kind: "ui", weight: "light", tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }],
    ["oversized title", { title: "x".repeat(201), kind: "ui", weight: "light" }],
    ["blank task_id", { task_id: "", title: "x", kind: "ui", weight: "light" }],
  ];
  for (const [name, body] of invalid) {
    it(`rejects ${name}`, () => {
      assert.equal(parseRouteRequest(body).ok, false);
    });
  }
});
