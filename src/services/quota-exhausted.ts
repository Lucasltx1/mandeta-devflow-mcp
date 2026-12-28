/**
 * Quota fallback: an agent family that ran out of tokens reports when its quota resets. Its held
 * tasks go back to the queue and everything it still owes moves to an eligible agent, or waits for
 * it when there is none. Unlike a lease expiry, nothing has to time out first.
 */
import type { AppEnv } from "../env";
import { logger } from "../logger";
import { agentId, invalid, optString, reqInt } from "./errors";
import { ensureAgentProfiles, getAgentProfile, rebalanceTasks, type AgentProfile, type RebalanceResult, type TaskMove } from "./rebalancer";
import { agentFamily } from "./tiers";
import type { CoordinatorApi } from "./workflow";

const log = logger.child({ component: "quota-exhausted" });

/** Longest provider quota period is monthly; anything later is a unit mistake. */
export const MAX_COOLDOWN_MS = 31 * 24 * 60 * 60 * 1000;
export const MAX_QUOTA_ERROR_INPUT = 20_000;
/** Attempts to place tasks whose chosen agent became unavailable before the move was written. */
const MAX_REROUTE_ROUNDS = 3;
/** What last_quota_error may hold, by the first pattern the provider message matches. */
const QUOTA_ERROR_PATTERNS = [
  ["usage_limit", /usage limit|quota|billing/i],
  ["rate_limit", /rate.?limit|too many requests|\b429\b/i],
] as const;
export type QuotaErrorCategory = (typeof QUOTA_ERROR_PATTERNS)[number][0] | "unknown";

export interface QuotaExhaustedReport {
  readonly profile: AgentProfile;
  /** Tasks the family was working on, now PENDING. */
  readonly releasedTaskIds: number[];
  readonly moved: RebalanceResult["moved"];
  /** Tasks left in the family's queue: no available agent, tied to it by their PR, or every re-routing attempt lost a race. */
  readonly waiting: RebalanceResult["unassignable"];
  /** False when old file locks may still block the new holders: repeat the report to retry. */
  readonly locksReleased: boolean;
}

/**
 * Only a category is kept: a provider message may carry a credential in a format no filter knows,
 * and whatever is stored also stays in the database backups.
 */
function quotaErrorCategory(value: unknown): QuotaErrorCategory | null {
  const message = optString(value, "error", MAX_QUOTA_ERROR_INPUT)?.trim() ?? "";
  if (message === "") return null;
  return QUOTA_ERROR_PATTERNS.find(([, pattern]) => pattern.test(message))?.[0] ?? "unknown";
}

/**
 * Drops every lock the family still has on a task it no longer holds, including those a previous
 * report failed to drop. The coordinator keeps the locks of tasks that are still held.
 */
async function releaseFamilyLocks(coord: CoordinatorApi, family: string): Promise<boolean> {
  try {
    const locks = (await coord.listFileLocks()).filter((lock) => agentFamily(lock.holderAgent) === family);
    const holders = new Map(locks.flatMap(({ taskId, holderAgent: agent }) => (taskId === null ? [] : [[`${taskId} ${agent}`, { taskId, agent }] as const])));
    for (const holder of holders.values()) await coord.releaseTaskFileLocks(holder);
    return true;
  } catch (error) {
    // The tasks are already released; remaining locks also expire on their own TTL.
    log.warn("quota.lock_cleanup_failed", { agent: family, error });
    return false;
  }
}

async function rerouteTasks(env: AppEnv, family: string): Promise<Pick<QuotaExhaustedReport, "moved" | "waiting">> {
  const moved: TaskMove[] = [];
  for (let round = 1; round <= MAX_REROUTE_ROUNDS; round += 1) {
    const result = await rebalanceTasks(env, { from_agent: family });
    moved.push(...result.moved);
    if (result.skipped === 0) return { moved, waiting: result.unassignable };
  }
  // Out of attempts: whatever could still move is also waiting. A repeated report tries again.
  const left = await rebalanceTasks(env, { from_agent: family, dry_run: true });
  const movable = left.moved.map(({ taskId, seq, kind, from }) => ({ taskId, seq, kind, from }));
  return { moved, waiting: [...left.unassignable, ...movable] };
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
  const quotaError = quotaErrorCategory(input.error);
  await ensureAgentProfiles(env);

  const heldByFamily = "status = 'IN_PROGRESS' AND (claimed_by = ?1 OR substr(claimed_by, 1, length(?1) + 1) IN (?1 || ':', ?1 || '.'))";
  // One transaction: the family never looks available while its tasks are back in the queue.
  const [freed] = await env.DB.batch<{ id: number }>([
    env.DB.prepare(
      `UPDATE tasks SET status = 'PENDING', claimed_by = NULL, lease_expires_at = NULL, assignee = COALESCE(assignee, ?1), updated_at = ?2
        WHERE ${heldByFamily} RETURNING id`,
    ).bind(family, now),
    env.DB.prepare(
      `INSERT INTO agent_profiles (agent_id, display_name, quota_status, cooldown_until, last_quota_error, updated_at)
       VALUES (?1, ?1, 'exhausted', ?2, ?3, ?4)
       ON CONFLICT(agent_id) DO UPDATE SET quota_status = excluded.quota_status, cooldown_until = excluded.cooldown_until,
         last_quota_error = excluded.last_quota_error, updated_at = excluded.updated_at`,
    ).bind(family, cooldownUntil, quotaError, now),
  ]);
  const released = freed?.results ?? [];

  const locksReleased = await releaseFamilyLocks(coord, family);
  // If this fails the tasks are still PENDING: repeating the report or rebalance_tasks moves them.
  const { moved, waiting } = await rerouteTasks(env, family);
  const profile = await getAgentProfile(env, family);
  if (profile === null) throw new Error(`profile '${family}' missing after upsert`);
  log.info("agent.quota_exhausted", { agent: family, cooldownUntil, released: released.length, moved: moved.length, waiting: waiting.length, locksReleased });
  return { profile, releasedTaskIds: released.map((t) => t.id), moved, waiting, locksReleased };
}
