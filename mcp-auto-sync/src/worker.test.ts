import assert from "node:assert/strict";
import { test } from "node:test";
import { checkReady, FatalError, ProtocolError, RENEW_MS, REVIEW_POLL_MS, runFamily, ToolRefusal, type McpPort, type WorkerOptions } from "./worker.ts";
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
    now: () => clock, sleep: async (ms, signal) => {
      // Lease renewal waits in parallel with the CLI; tests that need it to fire pass their own sleep.
      if (ms === RENEW_MS) return new Promise(resolve => { signal?.addEventListener("abort", () => resolve(), { once: true }); });
      sleeps.push(ms);
      clock += ms;
    }, log: entry => { logs.push(entry); }, logs, sleeps, ...extra };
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

test("a task the agent closed as BLOCKED is not a delivery and is not tried again", async () => {
  const tasks = [pending()];
  const { mcp, named } = fakeServer(tasks);
  let runs = 0;
  const opts = options(mcp, async () => { runs += 1; Object.assign(tasks[0]!, { status: "BLOCKED", claimedBy: null }); return OK; });
  assert.equal(await runFamily(opts), "blocked");
  assert.equal(runs, 1);
  assert.equal(named("complete_task").length, 0); // the agent's own report stays
  assert.deepEqual(opts.logs.map(entry => entry.event), ["started", "blocked"]);
});

test("a task closed as COMPLETE is a delivery", async () => {
  const tasks = [pending()];
  const { mcp } = fakeServer(tasks);
  assert.equal(await runFamily(options(mcp, async () => { tasks[0]!.status = "COMPLETE"; return OK; })), "delivered");
});

test("a renewal refused because the agent blocked the task lets the CLI finish", async () => {
  const tasks = [pending()];
  const { mcp } = fakeServer(tasks, { heartbeat_task: () => { throw new ToolRefusal("heartbeat_task", "conflict"); } });
  const run: WorkerOptions["run"] = async (_task, signal) => {
    Object.assign(tasks[0]!, { status: "BLOCKED", claimedBy: null });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(signal.aborted, false);
    return OK;
  };
  assert.equal(await runFamily(options(mcp, run, { sleep: renewing(1).sleep })), "blocked");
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
  const { mcp } = fakeServer([pending()], { claim_task: () => { throw new ToolRefusal("claim_task", "conflict"); } });
  assert.equal(await runFamily(options(mcp, async () => assert.fail("must not run"))), "idle");
});

test("a claim refused for another reason is an error, not an empty queue", async () => {
  for (const code of ["invalid_input", "not_found", "forbidden", "unknown"]) {
    const { mcp } = fakeServer([pending()], { claim_task: () => { throw new ToolRefusal("claim_task", code); } });
    const opts = options(mcp, async () => assert.fail("must not run"));
    assert.equal(await runFamily(opts), "refused", code);
    assert.ok(opts.logs.some(entry => entry.event === "claim_refused" && entry.code === code));
  }
});

test("a task re-routed between the poll and the claim is an ordinary race", async () => {
  const tasks = [pending()];
  const { mcp } = fakeServer(tasks, { claim_task: () => { tasks[0]!.assignee = "claude"; throw new ToolRefusal("claim_task", "forbidden"); } });
  assert.equal(await runFamily(options(mcp, async () => assert.fail("must not run"))), "idle");
});

test("one refused task does not stop the others", async () => {
  const tasks = [pending(1), pending(2)];
  const { mcp } = fakeServer(tasks, { claim_task: args => {
    if (args.task === 1) throw new ToolRefusal("claim_task", "forbidden");
    Object.assign(tasks[1]!, { status: "IN_PROGRESS", claimedBy: "codex" });
    return {};
  } });
  assert.equal(await runFamily(options(mcp, async task => { assert.equal(task, 2); tasks[1]!.status = "REVIEW"; return OK; })), "delivered");
});

/** A sleep whose renewal waits fire at once, up to `ticks` times; the CLI ends when `stopped` or released. */
function renewing(ticks: number) {
  let left = ticks, release = () => {};
  const exhausted = new Promise<void>(resolve => { release = resolve; });
  const sleep: WorkerOptions["sleep"] = async (ms, signal) => {
    if (ms !== RENEW_MS) return;
    if (left > 0) { left -= 1; return; }
    release();
    await new Promise<void>(resolve => { signal?.addEventListener("abort", () => resolve(), { once: true }); });
  };
  return { sleep, exhausted };
}

test("renews the lease while the CLI works, with the runner's own duration", async () => {
  const tasks = [pending()];
  const { mcp, named } = fakeServer(tasks);
  const { sleep, exhausted } = renewing(3);
  assert.equal(await runFamily(options(mcp, async () => { await exhausted; tasks[0]!.status = "REVIEW"; return OK; }, { sleep })), "delivered");
  const beats = named("heartbeat_task");
  assert.equal(beats.length, 3);
  assert.ok(beats.every(beat => beat.lease_ttl_sec === named("claim_task")[0]!.lease_ttl_sec));
});

test("stops the CLI when the lease is lost, and does not run it again", async () => {
  const tasks = [pending()];
  const { mcp, named } = fakeServer(tasks, { heartbeat_task: () => { throw new ToolRefusal("heartbeat_task", "conflict"); } });
  let runs = 0;
  // The task still names this family: only the lease expired, as after the computer was suspended.
  const run: WorkerOptions["run"] = (_task, signal) => { runs += 1; return new Promise(resolve => { signal.addEventListener("abort", () => resolve({ ...FAIL, code: null }), { once: true }); }); };
  assert.equal(await runFamily(options(mcp, run, { sleep: renewing(1).sleep })), "lost");
  assert.equal(runs, 1);
  assert.equal(named("complete_task").length, 0);
});

test("a renewal refused because the task was delivered lets the CLI finish", async () => {
  const tasks = [pending()];
  const { mcp } = fakeServer(tasks, { heartbeat_task: () => { throw new ToolRefusal("heartbeat_task", "conflict"); } });
  const run: WorkerOptions["run"] = async (_task, signal) => {
    Object.assign(tasks[0]!, { status: "REVIEW", claimedBy: null });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(signal.aborted, false);
    return OK;
  };
  assert.equal(await runFamily(options(mcp, run, { sleep: renewing(1).sleep })), "delivered");
});

test("a renewal that fails to connect is tried again and does not stop the CLI", async () => {
  const tasks = [pending()];
  let beats = 0;
  const { mcp } = fakeServer(tasks, { heartbeat_task: () => { beats += 1; if (beats === 1) throw new Error("network"); return {}; } });
  const { sleep, exhausted } = renewing(2);
  const run: WorkerOptions["run"] = async (_task, signal) => { await exhausted; assert.equal(signal.aborted, false); tasks[0]!.status = "REVIEW"; return OK; };
  assert.equal(await runFamily(options(mcp, run, { sleep })), "delivered");
  assert.equal(beats, 2);
});

test("in watch mode a long outage does not lose the quota report", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const { mcp } = fakeServer([pending()], { report_quota_exhausted: () => {
    attempts += 1;
    if (attempts < 23) throw new Error("network");
    controller.abort();
    return { locksReleased: true };
  } });
  assert.equal(await runFamily(options(mcp, async () => QUOTA, { once: false, signal: controller.signal })), "quota");
  assert.equal(attempts, 23);
});

test("a quota report that never gets through ends when the runner is stopped", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const { mcp } = fakeServer([pending()], { report_quota_exhausted: () => { attempts += 1; if (attempts === 7) controller.abort(); throw new Error("network"); } });
  const opts = options(mcp, async () => QUOTA, { once: false, signal: controller.signal });
  await runFamily(opts);
  assert.equal(attempts, 10); // the round in progress is finished, and no other one starts
  assert.ok(opts.logs.some(entry => entry.event === "error"));
});

test("a poll that fails to connect is retried in once mode", async () => {
  const tasks = [pending()];
  let polls = 0;
  const { mcp } = fakeServer(tasks, { executor_poll: () => { polls += 1; if (polls < 3) throw new Error("network"); return { ready: [1] }; } });
  assert.equal(await runFamily(options(mcp, async () => { tasks[0]!.status = "REVIEW"; return OK; })), "delivered");
  assert.equal(polls, 3);
});

test("a refused poll stops the family instead of repeating forever", async () => {
  let polls = 0;
  const { mcp } = fakeServer([], { executor_poll: () => { polls += 1; throw new ToolRefusal("executor_poll", "forbidden"); } });
  await assert.rejects(runFamily(options(mcp, async () => OK, { once: false })), error => error instanceof FatalError && error.message.includes("forbidden"));
  assert.equal(polls, 1);
});

test("the check reads whether the family is enabled, without registering it as live", async () => {
  const profiles = (routingEnabled: boolean) => ({ list_agent_profiles: () => [{ agentId: "claude", routingEnabled: true }, { agentId: "codex", routingEnabled }] });
  const ready = fakeServer([], profiles(true));
  await checkReady(ready.mcp, "demo", "codex");
  assert.deepEqual(ready.calls.map(([name]) => name), ["project_status", "list_agent_profiles"]);
  await assert.rejects(checkReady(fakeServer([], profiles(false)).mcp, "demo", "codex"), FatalError);
  await assert.rejects(checkReady(fakeServer([], profiles(true)).mcp, "demo", "hermes"), FatalError);
});

test("a malformed answer is a protocol error and is not retried", async () => {
  for (const [tool, answer] of [["executor_poll", {}], ["executor_poll", { ready: ["1"] }], ["project_status", { tasks: "none" }]] as const) {
    let calls = 0;
    const { mcp } = fakeServer([pending()], { [tool]: () => { calls += 1; return answer; } });
    await assert.rejects(runFamily(options(mcp, async () => OK)), ProtocolError);
    assert.equal(calls, 1);
  }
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

// ---- reviews ----
const SHA = "a".repeat(40);
interface Delivery { projectSlug: string; task: number; prNumber: number; updatedAt: number; status?: string; reviewRounds?: number; reviewFeedback?: string; pull?: Record<string, unknown> }

/** DevFlow with deliveries waiting for a verdict, and no task to claim unless given. */
function reviewServer(deliveries: Delivery[], overrides: Parameters<typeof fakeServer>[1] = {}, tasks: Task[] = []) {
  const base = fakeServer(tasks);
  const waiting = (d: Delivery) => (d.status ?? "REVIEW") === "REVIEW";
  return fakeServer(tasks, {
    review_queue: args => ({ reviews: deliveries.filter(d => waiting(d) && (args.project_slug === undefined || args.project_slug === d.projectSlug)), next: null }),
    get_pr_diff: args => ({ headSha: SHA, state: "open", draft: true, truncated: false, diff: `diff of ${String(args.number)}`, ...deliveries.find(d => d.prNumber === args.number)!.pull }),
    project_status: args => args.detail === true
      ? { tasks: deliveries.filter(d => d.projectSlug === args.project_slug).map(d => ({ seq: d.task, status: d.status ?? "REVIEW", updatedAt: d.updatedAt, reviewRounds: d.reviewRounds ?? 0, reviewFeedback: d.reviewFeedback ?? null, title: "Title", acceptance: ["criterion"], report: "did it" })) }
      : base.mcp.call("project_status", args),
    review_task: args => {
      const item = deliveries.find(d => d.projectSlug === args.project_slug && d.task === args.task)!;
      if ((item.status ?? "REVIEW") !== "REVIEW") throw new ToolRefusal("review_task", "conflict");
      Object.assign(item, args.verdict === "APPROVED" ? { status: "COMPLETE" } : { status: "PENDING", reviewRounds: (item.reviewRounds ?? 0) + 1 }, { updatedAt: item.updatedAt + 1, reviewFeedback: args.feedback });
      return { task: {}, commentError: null };
    },
    ...overrides,
  });
}
const delivery = (extra: Partial<Delivery> = {}): Delivery => ({ projectSlug: "demo", task: 4, prNumber: 9, updatedAt: 100, ...extra });
const READ = { tool: "get_file", failed: false, error: "" };
/** A finished review by Codex, which had opened a file unless told otherwise. */
const opinion = (verdict = "APPROVED", calls = [READ]): CliResult => ({
  ...OK, calls, stdout: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `VERDICT ${SHA} ${verdict}\nprivate words` } }),
});
const noTask: WorkerOptions["run"] = async () => assert.fail("no task should run");
/** Stops a watching family after its nth poll wait. */
function watching(waits: number) {
  const stop = new AbortController();
  const slept: number[] = [];
  let clock = NOW;
  return { slept, once: false, signal: stop.signal, now: () => clock, sleep: async (ms: number) => { slept.push(ms); clock += ms; if (slept.length >= waits) stop.abort(); } };
}

test("reviews a waiting delivery with its criteria, report and whole diff, before taking tasks", async () => {
  const item = delivery();
  const { mcp, named } = reviewServer([item], {}, [pending()]);
  const opts = options(mcp, noTask, { review: async request => {
    assert.deepEqual({ ...request, brief: "" }, { project: "demo", task: 4, prNumber: 9, headSha: SHA, brief: "", diff: "diff of 9" });
    for (const part of ["Title", "criterion", "did it"]) assert.ok(request.brief.includes(part), part);
    return opinion();
  } });
  assert.equal(await runFamily(opts), "reviewed");
  assert.equal(item.status, "COMPLETE");
  assert.deepEqual(named("review_queue"), [{ project_slug: "demo" }]);
  assert.deepEqual(named("review_task"), [{
    project_slug: "demo", task: 4, agent: "codex", head_sha: SHA, verdict: "APPROVED", feedback: "private words\n\nParecer de codex, gravado pelo executor local.",
    expected_updated_at: 100, require_draft: true,
  }]);
  assert.equal(named("claim_task").length, 0);
  assert.ok(!JSON.stringify(opts.logs).includes("private words"));
});

test("without a project it reviews in every project and never asks for tasks", async () => {
  const item = delivery({ projectSlug: "other" });
  const { mcp, named } = reviewServer([item]);
  assert.equal(await runFamily(options(mcp, noTask, { project: null, review: async () => opinion("CHANGES_REQUESTED") })), "reviewed");
  assert.equal(item.status, "PENDING");
  assert.equal(await runFamily(options(mcp, noTask, { project: null, review: async () => assert.fail("nothing to review") })), "idle");
  assert.deepEqual(named("review_queue"), [{}, {}]);
  assert.equal(named("executor_poll").length, 0);
});

test("with nothing to review it goes on to the tasks, and a family that does not review never asks", async () => {
  const tasks = [pending()];
  const { mcp } = reviewServer([], {}, tasks);
  assert.equal(await runFamily(options(mcp, async () => { tasks[0]!.status = "REVIEW"; return OK; }, { review: async () => assert.fail("nothing to review") })), "delivered");
  const other = reviewServer([delivery()]);
  assert.equal(await runFamily(options(other.mcp, noTask)), "idle");
  assert.equal(other.named("review_queue").length, 0);
});

test("never reviews a pull request whose approval would publish it, nor one it cannot read whole", async () => {
  for (const pull of [{ draft: false }, { state: "closed" }, { truncated: true }]) {
    const { mcp, named } = reviewServer([delivery({ pull })]);
    const opts = options(mcp, noTask, { ...watching(2), review: async () => assert.fail("must not review") });
    assert.equal(await runFamily(opts), "idle");
    assert.equal(opts.logs.filter(entry => entry.event === "review_skipped").length, 1, JSON.stringify(pull));
    assert.equal(named("review_queue").length, 2);
    assert.equal(named("get_pr_diff").length, 1, "read once per delivery");
  }
});

test("skips a delivery that left REVIEW or was delivered again since the poll", async () => {
  for (const change of [{ status: "COMPLETE" }, { updatedAt: 200 }]) {
    const { mcp, named } = reviewServer([{ ...delivery(), ...change }], { review_queue: () => ({ reviews: [delivery()], next: null }) });
    assert.equal(await runFamily(options(mcp, noTask, { review: async () => assert.fail("must not review") })), "idle");
    assert.equal(named("get_pr_diff").length, 0);
  }
});

test("a review without a verdict is tried twice, then left alone until the next delivery", async () => {
  const item = delivery();
  const { mcp, named } = reviewServer([item]);
  let runs = 0;
  const review = async () => { runs += 1; return OK; };
  const wait = watching(4), sleep = wait.sleep;
  wait.sleep = async ms => { await sleep(ms); if (wait.slept.length === 2) item.updatedAt = 200; };
  const opts = options(mcp, noTask, { ...wait, review });
  await runFamily(opts);
  assert.equal(runs, 4); // two for each delivery
  assert.equal(opts.logs.filter(entry => entry.event === "review_failed").length, 2);
  assert.equal(named("complete_task").length, 0);
  assert.equal(await runFamily(options(mcp, noTask, { review })), "review_failed");
});

test("one unreadable pull request does not hold the others", async () => {
  const good = delivery({ task: 5, prNumber: 10 });
  const { mcp } = reviewServer([delivery(), good], { get_pr_diff: args => {
    if (args.number === 9) throw new Error("github down");
    return { headSha: SHA, state: "open", draft: true, truncated: false, diff: "ok" };
  } });
  const opts = options(mcp, noTask, { review: async request => { assert.equal(request.task, 5); return opinion(); } });
  assert.equal(await runFamily(opts), "reviewed");
  assert.ok(opts.logs.some(entry => entry.event === "review_unreadable" && entry.task === 4));
});

test("reports exhausted quota from a review that gave no opinion", async () => {
  const { mcp, named } = reviewServer([delivery()]);
  assert.equal(await runFamily(options(mcp, noTask, { review: async () => QUOTA })), "quota");
  assert.equal(named("report_quota_exhausted").length, 1);
  assert.equal(named("review_task").length, 0);
});

test("a missing approval stops the family without touching the task", async () => {
  const stdout = JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", tool: "get_file", error: { message: "interactive approval is unavailable" } } });
  const { mcp, named } = reviewServer([delivery()]);
  const opts = options(mcp, noTask, { once: false, review: async () => ({ ...OK, stdout }) });
  assert.equal(await runFamily(opts), "misconfigured");
  assert.ok(opts.logs.some(entry => entry.event === "missing_approval" && entry.tool === "get_file"));
  assert.equal(named("complete_task").length + named("review_task").length, 0);
});

test("a refused review queue stops the family, and reviewing only polls less often", async () => {
  const { mcp } = reviewServer([], { review_queue: () => { throw new ToolRefusal("review_queue", "not_found"); } });
  await assert.rejects(runFamily(options(mcp, noTask, { once: false, review: async () => OK })), FatalError);
  const wait = watching(1);
  await runFamily(options(reviewServer([]).mcp, noTask, { ...wait, project: null, review: async () => OK }));
  assert.deepEqual(wait.slept, [REVIEW_POLL_MS]);
});

test("the check works without a project", async () => {
  const { mcp, named } = reviewServer([], { list_agent_profiles: () => [{ agentId: "codex", routingEnabled: true }] });
  await checkReady(mcp, null, "codex");
  assert.deepEqual(named("review_queue"), [{}]);
});

test("an approval given without opening a file is reported, and still counts", async () => {
  for (const [result, warnings] of [[opinion("APPROVED", []), 1], [opinion("APPROVED", [{ ...READ, failed: true }]), 1], [opinion(), 0], [opinion("CHANGES_REQUESTED", []), 0]] as const) {
    const opts = options(reviewServer([delivery()]).mcp, noTask, { review: async () => result });
    assert.equal(await runFamily(opts), "reviewed");
    assert.equal(opts.logs.filter(entry => entry.event === "shallow_review" && entry.task === 4).length, warnings);
  }
});

test("deliveries it skips do not hide the next page", async () => {
  const late = delivery({ task: 5, prNumber: 10 });
  const next = { updated_at: 100, id: 7 };
  const { mcp, named } = reviewServer([delivery({ pull: { draft: false } }), late], {
    review_queue: args => args.after === undefined ? { reviews: [delivery()], next } : { reviews: [late], next: null },
  });
  assert.equal(await runFamily(options(mcp, noTask, { review: async () => opinion() })), "reviewed");
  assert.deepEqual(named("review_queue"), [{ project_slug: "demo" }, { project_slug: "demo", after: next }]);
});

test("records nothing when what was reviewed changed meanwhile", async () => {
  for (const change of [
    { updatedAt: 200 }, // edited, for example its criteria
    { status: "PENDING" }, // reset
    { status: "COMPLETE" }, // reviewed by someone else
    { pull: { draft: false } }, { pull: { state: "closed" } }, { pull: { headSha: "b".repeat(40) } },
  ]) {
    const item = delivery();
    const { mcp, named } = reviewServer([item]);
    let runs = 0;
    const review = async () => { runs += 1; Object.assign(item, change); return opinion(); };
    assert.equal(await runFamily(options(mcp, noTask, { review })), "lost", JSON.stringify(change));
    assert.equal(runs, 1);
    assert.equal(named("review_task").length, 0);
  }
});

test("a new commit during a review is reviewed in the next poll", async () => {
  const item = delivery();
  const { mcp, named } = reviewServer([item]);
  const heads: string[] = [], fresh = "b".repeat(40);
  const review: WorkerOptions["review"] = async request => {
    heads.push(request.headSha);
    item.pull = { headSha: fresh };
    const result = opinion();
    return { ...result, stdout: result.stdout.replace(SHA, request.headSha) };
  };
  await runFamily(options(mcp, noTask, { ...watching(3), review }));
  assert.deepEqual(heads, [SHA, fresh]);
  assert.deepEqual(named("review_task").map(args => args.head_sha), [fresh]);
});

test("a refused verdict is logged by its code and not sent again", async () => {
  const { mcp, named } = reviewServer([delivery()], { review_task: () => { throw new ToolRefusal("review_task", "conflict"); } });
  let runs = 0;
  const opts = options(mcp, noTask, { ...watching(3), review: async () => { runs += 1; return opinion(); } });
  await runFamily(opts);
  assert.equal(runs, 1);
  assert.equal(named("review_task").length, 1);
  assert.ok(opts.logs.some(entry => entry.event === "verdict_refused" && entry.code === "conflict"));
  assert.ok(opts.logs.some(entry => entry.event === "review_failed"));
});

test("an outage after a review neither repeats the review nor loses its verdict", async () => {
  for (const tool of ["project_status", "get_pr_diff", "review_task"]) {
    const item = delivery(), plain = reviewServer([item]);
    let runs = 0, left = 0;
    const { mcp, named } = reviewServer([item], { [tool]: args => {
      if (left > 0) { left -= 1; throw new Error("network"); }
      return plain.mcp.call(tool, args);
    } });
    const opts = options(mcp, noTask, { ...watching(200), review: async () => { runs += 1; left = 25; return opinion(); } });
    const stop = new AbortController();
    await runFamily({ ...opts, signal: stop.signal, log: entry => { opts.log(entry); if (entry.event === "reviewed" || entry.event === "lost") stop.abort(); } });
    assert.equal(runs, 1, tool);
    assert.equal(item.status, "COMPLETE", tool);
    assert.equal(named("review_task").length, tool === "review_task" ? 26 : 1);
  }
});

test("a verdict accepted without its answer arriving counts as reviewed", async () => {
  for (const verdict of ["APPROVED", "CHANGES_REQUESTED"]) {
    const item = delivery({ reviewRounds: 1 }), plain = reviewServer([item]);
    const { mcp, named } = reviewServer([item], { review_task: async args => { await plain.mcp.call("review_task", args); throw new Error("connection lost"); } });
    assert.equal(await runFamily(options(mcp, noTask, { review: async () => opinion(verdict) })), "reviewed", verdict);
    assert.equal(named("review_task").length, 1);
  }
});

test("a review cut short by the quota is tried again after the cooldown", async () => {
  let runs = 0;
  const review = async () => { runs += 1; return runs === 1 ? QUOTA : opinion(); };
  const opts = options(reviewServer([delivery()]).mcp, noTask, { ...watching(2000), review });
  const stop = new AbortController();
  await runFamily({ ...opts, signal: stop.signal, log: entry => { opts.log(entry); if (entry.event === "reviewed") stop.abort(); }, sleep: async (ms, signal) => { if (opts.now() > NOW + 40 * 86_400_000) stop.abort(); await opts.sleep(ms, signal); } });
  assert.equal(runs, 2);
});

test("another reviewer's verdict is not taken for the one that failed to arrive", async () => {
  for (const other of [{ status: "COMPLETE" }, { status: "PENDING", reviewRounds: 1 }]) {
    const item = delivery();
    const { mcp } = reviewServer([item], { review_task: () => { Object.assign(item, other, { reviewFeedback: "someone else" }); throw new Error("network"); } });
    const opts = options(mcp, noTask, { review: async () => opinion("APPROVED", []) });
    assert.equal(await runFamily(opts), "lost");
    assert.ok(!opts.logs.some(entry => entry.event === "shallow_review"));
  }
});

test("tells when a recorded verdict did not reach the pull request, without the error text", async () => {
  const { mcp } = reviewServer([delivery()], { review_task: () => ({ task: {}, commentError: "secret detail" }) });
  const opts = options(mcp, noTask, { review: async () => opinion() });
  assert.equal(await runFamily(opts), "reviewed");
  assert.ok(opts.logs.some(entry => entry.event === "verdict_not_published" && entry.pr === 9));
  assert.ok(!JSON.stringify(opts.logs).includes("secret detail"));
});

test("an opinion that cannot be recorded for an hour gives way to the next delivery", async () => {
  const stuck = delivery(), next = delivery({ task: 5, prNumber: 10 });
  const server = reviewServer([stuck, next]);
  let runs = 0;
  const { mcp } = reviewServer([stuck, next], {
    get_pr_diff: args => { if (args.number === 9 && runs > 0) throw new Error("GitHub 403"); return server.mcp.call("get_pr_diff", args); },
  });
  const opts = options(mcp, noTask, { ...watching(3000), review: async () => { runs += 1; return opinion(); } });
  const stop = new AbortController();
  const start = opts.now();
  await runFamily({ ...opts, signal: stop.signal, log: entry => { opts.log(entry); if (entry.event === "reviewed") stop.abort(); }, sleep: async (ms, signal) => { if (opts.now() > start + 86_400_000) stop.abort(); await opts.sleep(ms, signal); } });
  assert.equal(next.status, "COMPLETE");
  assert.equal(runs, 2);
  assert.ok(opts.logs.some(entry => entry.event === "verdict_not_recorded" && entry.task === 4));
});
