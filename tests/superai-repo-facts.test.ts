/** Repository facts given to Hermes and argus, the foreign-version filter and the source excerpt (real D1). */
import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import rootPackage from "../package.json";
import hermesWrangler from "../cloud-agents/hermes/wrangler.jsonc?raw";
import extensionWrangler from "../extensao-mcp/wrangler.jsonc?raw";
import rootWrangler from "../wrangler.jsonc?raw";
import { parseReply, runIdleLearning, sourceExcerptFor, type ChatRequest, type Completer, type MaterialItem } from "../src/superai/hermes";
import { MAX_SOURCE_EXCERPT, holdForReview, listPendingReviews } from "../src/superai/learning-drafts";
import { TEAM_CONTEXT } from "../src/superai/quality";
import { CONFIG_FACTS, DECLARED, REPO_FACTS, foreignVersion, majorOf } from "../src/superai/repo-facts";
import { buildReviewPrompt } from "../src/superai/reviewer";
import { buildRevisionPrompt } from "../src/superai/revision";
import { harness } from "./fakes";
import { reviewNow, seedProject, uniqueSlug } from "./helpers";

const db = workerEnv.DB;
const NOW = Date.UTC(2026, 11, 18, 15);

/** wrangler.jsonc without comments, parsed. */
const jsonc = (text: string): Record<string, unknown> =>
  JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str: string | undefined) => str ?? "")) as Record<string, unknown>;

async function family(prefix: string): Promise<string> {
  const agent = uniqueSlug(prefix);
  await db.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

function fakeComplete(reply: unknown) {
  const calls: { request: ChatRequest }[] = [];
  const complete: Completer = async (_agent, request) => {
    calls.push({ request });
    return { text: typeof reply === "string" ? reply : JSON.stringify(reply), provider: "workers-ai", tokensUsed: 10 };
  };
  return { complete, calls };
}

describe("declared dependencies", () => {
  it("reads the bundled package.json files", () => {
    expect(DECLARED.get("@modelcontextprotocol/sdk")).toEqual([rootPackage.dependencies["@modelcontextprotocol/sdk"]]);
    expect(DECLARED.get("wrangler")).toContain(rootPackage.devDependencies.wrangler);
    expect(REPO_FACTS).toContain(`@modelcontextprotocol/sdk ${rootPackage.dependencies["@modelcontextprotocol/sdk"]}`);
    expect(TEAM_CONTEXT).toContain(REPO_FACTS);
  });

  it.each([
    ["^1.32.2", 1],
    ["4.171.1", 4],
    ["latest", null],
  ])("majorOf(%j) -> %j", (range, expected) => {
    expect(majorOf(range)).toBe(expected);
  });
});

describe("configuration facts match the wrangler.jsonc files", () => {
  const configs = [rootWrangler, extensionWrangler, hermesWrangler].map(jsonc);

  it("every config pins compatibility_date", () => {
    expect(CONFIG_FACTS[0]).toContain("compatibility_date");
    for (const config of configs) expect(config.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("the only Container uses the durable_object scheduling policy", () => {
    const containers = configs.flatMap((c) => (c.containers as { scheduling_policy?: string }[] | undefined) ?? []);
    expect(containers.length).toBeGreaterThan(0);
    expect(containers.every((c) => c.scheduling_policy === "durable_object")).toBe(true);
  });
});

describe("R2 in the stack", () => {
  // Without it, argus refused R2 lessons because "the team's stack does not use R2".
  it("is named in the context and matches the only R2 binding", () => {
    const buckets = [rootWrangler, extensionWrangler, hermesWrangler].map(jsonc).flatMap((c) => (c.r2_buckets as { binding: string }[] | undefined) ?? []);
    expect(buckets.map((b) => b.binding)).toEqual(["V3_ARTIFACTS"]);
    expect(CONFIG_FACTS.some((fact) => fact.includes("R2") && fact.includes("V3_ARTIFACTS"))).toBe(true);
    expect(TEAM_CONTEXT).toContain("R2, Queues");
  });
});

describe("foreignVersion", () => {
  const sdkMajor = majorOf(rootPackage.dependencies["@modelcontextprotocol/sdk"]);

  it.each([
    "Avoid using compressed request bodies in JSON routes with MCP TypeScript SDK 2.6.0",
    "Replace attach() with extensions: [skills] in MCP TypeScript SDK 2.6.0",
    "Upgrading the MCP TypeScript SDK from version 2.1.0 to 2.2.0 changes session handling",
    "Pin @modelcontextprotocol/sdk@2.0.0 before release",
    "TypeScript 5.4 narrows types in closures",
  ])("flags %j", (text) => {
    expect(foreignVersion(text)).not.toBeNull();
  });

  it.each([
    "As of wrangler 4.176.0, Containers push images to jurisdiction registries",
    "TypeScript 7.1.2 reports unused labels",
    `MCP TypeScript SDK ${sdkMajor}.40.0 adds a resource template option`,
    "Miniflare 5.20261210.1 fixes vite dev",
    "Use @cf/meta/llama-3.3-70b-instruct-fp8-fast",
  ])("accepts %j", (text) => {
    expect(foreignVersion(text)).toBeNull();
  });

  it("names the package and the declared major", () => {
    expect(foreignVersion("MCP TypeScript SDK 2.6.0")).toBe(`@modelcontextprotocol/sdk 2.x (declared ${sdkMajor}.x)`);
  });

  it("Hermes drops a lesson about another major version and counts it as rejected", () => {
    const lesson = (title: string, content: string) => ({ category: "pitfall", title, content, tags: [] });
    const parsed = parseReply(
      JSON.stringify({
        learnings: [
          lesson("Update EventStore stream IDs when upgrading", "MCP TypeScript SDK 2.6.0 changes stream ids."),
          lesson("Keep compatibility_date pinned", "Each wrangler.jsonc sets compatibility_date; keep it explicit."),
        ],
        skill: null,
      }),
    );
    expect(parsed.learnings.map((l) => l.title)).toEqual(["Keep compatibility_date pinned"]);
    expect(parsed.rejected).toBe(1);
  });
});

describe("source excerpt", () => {
  const material: MaterialItem[] = [
    { title: "D1 changelog", content: "D1 adds jurisdictions.", sourceUrl: null },
    { title: "Wrangler 4.176.0", content: "Containers with the default policy push to regional registries.", sourceUrl: null },
  ];
  const lesson = { category: "pitfall" as const, title: "t", content: "c", tags: [] };

  it("is the item the model pointed at, or every item when it did not say or said wrong", () => {
    expect(sourceExcerptFor(material, { ...lesson, source: 1 })).toBe("Wrangler 4.176.0\nContainers with the default policy push to regional registries.");
    const all = "D1 changelog\nD1 adds jurisdictions.\n---\nWrangler 4.176.0\nContainers with the default policy push to regional registries.";
    expect(sourceExcerptFor(material, lesson)).toBe(all);
    expect(sourceExcerptFor(material, { ...lesson, source: 7 })).toBe(all);
    expect(sourceExcerptFor([{ title: "big", content: "x".repeat(5_000), sourceUrl: null }], { ...lesson, source: 0 })).toHaveLength(MAX_SOURCE_EXCERPT);
  });

  it("is stored with the draft and shown to argus and to the revision", async () => {
    const h = harness();
    const { slug } = await seedProject([]);
    const agent = await family("learner");
    const llm = fakeComplete({
      learnings: [{ category: "pitfall", title: "Regional registries need the default policy", content: "Only default-policy Containers move.", tags: [], source: 1 }],
      skill: null,
    });

    const result = await runIdleLearning({ env: h.env, complete: llm.complete, now: () => NOW }, { projectSlug: slug, agentId: agent, material });

    expect(llm.calls[0]?.request.messages[1]?.content).toContain('kind="material" index="1"');
    const pending = (await listPendingReviews(db, { limit: 100 })).find((p) => p.loopId === result.heldForReview[0]);
    expect(pending?.draft.sourceExcerpt).toBe("Wrangler 4.176.0\nContainers with the default policy push to regional registries.");
    const review = buildReviewPrompt(pending!, "data-r");
    expect(review.messages[1]?.content).toContain('<data-r kind="source">\nWrangler 4.176.0');
    expect(review.messages[0]?.content).toMatch(/every fact in the draft must appear in it/);
    const revision = buildRevisionPrompt(pending!.draft, [], "data-v");
    expect(revision.messages[1]?.content).toContain('<data-v kind="source">\nWrangler 4.176.0');
    expect(revision.messages[0]?.content).toMatch(/never invent/);
  });

  it("is absent for drafts without one", async () => {
    const { slug } = await seedProject([]);
    const author = await family("author");
    const held = await holdForReview(db, { kind: "memory", projectSlug: slug, authorAgent: author, title: `L ${uniqueSlug("t")}`, payload: { category: "pitfall", content: "c", tags: [] } });
    await reviewNow({ env: harness().env }, { loopId: held.loopId, reviewer: await family("rev"), verdict: "changes_requested", feedback: "x" });
    const row = await db.prepare("SELECT source_excerpt FROM learning_drafts WHERE id = ?1").bind(held.draftId).first();
    expect(row).toEqual({ source_excerpt: null });
  });
});
