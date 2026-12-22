/** super-ai-model FR 6: reviewer feedback between rounds and Hermes' revision of the draft (real D1). */
import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { BudgetExceededError } from "../src/superai/budget";
import type { ChatRequest, Completer } from "../src/superai/hermes";
import {
  MAX_FEEDBACK_CHARS,
  holdForReview,
  listFeedback,
  listPendingReviews,
  parseFeedback,
} from "../src/superai/learning-drafts";
import { buildReviewPrompt, runLearningReview } from "../src/superai/reviewer";
import { MAX_REVISIONS_PER_CYCLE, reviseDrafts } from "../src/superai/revision";
import { harness } from "./fakes";
import { reviewNow, seedProject, uniqueSlug } from "./helpers";

const db = workerEnv.DB;
const NOW = Date.UTC(2026, 11, 17, 12);

async function family(prefix: string): Promise<string> {
  const agent = uniqueSlug(prefix);
  await db.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

async function setup(maxRounds = 3) {
  const h = harness();
  const { slug } = await seedProject([]);
  const author = await family("author");
  const reviewer = await family("rev");
  const title = `Lesson ${uniqueSlug("t")}`;
  const held = await holdForReview(
    db,
    {
      kind: "memory",
      projectSlug: slug,
      authorAgent: author,
      title,
      payload: { category: "convention", content: "Run tests.", tags: ["idle-learning"] },
    },
    maxRounds,
  );
  return { env: h.env, author, reviewer, title, ...held };
}

function fakeComplete(reply: string | (() => never)) {
  const calls: { agent: string; request: ChatRequest }[] = [];
  const complete: Completer = async (agent, request) => {
    calls.push({ agent, request });
    if (typeof reply === "function") reply();
    return { text: reply as string, provider: "workers-ai", tokensUsed: 40 };
  };
  return { complete, calls };
}

const draft = (id: number) =>
  db.prepare("SELECT title, payload_json, revision, awaiting_revision, status FROM learning_drafts WHERE id = ?1").bind(id).first<Record<string, unknown>>();
const pendingIds = async () => (await listPendingReviews(db, { limit: 100 })).map((p) => p.draft.id);

beforeEach(async () => {
  await db.prepare("UPDATE learning_drafts SET status = 'discarded' WHERE status IN ('pending', 'promoting')").run();
});

describe("reviewLearning feedback", () => {
  it("keeps the reason and sends a changes_requested draft back to its author", async () => {
    const s = await setup();
    const result = await reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: s.reviewer, verdict: "changes_requested", feedback: "  Say which command.  " });

    expect(result.loop).toMatchObject({ round: 1, status: "pending" });
    expect(await listFeedback(db, s.draftId)).toEqual([{ round: 1, reviewer: s.reviewer, verdict: "changes_requested", feedback: "Say which command." }]);
    expect(await draft(s.draftId)).toMatchObject({ awaiting_revision: 1, revision: 0 });
    // Nobody reviews the same text again before the author revises it.
    expect(await pendingIds()).not.toContain(s.draftId);
    const other = await family("rev2");
    await expect(reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: other, verdict: "approved" })).rejects.toMatchObject({ code: "conflict" });
  });

  it("does not send an escalated draft back: the operator decides", async () => {
    const s = await setup(1);
    const result = await reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: s.reviewer, verdict: "changes_requested", feedback: "wrong" });
    expect(result.loop.status).toBe("escalated");
    expect(await draft(s.draftId)).toMatchObject({ awaiting_revision: 0 });
    expect(await listFeedback(db, s.draftId)).toHaveLength(1);
  });

  it("keeps the reason of an approval without asking for a revision", async () => {
    const s = await setup();
    await reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: s.reviewer, verdict: "approved" });
    expect(await listFeedback(db, s.draftId)).toEqual([{ round: 1, reviewer: s.reviewer, verdict: "approved", feedback: null }]);
    expect(await draft(s.draftId)).toMatchObject({ awaiting_revision: 0, status: "promoted" });
  });

  it("refuses an invalid reason before recording any verdict", async () => {
    const s = await setup();
    await expect(
      reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: s.reviewer, verdict: "changes_requested", feedback: "x".repeat(MAX_FEEDBACK_CHARS + 1) }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: s.reviewer, verdict: "changes_requested", feedback: 42 })).rejects.toThrow(/feedback/);
    expect(await listFeedback(db, s.draftId)).toEqual([]);
    expect(await db.prepare("SELECT round FROM review_loops WHERE id = ?1").bind(s.loopId).first()).toEqual({ round: 0 });
  });

  it.each([
    [undefined, null],
    ["   ", null],
    ["a\u0000b\u0007c", "abc"],
    ["line\nbreak", "line\nbreak"],
  ])("parseFeedback(%j) -> %j", (input, expected) => {
    expect(parseFeedback(input)).toBe(expected);
  });
});

describe("reviseDrafts", () => {
  it("rewrites the draft with the feedback, then puts it back up for the next round", async () => {
    const s = await setup();
    await reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: s.reviewer, verdict: "changes_requested", feedback: "Name the verify command." });
    const llm = fakeComplete(
      JSON.stringify({ category: "convention", title: `${s.title} (npm test)`, content: "Run npm test before sending a task to REVIEW.", tags: ["testing"] }),
    );

    const result = await reviseDrafts({ env: s.env, complete: llm.complete, now: () => NOW }, s.author);

    expect(result).toMatchObject({ revised: 1, kept: 0, tokensUsed: 40, stopped: null });
    const user = llm.calls[0]?.request.messages[1]?.content ?? "";
    expect(llm.calls[0]?.agent).toBe(s.author);
    expect(user).toMatch(/<data-[0-9a-f]{16} kind="feedback">\n- round 1 \(.+\): Name the verify command\.\n<\/data-/);
    const row = await draft(s.draftId);
    expect(row).toMatchObject({ title: `${s.title} (npm test)`, revision: 1, awaiting_revision: 0, status: "pending" });
    expect(JSON.parse(String(row?.payload_json))).toEqual({
      category: "convention",
      content: "Run npm test before sending a task to REVIEW.",
      tags: ["idle-learning", "testing"],
    });

    // The next reviewer sees the new version and the earlier feedback to check it was addressed.
    const next = (await listPendingReviews(db, { limit: 100 })).find((p) => p.draft.id === s.draftId);
    expect(next).toMatchObject({ round: 1, feedback: [{ round: 1, feedback: "Name the verify command." }] });
    const prompt = buildReviewPrompt(next!, "data-x").messages[1]?.content ?? "";
    expect(prompt).toContain("Round 2 of 3");
    expect(prompt).toContain('<data-x kind="feedback">\n- round 1');
  });

  it("keeps the draft as it was when the reply is off-schema, so the review goes on", async () => {
    const s = await setup();
    await reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: s.reviewer, verdict: "changes_requested", feedback: "vague" });
    const llm = fakeComplete('{"category":"opinion","title":"x","content":"y"}');
    expect(await reviseDrafts({ env: s.env, complete: llm.complete, now: () => NOW }, s.author)).toMatchObject({ revised: 0, kept: 1 });
    expect(await draft(s.draftId)).toMatchObject({ title: s.title, revision: 0, awaiting_revision: 0 });
    expect(await pendingIds()).toContain(s.draftId);
  });

  it("leaves the draft waiting when the budget runs out", async () => {
    const s = await setup();
    await reviewNow({ env: s.env }, { loopId: s.loopId, reviewer: s.reviewer, verdict: "changes_requested", feedback: "vague" });
    const llm = fakeComplete(() => {
      throw new BudgetExceededError(s.author, "exhausted");
    });
    expect(await reviseDrafts({ env: s.env, complete: llm.complete }, s.author)).toMatchObject({ revised: 0, stopped: "budget" });
    expect(await draft(s.draftId)).toMatchObject({ awaiting_revision: 1 });
  });

  it(`revises only the author's drafts, at most ${MAX_REVISIONS_PER_CYCLE} per run, and makes no call without any`, async () => {
    const s = await setup();
    const idle = fakeComplete("{}");
    expect(await reviseDrafts({ env: s.env, complete: idle.complete }, s.author)).toMatchObject({ revised: 0, kept: 0 });
    expect(idle.calls).toHaveLength(0);

    const { slug } = await seedProject([]);
    for (let i = 0; i < MAX_REVISIONS_PER_CYCLE + 1; i += 1) {
      const held = await holdForReview(db, { kind: "memory", projectSlug: slug, authorAgent: s.author, title: `L ${uniqueSlug("t")}`, payload: { category: "pitfall", content: "c", tags: [] } });
      await reviewNow({ env: s.env }, { loopId: held.loopId, reviewer: s.reviewer, verdict: "changes_requested", feedback: "more detail" });
    }
    const someoneElse = fakeComplete("{}");
    expect(await reviseDrafts({ env: s.env, complete: someoneElse.complete }, await family("other"))).toMatchObject({ revised: 0, kept: 0 });
    const llm = fakeComplete('{"category":"pitfall","title":"Revised","content":"More detail."}');
    expect(await reviseDrafts({ env: s.env, complete: llm.complete, now: () => NOW }, s.author)).toMatchObject({ revised: MAX_REVISIONS_PER_CYCLE });
  });
});

describe("argus feedback", () => {
  it("records its reason as the feedback the author sees", async () => {
    const s = await setup();
    const llm = fakeComplete('{"verdict":"changes_requested","reason":"Too generic: say which test command."}');
    expect(await runLearningReview({ env: s.env, complete: llm.complete })).toMatchObject({ changesRequested: 1 });
    expect(await listFeedback(db, s.draftId)).toEqual([
      { round: 1, reviewer: "argus", verdict: "changes_requested", feedback: "Too generic: say which test command." },
    ]);
    expect(await draft(s.draftId)).toMatchObject({ awaiting_revision: 1 });
  });
});

describe("a verdict on a round that is over", () => {
  it("is refused after the draft was revised, and does not use a round", async () => {
    const s = await setup();
    const late = await family("late");
    const [item] = (await listPendingReviews(db, { limit: 100 })).filter((p) => p.loopId === s.loopId);
    await reviewNow({ env: s.env }, { loopId: s.loopId, round: item?.round, reviewer: s.reviewer, verdict: "changes_requested", feedback: "vague" });
    await db.prepare("UPDATE learning_drafts SET awaiting_revision = 0, revision = 1 WHERE id = ?1").bind(s.draftId).run();

    await expect(reviewNow({ env: s.env }, { loopId: s.loopId, round: item?.round, reviewer: late, verdict: "changes_requested" })).rejects.toMatchObject({ code: "conflict" });
    expect((await listPendingReviews(db, { limit: 100 })).find((p) => p.loopId === s.loopId)?.round).toBe(1);
    expect(await listFeedback(db, s.draftId)).toHaveLength(1);
  });

  it("counts once when two reviewers answer the same round together", async () => {
    const s = await setup();
    const other = await family("rev2");
    const results = await Promise.allSettled(
      [s.reviewer, other].map((reviewer) => reviewNow({ env: s.env }, { loopId: s.loopId, round: 0, reviewer, verdict: "changes_requested", feedback: "vague" })),
    );
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await listFeedback(db, s.draftId)).toHaveLength(1);
    expect(await draft(s.draftId)).toMatchObject({ awaiting_revision: 1 });
  });
});

describe("listPendingReviews order", () => {
  it("puts the draft that waits longest first, counting from its last revision", async () => {
    const [revised, waiting] = [await setup(), await setup()];
    const at = (table: string, id: number, time: number) => db.prepare(`UPDATE ${table} SET updated_at = ?2 WHERE id = ?1`).bind(id, time).run();
    await at("review_loops", revised.loopId, 1);
    await at("learning_drafts", revised.draftId, 300);
    await at("review_loops", waiting.loopId, 200);
    await at("learning_drafts", waiting.draftId, 200);
    expect((await listPendingReviews(db, { limit: 1 })).map((p) => [p.loopId, p.waitingSince])).toEqual([[waiting.loopId, 200]]);
  });

  it("refuses a verdict that does not say which round it read", async () => {
    const s = await setup();
    await expect(reviewNow({ env: s.env }, { loopId: s.loopId, round: undefined, reviewer: s.reviewer, verdict: "approved" })).rejects.toThrow(/round/);
  });
});
