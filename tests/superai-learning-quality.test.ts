/** Quality bar for what Hermes learns: shared prompt rules, news-title filter and draft withdrawal (real D1). */
import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ChatRequest, Completer } from "../src/superai/hermes";
import { buildPrompt, parseMaterial, parseReply } from "../src/superai/hermes";
import { holdForReview, listPendingReviews, withdrawDraft } from "../src/superai/learning-drafts";
import { DRAFT_RULES, LEARNING_RULES, TEAM_CONTEXT, isGenericTitle } from "../src/superai/quality";
import { buildReviewPrompt } from "../src/superai/reviewer";
import { buildRevisionPrompt, parseRevision, reviseDrafts, WITHDRAW } from "../src/superai/revision";
import { buildSummaryPrompt } from "../src/superai/scout";
import { harness } from "./fakes";
import { reviewNow, seedProject, uniqueSlug } from "./helpers";

const db = workerEnv.DB;
const NOW = Date.UTC(2026, 11, 17, 18);
const system = (request: ChatRequest) => request.messages[0]?.content ?? "";

async function family(prefix: string): Promise<string> {
  const agent = uniqueSlug(prefix);
  await db.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

async function sentBack() {
  const h = harness();
  const { slug } = await seedProject([]);
  const author = await family("author");
  const reviewer = await family("rev");
  const held = await holdForReview(db, {
    kind: "memory",
    projectSlug: slug,
    authorAgent: author,
    title: `Vectorize news ${uniqueSlug("t")}`,
    payload: { category: "convention", content: "Vectorize added range queries.", tags: ["idle-learning"] },
  });
  await reviewNow({ env: h.env }, { loopId: held.loopId, reviewer, verdict: "changes_requested", feedback: "No action for the team." });
  return { env: h.env, author, ...held };
}

const reply = (text: string): Completer => async () => ({ text, provider: "workers-ai", tokensUsed: 30 });

describe("isGenericTitle", () => {
  it.each([
    ["Cloudflare D1 Updates", true],
    ["Cloudflare Vectorize Changelog", true],
    ["MCP TypeScript SDK 2.5.0 Release", true],
    ["Workers AI release notes.", true],
    ["What's new", true],
    ["Pin Workers AI models that are in the catalog", false],
    ["D1 jurisdictions: set one before storing personal data", false],
    ["Read usage.total_tokens to settle budgets", false],
    ["Releases are cut from main only", false],
    ["Run migrations before each release", false],
    ["Tag the commit, then publish the release notes", false],
  ])("%j -> %s", (title, expected) => {
    expect(isGenericTitle(title)).toBe(expected);
  });
});

describe("prompts share the team context and the bar", () => {
  it("Hermes asks for lessons tied to the stack and accepts an empty answer", () => {
    const text = system(buildPrompt(parseMaterial([{ title: "t", content: "c" }]), "(none)", "data-a"));
    expect(text).toContain(TEAM_CONTEXT);
    expect(text).toContain(LEARNING_RULES);
    expect(text).toContain('{"learnings":[],"skill":null}');
    expect(text).toContain(DRAFT_RULES);
    expect(text).toContain("a skill is only for a procedure that prevents a repeated failure");
    expect(TEAM_CONTEXT).toContain("@cf/baai/bge-m3");
  });

  it("Scout keeps exact versions and puts breaking changes first", () => {
    const text = system(
      buildSummaryPrompt({ source: { id: 1, name: "n", url: "https://example.com", kind: "changelog" }, content: "x", hash: "h" } as never, "data-b"),
    );
    expect(text).toContain(TEAM_CONTEXT);
    expect(text).toMatch(/exact versions, model ids/);
    expect(text).toMatch(/deprecations, removals, breaking changes/);
  });

  it("argus applies the same bar and never asks to drop exact ids", async () => {
    const s = await sentBack();
    // Revise once so the draft is back in the review queue.
    await reviseDrafts({ env: s.env, complete: reply("not json"), now: () => NOW }, s.author);
    const pending = (await listPendingReviews(db, { limit: 100 })).find((p) => p.draft.id === s.draftId);
    const text = system(buildReviewPrompt(pending!, "data-c"));
    expect(text).toContain(LEARNING_RULES);
    expect(text).toContain("never ask to remove them");
    // How the author writes a draft, not a stricter bar for approving one.
    expect(text).not.toContain(DRAFT_RULES);
  });

  it("the revision prompt offers withdrawal", async () => {
    const s = await sentBack();
    const waiting = await db.prepare("SELECT * FROM learning_drafts WHERE id = ?1").bind(s.draftId).first();
    expect(waiting).toMatchObject({ awaiting_revision: 1 });
    const text = system(
      buildRevisionPrompt(
        { id: s.draftId, kind: "memory", title: "t", payload: { category: "convention", content: "c", tags: [] } } as never,
        [],
        "data-d",
      ),
    );
    expect(text).toContain(LEARNING_RULES);
    expect(text).toContain('{"withdraw":true}');
    expect(text).toContain(DRAFT_RULES);
  });

  it("a draft states its source, condition, effect and action", () => {
    for (const part of ["the source", "when it applies", "the effect on DevFlow", "the action"]) expect(DRAFT_RULES).toContain(part);
  });
});

describe("news-style learnings are refused", () => {
  it("drops a learning whose title is a headline and counts it as rejected", () => {
    const parsed = parseReply(
      JSON.stringify({
        learnings: [
          { category: "convention", title: "Cloudflare D1 Updates", content: "D1 raised storage to 1 TB.", tags: [] },
          { category: "pitfall", title: "Pin catalog models: llama-3.1-8b was retired", content: "Use @cf/meta/llama-3.3-70b-instruct-fp8-fast.", tags: [] },
        ],
        skill: null,
      }),
    );
    expect(parsed.learnings.map((l) => l.title)).toEqual(["Pin catalog models: llama-3.1-8b was retired"]);
    expect(parsed.rejected).toBe(1);
  });

  it("a revision that keeps a headline title is invalid", () => {
    const draft = { id: 1, kind: "memory", authorAgent: "hermes" } as never;
    expect(parseRevision(draft, JSON.stringify({ category: "convention", title: "Vectorize Changelog", content: "x" }))).toBeNull();
  });
});

describe("withdrawal", () => {
  it("parses only an explicit withdraw", () => {
    const draft = { id: 1, kind: "memory", authorAgent: "hermes" } as never;
    expect(parseRevision(draft, '{"withdraw":true}')).toBe(WITHDRAW);
    expect(parseRevision(draft, '{"withdraw":"yes"}')).toBeNull();
  });

  it("discards the draft and closes its loop as rejected instead of escalating it", async () => {
    const s = await sentBack();

    const result = await reviseDrafts({ env: s.env, complete: reply('{"withdraw":true}'), now: () => NOW }, s.author);

    expect(result).toMatchObject({ revised: 0, kept: 0, withdrawn: 1, tokensUsed: 30 });
    expect(await db.prepare("SELECT status, awaiting_revision FROM learning_drafts WHERE id = ?1").bind(s.draftId).first()).toEqual({
      status: "discarded",
      awaiting_revision: 0,
    });
    expect(await db.prepare("SELECT status FROM review_loops WHERE id = ?1").bind(s.loopId).first()).toEqual({ status: "rejected" });
    expect((await listPendingReviews(db, { limit: 100 })).some((p) => p.draft.id === s.draftId)).toBe(false);
  });

  it("does nothing to a draft that is not waiting for its revision", async () => {
    const { slug } = await seedProject([]);
    const held = await holdForReview(db, {
      kind: "memory",
      projectSlug: slug,
      authorAgent: await family("author"),
      title: `L ${uniqueSlug("t")}`,
      payload: { category: "pitfall", content: "c", tags: [] },
    });

    expect(await withdrawDraft(db, held.draftId, NOW)).toBe(false);
    expect(await db.prepare("SELECT status FROM learning_drafts WHERE id = ?1").bind(held.draftId).first()).toEqual({ status: "pending" });
    expect(await db.prepare("SELECT status FROM review_loops WHERE id = ?1").bind(held.loopId).first()).toEqual({ status: "pending" });
  });
});
