/**
 * super-ai-model data models (devflow-cloud project super-ai-model, task 1).
 *
 * Each `parse*` function validates untrusted input (MCP arguments, D1 rows) and returns a frozen
 * object, so invalid data never reaches the cycle. The same rules are CHECK constraints in
 * migrations/0014_super_ai.sql. Timestamps are Unix epoch milliseconds.
 */
import {
  agentId,
  invalid,
  oneOf,
  optString,
  parseJsonArray,
  reqInt,
  reqString,
} from "../services/errors";

export const MAX_REVIEW_ROUNDS = 3;
export const MAX_DAILY_TOKEN_LIMIT = 100_000_000;
const MAX_TOKENS = Number.MAX_SAFE_INTEGER;
const MAX_TIMESTAMP = Number.MAX_SAFE_INTEGER;
const MAX_NAME = 200;
const MAX_URL = 2048;
const MAX_ETAG = 512;
const MAX_PROVIDER = 100;
const MAX_SUMMARY = 4000;
const MAX_TARGET_ID = 200;
const MAX_REVIEWERS = 10;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
// Whitespace and control characters: a URL carrying them is either malformed or smuggling a header.
/** `new URL` also takes `https:host`, which the CHECK constraint of external_sources refuses. */
const HTTPS_PREFIX_RE = /^https:\/\//i;
const UNSAFE_URL_CHARS_RE = /[\s\u0000-\u001f\u007f]/;

export const SOURCE_KINDS = ["rss", "github_release", "docs"] as const;
export const CYCLE_MODES = ["task", "idle_learning", "noop"] as const;
export const REVIEW_TARGET_TYPES = ["skill", "memory"] as const;
/** `rejected` is set only by the operator on an escalated loop (migration 0016). */
export const REVIEW_STATUSES = ["pending", "approved", "escalated", "rejected"] as const;

export type SourceKind = (typeof SOURCE_KINDS)[number];
export type CycleMode = (typeof CYCLE_MODES)[number];
export type ReviewTargetType = (typeof REVIEW_TARGET_TYPES)[number];
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export interface AgentBudget {
  readonly agentId: string;
  readonly dailyTokenLimit: number;
  readonly tokensUsedToday: number;
  readonly resetAt: number;
  readonly paused: boolean;
  /** When a reservation was first refused today for lack of budget; null after the daily reset. */
  readonly exhaustedAt: number | null;
}

export interface ExternalSource {
  readonly id: number | null;
  readonly name: string;
  readonly url: string;
  readonly kind: SourceKind;
  readonly lastEtag: string | null;
  readonly lastHash: string | null;
  readonly lastCheckedAt: number | null;
  readonly enabled: boolean;
}

export interface LearningCycle {
  readonly id: number | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly mode: CycleMode;
  readonly agentId: string;
  readonly provider: string | null;
  readonly tokensUsed: number;
  readonly resultSummary: string | null;
}

export interface ReviewLoop {
  readonly id: number | null;
  readonly targetType: ReviewTargetType;
  readonly targetId: string;
  readonly round: number;
  readonly maxRounds: number;
  readonly status: ReviewStatus;
  readonly reviewers: readonly string[];
  /** Agent whose work is under review (migration 0015); null only on rows created before it. */
  readonly authorAgent: string | null;
}

type Input = Readonly<Record<string, unknown>>;

function asRecord(value: unknown, what: string): Input {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${what} must be an object`);
  return value as Input;
}

function bool(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw invalid(`${field} must be a boolean`);
  return value;
}

function optId(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  return reqInt(value, field, 1, Number.MAX_SAFE_INTEGER);
}

function optTimestamp(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  return reqInt(value, field, 0, MAX_TIMESTAMP);
}

function optText(value: unknown, field: string, max: number): string | null {
  const text = optString(value, field, max);
  if (text !== null && text.trim() === "") throw invalid(`${field} must not be blank`);
  return text;
}

/** https only, with a host, no embedded credentials and no whitespace or control characters. */
export function httpsUrl(value: unknown, field = "url"): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL) {
    throw invalid(`${field} must be a URL of 1-${MAX_URL} characters`);
  }
  if (UNSAFE_URL_CHARS_RE.test(value)) throw invalid(`${field} must not contain whitespace or control characters`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalid(`${field} must be an absolute https URL`);
  }
  if (!HTTPS_PREFIX_RE.test(value) || parsed.protocol !== "https:" || parsed.hostname === "") throw invalid(`${field} must be an absolute https URL`);
  if (parsed.username !== "" || parsed.password !== "") throw invalid(`${field} must not embed credentials`);
  return value;
}

export function parseAgentBudget(value: unknown): AgentBudget {
  const input = asRecord(value, "agent budget");
  return Object.freeze({
    agentId: agentId(input.agentId, "agentId"),
    dailyTokenLimit: reqInt(input.dailyTokenLimit, "dailyTokenLimit", 0, MAX_DAILY_TOKEN_LIMIT),
    tokensUsedToday: reqInt(input.tokensUsedToday ?? 0, "tokensUsedToday", 0, MAX_TOKENS),
    resetAt: reqInt(input.resetAt, "resetAt", 0, MAX_TIMESTAMP),
    paused: bool(input.paused, "paused", false),
    exhaustedAt:
      input.exhaustedAt === undefined || input.exhaustedAt === null ? null : reqInt(input.exhaustedAt, "exhaustedAt", 0, MAX_TIMESTAMP),
  });
}

export const remainingTokens = (budget: AgentBudget): number =>
  Math.max(budget.dailyTokenLimit - budget.tokensUsedToday, 0);

export const isExhausted = (budget: AgentBudget): boolean => budget.tokensUsedToday >= budget.dailyTokenLimit;

export function parseExternalSource(value: unknown): ExternalSource {
  const input = asRecord(value, "external source");
  const lastHash = optString(input.lastHash, "lastHash", 64);
  if (lastHash !== null && !SHA256_HEX_RE.test(lastHash)) throw invalid("lastHash must be a lowercase sha256 hex digest");
  return Object.freeze({
    id: optId(input.id, "id"),
    name: reqString(input.name, "name", MAX_NAME),
    url: httpsUrl(input.url),
    kind: oneOf(input.kind, "kind", SOURCE_KINDS),
    lastEtag: optText(input.lastEtag, "lastEtag", MAX_ETAG),
    lastHash,
    lastCheckedAt: optTimestamp(input.lastCheckedAt, "lastCheckedAt"),
    enabled: bool(input.enabled, "enabled", true),
  });
}

export function parseLearningCycle(value: unknown): LearningCycle {
  const input = asRecord(value, "learning cycle");
  const startedAt = reqInt(input.startedAt, "startedAt", 0, MAX_TIMESTAMP);
  const finishedAt = optTimestamp(input.finishedAt, "finishedAt");
  if (finishedAt !== null && finishedAt < startedAt) throw invalid("finishedAt must not be earlier than startedAt");
  const mode = oneOf(input.mode, "mode", CYCLE_MODES);
  const tokensUsed = reqInt(input.tokensUsed ?? 0, "tokensUsed", 0, MAX_TOKENS);
  if (mode === "noop" && tokensUsed !== 0) throw invalid("a noop cycle must not use tokens");
  return Object.freeze({
    id: optId(input.id, "id"),
    startedAt,
    finishedAt,
    mode,
    agentId: agentId(input.agentId, "agentId"),
    provider: optText(input.provider, "provider", MAX_PROVIDER),
    tokensUsed,
    resultSummary: optText(input.resultSummary, "resultSummary", MAX_SUMMARY),
  });
}

export function parseReviewLoop(value: unknown): ReviewLoop {
  const input = asRecord(value, "review loop");
  const maxRounds = reqInt(input.maxRounds ?? MAX_REVIEW_ROUNDS, "maxRounds", 1, MAX_REVIEW_ROUNDS);
  const round = reqInt(input.round ?? 0, "round", 0, maxRounds);
  const rawReviewers = input.reviewers ?? [];
  if (!Array.isArray(rawReviewers) || rawReviewers.length > MAX_REVIEWERS) {
    throw invalid(`reviewers must be an array of at most ${MAX_REVIEWERS} agents`);
  }
  const reviewers = rawReviewers.map((reviewer, i) => agentId(reviewer, `reviewers[${i}]`));
  if (new Set(reviewers).size !== reviewers.length) throw invalid("reviewers must not repeat an agent");
  return Object.freeze({
    id: optId(input.id, "id"),
    targetType: oneOf(input.targetType, "targetType", REVIEW_TARGET_TYPES),
    targetId: reqString(input.targetId, "targetId", MAX_TARGET_ID),
    round,
    maxRounds,
    status: oneOf(input.status ?? "pending", "status", REVIEW_STATUSES),
    reviewers: Object.freeze(reviewers),
    authorAgent: input.authorAgent === undefined || input.authorAgent === null ? null : agentId(input.authorAgent, "authorAgent"),
  });
}

/** D1 stores booleans as 0/1; anything else is corrupt data and is refused. */
function rowBool(value: unknown, field: string): boolean {
  if (value === 0 || value === 1) return value === 1;
  throw invalid(`${field} must be 0 or 1`);
}

type Row = Readonly<Record<string, unknown>>;

export const agentBudgetFromRow = (row: Row): AgentBudget =>
  parseAgentBudget({
    agentId: row.agent_id,
    dailyTokenLimit: row.daily_token_limit,
    tokensUsedToday: row.tokens_used_today,
    resetAt: row.reset_at,
    paused: rowBool(row.paused, "paused"),
    exhaustedAt: row.exhausted_at,
  });

export const externalSourceFromRow = (row: Row): ExternalSource =>
  parseExternalSource({
    id: row.id,
    name: row.name,
    url: row.url,
    kind: row.kind,
    lastEtag: row.last_etag,
    lastHash: row.last_hash,
    lastCheckedAt: row.last_checked_at,
    enabled: rowBool(row.enabled, "enabled"),
  });

export const learningCycleFromRow = (row: Row): LearningCycle =>
  parseLearningCycle({
    id: row.id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    mode: row.mode,
    agentId: row.agent_id,
    provider: row.provider,
    tokensUsed: row.tokens_used,
    resultSummary: row.result_summary,
  });

export const reviewLoopFromRow = (row: Row): ReviewLoop =>
  parseReviewLoop({
    id: row.id,
    targetType: row.target_type,
    targetId: row.target_id,
    round: row.round,
    maxRounds: row.max_rounds,
    status: row.status,
    reviewers: parseJsonArray(row.reviewers_json),
    authorAgent: row.author_agent,
  });
