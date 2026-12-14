/**
 * Release gate for production deploys (docs/SPEC.md "Fluxo de revisão e entrega").
 *
 * A push to the deploy branch may ship only when EVERY commit in the pushed range belongs to a PR
 * merged into that branch. When review is required, every such PR needs a trusted approval of its
 * exact head commit. Reviewers post the verdict as a PR comment whose first line is
 * `devflow-review: APPROVED <head-sha>` or `devflow-review: CHANGES_REQUESTED [<head-sha>]`.
 * Binding the approval to the head SHA (not to timestamps) means new commits always need a new
 * review, whatever their committer date. Verdicts posted or edited after the PR's merge are
 * ignored: what ships is judged only by what was decided before it shipped.
 *
 * Pure logic only (no I/O), so it runs in tests and in scripts/release-gate.mjs under Node.
 */

export type Verdict = "APPROVED" | "CHANGES_REQUESTED";

export interface ParsedVerdict {
  readonly verdict: Verdict;
  readonly sha: string | null;
}

export interface GateComment {
  readonly body: string;
  /** Last edit time: an edited comment counts as of its edit. */
  readonly updatedAt: string;
  readonly authorAssociation: string;
}

export interface GatePull {
  readonly number: number;
  readonly baseRef: string;
  readonly mergedAt: string | null;
  readonly headSha: string;
  readonly comments: readonly GateComment[];
}

export interface GateCommit {
  readonly sha: string;
  /** PRs GitHub associates with this commit (any base branch). */
  readonly prNumbers: readonly number[];
}

export interface ReleaseInput {
  readonly branch: string;
  readonly commits: readonly GateCommit[];
  readonly pulls: readonly GatePull[];
  readonly requireReview?: boolean;
}

export interface RecoveryInput {
  readonly ref: string;
  readonly actor: string;
  readonly triggeringActor: string;
  readonly targetSha: string;
  readonly workflowSha: string;
  readonly currentMainSha: string;
  readonly issue: { readonly title: string; readonly state: string; readonly blockedRunVerified: boolean };
  readonly comments: readonly (GateComment & { readonly authorLogin: string })[];
  readonly headPulls: readonly GatePull[];
}

export type PullResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };
export type GateResult = { readonly ok: true; readonly prs: readonly number[] } | { readonly ok: false; readonly reason: string };

export const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const VERDICT_RE = /^devflow-review:\s*(APPROVED|CHANGES_REQUESTED)(?![A-Za-z0-9_])(?:\s+([0-9a-f]{40})(?![0-9a-f]))?/i;

/** The verdict on the first line of a comment, or null when the comment is not a review verdict. */
export function parseVerdict(body: string): ParsedVerdict | null {
  const firstLine = (body.split(/\r?\n/, 1)[0] ?? "").trim();
  const match = VERDICT_RE.exec(firstLine);
  if (match === null) return null;
  return { verdict: match[1]!.toUpperCase() as Verdict, sha: match[2] === undefined ? null : match[2].toLowerCase() };
}

/** One PR: merged into `branch`, and its latest relevant trusted verdict approves its head SHA. */
export function evaluatePull(pull: GatePull, branch: string, requireReview = true): PullResult {
  if (pull.mergedAt === null || pull.baseRef !== branch) {
    return { ok: false, reason: `PR #${pull.number} is not merged into ${branch}` };
  }
  const mergedAt = Date.parse(pull.mergedAt);
  if (Number.isNaN(mergedAt)) return { ok: false, reason: `PR #${pull.number}: invalid merge date` };
  return evaluateReview(pull, mergedAt, requireReview);
}

export function evaluateReview(pull: Pick<GatePull, "number" | "headSha" | "comments">, cutoff = Infinity, requireReview = true): PullResult {
  const head = pull.headSha.toLowerCase();
  const verdicts: { parsed: ParsedVerdict; at: number }[] = [];
  for (const c of pull.comments) {
    if (!TRUSTED_ASSOCIATIONS.has(c.authorAssociation)) continue;
    const parsed = parseVerdict(c.body);
    if (parsed === null || (parsed.sha !== null && parsed.sha !== head)) continue;
    const at = Date.parse(c.updatedAt);
    if (Number.isNaN(at)) return { ok: false, reason: `PR #${pull.number}: invalid comment date` };
    // Only what was decided before the PR shipped counts: a verdict posted (or edited) after the
    // merge can neither clear an unreviewed PR nor veto one already approved (post-merge review).
    if (at > cutoff) continue;
    verdicts.push({ parsed, at });
  }
  verdicts.sort((a, b) => a.at - b.at);
  const latest = verdicts[verdicts.length - 1];
  if (latest === undefined && !requireReview) return { ok: true };
  if (latest === undefined) return { ok: false, reason: `PR #${pull.number}: no AI review verdict for head ${head.slice(0, 7)}` };
  if (latest.parsed.verdict !== "APPROVED") return { ok: false, reason: `PR #${pull.number}: latest AI review is CHANGES_REQUESTED` };
  if (requireReview && latest.parsed.sha !== head) return { ok: false, reason: `PR #${pull.number}: no AI review verdict for head ${head.slice(0, 7)}` };
  return { ok: true };
}

/** Decides whether the pushed range may be deployed. Fails closed on missing or invalid data. */
export function evaluateRelease({ branch, commits, pulls, requireReview = true }: ReleaseInput): GateResult {
  if (commits.length === 0) return { ok: false, reason: "empty push range" };
  const byNumber = new Map(pulls.map((p) => [p.number, p]));
  const covering = new Set<number>();
  for (const commit of commits) {
    const merged = commit.prNumbers.filter((n) => {
      const p = byNumber.get(n);
      return p !== undefined && p.mergedAt !== null && p.baseRef === branch;
    });
    if (merged.length === 0) {
      return { ok: false, reason: `direct push: commit ${commit.sha.slice(0, 7)} is not part of a PR merged into ${branch}` };
    }
    for (const n of merged) covering.add(n);
  }
  const prs = [...covering].sort((a, b) => a - b);
  for (const n of prs) {
    const result = evaluatePull(byNumber.get(n)!, branch, requireReview);
    if (!result.ok) return result;
  }
  return { ok: true, prs };
}

const RECOVERY_VERDICT_RE = /^devflow-recovery:\s*(APPROVED|REJECTED)\s+([0-9a-f]{40})(?![0-9a-f])$/i;
const SHA_RE = /^[0-9a-f]{40}$/i;

/** Allows an operator to recover a blocked release without rewriting main's history. */
export function evaluateRecovery({ ref, actor, triggeringActor, targetSha, workflowSha, currentMainSha, issue, comments, headPulls }: RecoveryInput): PullResult {
  if (ref !== "refs/heads/main") return { ok: false, reason: "recovery must run from main" };
  if (actor.trim() === "" || actor.toLowerCase() !== triggeringActor.toLowerCase()) {
    return { ok: false, reason: "recovery requires the original operator to trigger the run" };
  }
  if (![targetSha, workflowSha, currentMainSha].every((sha) => SHA_RE.test(sha))) {
    return { ok: false, reason: "recovery requires full commit SHAs" };
  }
  const target = targetSha.toLowerCase();
  if (workflowSha.toLowerCase() !== target || currentMainSha.toLowerCase() !== target) {
    return { ok: false, reason: "recovery target must match the workflow SHA and current main HEAD" };
  }
  const mergedHeadPulls = headPulls.filter((pull) => pull.mergedAt !== null && pull.baseRef === "main");
  if (mergedHeadPulls.length === 0) return { ok: false, reason: "current main HEAD is not part of a merged PR" };
  for (const pull of mergedHeadPulls) {
    const result = evaluatePull(pull, "main");
    if (!result.ok) return { ok: false, reason: `current main HEAD: ${result.reason}` };
  }
  if (issue.state !== "open" || !issue.blockedRunVerified || issue.title !== `Deploy bloqueado: ${target.slice(0, 7)} em main`) {
    return { ok: false, reason: "recovery requires an open blocked-deploy issue" };
  }

  const verdicts: { verdict: string; at: number }[] = [];
  for (const comment of comments) {
    if (comment.authorAssociation !== "OWNER" || comment.authorLogin.toLowerCase() !== actor.toLowerCase()) continue;
    const [firstLine = "", ...reason] = comment.body.split(/\r?\n/);
    const match = RECOVERY_VERDICT_RE.exec(firstLine.trim());
    if (match === null || match[2]!.toLowerCase() !== target) continue;
    if (match[1]!.toUpperCase() === "APPROVED" && reason.join("\n").trim() === "") continue;
    const at = Date.parse(comment.updatedAt);
    if (Number.isNaN(at)) return { ok: false, reason: "recovery approval has an invalid comment date" };
    verdicts.push({ verdict: match[1]!.toUpperCase(), at });
  }
  verdicts.sort((a, b) => a.at - b.at);
  const latest = verdicts[verdicts.length - 1];
  if (latest === undefined) return { ok: false, reason: `no operator recovery approval for head ${target.slice(0, 7)}` };
  if (latest.verdict !== "APPROVED") return { ok: false, reason: "latest operator recovery verdict is REJECTED" };
  return { ok: true };
}
