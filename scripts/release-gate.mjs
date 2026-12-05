// Release gate entry point for GitHub Actions (Node >= 22.18, which strips TS types natively).
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA (pushed head), BEFORE_SHA (github.event.before),
// GATE_BRANCH (deploy branch), optional GATE_REASON_FILE (the block reason is written there).
// Exits 0 when the whole pushed range may deploy, 1 otherwise. Never prints the token.
import { writeFileSync } from "node:fs";
import { evaluateRelease } from "./release-gate-core.ts";

const API = "https://api.github.com";
const PER_PAGE = 100;
const MAX_PAGES = 10;
const MAX_RANGE_COMMITS = 250; // compare API limit per response
const ASSOCIATION_RETRIES = 4;
const RETRY_DELAY_MS = 5_000;
const SHA_RE = /^[0-9a-f]{40}$/;
const ZERO_SHA = "0".repeat(40);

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
      "User-Agent": "devflow-release-gate",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub ${path.split("?")[0]} -> HTTP ${response.status}`);
  return response.json();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const token = requireEnv("GITHUB_TOKEN");
  const repo = requireEnv("GITHUB_REPOSITORY");
  const sha = requireEnv("GITHUB_SHA");
  const before = requireEnv("BEFORE_SHA");
  const branch = requireEnv("GATE_BRANCH");
  const reviewMode = process.env.GATE_REQUIRE_REVIEW ?? "true";
  if (reviewMode !== "true" && reviewMode !== "false") throw new Error("invalid GATE_REQUIRE_REVIEW");
  const requireReview = reviewMode === "true";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !SHA_RE.test(sha) || !SHA_RE.test(before) || !/^[\w./-]+$/.test(branch)) {
    throw new Error("invalid GITHUB_REPOSITORY, GITHUB_SHA, BEFORE_SHA or GATE_BRANCH");
  }
  if (before === ZERO_SHA) throw new Error("push without a previous commit (branch creation): cannot bound the range");

  const compare = await gh(token, `/repos/${repo}/compare/${before}...${sha}`);
  if (compare.status !== "ahead") throw new Error(`push range is '${compare.status}' (force push or rewrite?)`);
  if (compare.total_commits > MAX_RANGE_COMMITS || compare.commits.length !== compare.total_commits) {
    throw new Error(`push range has ${compare.total_commits} commits; the gate checks at most ${MAX_RANGE_COMMITS}`);
  }

  const commits = [];
  for (const c of compare.commits) {
    // Association is eventually consistent only for the freshly pushed head (merge/squash commit).
    const attempts = c.sha === sha ? ASSOCIATION_RETRIES : 1;
    let associated = [];
    for (let attempt = 1; attempt <= attempts; attempt++) {
      associated = await gh(token, `/repos/${repo}/commits/${c.sha}/pulls`);
      if (associated.length > 0) break;
      if (attempt < attempts) await sleep(RETRY_DELAY_MS);
    }
    commits.push({ sha: c.sha, prNumbers: associated.map((p) => p.number) });
  }

  const numbers = [...new Set(commits.flatMap((c) => c.prNumbers))];
  const pulls = [];
  for (const number of numbers) {
    const pr = await gh(token, `/repos/${repo}/pulls/${number}`);
    pulls.push({
      number,
      baseRef: String(pr.base.ref),
      mergedAt: pr.merged_at ?? null,
      headSha: String(pr.head.sha),
      comments: await allComments(token, repo, number),
    });
  }
  return evaluateRelease({ branch, commits, pulls, requireReview });
}

async function allComments(token, repo, number) {
  const comments = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await gh(token, `/repos/${repo}/issues/${number}/comments?per_page=${PER_PAGE}&page=${page}`);
    for (const c of batch) {
      comments.push({ body: String(c.body ?? ""), updatedAt: String(c.updated_at), authorAssociation: String(c.author_association) });
    }
    if (batch.length < PER_PAGE) return comments;
  }
  throw new Error(`PR #${number}: more than ${PER_PAGE * MAX_PAGES} comments`);
}

function block(reason) {
  process.stdout.write(`release gate: BLOCKED - ${reason}\n`);
  const file = process.env.GATE_REASON_FILE;
  if (file !== undefined && file !== "") writeFileSync(file, reason, "utf8");
  process.exitCode = 1;
}

try {
  const result = await main();
  if (result.ok) process.stdout.write(`release gate: OK (PR ${result.prs.map((n) => `#${n}`).join(", ")})\n`);
  else block(result.reason);
} catch (error) {
  block(`gate error: ${error instanceof Error ? error.message : "unknown error"}`);
}
