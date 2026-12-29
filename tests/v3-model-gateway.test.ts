/**
 * mandeta-devflow-v3-runtime task 4: V3 Model Gateway (src/services/model-gateway.ts) with the
 * Workers AI and OpenAI-compatible adapters, against simulated AI bindings and fetchers.
 */
import { describe, expect, it } from "vitest";
import type { ModelRequest } from "../src/contracts/v3";
import { ConfigError } from "../src/env";
import type { LogFields, Logger } from "../src/logger";
import {
  createModelGateway,
  TruncatedReplyError,
  openAiCompatibleAdapter,
  openAiCompatibleAdapterFromEnv,
  workersAiAdapter,
  type AdapterModel,
  type ModelAdapter,
} from "../src/services/model-gateway";
import { ProviderError, type Fetcher } from "../src/superai/llm-gateway";

const API_KEY = "sk-test-key-that-must-never-leak-0123456789";
const PROMPT = "PROMPT-TEXT-THAT-MUST-NEVER-BE-LOGGED";
const MODELS: Record<string, AdapterModel> = {
  m1: { upstreamModel: "upstream/model-1", price: { inputUsdMicrosPerMillionTokens: 2_000_000, outputUsdMicrosPerMillionTokens: 4_000_000 } },
};

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    version: 3,
    projectId: "p1",
    runId: "r1",
    requestId: "q1",
    modelId: "m1",
    providerId: "oa",
    messages: [{ role: "user", content: PROMPT }],
    maxOutputTokens: 50,
    ...overrides,
  };
}

const withCode = (code: string) => expect.objectContaining({ name: "ServiceError", code });
const providerError = (fields: Partial<Pick<ProviderError, "provider" | "retryable" | "status">> & { message?: RegExp }) => {
  const { message, ...rest } = fields;
  return expect.objectContaining({ name: "ProviderError", ...rest, ...(message ? { message: expect.stringMatching(message) } : {}) });
};

function captureLogger(): { logger: Logger; lines: { event: string; fields: LogFields | undefined }[] } {
  const lines: { event: string; fields: LogFields | undefined }[] = [];
  const record = (event: string, fields?: LogFields): void => void lines.push({ event, fields });
  const logger: Logger = { debug: record, info: record, warn: record, error: record, child: () => logger };
  return { logger, lines };
}

function fakeAi(run: (model: string, input: unknown) => Promise<unknown>): Ai {
  return { run } as unknown as Ai;
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

function openAi(fetcher: Fetcher, providerId = "oa"): ModelAdapter {
  return openAiCompatibleAdapter({ providerId, baseUrl: "https://llm.example.com/v1/", apiKey: API_KEY, models: MODELS, fetcher });
}

const neverAnswers = (_url: string, init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

describe("Model Gateway: Workers AI adapter", () => {
  it("returns a contract response with reported usage and its cost", async () => {
    const calls: { model: string; input: unknown }[] = [];
    const ai = fakeAi(async (model, input) => {
      calls.push({ model, input });
      return { choices: [{ message: { content: "hello" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    });
    const gateway = createModelGateway({ adapters: [workersAiAdapter("wai", ai, MODELS)] });

    const response = await gateway.generate(request({ providerId: "wai" }));

    expect(response).toEqual({
      version: 3, projectId: "p1", runId: "r1", requestId: "q1", modelId: "m1", providerId: "wai",
      text: "hello",
      usage: { inputTokens: 10, outputTokens: 5, costUsdMicros: 40 },
    });
    expect(calls).toEqual([{ model: "upstream/model-1", input: { messages: [{ role: "user", content: PROMPT }], max_tokens: 50 } }]);
  });

  it("charges an upper bound (UTF-8 bytes plus template overhead) when the provider reports no usage", async () => {
    const ai = fakeAi(async () => ({ response: "legacy shape" }));
    const gateway = createModelGateway({ adapters: [workersAiAdapter("wai", ai, MODELS)] });
    const messages: ModelRequest["messages"] = [{ role: "system", content: "ação" }, { role: "user", content: "abcdefg" }];

    const response = await gateway.generate(request({ providerId: "wai", messages }));

    // "ação" is 6 bytes, "abcdefg" 7; each message adds 16 tokens of chat template.
    expect(response.text).toBe("legacy shape");
    expect(response.usage).toEqual({ inputTokens: 45, outputTokens: 50, costUsdMicros: 290 });
  });

  const reply = (finish_reason: string | undefined, completion_tokens: number) =>
    ({ choices: [{ message: { content: "half an ans" }, finish_reason }], usage: { prompt_tokens: 10, completion_tokens } });

  it.each([
    ["the provider says so", reply("length", 49)],
    ["it used the whole limit and the provider gives no reason", reply(undefined, 50)],
    ["the legacy shape used the whole limit", { response: "half an ans", usage: { prompt_tokens: 10, completion_tokens: 50 } }],
  ])("refuses an answer cut at the output limit, with its usage, when %s", async (_name, output) => {
    const adapters = [workersAiAdapter("wai", fakeAi(async () => output), MODELS), openAi(async () => Response.json(output), "oa")];
    const { logger, lines } = captureLogger();
    const gateway = createModelGateway({ adapters, logger });
    const providers = "choices" in output ? ["wai", "oa"] : ["wai"];
    for (const providerId of providers) {
      const error = await gateway.generate(request({ providerId })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TruncatedReplyError);
      expect(error).toMatchObject({ usage: { inputTokens: 10, outputTokens: output.usage.completion_tokens } });
      expect(String(error)).not.toContain("half an ans");
    }
    expect(lines).toEqual([]);
  });

  it.each([
    ["has no text", { choices: [{ message: { content: null }, finish_reason: "length" }], usage: { prompt_tokens: 10, completion_tokens: 50 } }, 10],
    ["has no text and no reason", { choices: [{ message: { content: null } }], usage: { prompt_tokens: 10, completion_tokens: 50 } }, 10],
    ["has no usage, so it is estimated", { choices: [{ message: { content: "half" }, finish_reason: "length" }] }, PROMPT.length + 16],
  ])("refuses a cut answer that %s, in both adapters", async (_name, output, inputTokens) => {
    const gateway = createModelGateway({ adapters: [workersAiAdapter("wai", fakeAi(async () => output), MODELS), openAi(async () => Response.json(output), "oa")] });
    for (const providerId of ["wai", "oa"]) {
      const error = await gateway.generate(request({ providerId })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TruncatedReplyError);
      expect(error).toMatchObject({ usage: { inputTokens, outputTokens: 50 } });
    }
  });

  it("reads the finish reason of the legacy shape", async () => {
    const gateway = createModelGateway({ adapters: [workersAiAdapter("wai", fakeAi(async () => ({ response: "half", finish_reason: "length" })), MODELS)] });
    await expect(gateway.generate(request({ providerId: "wai" }))).rejects.toBeInstanceOf(TruncatedReplyError);
  });

  it("accepts an answer below the limit without a finish reason, in both adapters", async () => {
    const output = reply(undefined, 49);
    const gateway = createModelGateway({ adapters: [workersAiAdapter("wai", fakeAi(async () => output), MODELS), openAi(async () => Response.json(output), "oa")] });
    for (const providerId of ["wai", "oa"]) {
      expect((await gateway.generate(request({ providerId }))).usage.outputTokens).toBe(49);
    }
  });

  it("accepts an answer that ends by itself exactly at the limit", async () => {
    const gateway = createModelGateway({ adapters: [workersAiAdapter("wai", fakeAi(async () => reply("stop", 50)), MODELS)] });
    expect((await gateway.generate(request({ providerId: "wai" }))).usage.outputTokens).toBe(50);
  });

  it("uses the model's own template overhead when it sets one", async () => {
    const ai = fakeAi(async () => ({ response: "ok" }));
    const models = { m1: { ...MODELS.m1!, messageOverheadTokens: 100 }, m0: { ...MODELS.m1!, messageOverheadTokens: 0 } };
    const gateway = createModelGateway({ adapters: [workersAiAdapter("wai", ai, models)] });
    const messages: ModelRequest["messages"] = [{ role: "system", content: "ação" }, { role: "user", content: "abcdefg" }];

    const large = await gateway.generate(request({ providerId: "wai", messages }));
    const none = await gateway.generate(request({ providerId: "wai", modelId: "m0", messages }));

    expect(large.usage.inputTokens).toBe(213);
    expect(none.usage.inputTokens).toBe(13);
  });

  it("turns a binding failure, a missing text and a timeout into retryable provider errors", async () => {
    const empty = createModelGateway({ adapters: [workersAiAdapter("wai", fakeAi(async () => ({})), MODELS)] });
    const hung = createModelGateway({ adapters: [workersAiAdapter("wai", fakeAi(() => new Promise(() => {})), MODELS)], timeoutMs: 20 });

    await expect(empty.generate(request({ providerId: "wai" }))).rejects.toEqual(providerError({ retryable: true, message: /returned no text/ }));
    await expect(hung.generate(request({ providerId: "wai" }))).rejects.toEqual(providerError({ retryable: true, message: /timed out/ }));
  });

  it("keeps nothing of what the binding throws, neither its message nor its name", async () => {
    const thrown = Object.assign(new Error(`upstream rejected ${PROMPT} with ${API_KEY}`), { name: "sk_live_0123456789abcdef" });
    const { logger, lines } = captureLogger();
    const gateway = createModelGateway({ adapters: [workersAiAdapter("wai", fakeAi(() => Promise.reject(thrown)), MODELS)], logger });

    const error = await gateway.generate(request({ providerId: "wai" })).catch((e: unknown) => e);

    expect(error).toEqual(providerError({ provider: "wai", retryable: true, message: /^wai call failed$/ }));
    const exposed = JSON.stringify([String(error), lines]);
    expect(exposed).not.toContain("sk_live_0123456789abcdef");

    const disguised = new ProviderError("wai", false, 418, `forged ${API_KEY}`);
    const forging = createModelGateway({ adapters: [workersAiAdapter("wai", fakeAi(() => Promise.reject(disguised)), MODELS)] });
    const forged = await forging.generate(request({ providerId: "wai" })).catch((e: unknown) => e);
    expect(forged).toEqual(providerError({ retryable: true, status: null, message: /^wai call failed$/ }));
    expect(exposed).not.toContain(PROMPT);
    expect(exposed).not.toContain(API_KEY);
  });
});

describe("Model Gateway: OpenAI-compatible adapter", () => {
  it("posts to chat/completions with the key, no redirects, and returns a contract response", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const gateway = createModelGateway({
      adapters: [openAi(async (url, init) => {
        seen.push({ url, init });
        return json({ choices: [{ message: { content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 1_000, completion_tokens: 250 } });
      })],
    });

    const response = await gateway.generate(request());

    expect(response.text).toBe("answer");
    expect(response.usage).toEqual({ inputTokens: 1_000, outputTokens: 250, costUsdMicros: 3_000 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://llm.example.com/v1/chat/completions");
    // The injected fetcher skips the runtime's own checks; building the Request applies them.
    expect(new Request(seen[0]!.url, seen[0]!.init).redirect).toBe("manual");
    expect((seen[0]?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({ model: "upstream/model-1", messages: [{ role: "user", content: PROMPT }], max_tokens: 50 });
  });

  it("marks 429 and 5xx as retryable and other statuses as final, without leaking the key or the body", async () => {
    const echoing = (status: number) => openAi(async () => new Response(`bad key ${API_KEY} for ${PROMPT}`, { status }));
    const { logger, lines } = captureLogger();
    const results = await Promise.allSettled([429, 503, 401, 400].map((status) =>
      createModelGateway({ adapters: [echoing(status)], logger }).generate(request())));

    expect(results.map((r) => r.status === "rejected" && { retryable: r.reason.retryable, status: r.reason.status })).toEqual([
      { retryable: true, status: 429 }, { retryable: true, status: 503 },
      { retryable: false, status: 401 }, { retryable: false, status: 400 },
    ]);
    const exposed = JSON.stringify([results.map((r) => r.status === "rejected" && String(r.reason.message)), lines]);
    expect(lines.map((line) => line.event)).toEqual(Array(4).fill("model_gateway.provider_failed"));
    expect(exposed).not.toContain(API_KEY);
    expect(exposed).not.toContain(PROMPT);
  });

  it.each([301, 302, 303, 307, 308])("fails on a %i without following it or reading its body", async (status) => {
    const requests: Request[] = [];
    const gateway = createModelGateway({
      adapters: [openAi(async (url, init) => {
        requests.push(new Request(url, init));
        return json({ choices: [{ message: { content: "answer" } }] }, { status, headers: { location: "https://other.example.net/steal" } });
      })],
    });

    await expect(gateway.generate(request())).rejects.toEqual(providerError({ retryable: false, status, message: new RegExp(`^oa answered ${status}$`) }));
    expect(requests.map((r) => r.url)).toEqual(["https://llm.example.com/v1/chat/completions"]);
  });

  it("keeps the typed error when cancelling an unread body fails", async () => {
    const failingCancel = () => new ReadableStream<Uint8Array>({
      pull() { /* never sends: the gateway must cancel it */ },
      cancel() { throw new Error(`cancel failed near ${API_KEY}`); },
    });
    const status = createModelGateway({ adapters: [openAi(async () => new Response(failingCancel(), { status: 500 }))] });
    const tooLarge = createModelGateway({
      adapters: [openAi(async () => new Response(failingCancel(), { headers: { "content-length": String(3 * 1024 * 1024) } }))],
    });

    const errors = [await status.generate(request()).catch((e: unknown) => e), await tooLarge.generate(request()).catch((e: unknown) => e)];

    expect(errors[0]).toEqual(providerError({ retryable: true, status: 500, message: /^oa answered 500$/ }));
    expect(errors[1]).toEqual(providerError({ retryable: true, message: /^oa response is too large$/ }));
    expect(errors.map(String).join(" ")).not.toContain(API_KEY);
  });

  it("reports an unreachable provider without the transport error text", async () => {
    const gateway = createModelGateway({ adapters: [openAi(() => Promise.reject(new Error(`connect failed with ${API_KEY}`)))] });

    const error = await gateway.generate(request()).catch((e: unknown) => e);

    expect(error).toEqual(providerError({ retryable: true, status: null, message: /^oa unreachable$/ }));
  });

  it("times out a provider that never answers", async () => {
    const gateway = createModelGateway({ adapters: [openAi(neverAnswers)], timeoutMs: 20 });

    await expect(gateway.generate(request())).rejects.toEqual(providerError({ retryable: true, message: /^oa timed out$/ }));
  });

  it("refuses answers outside the contract instead of passing them on", async () => {
    const answering = (body: unknown) => createModelGateway({ adapters: [openAi(async () => body instanceof Response ? body : json(body))] });
    const ok = { message: { content: "x" } };

    await expect(answering(new Response("not json")).generate(request())).rejects.toEqual(providerError({ message: /invalid JSON/ }));
    await expect(answering({ choices: [] }).generate(request())).rejects.toEqual(providerError({ message: /returned no text/ }));
    await expect(answering({ choices: [{ message: { content: "x".repeat(256_001) } }] }).generate(request()))
      .rejects.toEqual(providerError({ message: /outside the contract \(text\)/ }));
    await expect(answering({ choices: [ok], usage: { prompt_tokens: -1, completion_tokens: 1 } }).generate(request()))
      .rejects.toEqual(providerError({ message: /invalid token count/ }));
    await expect(answering({ choices: [ok], usage: { prompt_tokens: 1, completion_tokens: 1.5 } }).generate(request()))
      .rejects.toEqual(providerError({ message: /invalid token count/ }));
  });

  it("stops reading a body larger than the limit, even without a content-length", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent++;
        if (sent > 10) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const gateway = createModelGateway({ adapters: [openAi(async () => new Response(stream))] });

    await expect(gateway.generate(request())).rejects.toEqual(providerError({ message: /too large/ }));
    expect(sent).toBeLessThan(10);
  });
});

describe("Model Gateway: request routing and configuration", () => {
  it("rejects a request outside the contract before calling any adapter", async () => {
    let called = false;
    const gateway = createModelGateway({ adapters: [openAi(async () => ((called = true), json({})))] });

    await expect(gateway.generate(request({ messages: [] }))).rejects.toThrow(withCode("invalid_input"));
    await expect(gateway.generate({ ...request(), temperature: 1 } as ModelRequest)).rejects.toThrow(withCode("invalid_input"));
    expect(called).toBe(false);
  });

  it("reports an unknown provider or model as not found", async () => {
    const gateway = createModelGateway({ adapters: [openAi(async () => json({}))] });

    await expect(gateway.generate(request({ providerId: "other" }))).rejects.toThrow(withCode("not_found"));
    await expect(gateway.generate(request({ modelId: "m2" }))).rejects.toThrow(withCode("not_found"));
    await expect(gateway.generate(request({ modelId: "toString" }))).rejects.toThrow(withCode("not_found"));
  });

  it("refuses a duplicate adapter, an invalid price or overhead and an out-of-range timeout", () => {
    const fetcher = async () => json({});
    const badPrice = { m1: { upstreamModel: "x", price: { inputUsdMicrosPerMillionTokens: -1, outputUsdMicrosPerMillionTokens: 0 } } };

    expect(() => createModelGateway({ adapters: [openAi(fetcher), openAi(fetcher)] })).toThrow(withCode("invalid_input"));
    expect(() => createModelGateway({ adapters: [{ ...openAi(fetcher), models: badPrice }] })).toThrow(withCode("invalid_input"));
    for (const messageOverheadTokens of [-1, 1.5, 4_097]) {
      const models = { m1: { ...MODELS.m1!, messageOverheadTokens } };
      expect(() => createModelGateway({ adapters: [{ ...openAi(fetcher), models }] })).toThrow(withCode("invalid_input"));
    }
    expect(() => createModelGateway({ adapters: [], timeoutMs: 0 })).toThrow(withCode("invalid_input"));
  });

  it("reads the OpenAI-compatible base URL and key from the environment and fails closed", () => {
    const env = { MODEL_GATEWAY_OPENAI_BASE_URL: "https://llm.example.com/v1", MODEL_GATEWAY_OPENAI_API_KEY: API_KEY };
    const build = (overrides: Record<string, string | undefined>) => () =>
      openAiCompatibleAdapterFromEnv({ ...env, ...overrides }, "oa", MODELS);

    expect(build({})().providerId).toBe("oa");
    expect(build({ MODEL_GATEWAY_OPENAI_BASE_URL: undefined })).toThrow(ConfigError);
    expect(build({ MODEL_GATEWAY_OPENAI_API_KEY: "" })).toThrow(ConfigError);
    expect(build({ MODEL_GATEWAY_OPENAI_BASE_URL: "http://llm.example.com/v1" })).toThrow(ConfigError);
    expect(build({ MODEL_GATEWAY_OPENAI_BASE_URL: "https://user:pass@llm.example.com/v1" })).toThrow(ConfigError);
    expect(build({ MODEL_GATEWAY_OPENAI_BASE_URL: "https://llm.example.com/v1?key=x" })).toThrow(ConfigError);
    expect(build({ MODEL_GATEWAY_OPENAI_API_KEY: "has space" })).toThrow(ConfigError);
    const messages = [build({ MODEL_GATEWAY_OPENAI_BASE_URL: "http://x" }), build({ MODEL_GATEWAY_OPENAI_API_KEY: "a b" })]
      .map((fn) => { try { fn(); return ""; } catch (e) { return String(e); } });
    expect(messages.join(" ")).not.toContain(API_KEY);
  });
});
