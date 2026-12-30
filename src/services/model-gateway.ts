/**
 * V3 Model Gateway (src/contracts/v3.ts, ModelGatewaySchemas.generate): one entry point for model
 * calls, with an adapter per provider. Adapters for Workers AI (AI binding) and for any
 * OpenAI-compatible chat-completions endpoint are provided here.
 *
 * Every request and every response goes through the contract schemas. A provider answer that does
 * not fit the contract is a ProviderError, never passed through. Usage is normalized to the
 * contract: reported token counts are used as they are; when a provider reports none, the gateway
 * charges an upper bound (prompt bound + maxOutputTokens) so budgets are never under-counted.
 *
 * Errors: a bad request is ServiceError("invalid_input"); an unknown provider or model is
 * ServiceError("not_found"); anything the provider does (timeout, HTTP status, unreachable, bad
 * body) is a ProviderError with `retryable` and `status`, so callers can fall back. An answer cut at
 * maxOutputTokens is a TruncatedReplyError: the provider worked and charged for it, so the error has
 * the usage. Prompts, upstream bodies and API keys never reach errors or logs.
 */
import { z } from "zod";
import { ModelGatewaySchemas, type ModelGateway, type ModelRequest, type ModelResponse } from "../contracts/v3";
import { ConfigError } from "../env";
import type { Logger } from "../logger";
import {
  abortable, DEFAULT_TIMEOUT_MS, isRetryableStatus, ProviderError, workersAiText, type Fetcher,
} from "../superai/llm-gateway";
import { invalid, ServiceError } from "./errors";

/**
 * Prompt estimate when a provider reports no usage: byte-level BPE tokenizers emit at most one token
 * per UTF-8 byte, and chat templates add role and separator tokens around each message. The
 * template overhead depends on the model, so each model may set its own; this is the default.
 * It stays an estimate: a model whose template adds more than its configured overhead is undercharged.
 */
export const DEFAULT_MESSAGE_OVERHEAD_TOKENS = 16;
const MAX_MESSAGE_OVERHEAD_TOKENS = 4_096;
const MAX_TIMEOUT_MS = 300_000;
/** Largest upstream body read before parsing; far above the contract's 256 000-character text. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MICROS_PER_MILLION_TOKENS = 1_000_000;

/** Price of one model, in millionths of a US dollar per million tokens. */
export interface ModelPrice {
  readonly inputUsdMicrosPerMillionTokens: number;
  readonly outputUsdMicrosPerMillionTokens: number;
}

/** A registry model served by one adapter: the provider's own model name and its price. */
export interface AdapterModel {
  readonly upstreamModel: string;
  readonly price: ModelPrice;
  /** Chat-template tokens charged per message when the provider reports no usage (default 16). */
  readonly messageOverheadTokens?: number;
  /** Asks Workers AI for an answer without reasoning, which would count as output. Other adapters ignore it. */
  readonly disableThinking?: boolean;
}

export interface AdapterCall {
  readonly upstreamModel: string;
  readonly messages: ModelRequest["messages"];
  readonly maxOutputTokens: number;
  readonly disableThinking: boolean;
}

/** Token counts as the provider reported them; null when it reported none. */
export interface AdapterReply {
  readonly text: unknown;
  readonly inputTokens: unknown;
  readonly outputTokens: unknown;
  /** Why the model stopped, such as "stop" or "length"; undefined when the provider does not say. */
  readonly finishReason?: unknown;
}

/** The answer reached maxOutputTokens, so its text is incomplete. */
export class TruncatedReplyError extends Error {
  override readonly name = "TruncatedReplyError";
  constructor(readonly usage: ModelResponse["usage"]) {
    super("the model's answer was cut at the output limit");
  }
}

export interface ModelAdapter {
  readonly providerId: string;
  /** Keyed by registry model ID (v3_models.model_id). */
  readonly models: Readonly<Record<string, AdapterModel>>;
  generate(call: AdapterCall, signal: AbortSignal): Promise<AdapterReply>;
}

export interface ModelGatewayDeps {
  readonly adapters: readonly ModelAdapter[];
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}

const count = z.int().nonnegative();
const PriceSchema = z.strictObject({
  inputUsdMicrosPerMillionTokens: count,
  outputUsdMicrosPerMillionTokens: count,
});
const AdapterModelSchema = z.strictObject({
  upstreamModel: z.string().min(1).max(256),
  price: PriceSchema,
  messageOverheadTokens: z.int().min(0).max(MAX_MESSAGE_OVERHEAD_TOKENS).optional(),
  disableThinking: z.boolean().optional(),
});

export function createModelGateway(deps: ModelGatewayDeps): ModelGateway {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw invalid(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
  }
  const adapters = new Map<string, ModelAdapter>();
  for (const adapter of deps.adapters) {
    if (adapters.has(adapter.providerId)) throw invalid(`adapter for provider '${adapter.providerId}' is configured twice`);
    for (const [modelId, model] of Object.entries(adapter.models)) {
      if (!AdapterModelSchema.safeParse(model).success) throw invalid(`model '${modelId}' of provider '${adapter.providerId}' is invalid`);
    }
    adapters.set(adapter.providerId, adapter);
  }

  return {
    async generate(input: ModelRequest): Promise<ModelResponse> {
      const parsed = ModelGatewaySchemas.generate.request.safeParse(input);
      if (!parsed.success) {
        const path = parsed.error.issues[0]?.path.join(".");
        throw invalid(path ? `model request.${path} is invalid` : "model request is invalid");
      }
      const request = parsed.data;
      const adapter = adapters.get(request.providerId);
      if (!adapter) throw new ServiceError("not_found", `no adapter for provider '${request.providerId}'`);
      const model = Object.hasOwn(adapter.models, request.modelId) ? adapter.models[request.modelId] : undefined;
      if (!model) throw new ServiceError("not_found", `provider '${request.providerId}' does not serve model '${request.modelId}'`);

      const scope = { requestId: request.requestId, providerId: request.providerId, modelId: request.modelId };
      try {
        const reply = await adapter.generate(
          {
            upstreamModel: model.upstreamModel, messages: request.messages, maxOutputTokens: request.maxOutputTokens,
            disableThinking: model.disableThinking ?? false,
          },
          AbortSignal.timeout(timeoutMs),
        );
        const response = toResponse(request, model, reply);
        if (isTruncated(reply, request.maxOutputTokens)) throw new TruncatedReplyError(response.usage);
        return response;
      } catch (error) {
        if (error instanceof ProviderError) {
          deps.logger?.warn("model_gateway.provider_failed", {
            ...scope, status: error.status, retryable: error.retryable, reason: error.message,
          });
        }
        throw error;
      }
    },
  };
}

/** In millionths of a US dollar, rounded up. */
export function costOf(price: ModelPrice, inputTokens: number, outputTokens: number): number {
  return Math.ceil(
    (inputTokens * price.inputUsdMicrosPerMillionTokens + outputTokens * price.outputUsdMicrosPerMillionTokens) /
      MICROS_PER_MILLION_TOKENS,
  );
}

function toResponse(request: ModelRequest, model: AdapterModel, reply: AdapterReply): ModelResponse {
  const { price } = model;
  const provider = request.providerId;
  const overhead = model.messageOverheadTokens ?? DEFAULT_MESSAGE_OVERHEAD_TOKENS;
  const inputTokens = reportedTokens(reply.inputTokens, provider) ?? promptEstimate(request, overhead);
  const outputTokens = reportedTokens(reply.outputTokens, provider) ?? request.maxOutputTokens;
  const costUsdMicros = costOf(price, inputTokens, outputTokens);
  const response = ModelGatewaySchemas.generate.response.safeParse({
    version: request.version,
    projectId: request.projectId,
    runId: request.runId,
    requestId: request.requestId,
    modelId: request.modelId,
    providerId: request.providerId,
    text: reply.text,
    usage: { inputTokens, outputTokens, costUsdMicros },
  });
  if (!response.success) {
    const path = response.error.issues[0]?.path.join(".") ?? "body";
    throw new ProviderError(provider, true, null, `${provider} returned a response outside the contract (${path})`);
  }
  return response.data;
}

/** Without a finish reason, only a reported count can tell: the estimate used for a missing one is the limit itself. */
function isTruncated({ finishReason, outputTokens }: AdapterReply, maxOutputTokens: number): boolean {
  if (typeof finishReason === "string") return finishReason === "length";
  return typeof outputTokens === "number" && outputTokens >= maxOutputTokens;
}

/** A reported count, null when absent. A count that is present but not a non-negative integer is a contract breach. */
function reportedTokens(value: unknown, provider: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new ProviderError(provider, true, null, `${provider} reported an invalid token count`);
}

function promptEstimate(request: ModelRequest, messageOverheadTokens: number): number {
  const encoder = new TextEncoder();
  return request.messages.reduce(
    (sum, message) => sum + encoder.encode(message.content).byteLength + messageOverheadTokens,
    0,
  );
}

/** In the first choice, or beside `response` in the legacy shape of Workers AI. */
function finishReasonOf(body: Record<string, unknown>): unknown {
  const choices = Array.isArray(body.choices) ? body.choices : [];
  return (choices[0] as { finish_reason?: unknown } | null | undefined)?.finish_reason ?? body.finish_reason;
}

function usageOf(body: Record<string, unknown>): { inputTokens: unknown; outputTokens: unknown } {
  const usage = typeof body.usage === "object" && body.usage !== null ? body.usage as Record<string, unknown> : {};
  return { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens };
}

// ------------------------------------------------------------------------------- Workers AI

export function workersAiAdapter(providerId: string, ai: Ai, models: Readonly<Record<string, AdapterModel>>): ModelAdapter {
  return {
    providerId,
    models,
    async generate(call, signal) {
      let output: unknown;
      try {
        output = await abortable(
          (ai.run as (model: string, input: unknown) => Promise<unknown>)(call.upstreamModel, {
            messages: call.messages,
            max_tokens: call.maxOutputTokens,
            ...(call.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}),
          }),
          signal,
          providerId,
        );
      } catch {
        // The binding reports capacity limits, outages and unknown models as thrown errors without
        // a stable status. Nothing of the thrown value is kept, whatever its type: its message and
        // even its (mutable) name could carry input or credentials. Only our own signal decides
        // whether this was a timeout.
        throw new ProviderError(providerId, true, null, signal.aborted ? `${providerId} timed out` : `${providerId} call failed`);
      }
      const body = typeof output === "object" && output !== null ? output as Record<string, unknown> : {};
      const text = workersAiText(output);
      const reply = { text: text ?? "", finishReason: finishReasonOf(body), ...usageOf(body) };
      // A cut answer may have no text at all: the gateway still needs its usage.
      if (text === null && !isTruncated(reply, call.maxOutputTokens)) throw new ProviderError(providerId, true, null, `${providerId} returned no text`);
      return reply;
    },
  };
}

// ---------------------------------------------------------------------- OpenAI-compatible

export interface OpenAiCompatibleConfig {
  readonly providerId: string;
  /** HTTPS base URL; requests go to `${baseUrl}/chat/completions`. */
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly models: Readonly<Record<string, AdapterModel>>;
  readonly fetcher?: Fetcher;
}

/** Variable (base URL) and secret (API key) that configure the OpenAI-compatible adapter. */
export interface OpenAiCompatibleEnv {
  readonly MODEL_GATEWAY_OPENAI_BASE_URL?: string;
  readonly MODEL_GATEWAY_OPENAI_API_KEY?: string;
}

export function openAiCompatibleAdapterFromEnv(
  env: OpenAiCompatibleEnv,
  providerId: string,
  models: Readonly<Record<string, AdapterModel>>,
  fetcher?: Fetcher,
): ModelAdapter {
  const baseUrl = env.MODEL_GATEWAY_OPENAI_BASE_URL?.trim();
  const apiKey = env.MODEL_GATEWAY_OPENAI_API_KEY;
  if (!baseUrl) throw new ConfigError("MODEL_GATEWAY_OPENAI_BASE_URL is not configured");
  if (!apiKey) throw new ConfigError("MODEL_GATEWAY_OPENAI_API_KEY is not configured");
  return openAiCompatibleAdapter({ providerId, baseUrl, apiKey, models, ...(fetcher ? { fetcher } : {}) });
}

export function openAiCompatibleAdapter(config: OpenAiCompatibleConfig): ModelAdapter {
  const endpoint = chatCompletionsUrl(config.baseUrl);
  if (config.apiKey.length === 0 || /\s/.test(config.apiKey)) throw new ConfigError("OpenAI-compatible API key is empty or malformed");
  const { providerId, apiKey } = config;
  const fetcher: Fetcher = config.fetcher ?? ((url, init) => fetch(url, init));

  return {
    providerId,
    models: config.models,
    async generate(call, signal) {
      let response: Response;
      try {
        response = await fetcher(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: call.upstreamModel, messages: call.messages, max_tokens: call.maxOutputTokens }),
          // Never follow a redirect: it could carry the key to another host. Workers reject "error" by
          // default, so a 3xx comes back as is and fails the `response.ok` check below.
          redirect: "manual",
          signal,
        });
      } catch {
        throw new ProviderError(providerId, true, null, signal.aborted ? `${providerId} timed out` : `${providerId} unreachable`);
      }
      if (!response.ok) {
        await discard(response.body);
        throw new ProviderError(providerId, isRetryableStatus(response.status), response.status, `${providerId} answered ${response.status}`);
      }
      const body = await readJson(response, providerId, signal);
      const choices = Array.isArray(body.choices) ? body.choices : [];
      const message = (choices[0] as { message?: { content?: unknown } } | undefined)?.message;
      const text = typeof message?.content === "string" ? message.content : null;
      const reply = { text: text ?? "", finishReason: finishReasonOf(body), ...usageOf(body) };
      if (text === null && !isTruncated(reply, call.maxOutputTokens)) throw new ProviderError(providerId, true, response.status, `${providerId} returned no text`);
      return reply;
    },
  };
}

function chatCompletionsUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConfigError("OpenAI-compatible base URL is not a valid URL");
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new ConfigError("OpenAI-compatible base URL must be https without credentials, query or fragment");
  }
  return url.origin + url.pathname.replace(/\/+$/, "") + "/chat/completions";
}

class ResponseTooLarge extends Error {}

/** Cancels an unread body. A failing cancel must not replace the typed error being raised. */
async function discard(body: ReadableStream | null): Promise<void> {
  await body?.cancel().catch(() => undefined);
}

/** Reads the body as UTF-8, cancelling the stream once it passes `limit` bytes, with or without a content-length. */
async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readJson(response: Response, provider: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await discard(response.body);
    throw new ProviderError(provider, true, response.status, `${provider} response is too large`);
  }
  let raw: string;
  try {
    raw = await readLimited(response, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLarge) throw new ProviderError(provider, true, response.status, `${provider} response is too large`);
    throw new ProviderError(provider, true, response.status, signal.aborted ? `${provider} timed out` : `${provider} body could not be read`);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new ProviderError(provider, true, response.status, `${provider} returned invalid JSON`);
  }
  return typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
}
