/** super-ai-model task 2: LLM gateway with fallback and daily token budget. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ServiceError } from "../src/services/errors";
import type { Logger } from "../src/logger";
import { BudgetExceededError, budgetBlock, getBudget, nextUtcMidnight, reserveTokens, settleReservation } from "../src/superai/budget";
import {
  LlmUnavailableError,
  ProviderError,
  REVIEWER_MODEL,
  WORKERS_AI_MODEL,
  buildProviders,
  buildReviewerProviders,
  completeChat,
  errorDetail,
  workersAiText,
  MESSAGE_OVERHEAD_TOKENS,
  REQUEST_OVERHEAD_TOKENS,
  estimateTokens,
  openAiCompatibleProvider,
  parseLlmRequest,
  workersAiProvider,
  type Fetcher,
  type LlmProvider,
} from "../src/superai/llm-gateway";
import { uniqueSlug } from "./helpers";

const NOW = Date.UTC(2026, 11, 16, 12);
// Test-only placeholder, long enough for MIN_SECRET_LENGTH; not a real credential.
const FAKE_KEY = "test-provider-key-not-real-0123456789abcdef";
const REQUEST = { messages: [{ role: "user", content: "hello" }], maxTokens: 50 };
const REQUEST_ESTIMATE = estimateTokens(parseLlmRequest(REQUEST));

async function registerAgent(): Promise<string> {
  const agent = uniqueSlug("agent");
  await env.DB.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

const used = async (agent: string): Promise<number> => (await getBudget(env.DB, agent, NOW, 1_000_000)).tokensUsedToday;

/** Scripted provider: each call consumes the next outcome (a reply or an error). */
function scripted(name: string, outcomes: ({ text: string; totalTokens?: number } | ProviderError | Error)[]) {
  const calls: string[] = [];
  const provider: LlmProvider = {
    name,
    model: `${name}-model`,
    async complete(request) {
      calls.push(request.messages[0]?.content ?? "");
      const next = outcomes.shift() ?? new ProviderError(name, true, 500, "exhausted script");
      if (next instanceof Error) throw next;
      return { text: next.text, totalTokens: next.totalTokens ?? null };
    },
  };
  return { provider, calls };
}

const deps = (providers: LlmProvider[], limit = 1_000_000) => ({
  db: env.DB,
  providers,
  dailyTokenLimit: limit,
  now: () => NOW,
});

describe("budget", () => {
  it("creates a budget on first use with the default limit and next UTC midnight", async () => {
    const agent = await registerAgent();
    const budget = await getBudget(env.DB, agent, NOW, 777);
    expect(budget).toMatchObject({ agentId: agent, dailyTokenLimit: 777, tokensUsedToday: 0, paused: false });
    expect(budget.resetAt).toBe(Date.UTC(2026, 11, 17));
    expect(nextUtcMidnight(Date.UTC(2026, 11, 16, 23, 59, 59, 999))).toBe(Date.UTC(2026, 11, 17));
    expect(nextUtcMidnight(Date.UTC(2026, 11, 17))).toBe(Date.UTC(2026, 11, 18));
  });

  it("reserves up to the limit and refuses past it without changing usage", async () => {
    const agent = await registerAgent();
    await reserveTokens(env.DB, agent, 60, NOW, 100);
    await reserveTokens(env.DB, agent, 40, NOW, 100);
    await expect(reserveTokens(env.DB, agent, 1, NOW, 100)).rejects.toBeInstanceOf(BudgetExceededError);
    expect((await getBudget(env.DB, agent, NOW, 100)).tokensUsedToday).toBe(100);
  });

  it("never lets concurrent reservations exceed the limit", async () => {
    const agent = await registerAgent();
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => reserveTokens(env.DB, agent, 30, NOW, 100)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect((await getBudget(env.DB, agent, NOW, 100)).tokensUsedToday).toBe(90);
  });

  it("resets usage once reset_at has passed", async () => {
    const agent = await registerAgent();
    await reserveTokens(env.DB, agent, 100, NOW, 100);
    const tomorrow = Date.UTC(2026, 11, 17, 0, 0, 1);
    await reserveTokens(env.DB, agent, 10, tomorrow, 100);
    const budget = await getBudget(env.DB, agent, tomorrow, 100);
    expect(budget.tokensUsedToday).toBe(10);
    expect(budget.resetAt).toBe(Date.UTC(2026, 11, 18));
  });

  it("refuses a paused budget with its reason", async () => {
    const agent = await registerAgent();
    await getBudget(env.DB, agent, NOW, 100);
    await env.DB.prepare("UPDATE agent_budgets SET paused = 1 WHERE agent_id = ?1").bind(agent).run();
    await expect(reserveTokens(env.DB, agent, 1, NOW, 100)).rejects.toThrow(/paused/);
  });

  it("settles to real usage, including above the reservation, and never below zero", async () => {
    const agent = await registerAgent();
    const reservation = await reserveTokens(env.DB, agent, 50, NOW, 1000);
    await settleReservation(env.DB, reservation, 80);
    expect((await getBudget(env.DB, agent, NOW, 1000)).tokensUsedToday).toBe(80);
    await settleReservation(env.DB, { ...reservation, tokens: 500 }, 0);
    expect((await getBudget(env.DB, agent, NOW, 1000)).tokensUsedToday).toBe(0);
  });

  it("rejects unknown agents and invalid amounts", async () => {
    await expect(reserveTokens(env.DB, uniqueSlug("ghost"), 1, NOW, 100)).rejects.toMatchObject({ code: "not_found" });
    const agent = await registerAgent();
    await expect(reserveTokens(env.DB, agent, 0, NOW, 100)).rejects.toBeInstanceOf(ServiceError);
    await expect(reserveTokens(env.DB, agent, 1_000_001, NOW, 100)).rejects.toThrow(/tokens/);
    await expect(reserveTokens(env.DB, "bad agent", 1, NOW, 100)).rejects.toThrow(/agentId/);
  });
});

describe("request validation", () => {
  it("applies defaults", () => {
    expect(parseLlmRequest({ messages: [{ role: "user", content: "x" }] })).toMatchObject({ maxTokens: 512, temperature: 0 });
  });

  it.each([
    [{}, /messages/],
    [{ messages: [] }, /messages/],
    [{ messages: Array.from({ length: 51 }, () => ({ role: "user", content: "x" })) }, /messages/],
    [{ messages: [{ role: "tool", content: "x" }] }, /role/],
    [{ messages: [{ role: "user", content: "" }] }, /content/],
    [{ messages: [{ role: "user", content: "x".repeat(32_001) }] }, /content/],
    [{ messages: Array.from({ length: 4 }, () => ({ role: "user", content: "x".repeat(32_000) })) }, /total/],
    [{ ...REQUEST, maxTokens: 0 }, /maxTokens/],
    [{ ...REQUEST, maxTokens: 4097 }, /maxTokens/],
    [{ ...REQUEST, temperature: 3 }, /temperature/],
    [{ ...REQUEST, temperature: Number.NaN }, /temperature/],
  ])("rejects %j", (input, message) => {
    expect(() => parseLlmRequest(input)).toThrow(message);
  });

  it("estimates prompt plus output tokens", () => {
    expect(estimateTokens(parseLlmRequest({ messages: [{ role: "user", content: "x".repeat(30) }], maxTokens: 5 }))).toBe(30 + 5 + MESSAGE_OVERHEAD_TOKENS + REQUEST_OVERHEAD_TOKENS);
  });
});

describe("completeChat", () => {
  it("answers from the primary and charges the reported usage", async () => {
    const agent = await registerAgent();
    const primary = scripted("workers-ai", [{ text: "hi", totalTokens: 12 }]);
    const result = await completeChat(deps([primary.provider]), agent, REQUEST);
    expect(result).toEqual({ text: "hi", provider: "workers-ai", model: "workers-ai-model", tokensUsed: 12 });
    expect(await used(agent)).toBe(12);
  });

  it("charges the reservation when the provider reports no usage", async () => {
    const agent = await registerAgent();
    await completeChat(deps([scripted("workers-ai", [{ text: "hi" }]).provider]), agent, REQUEST);
    expect(await used(agent)).toBe(REQUEST_ESTIMATE);
  });

  it.each([429, 500, 503])("falls back to the next provider on %i", async (status) => {
    const agent = await registerAgent();
    const primary = scripted("groq", [new ProviderError("groq", true, status, "x")]);
    const fallback = scripted("openrouter", [{ text: "from fallback", totalTokens: 7 }]);
    const result = await completeChat(deps([primary.provider, fallback.provider]), agent, REQUEST);
    expect(result.provider).toBe("openrouter");
    expect(primary.calls).toHaveLength(1);
    expect(await used(agent)).toBe(7);
  });

  it("walks three providers until one answers", async () => {
    const agent = await registerAgent();
    const a = scripted("workers-ai", [new ProviderError("workers-ai", true, null, "x")]);
    const b = scripted("groq", [new ProviderError("groq", true, 502, "x")]);
    const c = scripted("openrouter", [{ text: "ok", totalTokens: 3 }]);
    expect((await completeChat(deps([a.provider, b.provider, c.provider]), agent, REQUEST)).provider).toBe("openrouter");
  });

  it("stops on a non-retryable refusal and charges nothing", async () => {
    const agent = await registerAgent();
    const primary = scripted("groq", [new ProviderError("groq", false, 400, "x")]);
    const fallback = scripted("openrouter", [{ text: "never" }]);
    await expect(completeChat(deps([primary.provider, fallback.provider]), agent, REQUEST)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(fallback.calls).toHaveLength(0);
    expect(await used(agent)).toBe(0);
  });

  it("reports every attempt when all providers fail and charges nothing", async () => {
    const agent = await registerAgent();
    const a = scripted("workers-ai", [new ProviderError("workers-ai", true, null, "x")]);
    const b = scripted("groq", [new ProviderError("groq", true, 429, "x")]);
    const error = await completeChat(deps([a.provider, b.provider]), agent, REQUEST).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmUnavailableError);
    expect((error as LlmUnavailableError).attempts).toEqual([
      { provider: "workers-ai", status: null, retryable: true },
      { provider: "groq", status: 429, retryable: true },
    ]);
    expect(await used(agent)).toBe(0);
  });

  it("blocks before any provider call when the daily limit is reached", async () => {
    const agent = await registerAgent();
    const primary = scripted("workers-ai", [{ text: "hi", totalTokens: REQUEST_ESTIMATE }, { text: "never" }]);
    await completeChat(deps([primary.provider], REQUEST_ESTIMATE), agent, REQUEST);
    await expect(completeChat(deps([primary.provider], REQUEST_ESTIMATE), agent, REQUEST)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(primary.calls).toHaveLength(1);
  });

  it("alerts once per day when the budget runs out and clears the mark at the reset", async () => {
    const agent = await registerAgent();
    const events: { level: string; event: string; fields: unknown }[] = [];
    const logger: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (event, fields) => events.push({ level: "error", event, fields }),
      child: () => logger,
    };
    const primary = scripted("workers-ai", [{ text: "hi", totalTokens: REQUEST_ESTIMATE }]);
    const limited = { ...deps([primary.provider], REQUEST_ESTIMATE), logger };
    await completeChat(limited, agent, REQUEST);

    const first = await completeChat(limited, agent, REQUEST).catch((e: unknown) => e);
    await expect(completeChat(limited, agent, REQUEST)).rejects.toMatchObject({ name: "BudgetExceededError", firstExhaustion: false });

    expect(first).toMatchObject({ name: "BudgetExceededError", reason: "exhausted", firstExhaustion: true, code: "conflict" });
    expect(events).toEqual([
      { level: "error", event: "superai.budget.exhausted", fields: { agent, dailyTokenLimit: REQUEST_ESTIMATE, resetsAt: "2026-12-17T00:00:00.000Z" } },
    ]);
    expect(await budgetBlock(env.DB, agent, NOW, REQUEST_ESTIMATE)).toBe("exhausted");
    expect((await getBudget(env.DB, agent, NOW, REQUEST_ESTIMATE)).exhaustedAt).toBe(NOW);
    const tomorrow = Date.UTC(2026, 11, 17, 0, 0, 1);
    expect(await budgetBlock(env.DB, agent, tomorrow, REQUEST_ESTIMATE)).toBeNull();
    expect((await getBudget(env.DB, agent, tomorrow, REQUEST_ESTIMATE)).exhaustedAt).toBeNull();
  });

  it("reports a manual pause without marking the day as exhausted", async () => {
    const agent = await registerAgent();
    await getBudget(env.DB, agent, NOW, 100);
    await env.DB.prepare("UPDATE agent_budgets SET paused = 1 WHERE agent_id = ?1").bind(agent).run();
    await expect(reserveTokens(env.DB, agent, 1, NOW, 100)).rejects.toMatchObject({ reason: "paused", firstExhaustion: false });
    expect(await budgetBlock(env.DB, agent, NOW, 100)).toBe("paused");
    expect((await getBudget(env.DB, agent, NOW, 100)).exhaustedAt).toBeNull();
  });

  it("propagates unexpected errors and still releases the reservation", async () => {
    const agent = await registerAgent();
    const broken = scripted("workers-ai", [new TypeError("bug")]);
    await expect(completeChat(deps([broken.provider]), agent, REQUEST)).rejects.toBeInstanceOf(TypeError);
    expect(await used(agent)).toBe(0);
  });

  it("validates input before reserving budget", async () => {
    const agent = await registerAgent();
    await expect(completeChat(deps([scripted("x", []).provider]), agent, { messages: [] })).rejects.toThrow(/messages/);
    await expect(completeChat(deps([]), agent, REQUEST)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(await used(agent)).toBe(0);
  });

  it("logs why each provider failed", async () => {
    const agent = await registerAgent();
    const warnings: Record<string, unknown>[] = [];
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (_event: string, fields?: Readonly<Record<string, unknown>>) => { warnings.push({ ...fields }); },
      error: () => undefined,
      child: () => logger,
    };
    const dead = workersAiProvider({ run: async () => { throw new Error("5007: No such model"); } } as unknown as Ai);
    await expect(completeChat({ ...deps([dead]), logger }, agent, REQUEST)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(warnings).toContainEqual(expect.objectContaining({ provider: "workers-ai", status: null, reason: "workers-ai call failed: Error: 5007: No such model" }));
  });

  it("times out a hung provider and falls back", async () => {
    const agent = await registerAgent();
    const hung = workersAiProvider({ run: () => new Promise(() => undefined) } as unknown as Ai);
    const fallback = scripted("groq", [{ text: "fast", totalTokens: 1 }]);
    const result = await completeChat({ ...deps([hung, fallback.provider]), timeoutMs: 20 }, agent, REQUEST);
    expect(result.provider).toBe("groq");
  });
});

describe("workers-ai provider", () => {
  const signal = () => AbortSignal.timeout(1000);
  const request = parseLlmRequest(REQUEST);

  it("reads response and usage", async () => {
    const ai = { run: async () => ({ response: "hi", usage: { total_tokens: 9 } }) } as unknown as Ai;
    expect(await workersAiProvider(ai).complete(request, signal())).toEqual({ text: "hi", totalTokens: 9 });
  });

  it("defaults to a model of the current Workers AI catalog and sends it to the binding", async () => {
    // llama-3.1-8b-instruct left the catalog and made every super-ai call fail.
    expect(WORKERS_AI_MODEL).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    const models: string[] = [];
    const ai = { run: async (model: string) => { models.push(model); return { response: "ok" }; } } as unknown as Ai;
    const provider = workersAiProvider(ai);
    await provider.complete(request, signal());
    expect(provider.model).toBe(WORKERS_AI_MODEL);
    expect(models).toEqual([WORKERS_AI_MODEL]);
  });

  it("reads the OpenAI-shaped reply that current models return, even when response is parsed JSON", async () => {
    // Captured shape from @cf/meta/llama-3.3-70b-instruct-fp8-fast on 2026-12-17 (trimmed).
    const content = '{"title":"New Flag","relevant":true}';
    const ai = {
      run: async () => ({
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content } }],
        usage: { prompt_tokens: 66, completion_tokens: 23, total_tokens: 89 },
        response: { title: "New Flag", relevant: true },
      }),
    } as unknown as Ai;
    expect(await workersAiProvider(ai).complete(request, signal())).toEqual({ text: content, totalTokens: 89 });
  });

  it.each([
    [{ choices: [{ message: { content: "from choices" } }], response: "ignored" }, "from choices"],
    [{ response: "legacy text" }, "legacy text"],
    [{ response: { a: 1 } }, '{"a":1}'],
    [{ choices: [{ message: { content: "  " } }], response: "fallback" }, "fallback"],
    [{}, null],
    [null, null],
  ])("workersAiText(%j) -> %j", (output, expected) => {
    expect(workersAiText(output)).toBe(expected);
  });

  it("turns thrown binding errors and empty replies into retryable failures", async () => {
    const throwing = { run: async () => { throw new Error("3040: Capacity temporarily exceeded"); } } as unknown as Ai;
    await expect(workersAiProvider(throwing).complete(request, signal())).rejects.toMatchObject({
      retryable: true,
      status: null,
      message: "workers-ai call failed: Error: 3040: Capacity temporarily exceeded",
    });
    const empty = { run: async () => ({ response: "  " }) } as unknown as Ai;
    await expect(workersAiProvider(empty).complete(request, signal())).rejects.toMatchObject({ retryable: true });
  });
});

describe("errorDetail", () => {
  it("keeps one bounded line of the error", () => {
    expect(errorDetail(new TypeError("5007: No such model\n  at run"))).toBe("TypeError: 5007: No such model at run");
    expect(errorDetail(new Error("x".repeat(500)))).toHaveLength(200);
    expect(errorDetail("not an error")).toBe("unknown error");
  });
});

describe("openai-compatible provider", () => {
  const request = parseLlmRequest(REQUEST);
  const signal = () => AbortSignal.timeout(1000);

  function recordingFetch(response: () => Response | Promise<Response>) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher: Fetcher = async (url, init) => {
      calls.push({ url, init });
      return response();
    };
    return { fetcher, calls };
  }

  it("calls the fixed endpoint with the key and no redirects", async () => {
    const { fetcher, calls } = recordingFetch(() =>
      Response.json({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 4 } }),
    );
    expect(await openAiCompatibleProvider("groq", FAKE_KEY, fetcher).complete(request, signal())).toEqual({ text: "ok", totalTokens: 4 });
    expect(calls[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    // The injected fetcher skips the runtime's own checks; building the Request applies them.
    expect(new Request(calls[0]!.url, calls[0]!.init).redirect).toBe("manual");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(`Bearer ${FAKE_KEY}`);
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({ model: "llama-3.1-8b-instant", max_tokens: 50 });
  });

  it.each([
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [401, false],
    [403, false],
  ])("classifies HTTP %i as retryable=%s without echoing the body", async (status, retryable) => {
    const body = `upstream said ${FAKE_KEY}`;
    const { fetcher } = recordingFetch(() => new Response(body, { status }));
    const error = await openAiCompatibleProvider("openrouter", FAKE_KEY, fetcher).complete(request, signal()).catch((e: unknown) => e);
    expect(error).toMatchObject({ provider: "openrouter", status, retryable });
    expect((error as Error).message).not.toContain(FAKE_KEY);
    expect((error as Error).message).not.toContain("upstream said");
  });

  it.each([301, 302, 303, 307, 308])("fails on a %i without following it or reading its body", async (status) => {
    const requests: Request[] = [];
    const fetcher: Fetcher = async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json({ choices: [{ message: { content: "ok" } }] }, { status, headers: { location: "https://other.example.net/steal" } });
    };
    await expect(openAiCompatibleProvider("groq", FAKE_KEY, fetcher).complete(request, signal())).rejects.toMatchObject({
      status,
      retryable: false,
      message: `groq answered ${status}`,
    });
    expect(requests.map((r) => r.url)).toEqual(["https://api.groq.com/openai/v1/chat/completions"]);
  });

  it("treats network errors, bad JSON and missing text as retryable", async () => {
    const down: Fetcher = async () => {
      throw new TypeError("network");
    };
    await expect(openAiCompatibleProvider("groq", FAKE_KEY, down).complete(request, signal())).rejects.toMatchObject({ retryable: true });
    const badJson = recordingFetch(() => new Response("not json", { status: 200 }));
    await expect(openAiCompatibleProvider("groq", FAKE_KEY, badJson.fetcher).complete(request, signal())).rejects.toMatchObject({ retryable: true });
    const noText = recordingFetch(() => Response.json({ choices: [] }));
    await expect(openAiCompatibleProvider("groq", FAKE_KEY, noText.fetcher).complete(request, signal())).rejects.toMatchObject({ retryable: true });
  });
});

describe("buildProviders", () => {
  const ai = { run: async () => ({ response: "x" }) } as unknown as Ai;

  it("uses only Workers AI without fallback keys", () => {
    expect(buildProviders({ AI: ai, DB: env.DB }).map((p) => p.name)).toEqual(["workers-ai"]);
  });

  it("adds configured fallbacks in order", () => {
    const providers = buildProviders({ AI: ai, DB: env.DB, OPENROUTER_API_KEY: FAKE_KEY, GROQ_API_KEY: FAKE_KEY });
    expect(providers.map((p) => p.name)).toEqual(["workers-ai", "groq", "openrouter"]);
  });

  it("puts the reviewer's own model before the shared chain", () => {
    const providers = buildReviewerProviders({ AI: ai, DB: env.DB, GROQ_API_KEY: FAKE_KEY });
    expect(REVIEWER_MODEL).not.toBe(WORKERS_AI_MODEL);
    expect(providers.map((p) => p.name)).toEqual(["workers-ai", "workers-ai", "groq"]);
    expect(providers.slice(0, 2).map((p) => p.model)).toEqual([REVIEWER_MODEL, WORKERS_AI_MODEL]);
  });

  it("sends a reasoning effort only to the reviewer's model", async () => {
    const inputs: Record<string, unknown>[] = [];
    const recording = { run: async (_model: string, input: Record<string, unknown>) => { inputs.push(input); return { response: "x" }; } } as unknown as Ai;
    for (const provider of buildReviewerProviders({ AI: recording, DB: env.DB })) {
      await provider.complete(parseLlmRequest(REQUEST), AbortSignal.timeout(1000));
    }
    expect(inputs[0]).toMatchObject({ reasoning_effort: "low" });
    expect(inputs[1]).not.toHaveProperty("reasoning_effort");
  });

  it("fails on a malformed key instead of silently skipping it", () => {
    expect(() => buildProviders({ AI: ai, DB: env.DB, GROQ_API_KEY: "short" })).toThrow(/GROQ_API_KEY/);
  });
});

describe("budget accounting across calls", () => {
  it("does not return yesterday's reservation to today's budget", async () => {
    const agent = await registerAgent();
    const tomorrow = Date.UTC(2026, 11, 17, 0, 0, 1);
    const yesterday = await reserveTokens(env.DB, agent, 100, NOW, 1000);
    await reserveTokens(env.DB, agent, 100, tomorrow, 1000);
    await settleReservation(env.DB, yesterday, 0);
    expect((await getBudget(env.DB, agent, tomorrow, 1000)).tokensUsedToday).toBe(100);
  });

  it("reserves the chat template of every message, not only its text", () => {
    const messages = Array.from({ length: 50 }, () => ({ role: "user", content: "x" }));
    // Chat templates wrap each message in role and end markers: at least 4 tokens each.
    expect(estimateTokens(parseLlmRequest({ messages, maxTokens: 1 }))).toBeGreaterThan(50 * 4 + 50);
  });
});

describe("the reservation is an upper bound", () => {
  it.each(["1 ".repeat(1_000), "ção".repeat(200), "a b c d"])("covers one token per byte (%#)", (content) => {
    const bytes = new TextEncoder().encode(content).byteLength;
    expect(estimateTokens(parseLlmRequest({ messages: [{ role: "user", content }], maxTokens: 1 }))).toBeGreaterThan(bytes);
  });
});
