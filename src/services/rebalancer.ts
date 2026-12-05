/**
 * Agent profiles, quotas and task redistribution (docs/SPEC.md "Requisitos funcionais" 2).
 *
 * rebalance_tasks moves PENDING/BLOCKED, unclaimed tasks away from agents that are not
 * `available` (or from an explicit `from_agent`) to the available agent whose capabilities include
 * the task kind, preferring the lowest open-task load, then the lowest priority_order. IN_PROGRESS
 * tasks are never moved: their lease must expire (or be handed off) first. A heavy task only goes
 * to a heavy agent (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)").
 */
import { logger } from "../logger";
import { ServiceError, agentId, invalid, oneOf, parseJsonArray, reqInt } from "./errors";
import { AGENT_TIERS, DEFAULT_TIERS, agentFamily, canTake, type AgentTier } from "./tiers";
import { getProject, getTaskById, toTask, type Task, type TaskKind, type TaskRow, type WorkflowEnv } from "./workflow";

const log = logger.child({ component: "rebalancer" });

export const QUOTA_STATUSES = ["available", "throttled", "exhausted"] as const;
export type QuotaStatus = (typeof QUOTA_STATUSES)[number];

export interface AgentProfile {
  readonly agentId: string;
  readonly displayName: string;
  readonly capabilities: string[];
  readonly quotaStatus: QuotaStatus;
  readonly tier: AgentTier;
  readonly maxContextTokens: number | null;
  readonly priorityOrder: number;
  readonly updatedAt: number;
}

/** Declarative defaults, inserted only when missing (INSERT OR IGNORE): user edits always win. */
export const DEFAULT_AGENT_PROFILES: readonly Omit<AgentProfile, "quotaStatus" | "updatedAt">[] = [
  { agentId: "claude", displayName: "Claude", capabilities: ["build", "test", "ui", "review"], tier: DEFAULT_TIERS["claude"]!, maxContextTokens: 200_000, priorityOrder: 10 },
  { agentId: "codex", displayName: "Codex", capabilities: ["build", "test", "review"], tier: DEFAULT_TIERS["codex"]!, maxContextTokens: 200_000, priorityOrder: 20 },
  { agentId: "antigravity", displayName: "Antigravity", capabilities: ["ui", "docs", "build"], tier: DEFAULT_TIERS["antigravity"]!, maxContextTokens: 1_000_000, priorityOrder: 30 },
];

interface ProfileRow {
  agent_id: string;
  display_name: string;
  capabilities_json: string;
  quota_status: QuotaStatus;
  tier: AgentTier;
  max_context_tokens: number | null;
  priority_order: number;
  updated_at: number;
}

const toProfile = (r: ProfileRow): AgentProfile => ({
  agentId: r.agent_id,
  displayName: r.display_name,
  capabilities: parseJsonArray<string>(r.capabilities_json),
  quotaStatus: r.quota_status,
  tier: r.tier,
  maxContextTokens: r.max_context_tokens,
  priorityOrder: r.priority_order,
  updatedAt: r.updated_at,
});

export async function ensureAgentProfiles(env: Pick<WorkflowEnv, "DB">): Promise<void> {
  await env.DB.batch(
    DEFAULT_AGENT_PROFILES.map((p) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO agent_profiles (agent_id, display_name, capabilities_json, max_context_tokens, priority_order, tier)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      ).bind(p.agentId, p.displayName, JSON.stringify(p.capabilities), p.maxContextTokens, p.priorityOrder, p.tier),
    ),
  );
}

export async function listAgentProfiles(env: Pick<WorkflowEnv, "DB">): Promise<AgentProfile[]> {
  await ensureAgentProfiles(env);
  const { results } = await env.DB.prepare("SELECT * FROM agent_profiles ORDER BY priority_order, agent_id").all<ProfileRow>();
  return results.map(toProfile);
}

export async function getAgentProfile(env: Pick<WorkflowEnv, "DB">, id: string): Promise<AgentProfile | null> {
  await ensureAgentProfiles(env);
  const row = await env.DB.prepare("SELECT * FROM agent_profiles WHERE agent_id = ?1").bind(id).first<ProfileRow>();
  return row === null ? null : toProfile(row);
}

// ---------------------------------------------------------------------------------------------
// Planning (pure, exported for tests)
// ---------------------------------------------------------------------------------------------

export interface TaskMove {
  readonly taskId: number;
  readonly projectId: number;
  readonly seq: number;
  readonly title: string;
  readonly kind: TaskKind;
  readonly from: string | null;
  readonly to: string;
}

export interface RebalancePlan {
  readonly moves: TaskMove[];
  /** Tasks that needed a new agent but no available agent has the capability. */
  readonly unassignable: { taskId: number; seq: number; kind: TaskKind; from: string | null }[];
}

/** Top-level agent of a subagent id (`claude:tests` → `claude`). */
const rootAgent = (id: string): string => id.split(/[:.]/)[0] ?? id;

/** Open-task count per root agent (non-COMPLETE tasks). */
export function agentLoad(tasks: readonly Task[], profiles: readonly AgentProfile[]): Map<string, number> {
  const load = new Map<string, number>(profiles.map((p) => [p.agentId, 0]));
  for (const t of tasks) {
    if (t.assignee !== null && t.status !== "COMPLETE") load.set(rootAgent(t.assignee), (load.get(rootAgent(t.assignee)) ?? 0) + 1);
  }
  return load;
}

/** Best available agent for `task`: has the capability and the tier for its weight, is not the current owner, lowest load then priority. */
export function pickTarget(
  task: Task,
  profiles: readonly AgentProfile[],
  load: ReadonlyMap<string, number>,
  toAgent?: string,
): AgentProfile | undefined {
  const from = task.assignee === null ? null : rootAgent(task.assignee);
  return profiles
    .filter((p) => p.quotaStatus === "available" && p.agentId !== from && p.capabilities.includes(task.kind) && canTake(p.tier, task.weight))
    .filter((p) => toAgent === undefined || p.agentId === toAgent)
    .sort((a, b) => (load.get(a.agentId) ?? 0) - (load.get(b.agentId) ?? 0) || a.priorityOrder - b.priorityOrder)[0];
}

export function planRebalance(
  tasks: readonly Task[],
  profiles: readonly AgentProfile[],
  options: { fromAgent?: string; toAgent?: string } = {},
): RebalancePlan {
  const byId = new Map(profiles.map((p) => [p.agentId, p]));
  const load = agentLoad(tasks, profiles);

  const needsMove = (t: Task): boolean => {
    if ((t.status !== "PENDING" && t.status !== "BLOCKED") || t.claimedBy !== null) return false;
    if (t.assignee === null) return options.fromAgent === undefined;
    const owner = rootAgent(t.assignee);
    if (options.fromAgent !== undefined) return owner === options.fromAgent;
    return byId.get(owner)?.quotaStatus !== "available";
  };

  const moves: TaskMove[] = [];
  const unassignable: RebalancePlan["unassignable"] = [];
  for (const t of tasks.filter(needsMove)) {
    const from = t.assignee === null ? null : rootAgent(t.assignee);
    const target = pickTarget(t, profiles, load, options.toAgent);
    if (target === undefined) {
      unassignable.push({ taskId: t.id, seq: t.seq, kind: t.kind, from });
      continue;
    }
    moves.push({ taskId: t.id, projectId: t.projectId, seq: t.seq, title: t.title, kind: t.kind, from: t.assignee, to: target.agentId });
    load.set(target.agentId, (load.get(target.agentId) ?? 0) + 1);
    if (from !== null) load.set(from, Math.max(0, (load.get(from) ?? 0) - 1));
  }
  return { moves, unassignable };
}

// ---------------------------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------------------------

async function loadOpenTasks(env: WorkflowEnv, projectId: number | null): Promise<Task[]> {
  const stmt =
    projectId === null
      ? env.DB.prepare("SELECT * FROM tasks WHERE status <> 'COMPLETE' ORDER BY project_id, seq_num")
      : env.DB.prepare("SELECT * FROM tasks WHERE project_id = ?1 AND status <> 'COMPLETE' ORDER BY seq_num").bind(projectId);
  const { results } = await stmt.all<TaskRow>();
  return results.map(toTask);
}

/**
 * Applies moves with an optimistic guard (still unclaimed, PENDING/BLOCKED, same assignee as
 * planned) and records a handoff for each move that actually happened.
 */
async function applyMoves(env: WorkflowEnv, moves: readonly TaskMove[], reason: string): Promise<TaskMove[]> {
  const applied: TaskMove[] = [];
  for (const move of moves) {
    const updated = await env.DB.prepare(
      `UPDATE tasks SET assignee = ?1, updated_at = ?2
        WHERE id = ?3 AND claimed_by IS NULL AND status IN ('PENDING', 'BLOCKED') AND assignee IS ?4 RETURNING id`,
    )
      .bind(move.to, Date.now(), move.taskId, move.from)
      .first<{ id: number }>();
    if (updated === null) {
      log.info("rebalance.move_skipped_concurrent_change", { taskId: move.taskId });
      continue;
    }
    await env.DB.prepare(
      `INSERT INTO task_handoffs (task_id, from_agent, to_agent, summary, files_touched_json, kind) VALUES (?1, ?2, ?3, ?4, '[]', 'rebalance')`,
    )
      .bind(move.taskId, move.from ?? "unassigned", move.to, reason)
      .run();
    applied.push(move);
  }
  return applied;
}

export interface RebalanceResult {
  readonly dryRun: boolean;
  readonly moved: TaskMove[];
  readonly unassignable: RebalancePlan["unassignable"];
}

export async function rebalanceTasks(
  env: WorkflowEnv,
  input: { project_slug?: unknown; from_agent?: unknown; to_agent?: unknown; dry_run?: unknown } = {},
): Promise<RebalanceResult> {
  const fromAgent = input.from_agent === undefined ? undefined : rootAgent(agentId(input.from_agent, "from_agent"));
  const toAgent = input.to_agent === undefined ? undefined : agentId(input.to_agent, "to_agent");
  const projectId = input.project_slug === undefined ? null : (await getProject(env, input.project_slug)).id;
  const profiles = await listAgentProfiles(env);
  if (toAgent !== undefined) {
    const target = profiles.find((p) => p.agentId === toAgent);
    if (target === undefined) throw new ServiceError("not_found", `agent '${toAgent}' has no profile`);
    if (target.quotaStatus !== "available") throw new ServiceError("conflict", `agent '${toAgent}' is ${target.quotaStatus}`);
  }
  const plan = planRebalance(await loadOpenTasks(env, projectId), profiles, {
    ...(fromAgent === undefined ? {} : { fromAgent }),
    ...(toAgent === undefined ? {} : { toAgent }),
  });
  if (input.dry_run === true) return { dryRun: true, moved: plan.moves, unassignable: plan.unassignable };
  const reason = fromAgent === undefined ? "Redistribuição automática por cota/capacidade" : `Redistribuição: tarefas de '${fromAgent}'`;
  const moved = await applyMoves(env, plan.moves, reason);
  log.info("rebalance.applied", { moved: moved.length, planned: plan.moves.length, unassignable: plan.unassignable.length });
  return { dryRun: false, moved, unassignable: plan.unassignable };
}

/** Reassigns one task: to `to_agent` if given, otherwise to the best available agent. */
export async function rebalanceTask(env: WorkflowEnv, input: { task_id: unknown; to_agent?: unknown }): Promise<TaskMove> {
  const task = await getTaskById(env, reqInt(input.task_id, "task_id", 1, Number.MAX_SAFE_INTEGER));
  if (task.claimedBy !== null || (task.status !== "PENDING" && task.status !== "BLOCKED")) {
    throw new ServiceError("conflict", `task ${task.seq} is ${task.status}${task.claimedBy === null ? "" : ` (claimed by ${task.claimedBy})`}`);
  }
  const toAgent = input.to_agent === undefined ? undefined : agentId(input.to_agent, "to_agent");
  const profiles = await listAgentProfiles(env);
  const target = pickTarget(task, profiles, agentLoad(await loadOpenTasks(env, task.projectId), profiles), toAgent);
  if (target === undefined) {
    throw new ServiceError(
      "conflict",
      toAgent === undefined
        ? `no available agent can take a ${task.weight} '${task.kind}' task`
        : `'${toAgent}' is unavailable, lacks '${task.kind}', cannot take a ${task.weight} task or already owns the task`,
    );
  }
  const move: TaskMove = {
    taskId: task.id, projectId: task.projectId, seq: task.seq, title: task.title, kind: task.kind, from: task.assignee, to: target.agentId,
  };
  const [applied] = await applyMoves(env, [move], "Reatribuição manual");
  if (applied === undefined) throw new ServiceError("conflict", `task ${task.seq} changed concurrently; retry`);
  return applied;
}

/** set_agent_quota: upserts the profile status; with `rebalance`, moves that agent's open tasks. */
export async function setAgentQuota(
  env: WorkflowEnv,
  input: { agent_id: unknown; quota_status: unknown; rebalance?: unknown },
): Promise<{ profile: AgentProfile; rebalance: RebalanceResult | null }> {
  const id = agentId(input.agent_id, "agent_id");
  const quota = oneOf(input.quota_status, "quota_status", QUOTA_STATUSES);
  if (input.rebalance === true && quota === "available") throw invalid("rebalance=true only makes sense when the agent is not available");
  await ensureAgentProfiles(env);
  await env.DB.prepare(
    `INSERT INTO agent_profiles (agent_id, display_name, quota_status, updated_at) VALUES (?1, ?1, ?2, ?3)
     ON CONFLICT(agent_id) DO UPDATE SET quota_status = excluded.quota_status, updated_at = excluded.updated_at`,
  )
    .bind(id, quota, Date.now())
    .run();
  const profile = await getAgentProfile(env, id);
  if (profile === null) throw new Error(`profile '${id}' missing after upsert`);
  log.info("agent.quota_set", { agent: id, quota });
  if (input.rebalance !== true) return { profile, rebalance: null };
  return { profile, rebalance: await rebalanceTasks(env, { from_agent: id }) };
}

/** set_agent_tier (operator): sets the tier of an agent family (`claude:x` → `claude`). */
export async function setAgentTier(env: WorkflowEnv, input: { agent_id: unknown; tier: unknown }): Promise<AgentProfile> {
  const id = agentFamily(agentId(input.agent_id, "agent_id"));
  const tier = oneOf(input.tier, "tier", AGENT_TIERS);
  await ensureAgentProfiles(env);
  await env.DB.prepare(
    `INSERT INTO agent_profiles (agent_id, display_name, tier, updated_at, tier_set_at) VALUES (?1, ?1, ?2, ?3, ?3)
     ON CONFLICT(agent_id) DO UPDATE SET tier = excluded.tier, updated_at = excluded.updated_at, tier_set_at = excluded.tier_set_at`,
  )
    .bind(id, tier, Date.now())
    .run();
  const profile = await getAgentProfile(env, id);
  if (profile === null) throw new Error(`profile '${id}' missing after upsert`);
  log.info("agent.tier_set", { agent: id, tier });
  return profile;
}
