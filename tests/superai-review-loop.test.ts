/** super-ai-model task 5: cross-review engine with a hard 3-round circuit breaker. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Logger } from "../src/logger";
import {
  getReviewLoop,
  listEscalated,
  nextStatus,
  openReviewLoop,
  submitReview,
} from "../src/superai/review-loop";
import { uniqueSlug } from "./helpers";

const db = env.DB;

async function family(): Promise<string> {
  const agent = uniqueSlug("fam");
  await db.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

async function setup(maxRounds?: number) {
  const [author, reviewerA, reviewerB] = await Promise.all([family(), family(), family()]);
  const loop = await openReviewLoop(db, { targetType: "skill", targetId: uniqueSlug("skill"), authorAgent: author, maxRounds });
  return { author, reviewerA, reviewerB, loop };
}

function recordingLogger() {
  const events: { level: string; event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const logger: Logger = {
    debug: (event, fields) => events.push({ level: "debug", event, fields }),
    info: (event, fields) => events.push({ level: "info", event, fields }),
    warn: (event, fields) => events.push({ level: "warn", event, fields }),
    error: (event, fields) => events.push({ level: "error", event, fields }),
    child: () => logger,
  };
  return { logger, events };
}

describe("nextStatus", () => {
  it.each([
    ["approved", 1, 3, "approved"],
    ["approved", 3, 3, "approved"],
    ["changes_requested", 1, 3, "pending"],
    ["changes_requested", 2, 3, "pending"],
    ["changes_requested", 3, 3, "escalated"],
    ["changes_requested", 1, 1, "escalated"],
  ] as const)("%s in round %i of %i -> %s", (verdict, round, max, expected) => {
    expect(nextStatus(verdict, round, max)).toBe(expected);
  });
});

describe("openReviewLoop", () => {
  it("opens a pending loop with the author and three rounds by default", async () => {
    const { author, loop } = await setup();
    expect(loop).toMatchObject({ round: 0, maxRounds: 3, status: "pending", reviewers: [], authorAgent: author });
    expect(loop.id).toBeGreaterThan(0);
  });

  it("accepts fewer rounds from config but never more than 3", async () => {
    const author = await family();
    const short = await openReviewLoop(db, { targetType: "memory", targetId: uniqueSlug("m"), authorAgent: author }, 2);
    expect(short.maxRounds).toBe(2);
    await expect(
      openReviewLoop(db, { targetType: "memory", targetId: uniqueSlug("m"), authorAgent: author, maxRounds: 4 }),
    ).rejects.toThrow(/maxRounds/);
    await expect(openReviewLoop(db, { targetType: "memory", targetId: uniqueSlug("m"), authorAgent: author }, 5)).rejects.toThrow(/maxRounds/);
  });

  it("refuses a second open loop for the same target, and allows one after it closes", async () => {
    const { author, reviewerA, loop } = await setup();
    const again = { targetType: loop.targetType, targetId: loop.targetId, authorAgent: author };
    await expect(openReviewLoop(db, again)).rejects.toMatchObject({ code: "conflict" });
    await submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "approved" });
    expect((await openReviewLoop(db, again)).status).toBe("pending");
  });

  it("validates its input", async () => {
    const author = await family();
    await expect(openReviewLoop(db, { targetType: "task", targetId: "x", authorAgent: author })).rejects.toThrow(/targetType/);
    await expect(openReviewLoop(db, { targetType: "skill", targetId: "", authorAgent: author })).rejects.toThrow(/targetId/);
    await expect(openReviewLoop(db, { targetType: "skill", targetId: "x", authorAgent: "bad agent" })).rejects.toThrow(/authorAgent/);
    await expect(openReviewLoop(db, { targetType: "skill", targetId: "x", authorAgent: uniqueSlug("ghost") })).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("submitReview", () => {
  it("closes as approved on an approving verdict", async () => {
    const { reviewerA, loop } = await setup();
    const updated = await submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "approved" });
    expect(updated).toMatchObject({ status: "approved", round: 1, reviewers: [reviewerA] });
  });

  it("escalates to the operator after 3 rounds of requested changes and logs it", async () => {
    const { reviewerA, reviewerB, loop } = await setup();
    const { logger, events } = recordingLogger();
    await submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "changes_requested" }, logger);
    await submitReview(db, { loopId: loop.id, reviewer: reviewerB, verdict: "changes_requested" }, logger);
    expect(events).toHaveLength(0);
    const last = await submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "changes_requested" }, logger);
    expect(last).toMatchObject({ status: "escalated", round: 3, reviewers: [reviewerA, reviewerB] });
    expect(events).toEqual([
      { level: "warn", event: "superai.review.escalated", fields: { loopId: loop.id, targetType: "skill", targetId: loop.targetId, rounds: 3 } },
    ]);
    expect((await listEscalated(db, 200)).map((l) => l.id)).toContain(loop.id);
  });

  it("approves in the last round instead of escalating", async () => {
    const { reviewerA, loop } = await setup(2);
    await submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "changes_requested" });
    expect((await submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "approved" })).status).toBe("approved");
  });

  it("never accepts a verdict after the loop closed (circuit breaker)", async () => {
    const { reviewerA, loop } = await setup(1);
    expect((await submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "changes_requested" })).status).toBe("escalated");
    await expect(submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "approved" })).rejects.toMatchObject({ code: "conflict" });
    expect((await getReviewLoop(db, loop.id)).round).toBe(1);
  });

  it("refuses a reviewer from the author's family, including subagents", async () => {
    const { author, loop } = await setup();
    await expect(submitReview(db, { loopId: loop.id, reviewer: author, verdict: "approved" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(submitReview(db, { loopId: loop.id, reviewer: `${author}:tests`, verdict: "approved" })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect((await getReviewLoop(db, loop.id)).round).toBe(0);
  });

  it("accepts a subagent of another registered family", async () => {
    const { reviewerA, loop } = await setup();
    expect((await submitReview(db, { loopId: loop.id, reviewer: `${reviewerA}:review`, verdict: "approved" })).reviewers).toEqual([
      `${reviewerA}:review`,
    ]);
  });

  it("refuses unregistered reviewers and unknown loops", async () => {
    const { loop } = await setup();
    await expect(submitReview(db, { loopId: loop.id, reviewer: uniqueSlug("ghost"), verdict: "approved" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(submitReview(db, { loopId: 999_999_999, reviewer: "claude", verdict: "approved" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("validates verdict, reviewer and loop id", async () => {
    const { reviewerA, loop } = await setup();
    await expect(submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "lgtm" })).rejects.toThrow(/verdict/);
    await expect(submitReview(db, { loopId: loop.id, reviewer: "bad agent", verdict: "approved" })).rejects.toThrow(/reviewer/);
    await expect(submitReview(db, { loopId: 0, reviewer: reviewerA, verdict: "approved" })).rejects.toThrow(/loopId/);
  });

  it("counts only one of two concurrent verdicts for the same round", async () => {
    const { reviewerA, reviewerB, loop } = await setup();
    const results = await Promise.allSettled([
      submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "changes_requested" }),
      submitReview(db, { loopId: loop.id, reviewer: reviewerB, verdict: "changes_requested" }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: "conflict" });
    expect((await getReviewLoop(db, loop.id)).round).toBe(1);
  });

  it("refuses loops created without an author", async () => {
    const reviewer = await family();
    const row = await db
      .prepare("INSERT INTO review_loops (target_type, target_id) VALUES ('memory', ?1) RETURNING id")
      .bind(uniqueSlug("legacy"))
      .first<{ id: number }>();
    await expect(submitReview(db, { loopId: row?.id, reviewer, verdict: "approved" })).rejects.toThrow(/no recorded author/);
  });
});

describe("migration 0016 (rejected status)", () => {
  it("stores and reads a rejected loop, and keeps it closed to verdicts", async () => {
    const { reviewerA, loop } = await setup(1);
    await submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "changes_requested" });
    await db.prepare("UPDATE review_loops SET status = 'rejected' WHERE id = ?1").bind(loop.id).run();
    expect((await getReviewLoop(db, loop.id)).status).toBe("rejected");
    await expect(submitReview(db, { loopId: loop.id, reviewer: reviewerA, verdict: "approved" })).rejects.toMatchObject({ code: "conflict" });
    expect((await listEscalated(db, 200)).map((l) => l.id)).not.toContain(loop.id);
  });

  it("still refuses unknown statuses and keeps the one-pending-loop rule", async () => {
    const target = uniqueSlug("rej");
    await expect(
      db.prepare("INSERT INTO review_loops (target_type, target_id, status) VALUES ('skill', ?1, 'merged')").bind(target).run(),
    ).rejects.toThrow(/CHECK/);
    await db.prepare("INSERT INTO review_loops (target_type, target_id, status) VALUES ('skill', ?1, 'rejected')").bind(target).run();
    await db.prepare("INSERT INTO review_loops (target_type, target_id) VALUES ('skill', ?1)").bind(target).run();
    await expect(db.prepare("INSERT INTO review_loops (target_type, target_id) VALUES ('skill', ?1)").bind(target).run()).rejects.toThrow(/UNIQUE/);
  });

  it("leaves no temporary table behind", async () => {
    const row = await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'review_loops_new'").first<{ n: number }>();
    expect(row?.n).toBe(0);
  });
});

describe("migration 0015", () => {
  it("enforces one pending loop per target at the database", async () => {
    const target = uniqueSlug("dup");
    await db.prepare("INSERT INTO review_loops (target_type, target_id, author_agent) VALUES ('skill', ?1, 'claude')").bind(target).run();
    await expect(
      db.prepare("INSERT INTO review_loops (target_type, target_id, author_agent) VALUES ('skill', ?1, 'codex')").bind(target).run(),
    ).rejects.toThrow(/UNIQUE/);
    await db.prepare("INSERT INTO review_loops (target_type, target_id, status) VALUES ('skill', ?1, 'approved')").bind(target).run();
  });
});
