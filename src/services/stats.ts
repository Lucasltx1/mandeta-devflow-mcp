/**
 * Reliability metrics per agent family (docs/SPEC.md "Confiabilidade por agente", task 20).
 *
 * - reviewed: tasks implemented by the family on which review_task recorded a verdict (reviewed_at);
 * - first-round approval: reviewed tasks that are COMPLETE with review_rounds = 0;
 * - automatic demotion to probation below 50% first-round approval with 10+ reviewed tasks;
 * - promotion is never automatic: agent_stats only flags who is eligible (>= 10 reviewed and
 *   >= 80%), and the operator applies it with set_agent_tier.
 */
import { logger } from "../logger";
import { agentId } from "./errors";
import { ensureAgentProfiles, setAgentTier } from "./rebalancer";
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
}

const zero = (): Counters => ({ completed: 0, reviewed: 0, firstRound: 0, rounds: 0, leaseExpired: 0, skillsRevoked: 0 });

/** Rows are grouped by raw agent id in SQL and folded by family here (claude:tests counts for claude). */
async function collect(env: WorkflowEnv): Promise<Map<string, Counters>> {
  await ensureAgentProfiles(env);
  const byFamily = new Map<string, Counters>();
  const add = (agent: string, patch: Partial<Counters>): void => {
    const family = agentFamily(agent);
    const c = byFamily.get(family) ?? zero();
    for (const [k, v] of Object.entries(patch) as [keyof Counters, number][]) c[k] += v ?? 0;
    byFamily.set(family, c);
  };
  const [tasks, handoffs, skills, profiles] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COALESCE(implemented_by, assignee) AS agent,
              SUM(status = 'COMPLETE') AS completed,
              SUM(reviewed_at IS NOT NULL) AS reviewed,
              SUM(reviewed_at IS NOT NULL AND status = 'COMPLETE' AND review_rounds = 0) AS first_round,
              SUM(CASE WHEN reviewed_at IS NOT NULL THEN review_rounds ELSE 0 END) AS rounds
         FROM tasks WHERE COALESCE(implemented_by, assignee) IS NOT NULL GROUP BY 1`,
    ),
    env.DB.prepare("SELECT from_agent AS agent, count(*) AS n FROM task_handoffs WHERE kind = 'lease_expired' GROUP BY 1"),
    env.DB.prepare("SELECT author_agent AS agent, count(*) AS n FROM skills WHERE status = 'REVOKED' AND COALESCE(revoked_by, '') <> 'system' GROUP BY 1"),
    env.DB.prepare("SELECT agent_id AS agent FROM agent_profiles"),
  ]);
  type TaskAgg = { agent: string; completed: number; reviewed: number; first_round: number; rounds: number };
  for (const r of (tasks?.results ?? []) as TaskAgg[]) {
    add(r.agent, { completed: r.completed, reviewed: r.reviewed, firstRound: r.first_round, rounds: r.rounds });
  }
  for (const r of (handoffs?.results ?? []) as { agent: string; n: number }[]) add(r.agent, { leaseExpired: r.n });
  for (const r of (skills?.results ?? []) as { agent: string; n: number }[]) add(r.agent, { skillsRevoked: r.n });
  for (const r of (profiles?.results ?? []) as { agent: string }[]) add(r.agent, {});
  return byFamily;
}

function toStats(agent: string, tier: AgentTier, c: Counters): AgentStats {
  const rate = c.reviewed === 0 ? null : c.firstRound / c.reviewed;
  const enough = c.reviewed >= MIN_REVIEWED_FOR_TIER_CHANGE;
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
    eligibleForPromotion: enough && rate !== null && rate >= PROMOTION_MIN_RATE && tier !== "heavy",
    belowDemotionThreshold: enough && rate !== null && rate < DEMOTION_BELOW_RATE,
  };
}

/** Metrics for every known family, or for one agent's family (zeros when it has no history). */
export async function agentStats(env: WorkflowEnv, input: { agent?: unknown } = {}): Promise<AgentStats[]> {
  const only = input.agent === undefined || input.agent === null ? null : agentFamily(agentId(input.agent));
  const counters = await collect(env);
  const families = only === null ? [...counters.keys()].sort() : [only];
  return Promise.all(families.map(async (f) => toStats(f, await agentTier(env, f), counters.get(f) ?? zero())));
}

/**
 * Demotes the family of `agent` to probation when it is below the threshold. Only ever lowers the
 * tier; returns true when it changed. Called after every review verdict.
 */
export async function enforceDemotion(env: WorkflowEnv, agent: string): Promise<boolean> {
  const [stats] = await agentStats(env, { agent });
  if (stats === undefined || !stats.belowDemotionThreshold || stats.tier === "probation") return false;
  await setAgentTier(env, { agent_id: stats.agent, tier: "probation" });
  log.warn("stats.demoted", { agent: stats.agent, from: stats.tier, reviewed: stats.tasksReviewed, rate: stats.firstRoundApprovalRate });
  return true;
}
