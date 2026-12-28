/** Restores quota reports whose cooldown expired and retries work waiting for an eligible family. */
import type { AppEnv } from "../env";
import { logger } from "../logger";
import { rebalanceTasks, type RebalanceResult } from "./rebalancer";

const log = logger.child({ component: "wake-agents" });

export interface WakeAgentsResult {
  readonly restored: string[];
  readonly rebalance: RebalanceResult;
}

export async function wakeAgents(env: AppEnv, now = Date.now()): Promise<WakeAgentsResult> {
  const { results } = await env.DB.prepare(
    `UPDATE agent_profiles
        SET quota_status = 'available', cooldown_until = NULL, last_quota_error = NULL, updated_at = ?1
      WHERE quota_status = 'exhausted' AND cooldown_until IS NOT NULL AND cooldown_until <= ?1
      RETURNING agent_id`,
  ).bind(now).all<{ agent_id: string }>();
  const restored = results.map(({ agent_id }) => agent_id);
  // Keep quota state untouched here: profile reads normally expire stale throttles as a side effect.
  // Retrying every tick also recovers tasks if an earlier rebalance failed after restoring a quota.
  const rebalance = await rebalanceTasks(env, { preserveQuotaStatuses: true });
  log.info("agent.wakeup.done", { restored: restored.length, moved: rebalance.moved.length, unassignable: rebalance.unassignable.length });
  return { restored, rebalance };
}
