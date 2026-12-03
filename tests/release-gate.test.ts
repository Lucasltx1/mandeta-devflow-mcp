import { describe, expect, it } from "vitest";
import { evaluatePull, evaluateRelease, parseVerdict, type GateComment, type GatePull } from "../scripts/release-gate-core";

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
