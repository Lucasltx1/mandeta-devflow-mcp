import { describe, expect, it } from "vitest";
import {
  evaluatePull,
  evaluateRecovery,
  evaluateRelease,
  parseVerdict,
  type GateComment,
  type GatePull,
  type RecoveryInput,
} from "../scripts/release-gate-core";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const BRANCH = "main";

function comment(body: string, updatedAt = "2026-12-03T10:30:00Z", authorAssociation = "OWNER"): GateComment {
  return { body, updatedAt, authorAssociation };
}

function pull(overrides: Partial<GatePull> = {}): GatePull {
  return {
    number: 7,
    baseRef: BRANCH,
    mergedAt: "2026-12-03T11:00:00Z",
    headSha: HEAD,
    comments: [comment(`devflow-review: APPROVED ${HEAD}\nok`)],
    ...overrides,
  };
}

describe("parseVerdict", () => {
  it("reads verdict and optional sha on the first line, case-insensitive", () => {
    expect(parseVerdict(`devflow-review: APPROVED ${HEAD}`)).toEqual({ verdict: "APPROVED", sha: HEAD });
    expect(parseVerdict(`Devflow-Review: approved ${HEAD.toUpperCase()} by claude`)).toEqual({ verdict: "APPROVED", sha: HEAD });
    expect(parseVerdict("devflow-review: changes_requested\nfix x")).toEqual({ verdict: "CHANGES_REQUESTED", sha: null });
  });

  it("ignores non-verdicts: marker off the first line, unknown verdict, glued suffix", () => {
    expect(parseVerdict(`looks fine\ndevflow-review: APPROVED ${HEAD}`)).toBeNull();
    expect(parseVerdict("devflow-review: LGTM")).toBeNull();
    expect(parseVerdict(`devflow-review: APPROVEDX ${HEAD}`)).toBeNull();
  });
});

describe("automatic deploy without mandatory approval", () => {
  it("accepts merged PRs without a verdict, still blocking direct pushes and trusted changes requested", () => {
    const input = { branch: BRANCH, requireReview: false, commits: [{ sha: HEAD, prNumbers: [7] }] };
    expect(evaluateRelease({ ...input, pulls: [pull({ comments: [] })] })).toEqual({ ok: true, prs: [7] });
    expect(evaluateRelease({ ...input, commits: [{ sha: HEAD, prNumbers: [] }], pulls: [] })).toMatchObject({ ok: false, reason: expect.stringContaining("direct push") });
    expect(evaluateRelease({ ...input, pulls: [pull({ comments: [comment(`devflow-review: CHANGES_REQUESTED ${HEAD}`)] })] }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("CHANGES_REQUESTED") });
  });
});

describe("verdicts published after the merge (review racing the merge)", () => {
  const AFTER = "2026-12-03T11:00:01Z";

  it("an approval posted after the merge does not clear the PR", () => {
    expect(evaluatePull(pull({ comments: [comment(`devflow-review: APPROVED ${HEAD}`, AFTER)] }), BRANCH))
      .toMatchObject({ ok: false, reason: expect.stringContaining("no AI review verdict") });
  });

  it("changes requested after the merge neither block a deploy nor override an earlier approval", () => {
    const lateVeto = comment(`devflow-review: CHANGES_REQUESTED ${HEAD}`, AFTER);
    expect(evaluatePull(pull({ comments: [comment(`devflow-review: APPROVED ${HEAD}`), lateVeto] }), BRANCH)).toEqual({ ok: true });
    expect(evaluatePull(pull({ comments: [lateVeto] }), BRANCH, false)).toEqual({ ok: true });
  });

  it("an approval edited after the merge counts as of its edit, so it no longer counts", () => {
    expect(evaluatePull(pull({ comments: [comment(`devflow-review: APPROVED ${HEAD}`, AFTER)] }), BRANCH).ok).toBe(false);
  });

  it("a verdict at the exact merge instant still counts", () => {
    expect(evaluatePull(pull({ comments: [comment(`devflow-review: APPROVED ${HEAD}`, "2026-12-03T11:00:00Z")] }), BRANCH)).toEqual({ ok: true });
  });

  it("fails closed on an invalid merge date", () => {
    expect(evaluatePull(pull({ mergedAt: "not a date" }), BRANCH)).toMatchObject({ ok: false, reason: expect.stringContaining("merge date") });
  });
});

describe("evaluatePull", () => {
  it("passes when the latest trusted verdict approves the exact head sha", () => {
    expect(evaluatePull(pull(), BRANCH)).toEqual({ ok: true });
  });

  it("fails an approval without sha or for another sha (new commits after review)", () => {
    expect(evaluatePull(pull({ comments: [comment("devflow-review: APPROVED")] }), BRANCH)).toMatchObject({ ok: false });
    expect(evaluatePull(pull({ comments: [comment(`devflow-review: APPROVED ${OTHER}`)] }), BRANCH)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no AI review"),
    });
  });

  it("blocks when a later CHANGES_REQUESTED (with head sha or without sha) follows the approval", () => {
    for (const body of [`devflow-review: CHANGES_REQUESTED ${HEAD}`, "devflow-review: CHANGES_REQUESTED"]) {
      const comments = [comment(`devflow-review: APPROVED ${HEAD}`, "2026-12-03T10:10:00Z"), comment(body, "2026-12-03T10:20:00Z")];
      expect(evaluatePull(pull({ comments }), BRANCH)).toMatchObject({ ok: false, reason: expect.stringContaining("CHANGES_REQUESTED") });
    }
  });

  it("orders by updatedAt regardless of input order (an edited comment counts as its edit time)", () => {
    const comments = [comment(`devflow-review: APPROVED ${HEAD}`, "2026-12-03T10:40:00Z"), comment("devflow-review: CHANGES_REQUESTED", "2026-12-03T10:20:00Z")];
    expect(evaluatePull(pull({ comments }), BRANCH)).toEqual({ ok: true });
  });

  it("ignores verdicts from untrusted authors", () => {
    const comments = [comment(`devflow-review: APPROVED ${HEAD}`, undefined, "NONE")];
    expect(evaluatePull(pull({ comments }), BRANCH)).toMatchObject({ ok: false });
  });

  it("fails a PR not merged into the deploy branch", () => {
    expect(evaluatePull(pull({ baseRef: "feature" }), BRANCH)).toMatchObject({ ok: false });
    expect(evaluatePull(pull({ mergedAt: null }), BRANCH)).toMatchObject({ ok: false });
  });

  it("fails closed on an unparseable comment date", () => {
    expect(evaluatePull(pull({ comments: [comment(`devflow-review: APPROVED ${HEAD}`, "not-a-date")] }), BRANCH)).toMatchObject({ ok: false });
  });
});

describe("evaluateRelease", () => {
  it("passes when every pushed commit belongs to an approved PR merged into the branch", () => {
    const result = evaluateRelease({ branch: BRANCH, commits: [{ sha: "c1", prNumbers: [7] }, { sha: "c2", prNumbers: [7] }], pulls: [pull()] });
    expect(result).toEqual({ ok: true, prs: [7] });
  });

  it("fails a direct push mixed into the range (queued push swallowed by a later merge)", () => {
    const result = evaluateRelease({ branch: BRANCH, commits: [{ sha: "direct1", prNumbers: [] }, { sha: "c2", prNumbers: [7] }], pulls: [pull()] });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("direct1") });
  });

  it("ignores PRs into other branches (stacked PR approved, main PR not)", () => {
    const stacked = pull({ number: 1, baseRef: "feature" });
    const mainPr = pull({ number: 2, comments: [comment(`devflow-review: CHANGES_REQUESTED ${HEAD}`)] });
    const result = evaluateRelease({ branch: BRANCH, commits: [{ sha: "c1", prNumbers: [1, 2] }], pulls: [stacked, mainPr] });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("PR #2") });
  });

  it("requires every PR in the range to pass", () => {
    const bad = pull({ number: 8, comments: [] });
    const result = evaluateRelease({ branch: BRANCH, commits: [{ sha: "c1", prNumbers: [7] }, { sha: "c2", prNumbers: [8] }], pulls: [pull(), bad] });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("PR #8") });
  });

  it("fails an empty push range", () => {
    expect(evaluateRelease({ branch: BRANCH, commits: [], pulls: [] })).toMatchObject({ ok: false });
  });
});

describe("evaluateRecovery", () => {
  const recoverySha = "c".repeat(40);
  const recoveryComment = (body: string, updatedAt = "2026-12-04T15:00:00Z", authorAssociation = "OWNER", authorLogin = "operator") => ({
    body,
    updatedAt,
    authorAssociation,
    authorLogin,
  });
  const recovery = (overrides: Partial<RecoveryInput> = {}): RecoveryInput => ({
    ref: "refs/heads/main",
    actor: "operator",
    triggeringActor: "operator",
    targetSha: recoverySha,
    workflowSha: recoverySha,
    currentMainSha: recoverySha,
    issue: { title: `Deploy bloqueado: ${recoverySha.slice(0, 7)} em main`, state: "open", blockedRunVerified: true },
    comments: [recoveryComment(`devflow-recovery: APPROVED ${recoverySha}\nRecuperar a árvore revisada.`)],
    headPulls: [
      pull({
        number: 9,
        headSha: recoverySha,
        comments: [comment(`devflow-review: APPROVED ${recoverySha}`)],
      }),
    ],
    ...overrides,
  });

  it("allows an owner-approved open blocked-release issue for the exact current main head", () => {
    expect(evaluateRecovery(recovery())).toEqual({ ok: true });
  });

  it("fails closed for a non-main ref, stale head, or non-blocked issue", () => {
    expect(evaluateRecovery(recovery({ ref: "refs/heads/feature" }))).toMatchObject({ ok: false });
    expect(evaluateRecovery(recovery({ currentMainSha: OTHER }))).toMatchObject({ ok: false, reason: expect.stringContaining("current main HEAD") });
    expect(evaluateRecovery(recovery({ triggeringActor: "another" }))).toMatchObject({ ok: false });
    expect(evaluateRecovery(recovery({ issue: { title: "Other issue", state: "open", blockedRunVerified: true } }))).toMatchObject({ ok: false });
    expect(evaluateRecovery(recovery({ issue: { title: `Deploy bloqueado: ${recoverySha.slice(0, 7)} em main`, state: "open", blockedRunVerified: false } }))).toMatchObject({ ok: false });
    expect(evaluateRecovery(recovery({ issue: { title: `Deploy bloqueado: ${OTHER.slice(0, 7)} em main`, state: "open", blockedRunVerified: true } }))).toMatchObject({
      ok: false,
    });
  });

  it("requires the current main commit to belong to an approved merged PR", () => {
    expect(evaluateRecovery(recovery({ headPulls: [] }))).toMatchObject({ ok: false, reason: expect.stringContaining("not part of a merged PR") });
    expect(
      evaluateRecovery(
        recovery({
          headPulls: [pull({ number: 9, headSha: recoverySha, comments: [] })],
        }),
      ),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("no AI review verdict") });
  });

  it("requires a trusted OWNER approval with a reason and the exact SHA", () => {
    for (const comments of [
      [recoveryComment(`devflow-recovery: APPROVED ${OTHER}\nreason`)],
      [recoveryComment(`devflow-recovery: APPROVED ${recoverySha}\nreason`, undefined, "MEMBER")],
      [recoveryComment(`devflow-recovery: APPROVED ${recoverySha}\nreason`, undefined, "OWNER", "another-owner")],
      [recoveryComment(`devflow-recovery: APPROVED ${recoverySha}`)],
    ]) {
      expect(evaluateRecovery(recovery({ comments }))).toMatchObject({ ok: false, reason: expect.stringContaining("no operator recovery approval") });
    }
  });

  it("uses the latest owner verdict for the exact SHA", () => {
    const comments = [
      recoveryComment(`devflow-recovery: APPROVED ${recoverySha}\nreason`, "2026-12-04T15:00:00Z"),
      recoveryComment(`devflow-recovery: REJECTED ${recoverySha}\nstop`, "2026-12-04T15:01:00Z"),
    ];
    expect(evaluateRecovery(recovery({ comments }))).toMatchObject({ ok: false, reason: expect.stringContaining("REJECTED") });
  });
});
