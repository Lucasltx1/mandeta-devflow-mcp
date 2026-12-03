/**
 * Release gate for production deploys (docs/DECISIONS.md, 2026-12-03).
 *
 * A push to main may deploy only when it came from a merged PR whose latest AI review verdict,
 * posted after the PR's last commit, is APPROVED. Reviewers post the verdict as a PR comment whose
 * first line is `devflow-review: APPROVED` or `devflow-review: CHANGES_REQUESTED` (MCP comment_pr).
 *
 * Pure logic only (no I/O), so it runs in tests and in scripts/release-gate.mjs under Node.
 */

export type Verdict = "APPROVED" | "CHANGES_REQUESTED";

export interface GateComment {
  readonly body: string;
  readonly createdAt: string;
}

export interface GatePull {
  readonly number: number;
  readonly mergedAt: string | null;
  /** Committer date of the PR's last commit. */
  readonly headCommittedAt: string;
  readonly comments: readonly GateComment[];
}

export type GateResult = { readonly ok: true; readonly pr: number } | { readonly ok: false; readonly reason: string };

const VERDICT_RE = /^devflow-review:\s*(APPROVED|CHANGES_REQUESTED)(?![A-Za-z0-9_])/i;

/** The verdict on the first line of a comment, or null when the comment is not a review verdict. */
export function parseVerdict(body: string): Verdict | null {
  const firstLine = body.split(/\r?\n/, 1)[0] ?? "";
  const match = VERDICT_RE.exec(firstLine.trim());
  return match === null ? null : (match[1]!.toUpperCase() as Verdict);
}

/** Decides whether the pushed commit may be deployed. Fails closed on missing or invalid data. */
export function evaluateRelease(pulls: readonly GatePull[]): GateResult {
  const merged = pulls.find((p) => p.mergedAt !== null);
  if (merged === undefined) {
    return { ok: false, reason: "direct push to main: the commit is not part of a merged pull request" };
  }
  const headAt = Date.parse(merged.headCommittedAt);
  if (Number.isNaN(headAt)) return { ok: false, reason: `PR #${merged.number}: invalid head commit date` };

  const verdicts = merged.comments
    .map((c) => ({ verdict: parseVerdict(c.body), at: Date.parse(c.createdAt) }))
    .filter((v): v is { verdict: Verdict; at: number } => v.verdict !== null && !Number.isNaN(v.at) && v.at >= headAt)
    .sort((a, b) => a.at - b.at);
  const latest = verdicts[verdicts.length - 1];
  if (latest === undefined) {
    return { ok: false, reason: `PR #${merged.number}: no AI review verdict after the last commit` };
  }
  if (latest.verdict !== "APPROVED") {
    return { ok: false, reason: `PR #${merged.number}: latest AI review is CHANGES_REQUESTED` };
  }
  return { ok: true, pr: merged.number };
}
