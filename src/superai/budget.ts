/**
 * Daily token budget per agent (super-ai-model task 2), stored in `agent_budgets`.
 *
 * A call reserves its worst case before reaching any provider and settles to the real usage
 * afterwards, so concurrent calls cannot overspend: the reservation is one conditional UPDATE
 * (`tokens_used_today + n <= daily_token_limit`), atomic in D1. The day resets at 00:00 UTC.
 */
import { ServiceError, agentId as validAgentId, reqInt } from "../services/errors";
import { MAX_DAILY_TOKEN_LIMIT, agentBudgetFromRow, type AgentBudget } from "./models";

const DAY_MS = 86_400_000;
/** Largest single reservation: bounds a request's worst case far below any daily limit overflow. */
export const MAX_RESERVATION = 1_000_000;

/** First instant of the next UTC day after `now`. */
export const nextUtcMidnight = (now: number): number => (Math.floor(now / DAY_MS) + 1) * DAY_MS;

export type BudgetBlock = "exhausted" | "paused";

export class BudgetExceededError extends ServiceError {
  override readonly name = "BudgetExceededError";
  constructor(
    readonly agent: string,
    readonly reason: BudgetBlock,
    /** True only for the first refusal of the day for lack of budget: the one to alert on. */
    readonly firstExhaustion = false,
  ) {
    super(
      "conflict",
      reason === "paused"
        ? `token budget of ${agent} is paused`
        : `daily token budget of ${agent} would be exceeded; it resets at 00:00 UTC`,
      { reason },
    );
  }
}

export interface Reservation {
  readonly agentId: string;
  readonly tokens: number;
  /** The budget day it belongs to (its reset_at): a settlement after midnight must not touch the new day. */
  readonly resetAt: number;
}

/**
 * Creates the budget row on first use and starts a new day when `reset_at` has passed.
 * Both statements are idempotent, so concurrent callers converge on the same state.
 */
function prepareDay(db: D1Database, agent: string, now: number, defaultLimit: number): D1PreparedStatement[] {
  return [
    db
      .prepare("INSERT OR IGNORE INTO agent_budgets (agent_id, daily_token_limit, reset_at) VALUES (?1, ?2, ?3)")
      .bind(agent, defaultLimit, nextUtcMidnight(now)),
    db
      .prepare("UPDATE agent_budgets SET tokens_used_today = 0, exhausted_at = NULL, reset_at = ?2 WHERE agent_id = ?1 AND reset_at <= ?3")
      .bind(agent, nextUtcMidnight(now), now),
  ];
}

async function ensureAgent(db: D1Database, agent: string): Promise<void> {
  const row = await db.prepare("SELECT 1 FROM agent_profiles WHERE agent_id = ?1").bind(agent).first();
  if (row === null) throw new ServiceError("not_found", `agent ${agent} is not registered`);
}

/** Current budget, after applying the daily reset; creates it with `defaultLimit` on first use. */
export async function getBudget(db: D1Database, agent: unknown, now: number, defaultLimit: number): Promise<AgentBudget> {
  const id = validAgentId(agent, "agentId");
  const limit = reqInt(defaultLimit, "defaultLimit", 0, MAX_DAILY_TOKEN_LIMIT);
  await ensureAgent(db, id);
  const results = await db.batch([
    ...prepareDay(db, id, now, limit),
    db.prepare("SELECT * FROM agent_budgets WHERE agent_id = ?1").bind(id),
  ]);
  const row = results[2]?.results[0] as Record<string, unknown> | undefined;
  if (row === undefined) throw new ServiceError("not_found", `agent ${id} has no budget`);
  return agentBudgetFromRow(row);
}

/** Reserves `tokens` or throws BudgetExceededError without changing anything. */
export async function reserveTokens(
  db: D1Database,
  agent: unknown,
  tokens: unknown,
  now: number,
  defaultLimit: number,
): Promise<Reservation> {
  const id = validAgentId(agent, "agentId");
  const amount = reqInt(tokens, "tokens", 1, MAX_RESERVATION);
  const limit = reqInt(defaultLimit, "defaultLimit", 0, MAX_DAILY_TOKEN_LIMIT);
  await ensureAgent(db, id);
  const results = await db.batch([
    ...prepareDay(db, id, now, limit),
    db
      .prepare(
        `UPDATE agent_budgets SET tokens_used_today = tokens_used_today + ?2
         WHERE agent_id = ?1 AND paused = 0 AND tokens_used_today + ?2 <= daily_token_limit
         RETURNING reset_at`,
      )
      .bind(id, amount),
    db.prepare("SELECT paused FROM agent_budgets WHERE agent_id = ?1").bind(id),
  ]);
  const reserved = results[2]?.results[0] as { reset_at: number } | undefined;
  if (reserved !== undefined) return Object.freeze({ agentId: id, tokens: amount, resetAt: reserved.reset_at });
  const paused = (results[3]?.results[0] as { paused?: unknown } | undefined)?.paused === 1;
  if (paused) throw new BudgetExceededError(id, "paused");
  // Marks the day as exhausted; only the caller that sets the mark reports the first exhaustion.
  const marked = await db
    .prepare("UPDATE agent_budgets SET exhausted_at = ?2 WHERE agent_id = ?1 AND exhausted_at IS NULL RETURNING agent_id")
    .bind(id, now)
    .first();
  throw new BudgetExceededError(id, "exhausted", marked !== null);
}

/**
 * Why `agent` must not spend tokens now, or null: paused by the operator, or out of budget for the
 * rest of the UTC day (a reservation was refused). The cron checks it to pause the agent's cycle.
 */
export async function budgetBlock(db: D1Database, agent: unknown, now: number, defaultLimit: number): Promise<BudgetBlock | null> {
  const budget = await getBudget(db, agent, now, defaultLimit);
  if (budget.paused) return "paused";
  return budget.exhaustedAt === null ? null : "exhausted";
}

/**
 * Replaces a reservation with what was really used (0 when no provider answered). Real usage may
 * exceed the reservation; it is still counted, so the next reservation sees the true total. Once the
 * day of the reservation is over its usage was already reset, so there is nothing left to replace.
 */
export async function settleReservation(db: D1Database, reservation: Reservation, usedTokens: number): Promise<void> {
  const used = reqInt(usedTokens, "usedTokens", 0, Number.MAX_SAFE_INTEGER);
  await db
    .prepare(
      "UPDATE agent_budgets SET tokens_used_today = MAX(tokens_used_today - ?2 + ?3, 0) WHERE agent_id = ?1 AND reset_at = ?4",
    )
    .bind(reservation.agentId, reservation.tokens, used, reservation.resetAt)
    .run();
}
