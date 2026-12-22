/**
 * Authoritative budget of V3 runs (docs/adr/ADR-005-authoritative-budget.md), in `v3_budget_runs`.
 *
 * A run reserves its worst case before spending, records what it may have spent before each model
 * call, and settles to the real usage at the end. Every change is one SQL statement, and D1 runs
 * writes one at a time, so concurrent reservations cannot add up to more than the limit.
 *
 * The limit is cumulative: it does not renew by day. A reservation that was never closed lapses after
 * RESERVATION_TTL_MS; from then on it charges only its recorded spend. That is worked out when the
 * balance is read, so nothing has to run for it to happen.
 *
 * Callers authorize the project first; every statement is limited to it.
 */
import { z } from "zod";
import { BudgetPolicySchema, ExecutionGatewaySchemas } from "../contracts/v3";
import { invalid, ServiceError } from "./errors";

/** Longer than any run may live (ADR-006: 2 hours), so a reservation cannot lapse under a live run. */
export const RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;

const amountSchema = z.strictObject({
  tokens: BudgetPolicySchema.shape.maxTokensPerRun,
  costUsdMicros: BudgetPolicySchema.shape.maxCostUsdMicrosPerRun,
});
const scopeSchema = ExecutionGatewaySchemas.status.response.pick({ projectId: true, runId: true });

export type BudgetAmount = z.infer<typeof amountSchema>;
export type BudgetScope = z.infer<typeof scopeSchema>;

export interface RunBudget extends BudgetScope {
  readonly reserved: BudgetAmount;
  readonly spent: BudgetAmount;
  /** `lapsed`: never closed, and past its expiry. */
  readonly status: "reserved" | "lapsed" | "settled" | "released";
}

interface BudgetRow {
  project_id: string;
  run_id: string;
  reserved_tokens: number;
  reserved_cost_usd_micros: number;
  spent_tokens: number;
  spent_cost_usd_micros: number;
  outcome: "settled" | "released" | null;
  expires_at: number;
}

/** What a project's runs charge now. ?1 is the project and ?2 the current time. */
const CHARGED = `
  SELECT
    COALESCE(SUM(CASE WHEN outcome IS NULL AND expires_at > ?2
      THEN MAX(reserved_tokens, spent_tokens) ELSE spent_tokens END), 0) AS tokens,
    COALESCE(SUM(CASE WHEN outcome IS NULL AND expires_at > ?2
      THEN MAX(reserved_cost_usd_micros, spent_cost_usd_micros) ELSE spent_cost_usd_micros END), 0) AS cost
  FROM v3_budget_runs WHERE project_id = ?1`;

function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw invalid(`invalid ${label}`);
  return result.data;
}

const sameAmount = (a: BudgetAmount, b: BudgetAmount): boolean => a.tokens === b.tokens && a.costUsdMicros === b.costUsdMicros;

function toRunBudget(row: BudgetRow, now: number): RunBudget {
  return {
    projectId: row.project_id,
    runId: row.run_id,
    reserved: { tokens: row.reserved_tokens, costUsdMicros: row.reserved_cost_usd_micros },
    spent: { tokens: row.spent_tokens, costUsdMicros: row.spent_cost_usd_micros },
    status: row.outcome ?? (row.expires_at > now ? "reserved" : "lapsed"),
  };
}

const selectRun = (db: D1Database, scope: BudgetScope): D1PreparedStatement =>
  db.prepare("SELECT * FROM v3_budget_runs WHERE project_id = ?1 AND run_id = ?2").bind(scope.projectId, scope.runId);

/** Runs one change and reads the run back in the same transaction. */
async function change(db: D1Database, scope: BudgetScope, statement: D1PreparedStatement, now: number): Promise<RunBudget | null> {
  const [, read] = await db.batch<BudgetRow>([statement, selectRun(db, scope)]);
  const row = read?.results[0];
  return row === undefined ? null : toRunBudget(row, now);
}

/** What the project may still reserve. Zero in both when either limit has already been exceeded. */
export async function remainingBudget(db: D1Database, projectId: string, limit: BudgetAmount, now = Date.now()): Promise<BudgetAmount> {
  const project = parse(scopeSchema.shape.projectId, projectId, "project ID");
  const { tokens, costUsdMicros } = parse(amountSchema, limit, "budget limit");
  const charged = await db.prepare(CHARGED).bind(project, now).first<{ tokens: number; cost: number }>();
  if (charged === null) throw new Error("budget query returned no row");
  if (charged.tokens > tokens || charged.cost > costUsdMicros) return { tokens: 0, costUsdMicros: 0 };
  return { tokens: tokens - charged.tokens, costUsdMicros: costUsdMicros - charged.cost };
}

/**
 * Reserves the worst case of one run. Repeating it with the same amount returns the same
 * reservation. Refused when the balance does not cover it, and for a run that is already closed.
 */
export async function reserveBudget(
  db: D1Database, scope: BudgetScope, amount: BudgetAmount, limit: BudgetAmount, now = Date.now(),
): Promise<RunBudget> {
  const run = parse(scopeSchema, scope, "budget scope");
  const wanted = parse(amountSchema, amount, "budget amount");
  const max = parse(amountSchema, limit, "budget limit");
  if (wanted.tokens === 0) throw invalid("a reservation needs at least one token");
  const entry = await change(db, run, db.prepare(`
    INSERT INTO v3_budget_runs (project_id, run_id, reserved_tokens, reserved_cost_usd_micros, created_at, expires_at)
    SELECT ?1, ?3, ?4, ?5, ?2, ?6 FROM (${CHARGED}) AS charged
    WHERE charged.tokens + ?4 <= ?7 AND charged.cost + ?5 <= ?8
    ON CONFLICT (project_id, run_id) DO NOTHING
  `).bind(run.projectId, now, run.runId, wanted.tokens, wanted.costUsdMicros, now + RESERVATION_TTL_MS, max.tokens, max.costUsdMicros), now);
  if (entry === null) throw new ServiceError("conflict", "project budget does not cover this run", { reason: "budget_exceeded" });
  if (entry.status !== "reserved") throw closed();
  if (!sameAmount(entry.reserved, wanted)) {
    throw new ServiceError("conflict", "run already reserved a different amount", { reason: "reservation_mismatch" });
  }
  return entry;
}

const closed = (): ServiceError => new ServiceError("conflict", "run has no open budget reservation", { reason: "reservation_closed" });

/**
 * Changes the total the run may have spent so far from `previous` to `spent`. Record the worst case
 * before calling a model and the real usage after it: if the caller dies in between, the worst case
 * stays charged. Do not call the model when this is refused.
 *
 * `previous` is what the caller believes is recorded. If another attempt changed it meanwhile, the
 * write is refused, so a late answer cannot lower what a newer attempt recorded. The amount is not
 * checked against the reservation, because real usage may exceed it: the caller keeps its worst case
 * within what it reserved.
 */
export async function recordSpend(
  db: D1Database, scope: BudgetScope, previous: BudgetAmount, spent: BudgetAmount, now = Date.now(),
): Promise<RunBudget> {
  const run = parse(scopeSchema, scope, "budget scope");
  const from = parse(amountSchema, previous, "previous budget amount");
  const total = parse(amountSchema, spent, "budget amount");
  const entry = await change(db, run, db.prepare(`
    UPDATE v3_budget_runs SET spent_tokens = ?3, spent_cost_usd_micros = ?4
    WHERE project_id = ?1 AND run_id = ?2 AND outcome IS NULL AND expires_at > ?5
      AND spent_tokens = ?6 AND spent_cost_usd_micros = ?7
  `).bind(run.projectId, run.runId, total.tokens, total.costUsdMicros, now, from.tokens, from.costUsdMicros), now);
  if (entry?.status !== "reserved") throw closed();
  if (!sameAmount(entry.spent, total)) {
    throw new ServiceError("conflict", "recorded spend changed meanwhile", { reason: "spend_changed" });
  }
  return entry;
}

/**
 * Closes the run with its real usage, even above the reservation, and frees the rest. Real usage is
 * never dropped: it is also accepted after the reservation lapsed or was released.
 */
export async function settleBudget(db: D1Database, scope: BudgetScope, usage: BudgetAmount, now = Date.now()): Promise<RunBudget> {
  const run = parse(scopeSchema, scope, "budget scope");
  const total = parse(amountSchema, usage, "budget amount");
  const entry = await change(db, run, db.prepare(`
    UPDATE v3_budget_runs SET spent_tokens = ?3, spent_cost_usd_micros = ?4, outcome = 'settled', closed_at = ?5
    WHERE project_id = ?1 AND run_id = ?2 AND (outcome IS NULL OR outcome = 'released')
  `).bind(run.projectId, run.runId, total.tokens, total.costUsdMicros, now), now);
  if (entry === null) throw new ServiceError("not_found", "run has no budget reservation");
  if (!sameAmount(entry.spent, total)) {
    throw new ServiceError("conflict", "run was already settled with a different usage", { reason: "settlement_mismatch" });
  }
  return entry;
}

/**
 * Closes the run keeping only its recorded spend. For a run that never reserved, it leaves a closed
 * entry, so a reservation that arrives late is refused. A settled run is returned unchanged.
 */
export async function releaseBudget(db: D1Database, scope: BudgetScope, now = Date.now()): Promise<RunBudget> {
  const run = parse(scopeSchema, scope, "budget scope");
  const entry = await change(db, run, db.prepare(`
    INSERT INTO v3_budget_runs
      (project_id, run_id, reserved_tokens, reserved_cost_usd_micros, outcome, created_at, expires_at, closed_at)
    VALUES (?1, ?2, 0, 0, 'released', ?3, ?3, ?3)
    ON CONFLICT (project_id, run_id) DO UPDATE SET outcome = 'released', closed_at = ?3 WHERE outcome IS NULL
  `).bind(run.projectId, run.runId, now), now);
  if (entry === null) throw new Error("budget release returned no row");
  return entry;
}
