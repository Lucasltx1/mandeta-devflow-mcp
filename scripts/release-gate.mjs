// Release gate entry point for GitHub Actions (Node >= 22.18, which strips TS types natively).
// Reads GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_SHA; exits 0 when the pushed commit may deploy,
// 1 otherwise. Never prints the token.
import { evaluateRelease } from "./release-gate-core.ts";

const API = "https://api.github.com";
const PER_PAGE = 100;
const MAX_PAGES = 10;

function requireEnv(name) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`missing env ${name}`);
  return value;
}

const token = requireEnv("GITHUB_TOKEN");
const repo = requireEnv("GITHUB_REPOSITORY");
const sha = requireEnv("GITHUB_SHA");
if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("invalid GITHUB_REPOSITORY or GITHUB_SHA");

async function gh(path) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "devflow-release-gate",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub ${path} -> HTTP ${response.status}`);
  return response.json();
}

async function allComments(number) {
  const comments = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await gh(`/repos/${repo}/issues/${number}/comments?per_page=${PER_PAGE}&page=${page}`);
    comments.push(...batch.map((c) => ({ body: String(c.body ?? ""), createdAt: String(c.created_at) })));
    if (batch.length < PER_PAGE) return comments;
  }
  throw new Error(`PR #${number}: more than ${PER_PAGE * MAX_PAGES} comments`);
}

async function loadPulls() {
  const associated = await gh(`/repos/${repo}/commits/${sha}/pulls`);
  const pulls = [];
  for (const pr of associated) {
    if (pr.merged_at === null || pr.merged_at === undefined) continue;
    const head = await gh(`/repos/${repo}/commits/${pr.head.sha}`);
    pulls.push({
      number: pr.number,
      mergedAt: pr.merged_at,
      headCommittedAt: String(head.commit.committer.date),
      comments: await allComments(pr.number),
    });
  }
  return pulls;
}

try {
  const result = evaluateRelease(await loadPulls());
  if (result.ok) {
    process.stdout.write(`release gate: OK (PR #${result.pr})\n`);
  } else {
    process.stdout.write(`release gate: BLOCKED - ${result.reason}\n`);
    process.exitCode = 1;
  }
} catch (error) {
  process.stdout.write(`release gate: ERROR - ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
}
