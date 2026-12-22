/**
 * Work time per agent family: from claim_task to the delivery in complete_task (docs/SPEC.md
 * "Confiabilidade por agente"). It includes whatever the agent waited for in between, such as an
 * operator's approval, so routing uses it only to tell clearly slow families apart.
 */
import { agentFamily, type TaskWeight } from "./tiers";

/** Runs per family and weight that count: the latest ones, so an old slow period fades. */
const RECENT_RUNS = 20;
/** Deliveries read in total: bounds the rows each routing decision costs in D1. */
const MAX_RUNS_READ = 500;
const MIN_RUNS = 3;
const SLOW_FACTOR = 3;
/** Floor for the fastest median: a family that claims only when the work is done looks instant. */
const MIN_BASELINE_MS = 10 * 60 * 1000;

export interface WorkTime {
  readonly runs: number;
  readonly medianMs: number | null;
}

export type FamilyWorkTime = Readonly<Record<TaskWeight, WorkTime>>;

const UNMEASURED: WorkTime = { runs: 0, medianMs: null };
export const NO_WORK_TIME: FamilyWorkTime = { light: UNMEASURED, heavy: UNMEASURED };

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : Math.round(((sorted[middle - 1] ?? 0) + upper) / 2);
}

/**
 * Records a delivery. Runs in the same batch as the UPDATE that finishes the task and before it, while
 * the lease is still on the row: time without a live lease is not work time.
 */
export function recordRunStatement(db: D1Database, taskId: number, agent: string, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO task_runs (task_id, agent_family, weight, started_at, finished_at)
       SELECT id, ?2, weight, claimed_at, max(claimed_at, ?3) FROM tasks
        WHERE id = ?1 AND status = 'IN_PROGRESS' AND claimed_by = ?4 AND claimed_at IS NOT NULL AND lease_expires_at > ?3`,
    )
    .bind(taskId, agentFamily(agent), now, agent);
}

export async function workTimes(db: D1Database): Promise<Map<string, FamilyWorkTime>> {
  const { results } = await db
    .prepare(
      `SELECT family, weight, ms FROM (
         SELECT agent_family AS family, weight, finished_at - started_at AS ms,
                ROW_NUMBER() OVER (PARTITION BY agent_family, weight ORDER BY id DESC) AS position
           FROM (SELECT * FROM task_runs ORDER BY id DESC LIMIT ?2))
       WHERE position <= ?1`,
    )
    .bind(RECENT_RUNS, MAX_RUNS_READ)
    .all<{ family: string; weight: TaskWeight; ms: number }>();
  const samples = new Map<string, Record<TaskWeight, number[]>>();
  for (const { family, weight, ms } of results) {
    const entry = samples.get(family) ?? { light: [], heavy: [] };
    entry[weight].push(ms);
    samples.set(family, entry);
  }
  const summarize = (ms: readonly number[]): WorkTime => (ms.length === 0 ? UNMEASURED : { runs: ms.length, medianMs: median(ms) });
  return new Map([...samples].map(([family, entry]) => [family, { light: summarize(entry.light), heavy: summarize(entry.heavy) }]));
}

/** Which of these candidates are clearly slower than the fastest one. Too few runs never count against a family. */
export function slowFamilies(
  candidates: readonly { readonly agentId: string; readonly workTime?: FamilyWorkTime }[],
  weight: TaskWeight,
): Set<string> {
  const measured = candidates.flatMap(({ agentId, workTime = NO_WORK_TIME }) => {
    const { runs, medianMs } = workTime[weight];
    return medianMs === null || runs < MIN_RUNS ? [] : [{ agentId, medianMs }];
  });
  const limit = SLOW_FACTOR * Math.max(MIN_BASELINE_MS, Math.min(...measured.map((m) => m.medianMs)));
  return new Set(measured.filter((m) => m.medianMs > limit).map((m) => m.agentId));
}
