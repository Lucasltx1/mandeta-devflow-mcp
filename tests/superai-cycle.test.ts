/** super-ai-model task 6: the 24/7 cycle behind the Cron Trigger, with fake AI/Vectorize/web. */
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { DEFAULT_LEARNER } from "../src/superai/hermes";
import { ProviderError, REVIEWER_MODEL, WORKERS_AI_MODEL, type LlmProvider } from "../src/superai/llm-gateway";
import { SUPER_AI_CRON, handleScheduled, runSuperAiCycle, type CycleEnv } from "../src/superai/cycle";
import type { Fetcher } from "../src/superai/precheck";
import { addExternalSource } from "../src/superai/scout";
import { holdForReview } from "../src/superai/learning-drafts";
import { harness } from "./fakes";
import { seedProject, uniqueSlug } from "./helpers";

const db = workerEnv.DB;
const NOW = Date.UTC(2026, 11, 16, 12);

const SCOUT_REPLY = JSON.stringify({ title: "Workers AI release", summary: "Chat models now report usage.total_tokens.", relevant: true });
const HERMES_REPLY = JSON.stringify({
  learnings: [{ category: "pitfall", title: "Read usage tokens", content: "Workers AI chat replies carry usage.total_tokens; use it to settle budgets.", tags: ["workers-ai"] }],
  skill: null,
});

/** Fake provider: answers as Scout, Argus or Hermes depending on the system prompt; counts calls. */
function fakeProvider(options: { fail?: boolean; verdict?: string } = {}) {
  const calls: string[] = [];
  const provider: LlmProvider = {
    name: "workers-ai",
    model: "fake",
    complete: async (request) => {
      const system = request.messages[0]?.content ?? "";
      const who = system.startsWith("You are Scout") ? "scout" : system.startsWith("You are Argus") ? "argus" : "hermes";
      calls.push(who);
      if (options.fail === true) throw new ProviderError("workers-ai", false, 400, "bad request");
      const verdict = JSON.stringify({ verdict: options.verdict ?? "approved", reason: "ok" });
      return { text: who === "scout" ? SCOUT_REPLY : who === "argus" ? verdict : HERMES_REPLY, totalTokens: 100 };
    },
  };
  return { provider, calls };
}

function fakeWeb(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    calls.push(url);
    return routes[url]?.() ?? new Response("missing", { status: 404 });
  };
  return { fetcher, calls };
}

async function registerAgent(agent = uniqueSlug("hermes")): Promise<string> {
  await db.prepare("INSERT OR IGNORE INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

async function setup(extra: Partial<Record<string, string>> = {}) {
  const h = harness();
  const { slug } = await seedProject([]);
  const agent = await registerAgent();
  const env = { ...h.env, SUPER_AI_PROJECT_SLUG: slug, ...extra } as unknown as CycleEnv;
  return { env, agent, slug, h };
}

const cycles = (agent: string) =>
  db.prepare("SELECT * FROM learning_cycles WHERE agent_id = ?1 ORDER BY id").bind(agent).all<Record<string, unknown>>();

beforeEach(async () => {
  await db.prepare("UPDATE external_sources SET enabled = 0").run();
  // Drafts are global: one left pending by an earlier test would be reviewed by argus here.
  await db.prepare("UPDATE learning_drafts SET status = 'discarded' WHERE status IN ('pending', 'promoting')").run();
});

describe("material that does not fit one Hermes prompt", () => {
  it("passes Hermes only what fits the gateway limit and leaves the rest for the next cycle", async () => {
    const { env, agent } = await setup();
    const sources = [];
    for (let i = 0; i < 18; i += 1) {
      sources.push(await addExternalSource(db, { name: `Feed ${i}`, url: `https://${uniqueSlug("big")}.example.com/f`, kind: "rss" }));
    }
    const web = fakeWeb(Object.fromEntries(sources.map((s) => [s.url, () => new Response(`changed ${s.url}`)])));
    let scoutCalls = 0;
    const hermesMessages: number[] = [];
    const provider: LlmProvider = {
      name: "workers-ai",
      model: "fake",
      complete: async (request) => {
        const system = request.messages[0]?.content ?? "";
        if (system.startsWith("You are Scout")) {
          scoutCalls += 1;
          const summary = JSON.stringify({ title: `Release ${scoutCalls} ${"t".repeat(180)}`, summary: "s".repeat(1500), relevant: true });
          return { text: summary, totalTokens: 100 };
        }
        if (system.startsWith("You are Argus")) return { text: JSON.stringify({ verdict: "approved", reason: "ok" }), totalTokens: 100 };
        hermesMessages.push(request.messages[1]?.content.length ?? 0);
        return { text: HERMES_REPLY, totalTokens: 100 };
      },
    };

    // 18 maximal summaries (~1.8k chars each) would exceed the 32k-character message limit.
    const result = await runSuperAiCycle({ env, providers: [provider], fetcher: web.fetcher, now: () => NOW }, agent);

    expect(result).toMatchObject({ action: "learn", learning: { mode: "idle_learning" } });
    expect(hermesMessages).toHaveLength(1);
    expect(hermesMessages[0]).toBeLessThanOrEqual(32_000);
    const marked = await db
      .prepare(`SELECT count(*) AS n FROM external_sources WHERE id IN (${sources.map((s) => s.id).join(",")}) AND last_hash IS NOT NULL`)
      .first<{ n: number }>();
    expect(marked?.n).toBe(3);

    // The others wait their turn, and every one is consumed.
    for (const [index, expected] of [6, 9, 12, 15, 18].entries()) {
      const next = await runSuperAiCycle({ env, providers: [provider], fetcher: web.fetcher, now: () => NOW + (index + 1) * 31 * 60_000 }, agent);
      expect(next.action).toBe("learn");
      const after = await db
        .prepare(`SELECT count(*) AS n FROM external_sources WHERE id IN (${sources.map((s) => s.id).join(",")}) AND last_hash IS NOT NULL`)
        .first<{ n: number }>();
      expect(after?.n).toBe(expected);
    }
    expect(scoutCalls).toBe(18);
  });
});

describe("many sources changed at once", () => {
  const DAY = 86_400_000;

  /** Counts the calls to D1; a batch is one call. */
  function countCalls(real: D1Database, onCall: () => void): D1Database {
    const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
      const proxy = new Proxy(statement, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (typeof value !== "function") return value;
          if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args));
          return (...args: unknown[]) => {
            onCall();
            return Reflect.apply(value, target, args) as unknown;
          };
        },
      });
      originals.set(proxy, statement);
      return proxy;
    };
    return {
      prepare: (sql: string) => wrap(real.prepare(sql)),
      batch: (statements: D1PreparedStatement[]) => {
        onCall();
        return real.batch(statements.map((statement) => originals.get(statement) ?? statement));
      },
    } as unknown as D1Database;
  }

  /** Sources with a full-size body, a Scout that costs what production showed, and a clock that moves on every read. */
  async function manySources(count: number, scoutReply: (user: string) => string) {
    const { env, agent } = await setup();
    const sources: Awaited<ReturnType<typeof addExternalSource>>[] = [];
    for (let i = 0; i < count; i += 1) {
      sources.push(await addExternalSource(db, { name: `Feed ${i}.`, url: `https://${uniqueSlug("many")}.example.com/f`, kind: "rss" }));
    }
    const web = fakeWeb(Object.fromEntries(sources.map((s) => [s.url, () => new Response(`${s.url} ${"word ".repeat(3_000)}`)])));
    const provider: LlmProvider = {
      name: "workers-ai",
      model: "fake",
      complete: async (request) => {
        if (!(request.messages[0]?.content ?? "").startsWith("You are Scout")) return { text: '{"learnings":[],"skill":null}', totalTokens: 3_000 };
        return { text: scoutReply(request.messages[1]?.content ?? ""), totalTokens: 4_500 };
      },
    };
    let tick = 0;
    let d1Calls = 0;
    const cycle = (at: number) => runSuperAiCycle({ env: { ...env, DB: countCalls(env.DB, () => (d1Calls += 1)) }, providers: [provider], fetcher: web.fetcher, now: () => at + (tick += 1) }, agent);
    const seen = async () =>
      (await db.prepare(`SELECT id FROM external_sources WHERE last_hash IS NOT NULL AND id IN (${sources.map((s) => s.id).join(",")}) ORDER BY id`).all<{ id: number }>())
        .results.map((row) => row.id);
    return { cycle, seen, d1Calls: () => d1Calls, ids: sources.map((s) => Number(s.id)) };
  }

  const relevant = JSON.stringify({ title: "A change", summary: "s ".repeat(700), relevant: true });

  it("reads them all within the default daily budget instead of stopping before learning every day", async () => {
    const { cycle, seen, ids, d1Calls } = await manySources(15, () => relevant);
    expect(await cycle(NOW)).toMatchObject({ action: "learn", learning: { mode: "idle_learning" } });
    expect(await seen()).toHaveLength(3);
    // Workers Free allows 50 D1 queries per invocation.
    expect(d1Calls()).toBeGreaterThan(15);
    expect(d1Calls()).toBeLessThanOrEqual(50);

    // The budget may end a day early, but the next day goes on from there.
    for (let day = 0; day < 3; day += 1) {
      for (let slot = 1; slot <= 3; slot += 1) await cycle(NOW + day * DAY + slot * 31 * 60_000).catch(() => undefined);
    }
    expect(await seen()).toEqual(ids);
  });

  it("does not let sources with unusable summaries hold back the ones waiting", async () => {
    const { cycle, seen, ids } = await manySources(6, (user) => (/Feed [0-2]\./.test(user) ? "not json" : relevant));
    await cycle(NOW);
    expect(await seen()).toEqual([]);
    await cycle(NOW + 31 * 60_000);
    expect(await seen()).toEqual(ids.slice(3));
  });

  it("says in the noop summary how many changes are waiting", async () => {
    const { cycle } = await manySources(7, () => JSON.stringify({ title: "Ad", summary: "Marketing.", relevant: false }));
    const result = await cycle(NOW);
    const row = await db.prepare("SELECT result_summary FROM learning_cycles WHERE id = ?1").bind((result as { learning: { cycleId: number } }).learning.cycleId).first();
    expect(row?.result_summary).toBe("noop: scout found no relevant change (changed 7, irrelevant 3, failed 0, scout tokens 13500, waiting 4)");
  });
});

describe("a source whose summary is never usable", () => {
  const HOUR = 3_600_000;
  const SLOT = 30 * 60_000;

  /** One source and a Scout whose reply each test sets; `run` makes the cycle of a half-hour slot and says whether the Scout was called. */
  async function oneSource(limit?: string) {
    const { env, agent } = await setup(limit === undefined ? {} : { SUPER_AI_DAILY_TOKEN_LIMIT: limit });
    const source = await addExternalSource(db, { name: "Feed", url: `https://${uniqueSlug("invalid")}.example.com/f`, kind: "rss" });
    const state = { reply: "not json", body: "release 1", fail: false, scoutCalls: 0 };
    const web = fakeWeb({ [source.url]: () => new Response(state.body) });
    const provider: LlmProvider = {
      name: "workers-ai",
      model: "fake",
      complete: async (request) => {
        const system = request.messages[0]?.content ?? "";
        if (system.startsWith("You are Argus")) return { text: JSON.stringify({ verdict: "approved", reason: "ok" }), totalTokens: 1 };
        if (!system.startsWith("You are Scout")) return { text: '{"learnings":[],"skill":null}', totalTokens: 1 };
        state.scoutCalls += 1;
        if (state.fail) throw new ProviderError("workers-ai", false, 400, "bad request");
        return { text: state.reply, totalTokens: 4_500 };
      },
    };
    const run = async (at: number): Promise<boolean> => {
      const before = state.scoutCalls;
      await runSuperAiCycle({ env, providers: [provider], fetcher: web.fetcher, now: () => at }, agent);
      return state.scoutCalls > before;
    };
    const row = () =>
      db.prepare("SELECT last_hash, summary_failures, summary_retry_at FROM external_sources WHERE id = ?1").bind(source.id).first<{ last_hash: string | null; summary_failures: number; summary_retry_at: number | null }>();
    return { state, run, row, web };
  }

  it("is tried again after 1, 2, 4, 8 and 16 hours, then once a day", async () => {
    const { run, web, state } = await oneSource();
    const triedAt: number[] = [];
    for (let slot = 0; slot <= 2 * 80; slot += 1) if (await run(NOW + slot * SLOT)) triedAt.push((slot * SLOT) / HOUR);
    expect(triedAt).toEqual([0, 1, 3, 7, 15, 31, 55, 79]);
    // It is not even fetched while it waits.
    expect(web.calls).toHaveLength(state.scoutCalls);
  });

  it("keeps the change until a summary is usable, then forgets the failures", async () => {
    const { state, run, row } = await oneSource();
    await run(NOW);
    await run(NOW + HOUR);
    expect(await row()).toEqual({ last_hash: null, summary_failures: 2, summary_retry_at: NOW + 3 * HOUR });

    state.reply = SCOUT_REPLY;
    expect(await run(NOW + 3 * HOUR)).toBe(true);
    expect(await row()).toEqual({ last_hash: expect.stringMatching(/^[0-9a-f]{64}$/), summary_failures: 0, summary_retry_at: null });

    // A later change is read in the very next cycle.
    state.body = "release 2";
    expect(await run(NOW + 3 * HOUR + SLOT)).toBe(true);
  });

  it("waits even if its content changes, since a page that changes on every request would never wait", async () => {
    const { state, run } = await oneSource();
    await run(NOW);
    state.body = "release 2";
    expect(await run(NOW + SLOT)).toBe(false);
    expect(await run(NOW + HOUR)).toBe(true);
  });

  it("does not count a failed call or an exhausted budget against the source", async () => {
    const down = await oneSource();
    down.state.fail = true;
    await down.run(NOW);
    expect(await down.row()).toMatchObject({ summary_failures: 0, summary_retry_at: null });
    expect(await down.run(NOW + SLOT)).toBe(true);

    await db.prepare("UPDATE external_sources SET enabled = 0").run();
    const broke = await oneSource("0");
    await broke.run(NOW);
    expect(await broke.row()).toMatchObject({ summary_failures: 0, summary_retry_at: null });
  });
});

describe("runSuperAiCycle", () => {
  it("promotes drafts whose review loop was approved before running the precheck", async () => {
    const { env, agent, slug, h } = await setup();
    const title = `Approved lesson ${uniqueSlug("t")}`;
    const held = await holdForReview(db, {
      kind: "memory",
      projectSlug: slug,
      authorAgent: agent,
      title,
      payload: { category: "convention", content: "Settle approved drafts on every cycle.", tags: ["idle-learning"] },
    });
    // An operator decision recorded while promotion could not run.
    await db.prepare("UPDATE review_loops SET status = 'approved', round = 1 WHERE id = ?1").bind(held.loopId).run();
    const llm = fakeProvider();

    const result = await runSuperAiCycle({ env, providers: [llm.provider], now: () => NOW }, agent);

    expect(result.action).toBe("noop");
    expect(llm.calls).toHaveLength(0);
    const memory = await db.prepare("SELECT id FROM memories WHERE title = ?1").bind(title).first<{ id: number }>();
    expect(memory).not.toBeNull();
    expect(h.vectors.has(`m:${memory?.id}`)).toBe(true);
    expect(await db.prepare("SELECT status FROM learning_drafts WHERE id = ?1").bind(held.draftId).first()).toEqual({ status: "promoted" });
  });

  it("records a noop cycle with zero LLM calls when there is no task and no change", async () => {
    const { env, agent } = await setup();
    const llm = fakeProvider();
    const result = await runSuperAiCycle({ env, providers: [llm.provider], now: () => NOW }, agent);
    expect(result).toMatchObject({ action: "noop", scout: null, learning: { mode: "noop", tokensUsed: 0 } });
    expect(llm.calls).toHaveLength(0);
    expect((await cycles(agent)).results).toMatchObject([{ mode: "noop", tokens_used: 0, finished_at: NOW, result_summary: "noop: no new material" }]);
  });

  it("records what the Scout spent when every changed source was irrelevant", async () => {
    const { env, agent } = await setup();
    const source = await addExternalSource(db, { name: "Feed", url: `https://${uniqueSlug("irr")}.example.com/f`, kind: "rss" });
    const web = fakeWeb({ [source.url]: () => new Response("marketing post") });
    const calls: string[] = [];
    const provider: LlmProvider = {
      name: "workers-ai",
      model: "fake",
      complete: async (request) => {
        calls.push(request.messages[0]?.content.startsWith("You are Scout") === true ? "scout" : "other");
        return { text: JSON.stringify({ title: "Launch week", summary: "Marketing only.", relevant: false }), totalTokens: 140 };
      },
    };

    const result = await runSuperAiCycle({ env, providers: [provider], fetcher: web.fetcher, now: () => NOW }, agent);

    expect(result).toMatchObject({ action: "learn", learning: { mode: "noop", tokensUsed: 0 }, scout: { irrelevant: 1, tokensUsed: 140 } });
    expect(calls).toEqual(["scout"]);
    // tokens_used stays 0 (a noop cycle never calls Hermes' model); the Scout's spend is in the summary.
    expect((await cycles(agent)).results).toMatchObject([
      { mode: "noop", tokens_used: 0, result_summary: "noop: scout found no relevant change (changed 1, irrelevant 1, failed 0, scout tokens 140)" },
    ]);
  });

  it("records a task cycle and leaves ready tasks to the executors without calling the LLM", async () => {
    const { env, agent } = await setup();
    await seedProject([{ assignee: agent }]);
    const llm = fakeProvider();
    const result = await runSuperAiCycle({ env, providers: [llm.provider], now: () => NOW }, agent);
    expect(result).toEqual({ action: "task", cycleId: expect.any(Number), readyTasks: 1, review: expect.objectContaining({ reviewed: 0, tokensUsed: 0 }) });
    expect(llm.calls).toHaveLength(0);
    expect((await cycles(agent)).results).toMatchObject([{ mode: "task", tokens_used: 0 }]);
  });

  it("runs a full learning cycle: changed source -> Scout -> Hermes -> memory and budget", async () => {
    const { env, agent, h } = await setup();
    const source = await addExternalSource(db, { name: "Changelog", url: `https://${uniqueSlug("cl")}.example.com/feed`, kind: "rss" });
    const web = fakeWeb({ [source.url]: () => new Response("<rss>usage tokens</rss>", { headers: { etag: '"v1"' } }) });
    const llm = fakeProvider();

    const result = await runSuperAiCycle({ env, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW }, agent);

    expect(result).toMatchObject({ action: "learn", scout: { summarized: 1 }, learning: { mode: "idle_learning" } });
    expect(llm.calls).toEqual(["scout", "hermes"]);
    if (result.action !== "learn") throw new Error("unreachable");
    // FR 6: the learning waits for cross-review; nothing reaches memories or Vectorize yet.
    expect(result.learning.heldForReview).toHaveLength(1);
    const memories = await db.prepare("SELECT count(*) AS n FROM memories WHERE author_agent = ?1").bind(agent).first<{ n: number }>();
    expect(memories?.n).toBe(0);
    expect([...h.vectors.keys()].some((id) => id.startsWith("m:"))).toBe(false);
    const seen = await db.prepare("SELECT last_etag, last_hash FROM external_sources WHERE id = ?1").bind(source.id).first();
    expect(seen).toMatchObject({ last_etag: '"v1"', last_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const budget = await db.prepare("SELECT tokens_used_today FROM agent_budgets WHERE agent_id = ?1").bind(agent).first<{ tokens_used_today: number }>();
    expect(budget?.tokens_used_today).toBe(200);

    // Next run, same content: no Scout or Hermes call; argus reviews the held draft and its
    // approval promotes it to a memory (D1 + Vectorize).
    const again = await runSuperAiCycle({ env, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW + 1 }, agent);
    expect(again).toMatchObject({ action: "noop", review: { reviewed: 1, approved: 1, promoted: 1 } });
    expect(llm.calls).toEqual(["scout", "hermes", "argus"]);
    const promoted = await db.prepare("SELECT id FROM memories WHERE author_agent = ?1").bind(agent).first<{ id: number }>();
    expect(h.vectors.has(`m:${promoted?.id}`)).toBe(true);
    const argusBudget = await db.prepare("SELECT tokens_used_today FROM agent_budgets WHERE agent_id = 'argus'").first<{ tokens_used_today: number }>();
    expect(argusBudget?.tokens_used_today).toBeGreaterThanOrEqual(100);
  });

  it.each([
    ["reviews with its own model", false, [REVIEWER_MODEL]],
    ["falls back to Hermes' model when its own fails", true, [REVIEWER_MODEL, WORKERS_AI_MODEL]],
  ])("argus %s", async (_name, ownModelFails, expectedModels) => {
    const { env, agent, slug } = await setup();
    await holdForReview(db, {
      kind: "memory",
      projectSlug: slug,
      authorAgent: agent,
      title: `Lesson ${uniqueSlug("t")}`,
      payload: { category: "pitfall", content: "Bound every retry.", tags: ["idle-learning"] },
    });
    const chatModels: string[] = [];
    const embeddings = env.AI as unknown as { run(model: string, input: unknown): Promise<unknown> };
    const AI = {
      run: async (model: string, input: Record<string, unknown>) => {
        if (!("messages" in input)) return embeddings.run(model, input);
        chatModels.push(model);
        if (ownModelFails && model === REVIEWER_MODEL) throw new Error("3040: Capacity temporarily exceeded");
        return { response: JSON.stringify({ verdict: "approved", reason: "ok" }), usage: { total_tokens: 10 } };
      },
    } as unknown as Ai;

    const result = await runSuperAiCycle({ env: { ...env, AI }, now: () => NOW }, agent);

    expect(result).toMatchObject({ action: "noop", review: { reviewed: 1, approved: 1, promoted: 1 } });
    expect(chatModels).toEqual(expectedModels);
  });

  it("the reviewer requesting changes keeps the draft unpromoted for the next round", async () => {
    const { env, agent, slug } = await setup();
    const held = await holdForReview(db, {
      kind: "memory",
      projectSlug: slug,
      authorAgent: agent,
      title: `Doubtful lesson ${uniqueSlug("t")}`,
      payload: { category: "pitfall", content: "Always retry forever.", tags: ["idle-learning"] },
    });
    const llm = fakeProvider({ verdict: "changes_requested" });
    const result = await runSuperAiCycle({ env, providers: [llm.provider], now: () => NOW }, agent);
    expect(result).toMatchObject({ action: "noop", review: { reviewed: 1, changesRequested: 1, promoted: 0 } });
    expect(await db.prepare("SELECT round, status, reviewers_json FROM review_loops WHERE id = ?1").bind(held.loopId).first()).toEqual({
      round: 1,
      status: "pending",
      reviewers_json: '["argus"]',
    });
    expect(await db.prepare("SELECT status FROM learning_drafts WHERE id = ?1").bind(held.draftId).first()).toEqual({ status: "pending" });
  });

  it("a reviewer failure does not stop Hermes' part of the cycle", async () => {
    const { env, agent, slug } = await setup();
    await holdForReview(db, {
      kind: "memory",
      projectSlug: slug,
      authorAgent: agent,
      title: `Lesson ${uniqueSlug("t")}`,
      payload: { category: "pitfall", content: "c", tags: [] },
    });
    const llm = fakeProvider({ fail: true });
    const result = await runSuperAiCycle({ env, providers: [llm.provider], now: () => NOW }, agent);
    expect(result).toMatchObject({ action: "noop", review: { reviewed: 0, stopped: "no_provider" }, learning: { mode: "noop" } });
  });

  it("stops at an exhausted budget: no provider call, source kept for the next cycle", async () => {
    const { env, agent } = await setup({ SUPER_AI_DAILY_TOKEN_LIMIT: "0" });
    const source = await addExternalSource(db, { name: "Docs", url: `https://${uniqueSlug("docs")}.example.com/d`, kind: "docs" });
    const web = fakeWeb({ [source.url]: () => new Response("new docs") });
    const llm = fakeProvider();
    const result = await runSuperAiCycle({ env, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW }, agent);
    expect(result).toMatchObject({ action: "learn", scout: { failed: [{ sourceId: source.id, reason: "BudgetExceededError" }] } });
    expect(llm.calls).toHaveLength(0);
    expect((await db.prepare("SELECT last_hash FROM external_sources WHERE id = ?1").bind(source.id).first())?.last_hash).toBeNull();

    // FR 4: the agent is now paused until 00:00 UTC; the next cycles fetch nothing.
    const paused = await runSuperAiCycle({ env, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW + 31 * 60_000 }, agent);
    expect(paused).toMatchObject({ action: "paused", reason: "exhausted" });
    expect(web.calls).toHaveLength(1);
    expect(llm.calls).toHaveLength(0);

    // After the reset (and with budget to spend) the source is fetched and learned again.
    const nextDay = Date.UTC(2026, 11, 17, 0, 1);
    const { env: funded } = { env: { ...env, SUPER_AI_DAILY_TOKEN_LIMIT: "200000" } as CycleEnv };
    const resumed = await runSuperAiCycle({ env: funded, providers: [llm.provider], fetcher: web.fetcher, now: () => nextDay }, agent);
    expect(resumed.action).toBe("learn");
    expect(web.calls).toHaveLength(2);
  });

  it("counts every changed source in the noop summary when the budget stops the Scout early", async () => {
    const { env, agent } = await setup({ SUPER_AI_DAILY_TOKEN_LIMIT: "0" });
    const first = await addExternalSource(db, { name: "Docs A", url: `https://${uniqueSlug("a")}.example.com/d`, kind: "docs" });
    const second = await addExternalSource(db, { name: "Docs B", url: `https://${uniqueSlug("b")}.example.com/d`, kind: "docs" });
    const web = fakeWeb({ [first.url]: () => new Response("new a"), [second.url]: () => new Response("new b") });
    const llm = fakeProvider();
    await runSuperAiCycle({ env, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW }, agent);
    expect((await cycles(agent)).results.at(-1)).toMatchObject({
      mode: "noop",
      result_summary: "noop: scout found no relevant change (changed 2, irrelevant 0, failed 1, scout tokens 0)",
    });
  });

  it("pauses an agent the operator paused, before fetching any source", async () => {
    const { env, agent } = await setup();
    await db.prepare("INSERT INTO agent_budgets (agent_id, daily_token_limit, reset_at, paused) VALUES (?1, 1000, ?2, 1)").bind(agent, NOW + 1).run();
    const source = await addExternalSource(db, { name: "Docs", url: `https://${uniqueSlug("docs")}.example.com/d`, kind: "docs" });
    const web = fakeWeb({ [source.url]: () => new Response("new docs") });
    const llm = fakeProvider();
    expect(await runSuperAiCycle({ env, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW }, agent)).toMatchObject({
      action: "paused",
      reason: "paused",
    });
    expect(web.calls).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
    expect((await cycles(agent)).results).toHaveLength(0);
  });

  it("records a noop and keeps the source when no provider answers the Scout", async () => {
    const { env, agent } = await setup();
    const source = await addExternalSource(db, { name: "Feed", url: `https://${uniqueSlug("f")}.example.com/f`, kind: "rss" });
    const web = fakeWeb({ [source.url]: () => new Response("changed") });
    const llm = fakeProvider({ fail: true });
    // The Scout reply is unusable (provider fails), so Hermes gets no material and records a noop.
    const result = await runSuperAiCycle({ env, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW }, agent);
    expect(result).toMatchObject({ action: "learn", learning: { mode: "noop" }, scout: { failed: [{ reason: "LlmUnavailableError" }] } });
    expect(llm.calls).toEqual(["scout"]);
    expect((await cycles(agent)).results.at(-1)).toMatchObject({
      mode: "noop",
      tokens_used: 0,
      result_summary: "noop: scout found no relevant change (changed 1, irrelevant 0, failed 1, scout tokens 0)",
    });
    expect((await db.prepare("SELECT last_hash FROM external_sources WHERE id = ?1").bind(source.id).first())?.last_hash).toBeNull();
  });

  it("skips a run while the previous cycle of the agent is still open", async () => {
    const { env, agent } = await setup();
    await db.prepare("INSERT INTO learning_cycles (started_at, mode, agent_id) VALUES (?1, 'idle_learning', ?2)").bind(NOW - 60_000, agent).run();
    const llm = fakeProvider();
    expect(await runSuperAiCycle({ env, providers: [llm.provider], now: () => NOW }, agent)).toEqual({ action: "skipped", reason: "in_flight" });
    // An open cycle older than the window is a crashed run and does not block.
    expect((await runSuperAiCycle({ env, providers: [llm.provider], now: () => NOW + 21 * 60_000 }, agent)).action).toBe("noop");
  });

  it("refuses to run with a malformed provider secret, before touching any source", async () => {
    const { env, agent } = await setup({ GROQ_API_KEY: "short" });
    const web = fakeWeb({});
    await expect(runSuperAiCycle({ env, fetcher: web.fetcher, now: () => NOW }, agent)).rejects.toThrow(/GROQ_API_KEY has an invalid format/);
    expect(web.calls).toHaveLength(0);
    expect((await cycles(agent)).results).toHaveLength(0);
  });

  it("propagates a Hermes failure after recording it, and keeps the source for the next cycle", async () => {
    const { env, agent } = await setup();
    const source = await addExternalSource(db, { name: "Feed", url: `https://${uniqueSlug("v")}.example.com/f`, kind: "rss" });
    const web = fakeWeb({ [source.url]: () => new Response("changed") });
    const llm = fakeProvider();
    const broken = { ...env, VECTORIZE: { query: async () => Promise.reject(new TypeError("vectorize down")) } } as unknown as CycleEnv;

    await expect(runSuperAiCycle({ env: broken, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW }, agent)).rejects.toThrow(
      "vectorize down",
    );
    expect((await cycles(agent)).results.at(-1)).toMatchObject({ mode: "idle_learning", result_summary: "failed: TypeError" });
    expect((await db.prepare("SELECT last_hash FROM external_sources WHERE id = ?1").bind(source.id).first())?.last_hash).toBeNull();

    // Next cycle with Vectorize back: the same change is summarized and learned.
    const retry = await runSuperAiCycle({ env, providers: [llm.provider], fetcher: web.fetcher, now: () => NOW + 1 }, agent);
    expect(retry).toMatchObject({ action: "learn", learning: { mode: "idle_learning" } });
  });
});

describe("Cron Trigger", () => {
  it("is declared in wrangler.jsonc with the cron the handler accepts", () => {
    expect(SUPER_AI_CRON).toBe("*/30 * * * *");
  });

  it("ignores an unknown cron", async () => {
    const { env } = await setup();
    expect(await handleScheduled("0 0 * * *", { env })).toBeNull();
  });

  it("runs the cycle from the Worker's scheduled handler", async () => {
    const { env } = await setup();
    await registerAgent(DEFAULT_LEARNER);
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: SUPER_AI_CRON, scheduledTime: NOW }), env as never, ctx);
    await waitOnExecutionContext(ctx);
    const rows = (await cycles(DEFAULT_LEARNER)).results;
    expect(rows.at(-1)).toMatchObject({ mode: "noop", tokens_used: 0 });
  });
});

describe("an unusable reply from Hermes", () => {
  it("leaves the source for the next cycle instead of losing its change", async () => {
    const { env, agent } = await setup();
    const source = await addExternalSource(db, { name: "Feed", url: `https://${uniqueSlug("bad")}.example.com/f`, kind: "rss" });
    const noise = await addExternalSource(db, { name: "Noise", url: `https://${uniqueSlug("noise")}.example.com/f`, kind: "rss" });
    const web = fakeWeb({ [source.url]: () => new Response("release 2"), [noise.url]: () => new Response("marketing") });
    let hermesReply = "Sorry, here is what I found";
    const provider: LlmProvider = {
      name: "workers-ai",
      model: "fake",
      complete: async (request) => {
        const [system, user] = request.messages.map((m) => m.content);
        if (system?.startsWith("You are Argus")) return { text: JSON.stringify({ verdict: "approved", reason: "ok" }), totalTokens: 1 };
        if (system?.startsWith("You are Scout")) return { text: user?.includes("marketing") ? JSON.stringify({ title: "Ad", summary: "Ad.", relevant: false }) : SCOUT_REPLY, totalTokens: 1 };
        return { text: hermesReply, totalTokens: 1 };
      },
    };
    const seen = async (id: number | null) => (await db.prepare("SELECT last_hash FROM external_sources WHERE id = ?1").bind(id).first<{ last_hash: string | null }>())?.last_hash !== null;

    await runSuperAiCycle({ env, providers: [provider], fetcher: web.fetcher, now: () => NOW }, agent);
    expect([await seen(source.id), await seen(noise.id)]).toEqual([false, true]);

    hermesReply = HERMES_REPLY;
    const next = await runSuperAiCycle({ env, providers: [provider], fetcher: web.fetcher, now: () => NOW + 31 * 60_000 }, agent);
    expect(next).toMatchObject({ action: "learn", learning: { usableReply: true } });
    expect(await seen(source.id)).toBe(true);
  });
});
