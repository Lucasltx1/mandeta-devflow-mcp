import type { AgentRow, WorkerEnv } from "../types";

export type Clock = () => Date;

export function quotaPeriod(clock: Clock = () => new Date()): string {
  return clock().toISOString().slice(0, 10);
}

export function effectiveQuota(row: AgentRow, period: string): number {
  return row.quota_period === null || row.quota_period < period ? 0 : row.used_quota;
}

export async function resetDailyQuota(env: WorkerEnv, clock?: Clock): Promise<void> {
  const period = quotaPeriod(clock);
  await env.DB.prepare(`
    UPDATE agents SET used_quota = 0, quota_period = ?1
    WHERE quota_period IS NULL OR quota_period < ?1
  `).bind(period).run();
  await env.STATE.put("quota_period", period);
}
