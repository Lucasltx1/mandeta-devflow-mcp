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
  const { results: waitingFamilies } = await env.DB.prepare(
    "SELECT agent_id FROM agent_profiles WHERE quota_status = 'exhausted' AND cooldown_until > ?1 ORDER BY agent_id",
  ).bind(now).all<{ agent_id: string }>();
  const rebalances = await Promise.all(waitingFamilies.map(({ agent_id }) =>
    rebalanceTasks(env, { from_agent: agent_id, pending_only: true }),
  ));
  const rebalance: RebalanceResult = {
    dryRun: false,
    moved: rebalances.flatMap(({ moved }) => moved),
    skipped: rebalances.reduce((total, result) => total + result.skipped, 0),
    unassignable: rebalances.flatMap(({ unassignable }) => unassignable),
  };
  log.info("agent.wakeup.done", { restored: restored.length, moved: rebalance.moved.length, unassignable: rebalance.unassignable.length });
  return { restored, rebalance };
}
