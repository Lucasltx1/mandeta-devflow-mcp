/** Near-duplicate learnings, bare upgrade advice and repeated reviewer reasons (real D1, fake embeddings). */
import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Logger } from "../src/logger";
import { RECENT_DRAFTS_WINDOW_MS, parseReply, runIdleLearning, type ChatRequest, type Completer } from "../src/superai/hermes";
import { holdForReview, listRecentDraftTitles, reviewLearning } from "../src/superai/learning-drafts";
import { isUpgradeAdvice } from "../src/superai/quality";
import { reviseDrafts } from "../src/superai/revision";
import { NEAR_DUPLICATE_SCORE, SAME_REASON_SCORE, closest, cosine, embedOrNull } from "../src/superai/similarity";
import { embed, harness } from "./fakes";
import { seedProject, uniqueSlug } from "./helpers";

const db = workerEnv.DB;
const NOW = Date.UTC(2026, 11, 18, 12);
const MATERIAL = [{ title: "Cloudflare changelog", content: "D1 jurisdictions and wrangler 4.176.0.", sourceUrl: "https://example.com/c" }];

async function family(prefix: string): Promise<string> {
  const agent = uniqueSlug(prefix);
  await db.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

function fakeComplete(reply: unknown) {
  const calls: { agent: string; request: ChatRequest }[] = [];
  const complete: Completer = async (agent, request) => {
    calls.push({ agent, request });
    return { text: typeof reply === "string" ? reply : JSON.stringify(reply), provider: "workers-ai", tokensUsed: 50 };
  };
  return { complete, calls };
}

const learning = (title: string) => ({ category: "pitfall", title, content: `${title}: what changed, what it means, what to do.`, tags: [] });

function spyLogger() {
  const warnings: { event: string; data: unknown }[] = [];
  const logger = {
    info: () => undefined,
    warn: (event: string, data: unknown) => warnings.push({ event, data }),
    error: () => undefined,
    child: () => logger,
  } as unknown as Logger;
  return { logger, warnings };
}

async function held(slug: string, author: string, title: string) {
  return holdForReview(db, { kind: "memory", projectSlug: slug, authorAgent: author, title, payload: { category: "pitfall", content: "c", tags: [] } });
}

describe("isUpgradeAdvice", () => {
  it.each([
    ["Update wrangler to 4.176.0 for jurisdiction-specific Container registries", true],
    ["Upgrade to MCP TypeScript SDK 2.6.0 for Events extension, Tasks, and Skills features", true],
    ["Update @cloudflare/workers-types to 5.20261216.1 and workerd to 1.20261216.1", true],
    ["Use Miniflare 5.20261210.1 for local development", true],
    ["Update to TypeScript 7.1.2 for improved strict type checking", true],
    ["Update wrangler to use workerd 1.20261216.1 for Cloudflare Workers compatibility", true],
    ["Update EventStore stream IDs when upgrading to MCP TypeScript SDK 2.6.0", false],
    ["Replace attach() with extensions: [skills] in MCP TypeScript SDK 2.6.0", false],
    ["Update wrangler configuration to accommodate DEFAULT_COMPAT_DATE change to 2026-12-16", false],
    ["Use @cf/meta/llama-3.3-70b-instruct-fp8-fast instead of llama-3.1-8b", false],
    ["Set jurisdictions for Durable Object-managed Containers", false],
  ])("%j -> %s", (title, expected) => {
    expect(isUpgradeAdvice(title)).toBe(expected);
  });

  it("drops upgrade advice from Hermes' reply and counts it as rejected", () => {
    const parsed = parseReply(JSON.stringify({ learnings: [learning("Update wrangler to 4.176.0"), learning("Pin catalog models: llama-3.1-8b was retired")], skill: null }));
    expect(parsed.learnings.map((l) => l.title)).toEqual(["Pin catalog models: llama-3.1-8b was retired"]);
    expect(parsed.rejected).toBe(1);
  });
});

describe("near-duplicate learnings", () => {
  it("shows the week's drafts to Hermes and skips a reworded one, a repeat inside the reply, and keeps the new lesson", async () => {
    const h = harness();
    const { slug } = await seedProject([]);
    const agent = await family("learner");
    const earlier = "Set D1 jurisdictions before storing personal data in the devflow database";
    await held(slug, agent, earlier);
    const fresh = "Pin Workers AI chat models that are still in the catalog";
    const llm = fakeComplete({
      learnings: [
        learning("Set the D1 jurisdictions before storing personal data in the devflow database"),
        learning(fresh),
        learning("Pin the Workers AI chat models that are still in the catalog"),
      ],
      skill: null,
    });

    const result = await runIdleLearning({ env: h.env, complete: llm.complete, now: () => NOW }, { projectSlug: slug, agentId: agent, material: MATERIAL });

    expect(result).toMatchObject({ skippedDuplicates: 2, rejectedLearnings: 0 });
    expect(result.heldForReview).toHaveLength(1);
    const user = llm.calls[0]?.request.messages[1]?.content ?? "";
    expect(user).toContain("Already proposed this week");
    expect(user).toContain(`- ${earlier}`);
    expect(await listRecentDraftTitles(db, slug, "memory", NOW - RECENT_DRAFTS_WINDOW_MS)).toEqual([fresh, earlier]);
  });

  it("lists only the window's drafts of the project, newest first, with a bounded limit", async () => {
    const { slug } = await seedProject([]);
    const agent = await family("learner");
    await held(slug, agent, "first lesson");
    await held(slug, agent, "second lesson");
    expect(await listRecentDraftTitles(db, slug, "memory", 0)).toEqual(["second lesson", "first lesson"]);
    expect(await listRecentDraftTitles(db, slug, "memory", Date.now() + 60_000)).toEqual([]);
    expect(await listRecentDraftTitles(db, slug, "skill", 0)).toEqual([]);
    await expect(listRecentDraftTitles(db, slug, "memory", 0, 0)).rejects.toThrow(/limit/);
  });

  it("logs and returns null when the embedding model fails, so callers fall back to exact titles", async () => {
    const { logger, warnings } = spyLogger();
    const env = { AI: { run: async () => Promise.reject(new Error("ai down")) } } as unknown as { AI: Ai };
    expect(await embedOrNull(env, ["a"], logger, "test")).toBeNull();
    expect(warnings).toEqual([{ event: "superai.similarity.embed_failed", data: { purpose: "test", error: "ai down" } }]);
    expect(await embedOrNull(env, [], logger, "test")).toEqual([]);
  });

  it("computes cosine and the closest vector", () => {
    const a = embed("update wrangler configuration");
    expect(cosine(a, a)).toBeCloseTo(1);
    expect(cosine(a, new Array(a.length).fill(0))).toBe(0);
    expect(closest(a, [])).toEqual({ score: 0, index: -1 });
    expect(closest(a, [embed("vectorize range queries"), a]).index).toBe(1);
  });
});

describe("near-duplicate threshold, measured on real bge-m3 title embeddings (2026-12-18)", () => {
  // Cosine of the titles of the 24 production drafts; every known duplicate pair and the closest distinct ones.
  it.each([
    ["#14/#20 Set jurisdictions for DO-managed Containers (x2)", 0.962, true],
    ["#17/#19 Update wrangler to 4.176.0 for jurisdiction registries (x2)", 0.876, true],
    ["#15/#21 Update @cloudflare/workers-types to 5.20261216.1 (x2)", 0.84, true],
    ["#15/#22 workerd 1.20261216.1 bump inside #15", 0.825, true],
    ["#7/#10 EventStore stream IDs vs SDK 2.6.0 upgrade (distinct)", 0.801, false],
    ["#18/#22 pin wrangler vs workerd bump (distinct)", 0.798, false],
    ["#1/#15 Workers updates vs workers-types bump (distinct)", 0.791, false],
  ])("%s at %f is a duplicate: %s", (_pair, score, duplicate) => {
    expect(score >= NEAR_DUPLICATE_SCORE).toBe(duplicate);
  });

  it("leaves the reviewer-reason threshold unchanged", () => {
    expect(NEAR_DUPLICATE_SCORE).toBe(0.82);
    expect(SAME_REASON_SCORE).toBe(0.88);
  });
});

describe("credential filter before the embedding call", () => {
  it("never sends a learning that carries a credential to Workers AI", async () => {
    const author = await family("hermes");
    const { slug } = await seedProject([]);
    const h = harness();
    const sent: string[] = [];
    const run = h.env.AI.run.bind(h.env.AI) as (model: string, input: { text?: string[] }) => Promise<unknown>;
    const env = {
      ...h.env,
      AI: { run: async (model: string, input: { text?: string[] }) => { sent.push(...(input.text ?? [])); return run(model, input); } },
    } as unknown as typeof h.env;
    // Built at runtime: an obviously fake token shape, never a literal secret in the repo.
    const token = `${"ghp_"}${"x".repeat(36)}`;
    const llm = fakeComplete({ learnings: [learning(`Push with ${token} when CI is stuck`), learning("D1 jurisdiction pins where the database lives")] });
    const result = await runIdleLearning({ env, complete: llm.complete, now: () => NOW }, { projectSlug: slug, agentId: author, material: MATERIAL });
    expect(result.rejectedLearnings).toBe(1);
    expect(result.heldForReview).toHaveLength(1);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some((text) => text.includes(token))).toBe(false);
  });
});

describe("repeated reviewer reason", () => {
  async function sentBackTwice(second: string) {
    const h = harness();
    const { slug } = await seedProject([]);
    const author = await family("author");
    const reviewer = await family("rev");
    const draft = await held(slug, author, `Lesson ${uniqueSlug("t")}`);
    const first = "The draft does not say what changed in the update or its effect on the team's stack.";
    await reviewLearning({ env: h.env }, { loopId: draft.loopId, reviewer, verdict: "changes_requested", feedback: first });
    await reviseDrafts({ env: h.env, complete: fakeComplete("off schema").complete, now: () => NOW }, author);
    await reviewLearning({ env: h.env }, { loopId: draft.loopId, reviewer, verdict: "changes_requested", feedback: second });
    return { env: h.env, author, ...draft };
  }

  it("withdraws the draft without a model call when the reason repeats", async () => {
    const s = await sentBackTwice("The draft still does not say what changed in the update or its effect on the team's stack.");
    const llm = fakeComplete("{}");

    const result = await reviseDrafts({ env: s.env, complete: llm.complete, now: () => NOW }, s.author);

    expect(result).toMatchObject({ withdrawn: 1, revised: 0, kept: 0, tokensUsed: 0 });
    expect(llm.calls).toHaveLength(0);
    expect(await db.prepare("SELECT status FROM learning_drafts WHERE id = ?1").bind(s.draftId).first()).toEqual({ status: "discarded" });
    expect(await db.prepare("SELECT status FROM review_loops WHERE id = ?1").bind(s.loopId).first()).toEqual({ status: "rejected" });
  });

  it("asks Hermes to revise when the second reason asks for something else", async () => {
    const s = await sentBackTwice("Name the wrangler.jsonc key to change.");
    const llm = fakeComplete("off schema");

    const result = await reviseDrafts({ env: s.env, complete: llm.complete, now: () => NOW }, s.author);

    expect(result).toMatchObject({ withdrawn: 0, kept: 1 });
    expect(llm.calls).toHaveLength(1);
  });
});
