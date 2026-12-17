/** super-ai-model FR 6: Hermes drafts wait for cross-review before promotion (real D1). */
import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth";
import type { AppEnv } from "../src/env";
import type { SkillProposer } from "../src/superai/hermes";
import {
  PROMOTION_LEASE_MS,
  finishRevision,
  holdForReview,
  listPendingReviews,
  reviewLearning,
  settleDraft,
  settleDrafts,
} from "../src/superai/learning-drafts";
import { getReviewLoop } from "../src/superai/review-loop";
import { handleSuperAiRoute } from "../src/superai/routes";
import { harness } from "./fakes";
import { seedProject, uniqueSlug } from "./helpers";

const db = workerEnv.DB;
const OPERATOR: Principal = { kind: "bearer" };

async function family(): Promise<string> {
  const agent = uniqueSlug("fam");
  await db.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

async function setup(options: { vectorizeDown?: boolean } = {}) {
  const h = harness(options);
  const { slug } = await seedProject([]);
  const [author, reviewer, other] = await Promise.all([family(), family(), family()]);
  return { h, slug, author, reviewer, other };
}

const memoryPayload = { category: "pitfall", content: "Groq answers 429 under load; fall back to OpenRouter.", tags: ["idle-learning", "llm"] };

async function holdMemory(slug: string, author: string, title = `Lesson ${uniqueSlug("t")}`, maxRounds?: number) {
  return { title, ...(await holdForReview(db, { kind: "memory", projectSlug: slug, authorAgent: author, title, payload: memoryPayload }, maxRounds)) };
}

const draft = (id: number) => db.prepare("SELECT * FROM learning_drafts WHERE id = ?1").bind(id).first<Record<string, unknown>>();
const memoriesTitled = (title: string) =>
  db.prepare("SELECT * FROM memories WHERE title = ?1").bind(title).all<Record<string, unknown>>().then((r) => r.results);

function fakeProposer(options: { fail?: boolean } = {}) {
  const calls: { agent: string; name: string }[] = [];
  const proposeSkill: SkillProposer = async (agent, proposal) => {
    calls.push({ agent, name: proposal.name });
    if (options.fail === true) throw new Error("github down");
    return { prUrl: "https://github.com/acme/app/pull/7" };
  };
  return { proposeSkill, calls };
}

function decide(loopId: number, decision: "approved" | "rejected", env: AppEnv) {
  return handleSuperAiRoute(
    new Request(`https://example.com/superai/api/learning/review/${loopId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision }),
    }),
    env,
    OPERATOR,
  );
}

describe("holdForReview", () => {
  it("stores a pending draft linked to a pending loop on target draft:<id>", async () => {
    const { slug, author } = await setup();
    const held = await holdMemory(slug, author);
    expect(await draft(held.draftId)).toMatchObject({ kind: "memory", status: "pending", review_loop_id: held.loopId, author_agent: author });
    expect(await getReviewLoop(db, held.loopId)).toMatchObject({ targetType: "memory", targetId: `draft:${held.draftId}`, status: "pending", authorAgent: author });
    expect(await memoriesTitled(held.title)).toHaveLength(0);
  });

  it("leaves no draft behind when the loop cannot be opened", async () => {
    const { slug } = await setup();
    const title = `Orphan ${uniqueSlug("t")}`;
    await expect(holdMemory(slug, uniqueSlug("unregistered"), title)).rejects.toMatchObject({ code: "not_found" });
    const row = await db.prepare("SELECT count(*) AS n FROM learning_drafts WHERE title = ?1").bind(title).first<{ n: number }>();
    expect(row?.n).toBe(0);
  });
});

describe("reviewLearning", () => {
  it("promotes the memory (D1 + Vectorize) when another family approves", async () => {
    const { h, slug, author, reviewer } = await setup();
    const held = await holdMemory(slug, author);
    const result = await reviewLearning({ env: h.env }, { loopId: held.loopId, reviewer, verdict: "approved" });

    expect(result.loop).toMatchObject({ status: "approved", round: 1, reviewers: [reviewer] });
    expect(result.settle).toMatchObject({ outcome: "promoted", ref: expect.stringMatching(/^memory:\d+$/) });
    const [memory] = await memoriesTitled(held.title);
    expect(memory).toMatchObject({ category: "pitfall", author_agent: author, content: memoryPayload.content });
    expect(h.vectors.has(`m:${String(memory?.id)}`)).toBe(true);
    expect(await draft(held.draftId)).toMatchObject({ status: "promoted", promoted_ref: `memory:${String(memory?.id)}` });
  });

  it("refuses a reviewer of the author's family (subagents included) and keeps the draft pending", async () => {
    const { h, slug, author } = await setup();
    const held = await holdMemory(slug, author);
    await expect(reviewLearning({ env: h.env }, { loopId: held.loopId, reviewer: `${author}:tests`, verdict: "approved" })).rejects.toMatchObject({ code: "forbidden" });
    expect(await draft(held.draftId)).toMatchObject({ status: "pending" });
    expect(await memoriesTitled(held.title)).toHaveLength(0);
  });

  it("refuses loops that are not learning drafts", async () => {
    const { h, author, reviewer } = await setup();
    const row = await db
      .prepare("INSERT INTO review_loops (target_type, target_id, author_agent) VALUES ('skill', ?1, ?2) RETURNING id")
      .bind(uniqueSlug("plain"), author)
      .first<{ id: number }>();
    await expect(reviewLearning({ env: h.env }, { loopId: row?.id, reviewer, verdict: "approved" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("escalates after max_rounds of changes_requested; the operator's approval promotes the draft", async () => {
    const { h, slug, author, reviewer, other } = await setup();
    const held = await holdMemory(slug, author);
    for (const [i, who] of [reviewer, other, reviewer].entries()) {
      const result = await reviewLearning({ env: h.env }, { loopId: held.loopId, reviewer: who, verdict: "changes_requested" });
      expect(result.loop).toMatchObject({ round: i + 1, status: i < 2 ? "pending" : "escalated" });
      expect(result.settle).toMatchObject({ outcome: "waiting" });
      // Between rounds the draft goes back to its author; here the author keeps it unchanged.
      if (i < 2) expect(await finishRevision(db, held.draftId, null, Date.now())).toBe(true);
    }
    expect(await memoriesTitled(held.title)).toHaveLength(0);
    expect((await listPendingReviews(db, { limit: 100 })).some((p) => p.loopId === held.loopId)).toBe(false);
    await expect(reviewLearning({ env: h.env }, { loopId: held.loopId, reviewer, verdict: "approved" })).rejects.toMatchObject({ code: "conflict" });

    const res = await decide(held.loopId, "approved", h.env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { settle: { outcome: string } } };
    expect(body.data.settle.outcome).toBe("promoted");
    expect(await memoriesTitled(held.title)).toHaveLength(1);
    expect(await draft(held.draftId)).toMatchObject({ status: "promoted" });
  });

  it("discards the draft when the operator rejects the escalation", async () => {
    const { h, slug, author, reviewer } = await setup();
    const held = await holdMemory(slug, author, undefined, 1);
    expect((await reviewLearning({ env: h.env }, { loopId: held.loopId, reviewer, verdict: "changes_requested" })).loop.status).toBe("escalated");
    const res = await decide(held.loopId, "rejected", h.env);
    expect(((await res.json()) as { data: { settle: { outcome: string } } }).data.settle.outcome).toBe("discarded");
    expect(await draft(held.draftId)).toMatchObject({ status: "discarded" });
    expect(await memoriesTitled(held.title)).toHaveLength(0);
  });

  it("keeps the verdict when promotion fails, and the next settle promotes the draft", async () => {
    const broken = await setup({ vectorizeDown: true });
    const held = await holdMemory(broken.slug, broken.author);
    const result = await reviewLearning({ env: broken.h.env }, { loopId: held.loopId, reviewer: broken.reviewer, verdict: "approved" });
    expect(result.loop.status).toBe("approved");
    expect(result.settle).toMatchObject({ outcome: "deferred" });
    expect(await draft(held.draftId)).toMatchObject({ status: "pending" });
    expect(await memoriesTitled(held.title)).toHaveLength(0);

    const healthy = harness();
    const counts = await settleDrafts({ env: healthy.env }, 100);
    expect(counts.promoted).toBeGreaterThanOrEqual(1);
    expect(await draft(held.draftId)).toMatchObject({ status: "promoted" });
    expect(await memoriesTitled(held.title)).toHaveLength(1);
    // Settling again is a no-op for this draft: never promoted twice.
    await settleDrafts({ env: healthy.env }, 100);
    expect(await memoriesTitled(held.title)).toHaveLength(1);
  });

  it("does not promote a draft another settler has claimed, but takes over a stale claim", async () => {
    const { h, slug, author } = await setup();
    const held = await holdMemory(slug, author);
    await db.prepare("UPDATE review_loops SET status = 'approved', round = 1 WHERE id = ?1").bind(held.loopId).run();
    const now = Date.now();
    await db.prepare("UPDATE learning_drafts SET status = 'promoting', updated_at = ?2 WHERE id = ?1").bind(held.draftId, now).run();
    const loop = await getReviewLoop(db, held.loopId);
    expect(await settleDraft({ env: h.env, now: () => now }, loop)).toMatchObject({ outcome: "waiting", reason: "promotion in progress" });
    expect(await memoriesTitled(held.title)).toHaveLength(0);
    expect(await settleDraft({ env: h.env, now: () => now + PROMOTION_LEASE_MS + 1 }, loop)).toMatchObject({ outcome: "promoted" });
    expect(await memoriesTitled(held.title)).toHaveLength(1);
  });
});

describe("skill drafts", () => {
  const skill = (name: string, author: string) => ({
    name,
    rationale: "repeatable",
    content: `---\nname: ${name}\ndescription: d\nversion: 1.0.0\nauthor_agent: ${author}\n---\n\nbody\n`,
  });

  it("waits without a proposer and becomes a skill proposal once one is wired", async () => {
    const { h, slug, author, reviewer } = await setup();
    const name = uniqueSlug("skill");
    const held = await holdForReview(db, { kind: "skill", projectSlug: slug, authorAgent: author, title: name, payload: skill(name, author) });

    const result = await reviewLearning({ env: h.env }, { loopId: held.loopId, reviewer, verdict: "approved" });
    expect(result.settle).toMatchObject({ outcome: "waiting", reason: "no skill proposer wired" });
    expect(await draft(held.draftId)).toMatchObject({ status: "pending" });

    const proposer = fakeProposer();
    await settleDrafts({ env: h.env, proposeSkill: proposer.proposeSkill }, 100);
    expect(proposer.calls).toContainEqual({ agent: author, name });
    expect(await draft(held.draftId)).toMatchObject({ status: "promoted", promoted_ref: "https://github.com/acme/app/pull/7" });
  });

  it("returns the draft to pending when the proposer fails", async () => {
    const { h, slug, author, reviewer } = await setup();
    const name = uniqueSlug("skill");
    const held = await holdForReview(db, { kind: "skill", projectSlug: slug, authorAgent: author, title: name, payload: skill(name, author) });
    const proposer = fakeProposer({ fail: true });
    const result = await reviewLearning({ env: h.env, proposeSkill: proposer.proposeSkill }, { loopId: held.loopId, reviewer, verdict: "approved" });
    expect(result.settle).toMatchObject({ outcome: "deferred" });
    expect(await draft(held.draftId)).toMatchObject({ status: "pending" });
  });
});

describe("listPendingReviews", () => {
  it("lists drafts under review with their payload and hides the reviewer's own family", async () => {
    const { slug, author, reviewer } = await setup();
    const held = await holdMemory(slug, author);
    const forReviewer = await listPendingReviews(db, { reviewer, limit: 100 });
    expect(forReviewer.find((p) => p.loopId === held.loopId)).toMatchObject({
      round: 0,
      maxRounds: 3,
      draft: { id: held.draftId, kind: "memory", title: held.title, payload: memoryPayload, authorAgent: author },
    });
    expect((await listPendingReviews(db, { reviewer: `${author}:tests`, limit: 100 })).some((p) => p.loopId === held.loopId)).toBe(false);
    await expect(listPendingReviews(db, { limit: 0 })).rejects.toThrow(/limit/);
  });
});
