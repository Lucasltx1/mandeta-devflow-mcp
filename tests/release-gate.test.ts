import { describe, expect, it } from "vitest";
import { evaluateRelease, parseVerdict, type GatePull } from "../scripts/release-gate-core";

const HEAD_AT = "2026-12-03T10:00:00Z";

function pull(overrides: Partial<GatePull> = {}): GatePull {
  return {
    number: 7,
    mergedAt: "2026-12-03T11:00:00Z",
    headCommittedAt: HEAD_AT,
    comments: [{ body: "devflow-review: APPROVED by codex\nok", createdAt: "2026-12-03T10:30:00Z" }],
    ...overrides,
  };
}

describe("parseVerdict", () => {
  it("reads APPROVED and CHANGES_REQUESTED on the first line, case-insensitive", () => {
    expect(parseVerdict("devflow-review: APPROVED by codex")).toBe("APPROVED");
    expect(parseVerdict("Devflow-Review: changes_requested\nfix x")).toBe("CHANGES_REQUESTED");
  });

  it("ignores the marker when it is not on the first line or is unknown", () => {
    expect(parseVerdict("looks fine\ndevflow-review: APPROVED")).toBeNull();
    expect(parseVerdict("devflow-review: LGTM")).toBeNull();
    expect(parseVerdict("devflow-review: APPROVEDX")).toBeNull();
  });
});

describe("evaluateRelease", () => {
  it("passes a merged PR whose latest review after the last commit is APPROVED", () => {
    expect(evaluateRelease([pull()])).toEqual({ ok: true, pr: 7 });
  });

  it("fails a direct push to main (no merged PR)", () => {
    expect(evaluateRelease([])).toMatchObject({ ok: false, reason: expect.stringContaining("direct push") });
    expect(evaluateRelease([pull({ mergedAt: null })])).toMatchObject({ ok: false });
  });

  it("fails when there is no review verdict", () => {
    const result = evaluateRelease([pull({ comments: [{ body: "nice", createdAt: "2026-12-03T10:30:00Z" }] })]);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("no AI review") });
  });

  it("ignores approvals older than the last commit", () => {
    const stale = [{ body: "devflow-review: APPROVED", createdAt: "2026-12-03T09:59:59Z" }];
    expect(evaluateRelease([pull({ comments: stale })])).toMatchObject({ ok: false });
  });

  it("uses the latest verdict: changes requested after an approval blocks", () => {
    const comments = [
      { body: "devflow-review: APPROVED", createdAt: "2026-12-03T10:10:00Z" },
      { body: "devflow-review: CHANGES_REQUESTED\nmissing test", createdAt: "2026-12-03T10:20:00Z" },
    ];
    expect(evaluateRelease([pull({ comments })])).toMatchObject({ ok: false, reason: expect.stringContaining("CHANGES_REQUESTED") });
  });

  it("uses the latest verdict regardless of input order", () => {
    const comments = [
      { body: "devflow-review: APPROVED", createdAt: "2026-12-03T10:40:00Z" },
      { body: "devflow-review: CHANGES_REQUESTED", createdAt: "2026-12-03T10:20:00Z" },
    ];
    expect(evaluateRelease([pull({ comments })])).toEqual({ ok: true, pr: 7 });
  });

  it("fails closed on unparseable dates", () => {
    expect(evaluateRelease([pull({ headCommittedAt: "not-a-date" })])).toMatchObject({ ok: false });
  });
});
