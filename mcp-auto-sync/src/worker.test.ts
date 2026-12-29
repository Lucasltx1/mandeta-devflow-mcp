import assert from "node:assert/strict";
import { test } from "node:test";
import { FatalError, runFamily, ToolRefusal, type McpPort, type WorkerOptions } from "./worker.ts";
import type { CliResult } from "./clis.ts";

const NOW = 1_800_000_000_000;
const OK: CliResult = { code: 0, stdout: "", stderr: "", timedOut: false };
const FAIL: CliResult = { code: 1, stdout: "", stderr: "boom", timedOut: false };
const QUOTA: CliResult = { code: 1, stdout: "", stderr: "ERROR: You've hit your usage limit. Try again in 1 hour.", timedOut: false };

interface Task { seq: number; status: string; assignee: string; claimedBy: string | null }

/** In-memory DevFlow: enough of the real contract to drive the worker. */
function fakeServer(tasks: Task[], overrides: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const find = (args: Record<string, unknown>) => tasks.find(t => t.seq === args.task)!;
  const tools: Record<string, (args: Record<string, unknown>) => unknown> = {
    executor_poll: () => ({ ready: tasks.filter(t => t.status === "PENDING" && t.assignee === "codex").map(t => t.seq) }),
    project_status: () => ({ tasks, next: tasks.filter(t => t.status === "PENDING") }),
    claim_task: args => { Object.assign(find(args), { status: "IN_PROGRESS", claimedBy: "codex" }); return {}; },
    heartbeat_task: () => ({}),
    complete_task: args => { Object.assign(find(args), { status: args.status, claimedBy: null }); return {}; },
    report_quota_exhausted: () => {
      for (const t of tasks) if (t.claimedBy === "codex") Object.assign(t, { status: "PENDING", claimedBy: null, assignee: "claude" });
      return { locksReleased: true };
    },
    ...overrides,
  };
  const mcp: McpPort = { async call(name, args) { calls.push([name, args]); return tools[name]!(args); } };
  return { mcp, calls, named: (name: string) => calls.filter(([n]) => n === name).map(([, args]) => args) };
}

function options(mcp: McpPort, run: WorkerOptions["run"], extra: Partial<WorkerOptions> = {}): WorkerOptions & { logs: Record<string, unknown>[]; sleeps: number[] } {
  const logs: Record<string, unknown>[] = [], sleeps: number[] = [];
  let clock = NOW;
  return { family: "codex", project: "demo", once: true, includeAssigned: false, timeoutMs: 60_000, mcp, run, signal: new AbortController().signal,
    now: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms; }, log: entry => { logs.push(entry); }, logs, sleeps, ...extra };
}
const pending = (seq = 1, assignee = "codex"): Task => ({ seq, status: "PENDING", assignee, claimedBy: null });

test("claims a ready task, runs the CLI and finishes when the task was delivered", async () => {
  const tasks = [pending()];
  const { mcp, named } = fakeServer(tasks);
  const opts = options(mcp, async task => { assert.equal(task, 1); assert.equal(tasks[0]!.status, "IN_PROGRESS"); tasks[0]!.status = "REVIEW"; return OK; });
  assert.equal(await runFamily(opts), "delivered");
  assert.equal(named("claim_task")[0]!.agent, "codex");
  assert.ok(Number(named("claim_task")[0]!.lease_ttl_sec) > 60);
  assert.equal(named("complete_task").length, 0);
});

test("reports exhausted quota with the reset time and never the provider text", async () => {
  const { mcp, named } = fakeServer([pending()]);
  const opts = options(mcp, async () => QUOTA);
  assert.equal(await runFamily(opts), "quota");
  const [report] = named("report_quota_exhausted");
  assert.equal(report!.agent, "codex");
  assert.ok(Number(report!.cooldown_until) >= NOW + 3_600_000);
  assert.equal(report!.error, "usage limit");
  assert.equal(named("complete_task").length, 0);
  assert.ok(!JSON.stringify(opts.logs).includes("hit your"));
});

test("keeps reporting quota until the server accepts it", async () => {
  let attempts = 0;
  const { mcp } = fakeServer([pending()], { report_quota_exhausted: () => { attempts += 1; if (attempts < 3) throw new Error("network"); return { locksReleased: true }; } });
  assert.equal(await runFamily(options(mcp, async () => QUOTA)), "quota");
  assert.equal(attempts, 3);
});

test("in watch mode the family waits for its cooldown before polling again", async () => {
  const controller = new AbortController();
  const tasks = [pending(), pending(2)];
  let runs = 0;
  const server = fakeServer(tasks, { report_quota_exhausted: () => { tasks[0]!.status = "PENDING"; tasks[0]!.claimedBy = null; return { locksReleased: true }; } });
  const opts = options(server.mcp, async () => {
    runs += 1;
    if (runs === 1) return QUOTA;
    controller.abort();
    tasks[0]!.status = "REVIEW";
    return OK;
  }, { once: false, signal: controller.signal });
  await runFamily(opts);
  assert.equal(runs, 2);
  assert.ok(opts.sleeps.reduce((a, b) => a + b, 0) >= 3_600_000);
  assert.ok(Math.max(...opts.sleeps) <= 60_000 * 5); // long waits are sliced, so a stop is noticed
});

test("retries a failed run once, then blocks the task without leaking CLI output", async () => {
  const { mcp, named } = fakeServer([pending()]);
  let runs = 0;
  const opts = options(mcp, async () => { runs += 1; return FAIL; });
  assert.equal(await runFamily(opts), "blocked");
  assert.equal(runs, 2);
  assert.equal(named("heartbeat_task").length, 1);
  const [done] = named("complete_task");
  assert.equal(done!.status, "BLOCKED");
  assert.ok(!String(done!.report).includes("boom"));
});

test("a CLI that exits cleanly without delivering is a failure", async () => {
  const { mcp, named } = fakeServer([pending()]);
  assert.equal(await runFamily(options(mcp, async () => OK)), "blocked");
  assert.equal(named("complete_task")[0]!.status, "BLOCKED");
});

test("a missing approval blocks the task once and stops the family", async () => {
  const { mcp, named } = fakeServer([pending(), pending(2)]);
  const stdout = JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", tool: "commit_files", error: { message: "interactive approval is unavailable in exec mode" } } });
  let runs = 0;
  assert.equal(await runFamily(options(mcp, async () => { runs += 1; return { ...OK, stdout }; }, { once: false })), "misconfigured");
  assert.equal(runs, 1);
  assert.equal(named("claim_task").length, 1);
  assert.match(String(named("complete_task")[0]!.report), /commit_files/);
});

test("does not touch a task that another agent took over", async () => {
  const tasks = [pending()];
  const { mcp, named } = fakeServer(tasks);
  assert.equal(await runFamily(options(mcp, async () => { Object.assign(tasks[0]!, { claimedBy: "claude", assignee: "claude" }); return FAIL; })), "lost");
  assert.equal(named("complete_task").length, 0);
});

test("a refused claim runs nothing", async () => {
  const { mcp } = fakeServer([pending()], { claim_task: () => { throw new ToolRefusal("claim_task"); } });
  assert.equal(await runFamily(options(mcp, async () => assert.fail("must not run"))), "idle");
});

test("explicit assignments run only when asked for, and only for the own family", async () => {
  const tasks = [pending(4, "claude"), pending(5, "codex:tests"), pending(6, "codex")];
  const server = fakeServer(tasks, { executor_poll: () => ({ ready: [] }) });
  assert.equal(await runFamily(options(server.mcp, async () => assert.fail("must not run"))), "idle");
  const ran: number[] = [];
  await runFamily(options(server.mcp, async task => { ran.push(task); tasks[2]!.status = "REVIEW"; return OK; }, { includeAssigned: true }));
  assert.deepEqual(ran, [6]);
});

test("a network failure in watch mode is logged and retried", async () => {
  const controller = new AbortController();
  let polls = 0;
  const { mcp } = fakeServer([], { executor_poll: () => { polls += 1; if (polls === 1) throw new Error("fetch failed secret-value"); controller.abort(); return { ready: [] }; } });
  const opts = options(mcp, async () => OK, { once: false, signal: controller.signal });
  await runFamily(opts);
  assert.equal(polls, 2);
  assert.ok(!JSON.stringify(opts.logs).includes("secret-value"));
});

test("in once mode a network failure is an error", async () => {
  const { mcp } = fakeServer([], { executor_poll: () => { throw new Error("fetch failed"); } });
  await assert.rejects(runFamily(options(mcp, async () => OK)));
});

test("a rejected credential stops the family instead of retrying forever", async () => {
  const { mcp } = fakeServer([], { executor_poll: () => { throw new FatalError("rejected"); } });
  await assert.rejects(runFamily(options(mcp, async () => OK, { once: false })), FatalError);
});

test("a stop during a killed run leaves the task to the lease instead of blocking it", async () => {
  const controller = new AbortController();
  const { mcp, named } = fakeServer([pending()]);
  const opts = options(mcp, async () => { controller.abort(); return { ...FAIL, code: null }; }, { once: false, signal: controller.signal });
  assert.equal(await runFamily(opts), "stopped");
  assert.equal(named("complete_task").length, 0);
});
