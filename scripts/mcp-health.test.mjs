import assert from "node:assert/strict";
import test from "node:test";
import { diagnose, failedSteps, githubApi, ISSUE_TITLE, readAgentStats, readLearningDrafts, readPipelineFailures, readRuns, safeMessage, syncIssue } from "./mcp-health.mjs";

const now = Date.parse("2026-12-22T12:00:00Z");
const daysAgo = (n) => new Date(now - n * 86_400_000).toISOString();
const family = (agent, tasksReviewed, firstRoundApprovalRate) => ({ agent, tasksReviewed, firstRoundApprovalRate });
const runs = (name, conclusions, event = "push") => conclusions.map((conclusion) => ({ name, event, status: "completed", conclusion, created_at: daysAgo(1) }));
const check = (data) => diagnose({ stats: [], runs: [], pulls: [], ...data }, now);

test("a family is reported only below the rate and with enough reviews", () => {
  assert.deepEqual(check({ stats: [family("a", 5, 0.5), family("b", 4, 0), family("c", 0, null)] }), []);
  assert.deepEqual(check({ stats: [family("d", 5, 0.4)] }), ["`d`: 40% de aprovação na 1ª rodada em 5 revisões"]);
});

test("a workflow is reported above the failure rate, ignoring pull requests and unfinished runs", () => {
  assert.deepEqual(check({ runs: runs("Deploy", ["failure", "failure"]) }), []);
  assert.deepEqual(check({ runs: runs("Deploy", ["failure", "success", "success"]) }), []);
  assert.deepEqual(check({ runs: runs("CI", ["failure", "failure", "failure"], "pull_request") }), []);
  assert.deepEqual(check({ runs: [...runs("Deploy", ["failure", "success"]), { name: "Deploy", event: "push", status: "queued", conclusion: null, created_at: daysAgo(0) }] }), []);
  assert.deepEqual(check({ runs: runs("Deploy", ["failure", "timed_out", "success", "cancelled"]) }), [
    'workflow "Deploy": 2 de 4 execuções falharam em 7 dias',
  ]);
  const old = runs("Deploy", ["success", "success", "success", "success"]).map((run) => ({ ...run, created_at: daysAgo(7.5) }));
  assert.equal(check({ runs: [...runs("Deploy", ["failure", "failure", "success"]), ...old] }).length, 1);
});

test("a failing workflow names the failed step of its latest failure", async () => {
  const ci = runs("Deploy", ["failure", "failure", "success"]).map((run, i) => ({ ...run, id: i + 1, created_at: daysAgo(3 - i) }));
  const healthy = runs("CI", ["failure", "success", "success"]).map((run) => ({ ...run, id: 9 }));
  const paths = [];
  const api = (jobs) => ({ list: async (path) => { paths.push(path); return jobs; } });
  const steps = [{ name: "Build", conclusion: "success" }, { name: "Apply migrations", conclusion: "failure" }];

  const causes = await failedSteps(api([{ name: "ok", conclusion: "success", steps: [] }, { name: "deploy", conclusion: "failure", steps }]), [...ci, ...healthy], now);
  assert.deepEqual(paths, ["/actions/runs/2/jobs?filter=latest"]);
  assert.deepEqual(check({ runs: ci, causes }), [
    'workflow "Deploy": 2 de 3 execuções falharam em 7 dias\n  - causa: job "deploy", passo "Apply migrations"',
  ]);

  // A job that never started (billing, no runner) has no steps: the finding stays, without a cause.
  const none = await failedSteps(api([{ name: "deploy", conclusion: "failure", steps: [] }]), ci, now);
  assert.deepEqual(check({ runs: ci, causes: none }), ['workflow "Deploy": 2 de 3 execuções falharam em 7 dias']);
});

test("only stale, non-draft pull requests are reported", () => {
  const pulls = [
    { number: 1, draft: false, updated_at: daysAgo(3) },
    { number: 2, draft: true, updated_at: daysAgo(9) },
    { number: 3, draft: false, updated_at: daysAgo(4) },
  ];
  assert.deepEqual(check({ pulls }), ["PR #3: sem atividade há 4 dias"]);
});

function fakeIssues(issues) {
  const writes = [];
  return { writes, api: { list: async () => issues, send: async (...args) => { writes.push(args); } } };
}
const issue = (extra = {}) => ({ number: 9, title: ISSUE_TITLE, body: "- x", user: { login: "github-actions[bot]" }, ...extra });

test("one issue is opened, left alone, updated and closed", async () => {
  const cases = [
    [[], [], "healthy", []],
    [[], ["x"], "opened", [["POST", "/issues", { title: ISSUE_TITLE, body: "- x" }]]],
    [[issue()], ["x"], "unchanged", []],
    [[issue()], ["y"], "updated", [["PATCH", "/issues/9", { body: "- y" }]]],
    [[issue()], [], "closed", [["PATCH", "/issues/9", { state: "closed", state_reason: "completed" }]]],
  ];
  for (const [issues, findings, outcome, writes] of cases) {
    const fake = fakeIssues(issues);
    assert.equal(await syncIssue(fake.api, findings), outcome);
    assert.deepEqual(fake.writes, writes);
  }
});

test("an issue with the same title from someone else is never edited", async () => {
  const fake = fakeIssues([issue({ user: { login: "someone" } })]);
  assert.equal(await syncIssue(fake.api, []), "healthy");
  assert.deepEqual(fake.writes, []);
});

test("GitHub lists follow pages, and errors do not carry the token", async () => {
  const pages = [Array.from({ length: 100 }, (_, i) => i), [100]];
  const api = githubApi({ repo: "o/r", token: "secret-value", request: async (url) => Response.json({ items: pages[Number(new URL(url).searchParams.get("page")) - 1] }) });
  assert.equal((await api.list("/x?state=open", "items")).length, 101);

  const full = githubApi({ repo: "o/r", token: "secret-value", request: async () => Response.json(pages[0]) });
  await assert.rejects(full.list("/x?state=open"), /reached 1000 items/);

  const failing = githubApi({ repo: "o/r", token: "secret-value", request: async () => new Response("", { status: 500 }) });
  await assert.rejects(failing.list("/x?state=open"), (error) => error.message === "GitHub GET /x returned 500");
});

test("runs are read one day at a time across the whole window", async () => {
  const paths = [];
  await readRuns({ list: async (path) => { paths.push(path); return []; } }, now);
  assert.equal(paths.length, 8);
  assert.equal(paths[0], "/actions/runs?created=2026-12-22");
  assert.equal(paths[7], "/actions/runs?created=2026-12-15");
});

test("an MCP error or an empty answer is a failure, not a healthy result", async () => {
  const client = (result) => ({ callTool: async () => result });
  await assert.rejects(readAgentStats(client({ isError: true, content: [{ type: "text", text: "[]" }] })));
  await assert.rejects(readAgentStats(client({ content: [{ type: "text", text: "[]" }] })));
  await assert.rejects(readAgentStats(client({ content: [{ type: "text", text: '[{"agent":"a","tasksReviewed":5}]' }] })));
  await assert.rejects(readAgentStats(client({ content: [{ type: "text", text: JSON.stringify([family("a", 5, 1.2)]) }] })));
  const valid = JSON.stringify([family("a", 0, null), family("b", 5, 0.4)]);
  assert.equal((await readAgentStats(client({ content: [{ type: "text", text: valid }] }))).length, 2);
});

test("learning drafts are reported only after waiting too long for a reviewer", async () => {
  const waiting = (days) => ({ waitingSince: now - days * 86_400_000 });
  assert.deepEqual(check({ drafts: [waiting(3), waiting(0)] }), []);
  assert.deepEqual(check({ drafts: [waiting(4), waiting(5), waiting(1)] }), ["rascunhos de aprendizado: 2 sem veredito há mais de 3 dias"]);

  const calls = [];
  const client = (result) => ({ callTool: async (call) => { calls.push(call); return result; } });
  assert.equal((await readLearningDrafts(client({ content: [{ type: "text", text: JSON.stringify([waiting(1)]) }] }))).length, 1);
  assert.deepEqual(calls[0], { name: "list_learning_reviews", arguments: { limit: 100, include_own: true } });
  await assert.rejects(readLearningDrafts(client({ isError: true, content: [{ type: "text", text: "[]" }] })));
  await assert.rejects(readLearningDrafts(client({ content: [{ type: "text", text: '[{"loopId":1}]' }] })));
});

test("failed indexing and a failed skill scan are reported, one line each", async () => {
  const indexing = { failedRuns: 2, lastCommitSha: "0e545c3".padEnd(40, "0"), lastFailedAt: now, reason: "workers_ai_quota" };
  const skillScan = { startedAt: Date.parse("2026-12-23T15:00:29Z"), reason: "models_unavailable" };
  assert.deepEqual(check({ pipeline: { indexing: null, skillScan: null } }), []);
  assert.deepEqual(check({ pipeline: { indexing, skillScan } }), [
    "indexação: 2 com erro, a última no commit 0e545c3 (cota diária do Workers AI esgotada); rode `trigger_reindex` (incremental)",
    "varredura de skills: a última, de 2026-12-23 15:00 UTC, falhou (nenhum modelo respondeu)",
  ]);
  assert.match(check({ pipeline: { indexing: { ...indexing, lastCommitSha: null }, skillScan: null } })[0], /^indexação: 2 com erro \(/);

  const answer = (value, extra = {}) => ({ callTool: async () => ({ content: [{ type: "text", text: JSON.stringify(value) }], ...extra }) });
  assert.deepEqual(await readPipelineFailures(answer({ indexing, skillScan })), { indexing, skillScan });
  const bad = [null, {}, { indexing, skillScan: undefined }, { indexing: { ...indexing, reason: "raw server message" }, skillScan: null },
    { indexing: { ...indexing, lastCommitSha: "x" }, skillScan: null }, { indexing: null, skillScan: { startedAt: 9e15, reason: "other" } }];
  for (const value of bad) await assert.rejects(readPipelineFailures(answer(value)), /pipeline_failures returned an unexpected answer/);
  await assert.rejects(readPipelineFailures(answer({ indexing, skillScan }, { isError: true })), /pipeline_failures failed/);
});

test("only messages written by the script reach the log", async () => {
  const leak = Object.assign(new Error("Error POSTing to endpoint: secret-value"), { name: "StreamableHTTPError", code: 500 });
  assert.equal(safeMessage(leak), "StreamableHTTPError (500)");
  assert.equal(safeMessage("secret-value"), "unknown error");
  const own = await readAgentStats({ callTool: async () => ({ isError: true }) }).catch((error) => error);
  assert.equal(safeMessage(own), "agent_stats failed");
});
