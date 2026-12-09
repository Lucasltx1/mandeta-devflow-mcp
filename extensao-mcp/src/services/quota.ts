import type { AgentRow, WorkerEnv } from "../types";

export type Clock = () => Date;

export function quotaPeriod(clock: Clock = () => new Date()): string {
  return clock().toISOString().slice(0, 10);
}

export function effectiveQuota(row: AgentRow, period: string): number {
  return row.quota_period === null || row.quota_period < period ? 0 : row.used_quota;
}

/**
 * Copies the agent's day (used_quota, daily_quota) into the quotas history.
 * Batch it right after the statement that changed the agent: it only writes when that
 * statement changed a row, so a refused debit or update leaves the history untouched.
 * It only writes the request's own period: an agent still on an older (or, with a lagging
 * clock, newer) period is not copied, so a past day's row is never rewritten.
 */
export function recordQuotaHistory(db: D1Database, agentId: string, period: string): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO quotas (agent_id, period, used, daily_limit)
    SELECT id, quota_period, used_quota, daily_quota FROM agents
    WHERE id = ?1 AND quota_period = ?2 AND changes() = 1
    ON CONFLICT(agent_id, period) DO UPDATE SET used = excluded.used, daily_limit = excluded.daily_limit
  `).bind(agentId, period);
}

export async function resetDailyQuota(env: WorkerEnv, clock?: Clock): Promise<void> {
  const period = quotaPeriod(clock);
  await env.DB.prepare(`
    UPDATE agents SET used_quota = 0, quota_period = ?1
    WHERE quota_period IS NULL OR quota_period < ?1
  `).bind(period).run();
  await env.STATE.put("quota_period", period);
}
