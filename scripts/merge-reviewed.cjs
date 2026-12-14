const { evaluateReview, TRUSTED_ASSOCIATIONS } = require("./release-gate-core.ts");

module.exports = async function mergeReviewed({ github, context, core }) {
  const { payload, repo, eventName } = context;
  const run = payload.workflow_run;
  if (eventName === "issue_comment" && !TRUSTED_ASSOCIATIONS.has(payload.comment.author_association)) return;
  if (run && (run.event !== "pull_request" || run.conclusion !== "success")) return;
  const number = payload.issue?.number ?? payload.pull_request?.number ??
    run?.pull_requests?.find(pr => pr.head.sha === run.head_sha && pr.base.ref === "main")?.number;
  if (!number) return;

  const { pulls, issues, actions, repos } = github.rest;
  const target = { ...repo, pull_number: number };
  const { data: pr } = await pulls.get(target);
  if (pr.state !== "open" || pr.draft || pr.base.ref !== "main" ||
      pr.head.repo?.id !== pr.base.repo.id || (run && run.head_sha !== pr.head.sha)) return;
  const head = pr.head.sha;
  const runs = await github.paginate(actions.listWorkflowRuns, {
    ...repo, workflow_id: "ci.yml", event: "pull_request", head_sha: head, per_page: 100,
  });
  const latest = runs.filter(item => item.head_sha === head && item.pull_requests?.some(p =>
    p.number === number && p.base.ref === "main" && p.head.sha === head))
    .sort((a, b) => b.run_number - a.run_number)[0];
  if (latest?.status !== "completed" || latest.conclusion !== "success") return;

  const comments = await github.paginate(issues.listComments, { ...repo, issue_number: number, per_page: 100 });
  const verdict = evaluateReview({
    number, headSha: head, comments: comments.map(c => ({
      body: c.body ?? "", updatedAt: c.updated_at, authorAssociation: c.author_association,
    })),
  });
  if (!verdict.ok) return core.info(verdict.reason);
  const { data } = await pulls.merge({ ...target, sha: head, merge_method: "squash" });
  if (!data.merged) throw new Error("GitHub did not merge the reviewed revision");
  await repos.createDispatchEvent({ ...repo, event_type: "devflow-merged" });
  core.info("Triggered deployment after merging PR #" + number);
};
