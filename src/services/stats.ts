/**
 * Reliability metrics per agent family (docs/SPEC.md "Confiabilidade por agente", task 20).
 *
 * - reviewed: tasks implemented by the family on which review_task recorded a verdict (reviewed_at);
 * - first-round approval: reviewed tasks that are COMPLETE with review_rounds = 0;
 * - automatic demotion to probation below 50% first-round approval with 10+ reviewed tasks;
 * - promotion is never automatic: agent_stats only flags who is eligible (>= 10 reviewed and
 *   >= 80%), and the operator applies it with set_agent_tier;
 * - demotion and eligibility count only reviews since the family's tier was last set
 *   (agent_profiles.tier_set_at), so a manual promotion is not undone by the old history.
 */
import { logger } from "../logger";
import { agentId } from "./errors";
import { NO_WORK_TIME, workTimes, type FamilyWorkTime } from "./latency";
import { DEFAULT_AGENT_PROFILES, ensureAgentProfiles } from "./rebalancer";
import { agentFamily, agentTier, type AgentTier } from "./tiers";
import type { WorkflowEnv } from "./workflow";

const log = logger.child({ component: "stats" });

export const MIN_REVIEWED_FOR_TIER_CHANGE = 10;
export const DEMOTION_BELOW_RATE = 0.5;
export const PROMOTION_MIN_RATE = 0.8;

export interface AgentStats {
  readonly agent: string;
  readonly tier: AgentTier;
  readonly tasksCompleted: number;
  readonly tasksReviewed: number;
  readonly firstRoundApproved: number;
  /** null when nothing was reviewed yet (no division by zero). */
  readonly firstRoundApprovalRate: number | null;
  readonly avgReviewRounds: number | null;
  readonly leaseExpiredHandoffs: number;
  readonly skillsRevoked: number;
  /** Median time from claim to delivery over the latest runs, per task weight. */
  readonly workTime: FamilyWorkTime;
  /** Reviews since the tier was last set (all history when it never was): base of the two flags. */
  readonly reviewedSinceTierSet: number;
  readonly firstRoundSinceTierSet: number;
  readonly eligibleForPromotion: boolean;
  readonly belowDemotionThreshold: boolean;
}

interface Counters {
  completed: number;
  reviewed: number;
  firstRound: number;
  rounds: number;
  leaseExpired: number;
  skillsRevoked: number;
  reviewedRecent: number;
  firstRoundRecent: number;
}

const zero = (): Counters => ({
  completed: 0,
  reviewed: 0,
  firstRound: 0,
  rounds: 0,
  leaseExpired: 0,
  skillsRevoked: 0,
  reviewedRecent: 0,
  firstRoundRecent: 0,
});

/** SQL twin of agentFamily(): the part before the first ':' or '.'. */
const familySql = (col: string): string =>
  `CASE WHEN instr(${col}, ':') = 0 AND instr(${col}, '.') = 0 THEN ${col}
        WHEN instr(${col}, ':') = 0 THEN substr(${col}, 1, instr(${col}, '.') - 1)
        WHEN instr(${col}, '.') = 0 THEN substr(${col}, 1, instr(${col}, ':') - 1)
        ELSE substr(${col}, 1, min(instr(${col}, ':'), instr(${col}, '.')) - 1) END`;

/** Rows are grouped by family (claude:tests counts for claude); the window starts at tier_set_at. */
async function collect(env: WorkflowEnv): Promise<Map<string, Counters>> {
  const byFamily = new Map<string, Counters>();
  const add = (agent: string, patch: Partial<Counters>): void => {
    const family = agentFamily(agent);
    const c = byFamily.get(family) ?? zero();
    for (const [k, v] of Object.entries(patch) as [keyof Counters, number][]) c[k] += v ?? 0;
    byFamily.set(family, c);
  };
  const [tasks, handoffs, skills, profiles] = await env.DB.batch([
    env.DB.prepare(
      `WITH t AS (
         SELECT ${familySql("COALESCE(implemented_by, assignee)")} AS family, status, review_rounds, reviewed_at
           FROM tasks WHERE COALESCE(implemented_by, assignee) IS NOT NULL)
       SELECT t.family AS agent,
              SUM(t.status = 'COMPLETE') AS completed,
              SUM(t.reviewed_at IS NOT NULL) AS reviewed,
              SUM(t.reviewed_at IS NOT NULL AND t.status = 'COMPLETE' AND t.review_rounds = 0) AS first_round,
              SUM(CASE WHEN t.reviewed_at IS NOT NULL THEN t.review_rounds ELSE 0 END) AS rounds,
              SUM(t.reviewed_at >= COALESCE(p.tier_set_at, 0)) AS reviewed_recent,
              SUM(t.reviewed_at >= COALESCE(p.tier_set_at, 0) AND t.status = 'COMPLETE' AND t.review_rounds = 0) AS first_round_recent
         FROM t LEFT JOIN agent_profiles p ON p.agent_id = t.family
        GROUP BY t.family`,
    ),
    env.DB.prepare("SELECT from_agent AS agent, count(*) AS n FROM task_handoffs WHERE kind = 'lease_expired' GROUP BY 1"),
    env.DB.prepare("SELECT author_agent AS agent, count(*) AS n FROM skills WHERE status = 'REVOKED' AND COALESCE(revoked_by, '') <> 'system' GROUP BY 1"),
    env.DB.prepare("SELECT agent_id AS agent FROM agent_profiles"),
  ]);
  type TaskAgg = {
    agent: string;
    completed: number;
    reviewed: number;
    first_round: number;
    rounds: number;
    reviewed_recent: number | null;
    first_round_recent: number | null;
  };
  for (const r of (tasks?.results ?? []) as TaskAgg[]) {
    add(r.agent, {
      completed: r.completed,
      reviewed: r.reviewed,
      firstRound: r.first_round,
      rounds: r.rounds,
      reviewedRecent: r.reviewed_recent ?? 0,
      firstRoundRecent: r.first_round_recent ?? 0,
    });
  }
  for (const r of (handoffs?.results ?? []) as { agent: string; n: number }[]) add(r.agent, { leaseExpired: r.n });
  for (const r of (skills?.results ?? []) as { agent: string; n: number }[]) add(r.agent, { skillsRevoked: r.n });
  for (const r of (profiles?.results ?? []) as { agent: string }[]) add(r.agent, {});
  // Built-in families without a row yet; agent_stats only reads, so it does not create them.
  for (const profile of DEFAULT_AGENT_PROFILES) add(profile.agentId, {});
  return byFamily;
}

function toStats(agent: string, tier: AgentTier, c: Counters, workTime: FamilyWorkTime): AgentStats {
  const rate = c.reviewed === 0 ? null : c.firstRound / c.reviewed;
  const enough = c.reviewedRecent >= MIN_REVIEWED_FOR_TIER_CHANGE;
  const recentRate = c.reviewedRecent === 0 ? null : c.firstRoundRecent / c.reviewedRecent;
  return {
    agent,
    tier,
    tasksCompleted: c.completed,
    tasksReviewed: c.reviewed,
    firstRoundApproved: c.firstRound,
    firstRoundApprovalRate: rate,
    avgReviewRounds: c.reviewed === 0 ? null : c.rounds / c.reviewed,
    leaseExpiredHandoffs: c.leaseExpired,
    skillsRevoked: c.skillsRevoked,
    workTime,
    reviewedSinceTierSet: c.reviewedRecent,
    firstRoundSinceTierSet: c.firstRoundRecent,
    eligibleForPromotion: enough && recentRate !== null && recentRate >= PROMOTION_MIN_RATE && tier !== "heavy",
    belowDemotionThreshold: enough && recentRate !== null && recentRate < DEMOTION_BELOW_RATE,
  };
}

/** Metrics for every known family, or for one agent's family (zeros when it has no history). */
export async function agentStats(env: WorkflowEnv, input: { agent?: unknown } = {}): Promise<AgentStats[]> {
  const only = input.agent === undefined || input.agent === null ? null : agentFamily(agentId(input.agent));
  const [counters, times] = await Promise.all([collect(env), workTimes(env.DB)]);
  const families = only === null ? [...new Set([...counters.keys(), ...times.keys()])].sort() : [only];
  return Promise.all(families.map(async (f) => toStats(f, await agentTier(env, f), counters.get(f) ?? zero(), times.get(f) ?? NO_WORK_TIME)));
}

/**
 * Demotes the family of `agent` to probation when it is below the threshold. Only ever lowers the
 * tier; returns true when it changed. Called after every review verdict.
 *
 * Heavy families are only flagged (belowDemotionThreshold + a warning log): demoting one would take
 * away a reviewer and could stall every review. The operator decides with set_agent_tier.
 */
export async function enforceDemotion(env: WorkflowEnv, agent: string): Promise<boolean> {
  // The tier as the decision sees it: the demotion only applies if nobody changed it meanwhile.
  const family = agentFamily(agentId(agent));
  await ensureAgentProfiles(env);
  const before = await env.DB.prepare("SELECT tier, tier_set_at FROM agent_profiles WHERE agent_id = ?1")
    .bind(family)
    .first<{ tier: string; tier_set_at: number | null }>();
  const [stats] = await agentStats(env, { agent });
  if (stats === undefined || !stats.belowDemotionThreshold || stats.tier === "probation") return false;
  if (stats.tier === "heavy") {
    log.warn("stats.heavy_below_threshold", { agent: stats.agent, reviewed: stats.reviewedSinceTierSet, firstRound: stats.firstRoundSinceTierSet });
    return false;
  }
  // A family with no profile has no row to demote. A manual set since the first read restarted the
  // window the stats did not see.
  const seen = before ?? { tier: stats.tier, tier_set_at: null };
  if (seen.tier !== stats.tier) return false; // changed between the two reads
  const now = Date.now();
  const demoted = await env.DB.prepare(
    `UPDATE agent_profiles SET tier = 'probation', updated_at = ?1, tier_set_at = ?1
      WHERE agent_id = ?2 AND tier = ?3 AND tier_set_at IS ?4 RETURNING agent_id`,
  )
    .bind(now, family, seen.tier, seen.tier_set_at)
    .first<{ agent_id: string }>();
  if (demoted === null) {
    log.info("stats.demotion_skipped_concurrent_change", { agent: family });
    return false;
  }
  log.warn("stats.demoted", { agent: stats.agent, from: stats.tier, reviewed: stats.tasksReviewed, rate: stats.firstRoundApprovalRate });
  return true;
}
