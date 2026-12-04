// Audited, operator-approved recovery for a blocked production release (Node >= 22.18).
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, RECOVERY_ISSUE_NUMBER,
// RECOVERY_EXPECTED_SHA. Never prints the token.
import { evaluateRecovery } from "./release-gate-core.ts";

const API = "https://api.github.com";
const PER_PAGE = 100;
const MAX_PAGES = 10;

function requireEnv(name) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`missing env ${name}`);
  return value;
}

async function gh(token, path) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "devflow-release-recovery",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub ${path.split("?")[0]} -> HTTP ${response.status}`);
  return response.json();
}

async function allComments(token, repo, issueNumber) {
  const comments = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await gh(token, `/repos/${repo}/issues/${issueNumber}/comments?per_page=${PER_PAGE}&page=${page}`);
    for (const comment of batch) {
      comments.push({
        body: String(comment.body ?? ""),
        updatedAt: String(comment.updated_at),
        authorAssociation: String(comment.author_association),
        authorLogin: String(comment.user?.login ?? ""),
      });
    }
    if (batch.length < PER_PAGE) return comments;
  }
  throw new Error(`issue #${issueNumber}: more than ${PER_PAGE * MAX_PAGES} comments`);
}

async function pullsForCommit(token, repo, sha) {
  const pulls = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await gh(token, `/repos/${repo}/commits/${sha}/pulls?per_page=${PER_PAGE}&page=${page}`);
    for (const pull of batch) {
      if (pull.base?.ref !== "main" || pull.merged_at === null) continue;
      const number = Number(pull.number);
      if (!Number.isSafeInteger(number) || number <= 0) throw new Error("GitHub returned an invalid pull request number");
      pulls.push({
        number,
        baseRef: String(pull.base.ref),
        mergedAt: String(pull.merged_at),
        headSha: String(pull.head?.sha ?? ""),
        comments: await allComments(token, repo, number),
      });
    }
    if (batch.length < PER_PAGE) return pulls;
  }
  throw new Error(`commit ${sha}: more than ${PER_PAGE * MAX_PAGES} associated pull requests`);
}

async function verifyBlockedRun(token, repo, issue, targetSha) {
  if (issue.user?.login !== "github-actions[bot]" || issue.pull_request !== undefined) return false;
  const runUrl = `https://github.com/${repo}/actions/runs/`;
  const lines = String(issue.body ?? "").split(/\r?\n/);
  const log = lines.find((line) => line.startsWith(`Log: ${runUrl}`));
  const runId = log?.slice(`Log: ${runUrl}`.length);
  if (runId === undefined || !/^[1-9]\d*$/.test(runId)) return false;
  const [workflow, run, jobs] = await Promise.all([
    gh(token, `/repos/${repo}/actions/workflows/deploy.yml`),
    gh(token, `/repos/${repo}/actions/runs/${runId}`),
    gh(token, `/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`),
  ]);
  return run.workflow_id === workflow.id && run.event === "push" && run.head_branch === "main" &&
    run.head_sha === targetSha.toLowerCase() && run.status === "completed" && run.conclusion === "failure" &&
    jobs.jobs.some((job) => job.name === "release-gate" && job.conclusion === "failure");
}

function block(reason) {
  process.stdout.write(`recovery gate: BLOCKED - ${reason}\n`);
  process.exitCode = 1;
}

async function main() {
  const token = requireEnv("GITHUB_TOKEN");
  const repo = requireEnv("GITHUB_REPOSITORY");
  const ref = requireEnv("GITHUB_REF");
  const actor = requireEnv("GITHUB_ACTOR");
  const triggeringActor = requireEnv("GITHUB_TRIGGERING_ACTOR");
  const workflowSha = requireEnv("GITHUB_SHA");
  const issueNumber = requireEnv("RECOVERY_ISSUE_NUMBER");
  const targetSha = requireEnv("RECOVERY_EXPECTED_SHA");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[1-9]\d*$/.test(issueNumber)) throw new Error("invalid repository or issue number");
  if (!Number.isSafeInteger(Number(issueNumber))) throw new Error("issue number is outside the safe integer range");

  const [mainHead, issue] = await Promise.all([
    gh(token, `/repos/${repo}/commits/main`),
    gh(token, `/repos/${repo}/issues/${issueNumber}`),
  ]);
  const [comments, headPulls, blockedRunVerified] = await Promise.all([
    allComments(token, repo, Number(issueNumber)),
    pullsForCommit(token, repo, String(mainHead.sha)),
    verifyBlockedRun(token, repo, issue, targetSha),
  ]);
  const result = evaluateRecovery({
    ref,
    actor,
    triggeringActor,
    targetSha,
    workflowSha,
    currentMainSha: String(mainHead.sha),
    issue: { title: String(issue.title ?? ""), state: String(issue.state ?? ""), blockedRunVerified },
    comments,
    headPulls,
  });
  if (!result.ok) {
    block(result.reason);
    return;
  }
  process.stdout.write(`recovery gate: APPROVED (issue #${issueNumber}, head ${targetSha.toLowerCase()})\n`);
}

try {
  await main();
} catch (error) {
  block(`gate error: ${error instanceof Error ? error.message : "unknown error"}`);
}
