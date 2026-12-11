/**
 * Agent tiers and task weight (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)").
 *
 * heavy agents take any task and are the only ones allowed to review or split tasks; light and
 * probation agents take only light tasks. The tier belongs to the agent family (`claude:tests`
 * has claude's tier). An agent without a profile is on probation.
 *
 * Kept free of workflow/rebalancer imports so both can use it without an import cycle.
 */
import { ServiceError } from "./errors";

export const AGENT_TIERS = ["heavy", "light", "probation"] as const;
export type AgentTier = (typeof AGENT_TIERS)[number];
export const TASK_WEIGHTS = ["heavy", "light"] as const;
export type TaskWeight = (typeof TASK_WEIGHTS)[number];

/** Tiers of the built-in agents, used when their profile row does not exist yet. */
export const DEFAULT_TIERS: Readonly<Record<string, AgentTier>> = { claude: "heavy", codex: "heavy", antigravity: "light" };

/** `claude:tests` and `claude.reviewer` belong to the `claude` family. */
export function agentFamily(agent: string): string {
  return agent.split(/[:.]/, 1)[0] ?? agent;
}

export function canTake(tier: AgentTier, weight: TaskWeight): boolean {
  return tier === "heavy" || weight === "light";
}

export async function agentTier(env: { readonly DB: D1Database }, agent: string): Promise<AgentTier> {
  const family = agentFamily(agent);
  const row = await env.DB.prepare("SELECT tier FROM agent_profiles WHERE agent_id = ?1").bind(family).first<{ tier: AgentTier }>();
  return row?.tier ?? DEFAULT_TIERS[family] ?? "probation";
}

/** Upper bound on profile rows read at once; far above the families that exist. */
const MAX_PROFILES_SCANNED = 1_000;

/** Families whose tier is heavy: profile rows, plus built-in families that have no row yet. */
export async function heavyFamilies(env: { readonly DB: D1Database }): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT agent_id, tier FROM agent_profiles LIMIT ?1")
    .bind(MAX_PROFILES_SCANNED)
    .all<{ agent_id: string; tier: AgentTier }>();
  const tiers = new Map<string, AgentTier>(Object.entries(DEFAULT_TIERS));
  for (const row of results) tiers.set(row.agent_id, row.tier);
  return [...tiers].filter(([, tier]) => tier === "heavy").map(([family]) => family);
}

/** Throws forbidden unless `agent` may work on a task of `weight`. */
export async function assertCanTake(env: { readonly DB: D1Database }, agent: string, weight: TaskWeight, what: string): Promise<AgentTier> {
  const tier = await agentTier(env, agent);
  if (!canTake(tier, weight)) {
    throw new ServiceError("forbidden", `'${agent}' is ${tier} and cannot take ${what} (weight ${weight})`, { tier, weight });
  }
  return tier;
}

/** Throws forbidden unless `agent` belongs to a heavy family. */
export async function assertHeavy(env: { readonly DB: D1Database }, agent: string, action: string): Promise<void> {
  const tier = await agentTier(env, agent);
  if (tier !== "heavy") throw new ServiceError("forbidden", `only heavy agents can ${action}; '${agent}' is ${tier}`, { tier });
}
