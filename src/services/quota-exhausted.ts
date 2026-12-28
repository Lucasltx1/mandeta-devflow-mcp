/**
 * Quota fallback: an agent family that ran out of tokens reports when its quota resets. Its held
 * tasks go back to the queue and everything it still owes moves to an eligible agent, or waits for
 * it when there is none. Unlike a lease expiry, nothing has to time out first.
 */
import { configuredBearers } from "../auth";
import type { AppEnv } from "../env";
import { containsCredential } from "../indexing/filter";
import { logger } from "../logger";
import { agentId, invalid, optString, reqInt } from "./errors";
import { ensureAgentProfiles, getAgentProfile, rebalanceTasks, type AgentProfile, type RebalanceResult } from "./rebalancer";
import { agentFamily } from "./tiers";
import type { CoordinatorApi } from "./workflow";

const log = logger.child({ component: "quota-exhausted" });

/** Longest provider quota period is monthly; anything later is a unit mistake. */
export const MAX_COOLDOWN_MS = 31 * 24 * 60 * 60 * 1000;
export const MAX_QUOTA_ERROR = 500;
export const MAX_QUOTA_ERROR_INPUT = 20_000;
export const OMITTED_QUOTA_ERROR = "[omitted: the message contained a credential]";

export interface QuotaExhaustedReport {
  readonly profile: AgentProfile;
  /** Tasks the family was working on, now PENDING. */
  readonly releasedTaskIds: number[];
  readonly moved: RebalanceResult["moved"];
  /** Tasks no available agent can take: they stay queued for the family. */
  readonly waiting: RebalanceResult["unassignable"];
}

/** A provider message is not under the agent's control, so a credential in it is dropped, not refused. */
function storableError(env: AppEnv, value: unknown): string | null {
  const message = optString(value, "error", MAX_QUOTA_ERROR_INPUT)?.trim() ?? "";
  if (message === "") return null;
  if (containsCredential(message) || configuredBearers(env).some((bearer) => message.includes(bearer))) return OMITTED_QUOTA_ERROR;
  return message.slice(0, MAX_QUOTA_ERROR);
}

export async function reportQuotaExhausted(
  env: AppEnv,
  coord: CoordinatorApi,
  input: { agent: unknown; cooldown_until: unknown; error?: unknown },
): Promise<QuotaExhaustedReport> {
  const family = agentFamily(agentId(input.agent));
  if (family === "") throw invalid("agent must name a family");
  const now = Date.now();
  const cooldownUntil = reqInt(input.cooldown_until, "cooldown_until (ms)", now + 1, now + MAX_COOLDOWN_MS);
  const quotaError = storableError(env, input.error);
  await ensureAgentProfiles(env);

  const heldByFamily = "status = 'IN_PROGRESS' AND (claimed_by = ?1 OR substr(claimed_by, 1, length(?1) + 1) IN (?1 || ':', ?1 || '.'))";
  // One transaction: the family never looks available while its tasks are back in the queue.
  const [held] = await env.DB.batch<{ id: number; claimed_by: string }>([
    env.DB.prepare(`SELECT id, claimed_by FROM tasks WHERE ${heldByFamily}`).bind(family),
    env.DB.prepare(
      `UPDATE tasks SET status = 'PENDING', claimed_by = NULL, lease_expires_at = NULL, assignee = COALESCE(assignee, ?1), updated_at = ?2
        WHERE ${heldByFamily}`,
    ).bind(family, now),
    env.DB.prepare(
      `INSERT INTO agent_profiles (agent_id, display_name, quota_status, cooldown_until, last_quota_error, updated_at)
       VALUES (?1, ?1, 'exhausted', ?2, ?3, ?4)
       ON CONFLICT(agent_id) DO UPDATE SET quota_status = excluded.quota_status, cooldown_until = excluded.cooldown_until,
         last_quota_error = excluded.last_quota_error, updated_at = excluded.updated_at`,
    ).bind(family, cooldownUntil, quotaError, now),
  ]);
  const released = held?.results ?? [];

  for (const { id, claimed_by: agent } of released) {
    try {
      await coord.releaseTaskFileLocks({ taskId: id, agent });
    } catch (error) {
      // The task is already released; the coordinator expires remaining locks on their own TTL.
      log.warn("quota.lock_cleanup_failed", { taskId: id, error });
    }
  }

  // If this fails the tasks are still PENDING: repeating the report or rebalance_tasks moves them.
  const { moved, unassignable } = await rebalanceTasks(env, { from_agent: family });
  const profile = await getAgentProfile(env, family);
  if (profile === null) throw new Error(`profile '${family}' missing after upsert`);
  log.info("agent.quota_exhausted", { agent: family, cooldownUntil, released: released.length, moved: moved.length, waiting: unassignable.length });
  return { profile, releasedTaskIds: released.map((t) => t.id), moved, waiting: unassignable };
}
