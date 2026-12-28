/** super-ai-model task 1: data models, their D1 tables and configuration. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/env";
import { ServiceError } from "../src/services/errors";
import {
  DEFAULT_DAILY_TOKEN_LIMIT,
  loadSuperAiConfig,
  requireProviderKey,
} from "../src/superai/config";
import {
  MAX_REVIEW_ROUNDS,
  agentBudgetFromRow,
  externalSourceFromRow,
  isExhausted,
  learningCycleFromRow,
  parseAgentBudget,
  parseExternalSource,
  parseLearningCycle,
  parseReviewLoop,
  remainingTokens,
  reviewLoopFromRow,
} from "../src/superai/models";
import { uniqueSlug } from "./helpers";

const NOW = Date.UTC(2026, 11, 16, 12);
const HASH = "a".repeat(64);
// Test-only placeholders, long enough to pass MIN_SECRET_LENGTH; not real credentials.
const FAKE_KEY = "test-provider-key-not-real-0123456789abcdef";

const rejects = (fn: () => unknown, message: RegExp): void => {
  expect(fn).toThrow(ServiceError);
  expect(fn).toThrow(message);
};

async function registerAgent(): Promise<string> {
  const agent = uniqueSlug("agent");
  await env.DB.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

describe("agent budgets", () => {
  it("reports remaining tokens and exhaustion", () => {
    const budget = parseAgentBudget({ agentId: "hermes", dailyTokenLimit: 1000, tokensUsedToday: 400, resetAt: NOW });
    expect(remainingTokens(budget)).toBe(600);
    expect(isExhausted(budget)).toBe(false);
    const spent = parseAgentBudget({ agentId: "hermes", dailyTokenLimit: 1000, tokensUsedToday: 1200, resetAt: NOW });
    expect(remainingTokens(spent)).toBe(0);
    expect(isExhausted(spent)).toBe(true);
    expect(isExhausted(parseAgentBudget({ agentId: "hermes", dailyTokenLimit: 0, resetAt: NOW }))).toBe(true);
  });

  it("applies defaults and freezes the result", () => {
    const budget = parseAgentBudget({ agentId: "codex:tests", dailyTokenLimit: 1, resetAt: NOW });
    expect(budget).toEqual({ agentId: "codex:tests", dailyTokenLimit: 1, tokensUsedToday: 0, resetAt: NOW, paused: false, exhaustedAt: null });
    expect(Object.isFrozen(budget)).toBe(true);
    expect(parseAgentBudget({ agentId: "hermes", dailyTokenLimit: 1, resetAt: NOW, exhaustedAt: NOW }).exhaustedAt).toBe(NOW);
  });

  it.each([
    [{ agentId: "hermes", dailyTokenLimit: 1, resetAt: NOW, exhaustedAt: -1 }, /exhaustedAt/],
    [{ agentId: "hermes", dailyTokenLimit: 1, resetAt: NOW, exhaustedAt: "x" }, /exhaustedAt/],
    [{ agentId: "", dailyTokenLimit: 1, resetAt: NOW }, /agentId/],
    [{ agentId: "a b", dailyTokenLimit: 1, resetAt: NOW }, /agentId/],
    [{ agentId: "x".repeat(101), dailyTokenLimit: 1, resetAt: NOW }, /agentId/],
    [{ agentId: "hermes", dailyTokenLimit: -1, resetAt: NOW }, /dailyTokenLimit/],
    [{ agentId: "hermes", dailyTokenLimit: 1.5, resetAt: NOW }, /dailyTokenLimit/],
    [{ agentId: "hermes", dailyTokenLimit: "10", resetAt: NOW }, /dailyTokenLimit/],
    [{ agentId: "hermes", dailyTokenLimit: 100_000_001, resetAt: NOW }, /dailyTokenLimit/],
    [{ agentId: "hermes", dailyTokenLimit: 1 }, /resetAt/],
    [{ agentId: "hermes", dailyTokenLimit: 1, resetAt: NOW, paused: 1 }, /paused/],
  ])("rejects %j", (input, message) => {
    rejects(() => parseAgentBudget(input), message);
  });

  it("rejects non-object input", () => {
    rejects(() => parseAgentBudget(null), /object/);
    rejects(() => parseAgentBudget([]), /object/);
  });
});

describe("external sources", () => {
  const base = { name: "Workers AI changelog", url: "https://developers.cloudflare.com/workers-ai/", kind: "docs" };

  it("accepts a valid source with defaults", () => {
    const source = parseExternalSource({ ...base, lastEtag: 'W/"abc"', lastHash: HASH, lastCheckedAt: NOW });
    expect(source.enabled).toBe(true);
    expect(source.id).toBeNull();
    expect(source.lastHash).toBe(HASH);
  });

  it.each([
    "http://example.com/feed",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://",
    "https://user:pass@example.com/",
    "https://example.com/a b",
    "https://example.com/\n",
    `https://example.com/${"a".repeat(2048)}`,
    "",
  ])("rejects unsafe url %j", (url) => {
    rejects(() => parseExternalSource({ ...base, url }), /url/);
  });

  it.each(["A".repeat(64), "a".repeat(63), "g".repeat(64), "a".repeat(65)])("rejects hash %j", (lastHash) => {
    rejects(() => parseExternalSource({ ...base, lastHash }), /lastHash/);
  });

  it("enforces name length and kind", () => {
    expect(parseExternalSource({ ...base, name: "n".repeat(200) }).name).toHaveLength(200);
    rejects(() => parseExternalSource({ ...base, name: "n".repeat(201) }), /name/);
    rejects(() => parseExternalSource({ ...base, name: "   " }), /name/);
    rejects(() => parseExternalSource({ ...base, kind: "ftp" }), /kind/);
    rejects(() => parseExternalSource({ ...base, lastEtag: " " }), /lastEtag/);
    rejects(() => parseExternalSource({ ...base, id: 0 }), /id/);
  });
});

describe("learning cycles", () => {
  const base = { startedAt: NOW, mode: "idle_learning", agentId: "hermes" };

  it("accepts a finished cycle", () => {
    const cycle = parseLearningCycle({ ...base, finishedAt: NOW + 1000, provider: "workers-ai", tokensUsed: 1500 });
    expect(cycle.tokensUsed).toBe(1500);
    expect(cycle.resultSummary).toBeNull();
  });

  it("rejects a finish before the start", () => {
    rejects(() => parseLearningCycle({ ...base, finishedAt: NOW - 1 }), /finishedAt/);
  });

  it("forbids tokens in a noop cycle", () => {
    expect(parseLearningCycle({ ...base, mode: "noop" }).tokensUsed).toBe(0);
    rejects(() => parseLearningCycle({ ...base, mode: "noop", tokensUsed: 1 }), /noop/);
  });

  it("limits the summary", () => {
    expect(parseLearningCycle({ ...base, resultSummary: "s".repeat(4000) }).resultSummary).toHaveLength(4000);
    rejects(() => parseLearningCycle({ ...base, resultSummary: "s".repeat(4001) }), /resultSummary/);
  });
});

describe("review loops", () => {
  const base = { targetType: "skill", targetId: "secure-ai-code" };

  it("defaults to three pending rounds", () => {
    expect(parseReviewLoop(base)).toEqual({
      id: null,
      targetType: "skill",
      targetId: "secure-ai-code",
      round: 0,
      maxRounds: MAX_REVIEW_ROUNDS,
      status: "pending",
      reviewers: [],
      authorAgent: null,
    });
    expect(MAX_REVIEW_ROUNDS).toBe(3);
  });

  it.each([0, 4, 100])("rejects maxRounds %i (hard limit 3)", (maxRounds) => {
    rejects(() => parseReviewLoop({ ...base, maxRounds }), /maxRounds/);
  });

  it("keeps round within maxRounds", () => {
    expect(parseReviewLoop({ ...base, round: 3 }).round).toBe(3);
    rejects(() => parseReviewLoop({ ...base, round: 4 }), /round/);
    rejects(() => parseReviewLoop({ ...base, maxRounds: 2, round: 3 }), /round/);
  });

  it("validates reviewers", () => {
    expect(parseReviewLoop({ ...base, reviewers: ["claude", "codex"] }).reviewers).toEqual(["claude", "codex"]);
    rejects(() => parseReviewLoop({ ...base, reviewers: ["claude", "claude"] }), /repeat/);
    rejects(() => parseReviewLoop({ ...base, reviewers: "claude" }), /reviewers/);
    rejects(() => parseReviewLoop({ ...base, reviewers: ["bad agent"] }), /reviewers\[0\]/);
    rejects(() => parseReviewLoop({ ...base, reviewers: Array.from({ length: 11 }, (_, i) => `a${i}`) }), /reviewers/);
    rejects(() => parseReviewLoop({ ...base, status: "merged" }), /status/);
  });
});

describe("D1 tables (migration 0014)", () => {
  it("round-trips every model through its table", async () => {
    const agent = await registerAgent();
    const url = `https://${uniqueSlug("src")}.example.com/feed`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO agent_budgets (agent_id, daily_token_limit, reset_at, paused) VALUES (?1, 500, ?2, 1)").bind(agent, NOW),
      env.DB.prepare("INSERT INTO external_sources (name, url, kind, last_hash) VALUES ('feed', ?1, 'rss', ?2)").bind(url, HASH),
      env.DB.prepare("INSERT INTO learning_cycles (started_at, mode, agent_id) VALUES (?1, 'noop', ?2)").bind(NOW, agent),
      env.DB.prepare("INSERT INTO review_loops (target_type, target_id, reviewers_json) VALUES ('memory', ?1, '[\"claude\"]')").bind(agent),
    ]);

    const budget = await env.DB.prepare("SELECT * FROM agent_budgets WHERE agent_id = ?1").bind(agent).first();
    expect(agentBudgetFromRow(budget!)).toMatchObject({ agentId: agent, dailyTokenLimit: 500, paused: true });

    const source = await env.DB.prepare("SELECT * FROM external_sources WHERE url = ?1").bind(url).first();
    expect(externalSourceFromRow(source!)).toMatchObject({ url, kind: "rss", enabled: true, lastHash: HASH });

    const cycle = await env.DB.prepare("SELECT * FROM learning_cycles WHERE agent_id = ?1").bind(agent).first();
    expect(learningCycleFromRow(cycle!)).toMatchObject({ agentId: agent, mode: "noop", tokensUsed: 0 });

    const loop = await env.DB.prepare("SELECT * FROM review_loops WHERE target_id = ?1").bind(agent).first();
    expect(reviewLoopFromRow(loop!)).toMatchObject({ round: 0, maxRounds: 3, status: "pending", reviewers: ["claude"] });
  });

  it("refuses budgets and cycles for unregistered agents", async () => {
    const ghost = uniqueSlug("ghost");
    await expect(
      env.DB.prepare("INSERT INTO agent_budgets (agent_id, daily_token_limit, reset_at) VALUES (?1, 1, ?2)").bind(ghost, NOW).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      env.DB.prepare("INSERT INTO learning_cycles (started_at, mode, agent_id) VALUES (?1, 'task', ?2)").bind(NOW, ghost).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it.each([
    ["review max_rounds above 3", "INSERT INTO review_loops (target_type, target_id, max_rounds) VALUES ('skill', 's', 4)"],
    ["review round above max", "INSERT INTO review_loops (target_type, target_id, round) VALUES ('skill', 's', 4)"],
    ["review status", "INSERT INTO review_loops (target_type, target_id, status) VALUES ('skill', 's', 'merged')"],
    ["reviewers not an array", "INSERT INTO review_loops (target_type, target_id, reviewers_json) VALUES ('skill', 's', '{}')"],
    ["http source", "INSERT INTO external_sources (name, url, kind) VALUES ('x', 'http://example.com', 'rss')"],
    ["source kind", "INSERT INTO external_sources (name, url, kind) VALUES ('x', 'https://kind.example.com', 'ftp')"],
  ])("rejects %s", async (_label, statement) => {
    await expect(env.DB.prepare(statement).run()).rejects.toThrow(/CHECK/);
  });

  it("rejects tokens in a noop cycle and a negative budget", async () => {
    const agent = await registerAgent();
    await expect(
      env.DB.prepare("INSERT INTO learning_cycles (started_at, mode, agent_id, tokens_used) VALUES (?1, 'noop', ?2, 5)").bind(NOW, agent).run(),
    ).rejects.toThrow(/CHECK/);
    await expect(
      env.DB.prepare("INSERT INTO agent_budgets (agent_id, daily_token_limit, reset_at) VALUES (?1, -1, ?2)").bind(agent, NOW).run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("refuses a corrupt boolean read back from a row", () => {
    expect(() => agentBudgetFromRow({ agent_id: "hermes", daily_token_limit: 1, tokens_used_today: 0, reset_at: NOW, paused: 2 })).toThrow(/paused/);
  });
});

describe("daily token limit (migration 0033)", () => {
  it("lowers only the super-ai agents still on the old default", async () => {
    const migration = env.TEST_MIGRATIONS?.find((candidate) => candidate.name.startsWith("0033_"));
    if (migration === undefined) throw new Error("migration 0033 missing");
    const migrate = () => env.DB.batch(migration.queries.map((query) => env.DB.prepare(query.replaceAll("agent_budgets", "budgets_copy"))));
    const limits = async () =>
      (await env.DB.prepare("SELECT agent_id, daily_token_limit AS n, tokens_used_today AS used FROM budgets_copy ORDER BY agent_id").all()).results;
    await env.DB.prepare("CREATE TABLE budgets_copy (agent_id TEXT PRIMARY KEY, daily_token_limit INTEGER, tokens_used_today INTEGER)").run();
    await env.DB.prepare("INSERT INTO budgets_copy VALUES ('hermes', 200000, 10102), ('argus', 200000, 0), ('codex', 200000, 7)").run();

    await migrate();
    expect(await limits()).toEqual([
      { agent_id: "argus", n: DEFAULT_DAILY_TOKEN_LIMIT, used: 0 },
      { agent_id: "codex", n: 200_000, used: 7 },
      { agent_id: "hermes", n: DEFAULT_DAILY_TOKEN_LIMIT, used: 10_102 },
    ]);

    await env.DB.prepare("UPDATE budgets_copy SET daily_token_limit = 90000 WHERE agent_id = 'hermes'").run();
    await migrate();
    expect(await limits()).toContainEqual({ agent_id: "hermes", n: 90_000, used: 10_102 });
  });
});

describe("super-ai config", () => {
  it("uses defaults with an empty environment", () => {
    expect(DEFAULT_DAILY_TOKEN_LIMIT).toBe(60_000);
    expect(loadSuperAiConfig({})).toEqual({
      dailyTokenLimit: DEFAULT_DAILY_TOKEN_LIMIT,
      reviewMaxRounds: 3,
      fallbackProviders: [],
    });
  });

  it("reads vars and lists configured providers in fallback order", () => {
    const config = loadSuperAiConfig({
      SUPER_AI_DAILY_TOKEN_LIMIT: "5000",
      SUPER_AI_REVIEW_MAX_ROUNDS: "2",
      OPENROUTER_API_KEY: FAKE_KEY,
      GROQ_API_KEY: FAKE_KEY,
    });
    expect(config).toEqual({ dailyTokenLimit: 5000, reviewMaxRounds: 2, fallbackProviders: ["groq", "openrouter"] });
    expect(JSON.stringify(config)).not.toContain(FAKE_KEY);
  });

  it("accepts boundaries and treats blank as unset", () => {
    expect(loadSuperAiConfig({ SUPER_AI_DAILY_TOKEN_LIMIT: "0" }).dailyTokenLimit).toBe(0);
    expect(loadSuperAiConfig({ SUPER_AI_DAILY_TOKEN_LIMIT: "100000000" }).dailyTokenLimit).toBe(100_000_000);
    expect(loadSuperAiConfig({ SUPER_AI_REVIEW_MAX_ROUNDS: "1" }).reviewMaxRounds).toBe(1);
    expect(loadSuperAiConfig({ GROQ_API_KEY: "   " }).fallbackProviders).toEqual([]);
  });

  it.each([
    ["SUPER_AI_DAILY_TOKEN_LIMIT", "-1"],
    ["SUPER_AI_DAILY_TOKEN_LIMIT", "abc"],
    ["SUPER_AI_DAILY_TOKEN_LIMIT", "1e9"],
    ["SUPER_AI_DAILY_TOKEN_LIMIT", "100000001"],
    ["SUPER_AI_REVIEW_MAX_ROUNDS", "0"],
    ["SUPER_AI_REVIEW_MAX_ROUNDS", "4"],
    ["GROQ_API_KEY", "short"],
    ["GROQ_API_KEY", `${FAKE_KEY} with spaces`],
    ["OPENROUTER_API_KEY", "x".repeat(4097)],
  ])("rejects %s=%j without echoing the value", (name, value) => {
    let error: unknown;
    try {
      loadSuperAiConfig({ [name]: value });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).not.toContain(value);
  });

  it("requires a provider key only when that provider is used", () => {
    expect(requireProviderKey({ GROQ_API_KEY: FAKE_KEY }, "groq")).toBe(FAKE_KEY);
    expect(() => requireProviderKey({ GROQ_API_KEY: FAKE_KEY }, "openrouter")).toThrow(/OPENROUTER_API_KEY is not set/);
  });
});

describe("https URLs the database also accepts", () => {
  it.each(["https:example.com", "https:/example.com/feed"])("refuses %s, which the CHECK constraint rejects", (url) => {
    expect(() => parseExternalSource({ name: "Feed", url, kind: "rss" })).toThrow(/https/);
  });
});
