const test = require("node:test");
const assert = require("node:assert/strict");
const mergeReviewed = require("./merge-reviewed.cjs");

const sha = "a".repeat(40);
const pr = { number: 7, state: "open", head: { sha, repo: { id: 1 } }, base: { ref: "main", repo: { id: 1 } } };
const ci = { run_number: 1, head_sha: sha, event: "pull_request", status: "completed", conclusion: "success", pull_requests: [pr] };
const approval = { body: "devflow-review: APPROVED " + sha + " by codex", author_association: "OWNER", updated_at: "2026-01-01T00:00:00Z" };

async function simulate({ runs = [ci], comments = [approval], pull = pr, event = "workflow_run" } = {}) {
  const writes = [];
  const github = {
    rest: {
      pulls: {
        get: async () => ({ data: pull }),
        merge: async args => { writes.push(args.sha); return { data: { merged: true } }; },
      },
      actions: { listWorkflowRuns: "runs" }, issues: { listComments: "comments" },
      repos: { createDispatchEvent: async args => writes.push(args.event_type) },
    },
    paginate: async method => method === "runs" ? runs : comments,
  };
  const payload = event === "workflow_run" ? { workflow_run: ci } : { issue: pr, comment: approval };
  await mergeReviewed({ github, context: { payload, eventName: event, repo: {} }, core: { info() {} } });
  return writes;
}

test("approval and CI can finish in either order", async () => {
  for (const event of ["issue_comment", "workflow_run"]) {
    assert.deepEqual(await simulate({ event }), [sha, "devflow-merged"]);
  }
});

test("stale approval, veto, draft, fork and newer pending or failed CI prevent both writes", async () => {
  for (const scenario of [
    { comments: [{ ...approval, body: approval.body.replace(sha, "b".repeat(40)) }] },
    { comments: [approval, { ...approval, body: "devflow-review: CHANGES_REQUESTED", updated_at: "2026-01-02T00:00:00Z" }] },
    { pull: { ...pr, draft: true } },
    { pull: { ...pr, head: { sha, repo: { id: 2 } } } },
    { runs: [ci, { ...ci, run_number: 2, status: "queued" }] },
    { runs: [ci, { ...ci, run_number: 2, conclusion: "failure" }] },
    { runs: [{ ...ci, pull_requests: [] }] },
  ]) assert.deepEqual(await simulate(scenario), []);
});
