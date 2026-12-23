/**
 * Unified LLM client for super-ai-model (task 2): open-weight models with automatic fallback and a
 * daily token budget per agent.
 *
 * Order: Workers AI through the `AI` binding (no API key), then Groq and OpenRouter when their keys
 * are configured (src/superai/config.ts). A provider that is rate limited (429), failing (5xx),
 * slow (timeout), unreachable or returning an unusable body hands the request to the next one.
 * Any other refusal (400, 401, 403, 404…) stops the chain: the request or the setup is wrong and
 * the next provider would only repeat it.
 *
 * Budget: the worst case (prompt estimate + maxTokens) is reserved before the first provider is
 * called and settled to the reported usage afterwards; nothing is charged when no provider answers.
 * Upstream bodies and API keys never reach errors or logs.
 */
import type { Logger } from "../logger";
import { invalid, reqInt } from "../services/errors";
import { BudgetExceededError, nextUtcMidnight, reserveTokens, settleReservation, type Reservation } from "./budget";
import { loadSuperAiConfig, requireProviderKey, type FallbackProvider, type SuperAiEnv } from "./config";

/**
 * Must be in the account's Workers AI catalog (`wrangler ai models`). llama-3.1-8b-instruct left
 * the catalog and every call failed, so no cycle could summarize or learn.
 */
export const WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
/**
 * The model of the reviewer `argus`, from another vendor than Hermes' so the two do not share the
 * same mistakes. Chosen on 2026-12-22 on the real review prompt (10 past drafts, an invented fact and
 * a prompt injection): it approved the 3 drafts worth keeping and refused both traps, in 8.5 s at
 * most. With the default reasoning effort the same model hit the 30 s timeout on 3 of 12 drafts.
 */
export const REVIEWER_MODEL = "@cf/openai/gpt-oss-120b";
const REVIEWER_REASONING_EFFORT = "low";
/** Longest provider error detail kept in a log line. */
const MAX_ERROR_DETAIL = 200;
const FALLBACK_ENDPOINTS: Readonly<Record<FallbackProvider, { url: string; model: string }>> = {
  groq: { url: "https://api.groq.com/openai/v1/chat/completions", model: "llama-3.1-8b-instant" },
  openrouter: { url: "https://openrouter.ai/api/v1/chat/completions", model: "meta-llama/llama-3.1-8b-instruct" },
};

export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_MESSAGES = 50;
export const MAX_MESSAGE_CHARS = 32_000;
const MAX_PROMPT_CHARS = 120_000;
const MAX_OUTPUT_TOKENS = 4096;
const MAX_REPLY_CHARS = 100_000;
/** Role and end markers the chat template adds around each message. */
export const MESSAGE_OVERHEAD_TOKENS = 8;
/** Template preamble and the opening of the reply, once per request. */
export const REQUEST_OVERHEAD_TOKENS = 32;
const ROLES = ["system", "user", "assistant"] as const;

export type ChatRole = (typeof ROLES)[number];

export interface ChatMessage {
  readonly role: ChatRole;
  readonly content: string;
}

export interface LlmRequest {
  readonly messages: readonly ChatMessage[];
  readonly maxTokens: number;
  readonly temperature: number;
}

export interface LlmResult {
  readonly text: string;
  readonly provider: string;
  readonly model: string;
  readonly tokensUsed: number;
}

interface ProviderReply {
  readonly text: string;
  /** Total tokens reported by the provider, when it reports them. */
  readonly totalTokens: number | null;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  complete(request: LlmRequest, signal: AbortSignal): Promise<ProviderReply>;
}

/** A provider failure. `retryable` decides whether the next provider is tried. */
export class ProviderError extends Error {
  override readonly name = "ProviderError";
  constructor(
    readonly provider: string,
    readonly retryable: boolean,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
  }
}

/** No provider produced an answer. Lists only provider names and statuses, never bodies. */
export class LlmUnavailableError extends Error {
  override readonly name = "LlmUnavailableError";
  constructor(readonly attempts: readonly { provider: string; status: number | null; retryable: boolean }[]) {
    super(`no LLM provider answered (${attempts.map((a) => `${a.provider}:${a.status ?? "error"}`).join(", ")})`);
  }
}

/** The caller's `maySend` said no: nothing more was sent. */
export class SendRefusedError extends Error {
  override readonly name = "SendRefusedError";
}

export const isRetryableStatus = (status: number): boolean => status === 429 || status >= 500;

export function parseLlmRequest(value: unknown): LlmRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid("request must be an object");
  const input = value as Record<string, unknown>;
  const raw = input.messages;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) {
    throw invalid(`messages must be an array of 1-${MAX_MESSAGES} items`);
  }
  let total = 0;
  const messages = raw.map((item: unknown, i): ChatMessage => {
    const message = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const role = message.role;
    if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role)) {
      throw invalid(`messages[${i}].role must be one of: ${ROLES.join(", ")}`);
    }
    const content = message.content;
    if (typeof content !== "string" || content.length === 0 || content.length > MAX_MESSAGE_CHARS) {
      throw invalid(`messages[${i}].content must have 1-${MAX_MESSAGE_CHARS} characters`);
    }
    total += content.length;
    return Object.freeze({ role: role as ChatRole, content });
  });
  if (total > MAX_PROMPT_CHARS) throw invalid(`messages must have at most ${MAX_PROMPT_CHARS} characters in total`);
  const temperature = input.temperature ?? 0;
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw invalid("temperature must be a number between 0 and 2");
  }
  return Object.freeze({
    messages: Object.freeze(messages),
    maxTokens: reqInt(input.maxTokens ?? 512, "maxTokens", 1, MAX_OUTPUT_TOKENS),
    temperature,
  });
}

/**
 * Worst-case tokens for a request: what is reserved before calling a provider. Byte-level tokenizers
 * use at most one token per UTF-8 byte; the settlement returns the usual difference right after the call.
 */
export function estimateTokens(request: LlmRequest): number {
  const encoder = new TextEncoder();
  const bytes = request.messages.reduce((sum, m) => sum + encoder.encode(m.content).byteLength, 0);
  const template = REQUEST_OVERHEAD_TOKENS + request.messages.length * MESSAGE_OVERHEAD_TOKENS;
  return bytes + template + request.maxTokens;
}

function replyText(value: unknown, provider: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProviderError(provider, true, null, `${provider} returned no text`);
  }
  return value.length > MAX_REPLY_CHARS ? value.slice(0, MAX_REPLY_CHARS) : value;
}

function usageTotal(usage: unknown): number | null {
  if (typeof usage !== "object" || usage === null) return null;
  const total = (usage as Record<string, unknown>).total_tokens;
  return typeof total === "number" && Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/**
 * The text of a Workers AI chat reply. Current models answer in the OpenAI shape: the text is in
 * choices[0].message.content, and `response` holds the reply already parsed when it is JSON (an
 * object, not a string). Older shapes put the text in `response`. Returns null when there is none.
 */
export function workersAiText(output: unknown): string | null {
  const body = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const message = (choices[0] as { message?: { content?: unknown } } | undefined)?.message;
  if (typeof message?.content === "string" && message.content.trim() !== "") return message.content;
  if (typeof body.response === "string") return body.response;
  if (typeof body.response === "object" && body.response !== null) return JSON.stringify(body.response);
  return null;
}

/** The binding's error message as one bounded log-safe line; it never carries the prompt. */
export function errorDetail(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_DETAIL);
}

/** Rejects when `signal` aborts, so a hung binding call cannot hold the cycle (also used by the V3 Model Gateway). */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal, provider: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new ProviderError(provider, true, null, `${provider} timed out`));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function workersAiProvider(ai: Ai, model = WORKERS_AI_MODEL, reasoningEffort?: "low"): LlmProvider {
  const name = "workers-ai";
  return {
    name,
    model,
    async complete(request, signal) {
      let output: unknown;
      try {
        output = await abortable(
          (ai.run as (m: string, i: unknown) => Promise<unknown>)(model, {
            messages: request.messages,
            max_tokens: request.maxTokens,
            temperature: request.temperature,
            ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
          }),
          signal,
          name,
        );
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        // The binding reports capacity limits, outages and unknown models as thrown errors without a
        // stable status; every one of them is a reason to try the external fallbacks. Its message is
        // kept (bounded, one line) so the logs say why the call failed.
        throw new ProviderError(name, true, null, `${name} call failed: ${errorDetail(error)}`);
      }
      const body = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
      return { text: replyText(workersAiText(output), name), totalTokens: usageTotal(body.usage) };
    },
  };
}

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

/** Groq and OpenRouter share the OpenAI chat-completions contract. */
export function openAiCompatibleProvider(
  name: FallbackProvider,
  apiKey: string,
  fetcher: Fetcher = (input, init) => fetch(input, init),
): LlmProvider {
  const endpoint = FALLBACK_ENDPOINTS[name];
  return {
    name,
    model: endpoint.model,
    async complete(request, signal) {
      let response: Response;
      try {
        response = await fetcher(endpoint.url, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: endpoint.model,
            messages: request.messages,
            max_tokens: request.maxTokens,
            temperature: request.temperature,
          }),
          // Fixed upstream host: never follow a redirect, it could carry the key elsewhere. Workers
          // reject "error" by default, so a 3xx comes back as is and fails the `response.ok` check below.
          redirect: "manual",
          signal,
        });
      } catch {
        throw new ProviderError(name, true, null, signal.aborted ? `${name} timed out` : `${name} unreachable`);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ProviderError(name, isRetryableStatus(response.status), response.status, `${name} answered ${response.status}`);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new ProviderError(name, true, response.status, `${name} returned invalid JSON`);
      }
      const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const choices = Array.isArray(record.choices) ? record.choices : [];
      const message = (choices[0] as { message?: { content?: unknown } } | undefined)?.message;
      return { text: replyText(message?.content, name), totalTokens: usageTotal(record.usage) };
    },
  };
}

export interface GatewayEnv extends SuperAiEnv {
  readonly AI: Ai;
  readonly DB: D1Database;
}

/** Workers AI first, then each external provider whose key is configured, in config order. */
export function buildProviders(env: GatewayEnv, fetcher?: Fetcher): LlmProvider[] {
  const config = loadSuperAiConfig(env);
  return [
    workersAiProvider(env.AI),
    ...config.fallbackProviders.map((name) => openAiCompatibleProvider(name, requireProviderKey(env, name), fetcher)),
  ];
}

/** The reviewer's own model first, then the same chain as Hermes, so a review never waits on one model. */
export function buildReviewerProviders(env: GatewayEnv, fetcher?: Fetcher): LlmProvider[] {
  return [workersAiProvider(env.AI, REVIEWER_MODEL, REVIEWER_REASONING_EFFORT), ...buildProviders(env, fetcher)];
}

export interface GatewayDeps {
  readonly db: D1Database;
  readonly providers: readonly LlmProvider[];
  readonly dailyTokenLimit: number;
  readonly logger?: Logger;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** Asked right before each provider gets the request, a fallback included; false throws SendRefusedError. */
  readonly maySend?: () => Promise<boolean>;
}

/**
 * Runs one completion for `agent`: validates the request, reserves budget, walks the providers and
 * settles the budget. Throws BudgetExceededError before any provider is called when the budget is
 * spent, and LlmUnavailableError when no provider answers.
 */
export async function completeChat(deps: GatewayDeps, agent: unknown, input: unknown): Promise<LlmResult> {
  const request = parseLlmRequest(input);
  if (deps.providers.length === 0) throw new LlmUnavailableError([]);
  const now = deps.now ?? Date.now;
  const timeoutMs = reqInt(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs", 1, 300_000);
  let reservation: Reservation;
  try {
    reservation = await reserveTokens(deps.db, agent, estimateTokens(request), now(), deps.dailyTokenLimit);
  } catch (error) {
    if (error instanceof BudgetExceededError && error.firstExhaustion) {
      // FR 4 alert: once per agent and UTC day; the cron pauses the agent until the reset.
      deps.logger?.error("superai.budget.exhausted", {
        agent: error.agent,
        dailyTokenLimit: deps.dailyTokenLimit,
        resetsAt: new Date(nextUtcMidnight(now())).toISOString(),
      });
    }
    throw error;
  }
  const attempts: { provider: string; status: number | null; retryable: boolean }[] = [];
  let usedTokens = 0;
  try {
    for (const provider of deps.providers) {
      if ((await deps.maySend?.()) === false) throw new SendRefusedError("the request may no longer be sent");
      try {
        const reply = await provider.complete(request, AbortSignal.timeout(timeoutMs));
        usedTokens = reply.totalTokens ?? reservation.tokens;
        if (attempts.length > 0) {
          deps.logger?.info("superai.llm.fallback_used", { agent: reservation.agentId, provider: provider.name, attempts });
        }
        return Object.freeze({ text: reply.text, provider: provider.name, model: provider.model, tokensUsed: usedTokens });
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        attempts.push({ provider: error.provider, status: error.status, retryable: error.retryable });
        deps.logger?.warn("superai.llm.provider_failed", {
          agent: reservation.agentId,
          provider: error.provider,
          model: provider.model,
          status: error.status,
          retryable: error.retryable,
          reason: error.message,
        });
        if (!error.retryable) break;
      }
    }
    throw new LlmUnavailableError(attempts);
  } finally {
    await settleReservation(deps.db, reservation, usedTokens);
  }
}
