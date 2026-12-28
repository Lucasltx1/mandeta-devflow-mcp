/**
 * Agent profiles, quotas and task redistribution (docs/SPEC.md "Requisitos funcionais" 2).
 *
 * rebalance_tasks moves PENDING/BLOCKED, unclaimed tasks away from agents that are not
 * `available` (or from an explicit `from_agent`) to the available agent whose capabilities include
 * the task kind, preferring families with evidence of execution, then the lowest open-task load,
 * then those not clearly slower than the others, then the lowest priority_order. IN_PROGRESS tasks are never moved: their lease must
 * expire (or be handed off) first. A heavy task only goes to a heavy agent
 * (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)").
 */
import { logger } from "../logger";
import { ServiceError, agentId, invalid, oneOf, parseJsonArray, reqInt, reqString, stringArray } from "./errors";
import { slowFamilies, workTimes, type FamilyWorkTime } from "./latency";
import { suggestFromRouter, type RouterEnv, type RouterSuggestion } from "./router-client";
import { AGENT_TIERS, DEFAULT_TIERS, agentFamily, canTake, type AgentTier } from "./tiers";
import { getProject, getTaskById, projectStatus, unmetDependencies, toTask, type Task, type TaskKind, type TaskRow, type WorkflowEnv } from "./workflow";

const log = logger.child({ component: "rebalancer" });

export const AGENT_CAPABILITIES = ["build", "ui", "test", "review", "docs"] as const;
export const QUOTA_STATUSES = ["available", "throttled", "exhausted"] as const;
export type QuotaStatus = (typeof QUOTA_STATUSES)[number];

export interface AgentProfile {
  readonly agentId: string;
  readonly lastUsed?: number;
  /** Completed a task or has a live executor. Unset in the live queue, where every family is present. */
  readonly proven?: boolean;
  /** Set for routing: a clearly slower candidate loses a tie (latency.ts). */
  readonly workTime?: FamilyWorkTime;
  readonly displayName: string;
  readonly capabilities: string[];
  readonly quotaStatus: QuotaStatus;
  readonly tier: AgentTier;
  readonly maxContextTokens: number | null;
  readonly priorityOrder: number;
  readonly routingEnabled: boolean;
  /** When a reported quota resets (ms); null when nobody reported it. */
  readonly cooldownUntil?: number | null;
  readonly updatedAt: number;
}

/** Declarative defaults, inserted only when missing (INSERT OR IGNORE): user edits always win. */
export const DEFAULT_AGENT_PROFILES: readonly Omit<AgentProfile, "quotaStatus" | "updatedAt" | "routingEnabled">[] = [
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
  routing_enabled: number;
  cooldown_until: number | null;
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
  routingEnabled: r.routing_enabled === 1,
  cooldownUntil: r.cooldown_until,
  updatedAt: r.updated_at,
});

/**
 * A throttle (set by lease recovery when an agent runs out of tokens, or by the operator) lifts on
 * its own after this long; a claim or heartbeat by the family lifts it earlier. `exhausted` never
 * lifts by itself.
 */
export const THROTTLE_TTL_MS = 30 * 60 * 1000;

/** Seeds the default profiles and expires stale throttles; runs before every profile read. */
export async function ensureAgentProfiles(env: Pick<WorkflowEnv, "DB">, options: { expireThrottles?: boolean } = {}): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    ...DEFAULT_AGENT_PROFILES.map((p) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO agent_profiles (agent_id, display_name, capabilities_json, max_context_tokens, priority_order, tier)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      ).bind(p.agentId, p.displayName, JSON.stringify(p.capabilities), p.maxContextTokens, p.priorityOrder, p.tier),
    ),
    ...(options.expireThrottles === false ? [] : [env.DB.prepare(
      "UPDATE agent_profiles SET quota_status = 'available', updated_at = ?1 WHERE quota_status = 'throttled' AND updated_at <= ?2",
    ).bind(now, now - THROTTLE_TTL_MS)]),
  ]);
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
  readonly expectedUpdate?: number;
  readonly projectId: number;
  readonly seq: number;
  readonly title: string;
  readonly kind: TaskKind;
  readonly from: string | null;
  readonly to: string;
}

export interface RebalancePlan {
  readonly moves: TaskMove[];
  /** Tasks that needed a new agent but no available agent has the capability, or whose PR ties them to their owner. */
  readonly unassignable: { taskId: number; seq: number; kind: TaskKind; from: string | null }[];
}

/** Top-level agent of a subagent id (`claude:tests` → `claude`). */
const rootAgent = (id: string): string => id.split(/[:.]/)[0] ?? id;

/** Tasks each root agent still has to work on. In REVIEW the next step is the reviewer's, so it is not load. */
export function agentLoad(tasks: readonly Task[], profiles: readonly AgentProfile[]): Map<string, number> {
  const load = new Map<string, number>(profiles.map((p) => [p.agentId, 0]));
  for (const t of tasks) {
    if (t.assignee !== null && t.status !== "COMPLETE" && t.status !== "REVIEW") load.set(rootAgent(t.assignee), (load.get(rootAgent(t.assignee)) ?? 0) + 1);
  }
  return load;
}

export function routingAvailable(profile: AgentProfile): boolean {
  return profile.routingEnabled && profile.quotaStatus === "available";
}

function rankAgents(
  profiles: readonly AgentProfile[],
  load: ReadonlyMap<string, number>,
  capability: string,
  weight: Task["weight"],
): AgentProfile[] {
  const candidates = profiles.filter((p) => routingAvailable(p) && p.capabilities.includes(capability) && canTake(p.tier, weight));
  // Reviews are not timed, so the time spent building says nothing about them.
  const slow = capability === "review" ? new Set<string>() : slowFamilies(candidates, weight);
  return candidates.sort((a, b) => Number(b.proven ?? false) - Number(a.proven ?? false) || (load.get(a.agentId) ?? 0) - (load.get(b.agentId) ?? 0) || Number(slow.has(a.agentId)) - Number(slow.has(b.agentId)) || (a.lastUsed ?? 0) - (b.lastUsed ?? 0) || a.priorityOrder - b.priorityOrder || a.agentId.localeCompare(b.agentId));
}

/** Best available agent for `task`: has the capability and the tier for its weight, is not the current owner, lowest load then priority. */
export function pickTarget(
  task: Pick<Task, "files" | "assignee" | "kind" | "weight">,
  profiles: readonly AgentProfile[],
  load: ReadonlyMap<string, number>,
  toAgent?: string,
): AgentProfile | undefined {
  const from = task.assignee === null ? null : rootAgent(task.assignee);
  // The task schema has no `docs` kind. Treat an explicitly documentation-only file scope as the
  // docs capability so docs families can receive that work without becoming general builders.
  const docsOnly = task.kind === "build" && task.weight === "light" && task.files.length > 0 && task.files.every((path) =>
    !path.includes("..") && /^(?!\/)(?:[^/\\]+\/)*[^/\\]+\.mdx?$/i.test(path),
  );
  const eligible = profiles.filter((p) => p.agentId !== from && (toAgent === undefined || p.agentId === toAgent));
  const docs = docsOnly ? rankAgents(eligible, load, "docs", task.weight)[0] : undefined;
  if (docs?.proven) return docs;
  const general = rankAgents(eligible, load, task.kind, task.weight)[0];
  return general?.proven ? general : docs ?? general;
}

export const PRESENCE_MS = 90_000;
export const PICKUP_MS = 120_000;

export async function rotationProfiles(env: Pick<WorkflowEnv, "DB">): Promise<AgentProfile[]> {
  const [profiles, history] = await Promise.all([
    listAgentProfiles(env),
    env.DB.prepare("SELECT assignee, MAX(updated_at) AS last_used FROM tasks WHERE auto_routed = 1 AND assignee IS NOT NULL GROUP BY assignee")
      .all<{ assignee: string; last_used: number }>(),
  ]);
  const last = new Map(history.results.map(row => [row.assignee, row.last_used]));
  return profiles.map(p => ({ ...p, lastUsed: last.get(p.agentId) ?? 0 }));
}

async function withWorkTimes(env: Pick<WorkflowEnv, "DB">, profiles: readonly AgentProfile[]): Promise<AgentProfile[]> {
  const times = await workTimes(env.DB);
  return profiles.map((p) => {
    const workTime = times.get(p.agentId);
    return workTime === undefined ? p : { ...p, workTime };
  });
}

/**
 * Marks families that have shown they can run work. A registration alone has zero load, so without
 * this it would outrank every family that is actually working.
 */
export async function withEvidence(env: Pick<WorkflowEnv, "DB">, profiles: readonly AgentProfile[], now = Date.now()): Promise<AgentProfile[]> {
  const { results } = await env.DB.prepare(
    `SELECT COALESCE(implemented_by, assignee) AS agent FROM tasks
      WHERE status = 'COMPLETE' AND COALESCE(implemented_by, assignee) IS NOT NULL
     UNION SELECT agent_id FROM executor_presence WHERE expires_at > ?1`,
  ).bind(now).all<{ agent: string }>();
  const proven = new Set(results.map((row) => rootAgent(row.agent)));
  return withWorkTimes(env, profiles.map((p) => ({ ...p, proven: proven.has(p.agentId) })));
}

export async function liveProfiles(env: WorkflowEnv, projectId: number, now = Date.now()) {
  const [profiles, presence] = await Promise.all([
    rotationProfiles(env),
    env.DB.prepare("SELECT agent_id FROM executor_presence WHERE project_id = ?1 AND expires_at > ?2")
      .bind(projectId, now).all<{ agent_id: string }>(),
  ]);
  const live = new Set(presence.results.map(p => p.agent_id));
  return profiles.filter(p => live.has(p.agentId) && routingAvailable(p));
}

// The caller's family comes from the authenticated transport, never from the task or prompt.
export async function pollExecutor(env: WorkflowEnv, slug: string, family: string, registerOnly = false) {
  const project = await getProject(env, slug);
  const profile = await getAgentProfile(env, family);
  if (!profile?.routingEnabled) throw new ServiceError("forbidden", "executor is not enabled");
  const now = Date.now();
  const expiresAt = now + PRESENCE_MS;
  await env.DB.prepare(`INSERT INTO executor_presence (project_id, agent_id, expires_at) VALUES (?1, ?2, ?3)
    ON CONFLICT(project_id, agent_id) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)`)
    .bind(project.id, family, expiresAt).run();
  if (registerOnly) return { family, expiresAt, ready: [] };

  const [profiles, rows] = await Promise.all([
    liveProfiles(env, project.id, now),
    env.DB.prepare("SELECT * FROM tasks WHERE project_id = ?1 ORDER BY seq_num").bind(project.id).all<TaskRow>(),
  ]);
  const tasks = rows.results.map(toTask);
  const load = agentLoad(tasks, profiles);
  const live = new Set(profiles.map(p => p.agentId));
  const moves: TaskMove[] = [];
  const waiting = tasks.filter(t => t.autoRouted && t.status === "PENDING" && !t.claimedBy && !t.prUrl && t.parentTaskId === null &&
    !unmetDependencies(t, tasks).length && !tasks.some(c => c.parentTaskId === t.id && c.status !== "COMPLETE") &&
    !(t.assignee && live.has(t.assignee) && t.updatedAt + PICKUP_MS > now));
  // Executors poll every 20 seconds: the work times are read only when there is something to route.
  const candidates = waiting.length === 0 ? profiles : await withWorkTimes(env, profiles);
  for (const t of waiting) {
    const target = pickTarget(t, candidates, load);
    if (!target) continue;
    moves.push({ taskId: t.id, projectId: project.id, seq: t.seq, title: t.title, kind: t.kind,
      from: t.assignee, to: target.agentId, expectedUpdate: t.updatedAt });
    load.set(target.agentId, (load.get(target.agentId) ?? 0) + 1);
    if (t.assignee) load.set(t.assignee, Math.max(0, (load.get(t.assignee) ?? 0) - 1));
    if (moves.length === 25) break;
  }
  await applyMoves(env, moves, "Live executor dispatch or pickup timeout");
  const status = await projectStatus(env, slug);
  const managed = new Set(tasks.filter(t => t.autoRouted).map(t => t.seq));
  const ready = live.has(family) ? status.next.filter(t => t.assignee === family && managed.has(t.seq)).map(t => t.seq) : [];
  return { family, expiresAt, ready };
}

export function planRebalance(
  tasks: readonly Task[],
  profiles: readonly AgentProfile[],
  options: { fromAgent?: string; toAgent?: string; unassignedOnly?: boolean } = {},
): RebalancePlan {
  const byId = new Map(profiles.map((p) => [p.agentId, p]));
  const load = agentLoad(tasks, profiles);
  // A split parent stays with whoever split it until its children close.
  const parentsWithOpenChildren = new Set(tasks.filter((t) => t.status !== "COMPLETE" && t.parentTaskId !== null).map((t) => t.parentTaskId));

  const needsMove = (t: Task): boolean => {
    if (t.autoRouted && !options.toAgent) return false; // executor_poll owns the live queue
    if ((t.status !== "PENDING" && t.status !== "BLOCKED") || t.claimedBy !== null) return false;
    if (options.unassignedOnly === true && t.assignee !== null) return false;
    if (parentsWithOpenChildren.has(t.id)) return false;
    if (t.assignee === null) return options.fromAgent === undefined;
    const owner = rootAgent(t.assignee);
    if (options.fromAgent !== undefined) return owner === options.fromAgent;
    const profile = byId.get(owner);
    return profile === undefined || !routingAvailable(profile);
  };

  const moves: TaskMove[] = [];
  const unassignable: RebalancePlan["unassignable"] = [];
  for (const t of tasks.filter(needsMove)) {
    const from = t.assignee === null ? null : rootAgent(t.assignee);
    // Only the owner's family can write on the PR's branch; an explicit to_agent is the operator's call.
    const boundToPr = t.prUrl !== null && from !== null && options.toAgent === undefined;
    const target = boundToPr ? undefined : pickTarget(t, profiles, load, options.toAgent);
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
 * planned, target still available for routing) and records a handoff for each move that actually happened.
 */
async function applyMoves(env: WorkflowEnv, moves: readonly TaskMove[], reason: string): Promise<TaskMove[]> {
  const applied: TaskMove[] = [];
  for (const move of moves) {
    // One transaction per move: the handoff row is written only if the reassignment happened.
    const now = Date.now();
    const [updated] = await env.DB.batch<{ id: number }>([
      env.DB.prepare(
        `UPDATE tasks SET assignee = ?1, updated_at = ?2, auto_routed = CASE WHEN ?5 IS NULL THEN 0 ELSE auto_routed END
          WHERE id = ?3 AND claimed_by IS NULL AND status IN ('PENDING', 'BLOCKED') AND assignee IS ?4
            AND (?5 IS NULL OR (auto_routed = 1 AND status = 'PENDING' AND updated_at = ?5 AND pr_url IS NULL))
            AND EXISTS (SELECT 1 FROM agent_profiles p WHERE p.agent_id = ?1 AND p.routing_enabled = 1 AND p.quota_status = 'available')
            AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_task_id = ?3 AND c.status <> 'COMPLETE') RETURNING id`,
      ).bind(move.to, now, move.taskId, move.from, move.expectedUpdate ?? null),
      env.DB.prepare(
        `INSERT INTO task_handoffs (task_id, from_agent, to_agent, summary, files_touched_json, kind)
         SELECT ?1, ?2, ?3, ?4, '[]', 'rebalance' WHERE changes() > 0`,
      ).bind(move.taskId, move.from ?? "unassigned", move.to, reason),
    ]);
    if ((updated?.results.length ?? 0) === 0) {
      log.info("rebalance.move_skipped_concurrent_change", { taskId: move.taskId });
      continue;
    }
    applied.push(move);
  }
  return applied;
}

export interface RebalanceResult {
  readonly dryRun: boolean;
  readonly moved: TaskMove[];
  /** Planned moves not applied because the task or its target changed meanwhile. */
  readonly skipped: number;
  readonly unassignable: RebalancePlan["unassignable"];
}

export async function rebalanceTasks(
  env: WorkflowEnv,
  input: { project_slug?: unknown; from_agent?: unknown; to_agent?: unknown; dry_run?: unknown; unassigned_only?: unknown; preserveQuotaStatuses?: unknown } = {},
): Promise<RebalanceResult> {
  const fromAgent = input.from_agent === undefined ? undefined : rootAgent(agentId(input.from_agent, "from_agent"));
  const toAgent = input.to_agent === undefined ? undefined : agentId(input.to_agent, "to_agent");
  const projectId = input.project_slug === undefined ? null : (await getProject(env, input.project_slug)).id;
  if (input.preserveQuotaStatuses !== undefined && typeof input.preserveQuotaStatuses !== "boolean") throw invalid("preserveQuotaStatuses must be a boolean");
  if (input.preserveQuotaStatuses === true) await ensureAgentProfiles(env, { expireThrottles: false });
  const profiles = await withEvidence(env, input.preserveQuotaStatuses === true
    ? (await env.DB.prepare("SELECT * FROM agent_profiles ORDER BY priority_order, agent_id").all<ProfileRow>()).results.map(toProfile)
    : await listAgentProfiles(env));
  if (toAgent !== undefined) {
    const target = profiles.find((p) => p.agentId === toAgent);
    if (target === undefined) throw new ServiceError("not_found", `agent '${toAgent}' has no profile`);
    if (!routingAvailable(target)) throw new ServiceError("conflict", `agent '${toAgent}' is not available for routing`);
  }
  if (input.unassigned_only !== undefined && typeof input.unassigned_only !== "boolean") throw invalid("unassigned_only must be a boolean");
  const plan = planRebalance(await loadOpenTasks(env, projectId), profiles, {
    ...(fromAgent === undefined ? {} : { fromAgent }),
    ...(toAgent === undefined ? {} : { toAgent }),
    ...(input.unassigned_only === true ? { unassignedOnly: true } : {}),
  });
  if (input.dry_run === true) return { dryRun: true, moved: plan.moves, skipped: 0, unassignable: plan.unassignable };
  const reason = fromAgent === undefined ? "Redistribuição automática por cota/capacidade" : `Redistribuição: tarefas de '${fromAgent}'`;
  const moved = await applyMoves(env, plan.moves, reason);
  log.info("rebalance.applied", { moved: moved.length, planned: plan.moves.length, unassignable: plan.unassignable.length });
  return { dryRun: false, moved, skipped: plan.moves.length - moved.length, unassignable: plan.unassignable };
}

/** Reassigns one task: to `to_agent` if given, otherwise to the best available agent. */
export async function rebalanceTask(env: WorkflowEnv, input: { task_id: unknown; to_agent?: unknown }): Promise<TaskMove> {
  const task = await getTaskById(env, reqInt(input.task_id, "task_id", 1, Number.MAX_SAFE_INTEGER));
  if (task.claimedBy !== null || (task.status !== "PENDING" && task.status !== "BLOCKED")) {
    throw new ServiceError("conflict", `task ${task.seq} is ${task.status}${task.claimedBy === null ? "" : ` (claimed by ${task.claimedBy})`}`);
  }
  const toAgent = input.to_agent === undefined ? undefined : agentId(input.to_agent, "to_agent");
  const profiles = task.autoRouted && !toAgent ? await withWorkTimes(env, await liveProfiles(env, task.projectId)) : await withEvidence(env, await listAgentProfiles(env));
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

/** set_agent_quota: upserts the profile status, replacing a reported cooldown; with `rebalance`, moves that agent's open tasks. */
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
     ON CONFLICT(agent_id) DO UPDATE SET quota_status = excluded.quota_status, cooldown_until = NULL, last_quota_error = NULL,
       updated_at = excluded.updated_at`,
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

/** Register a family without making it eligible for routing until explicitly enabled. */
export async function configureAgentProfile(
  env: WorkflowEnv,
  input: { agent_id: unknown; display_name: unknown; capabilities: unknown; routing_enabled?: unknown; max_context_tokens?: unknown; priority_order?: unknown },
): Promise<AgentProfile> {
  const id = agentId(input.agent_id, "agent_id");
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw invalid("agent_id must be a lowercase family id without subagent separators");
  const display = reqString(input.display_name, "display_name", 100);
  const capabilities = [...new Set(stringArray(input.capabilities, "capabilities", AGENT_CAPABILITIES.length, 20)
    .map((capability) => oneOf(capability, "capability", AGENT_CAPABILITIES)))];
  if (capabilities.length === 0) throw invalid("capabilities must not be empty");
  if (input.routing_enabled !== undefined && typeof input.routing_enabled !== "boolean") throw invalid("routing_enabled must be a boolean");
  const enabled = input.routing_enabled === undefined ? null : Number(input.routing_enabled);
  const context = input.max_context_tokens === undefined ? null : reqInt(input.max_context_tokens, "max_context_tokens", 300, 2_000_000);
  const priority = input.priority_order === undefined ? null : reqInt(input.priority_order, "priority_order", 1, 1_000);
  await ensureAgentProfiles(env);
  const row = await env.DB.prepare(
    `INSERT INTO agent_profiles (agent_id, display_name, capabilities_json, max_context_tokens, priority_order, routing_enabled, updated_at)
     VALUES (?1, ?2, ?3, ?4, COALESCE(?5, 100), COALESCE(?6, 0), ?7)
     ON CONFLICT(agent_id) DO UPDATE SET display_name = excluded.display_name, capabilities_json = excluded.capabilities_json,
       max_context_tokens = COALESCE(?4, agent_profiles.max_context_tokens),
       priority_order = COALESCE(?5, agent_profiles.priority_order),
       routing_enabled = COALESCE(?6, agent_profiles.routing_enabled), updated_at = excluded.updated_at
     RETURNING *`,
  ).bind(id, display, JSON.stringify(capabilities), context, priority, enabled, Date.now()).first<ProfileRow>();
  if (row === null) throw new Error("agent profile upsert returned no row");
  return toProfile(row);
}

export interface AgentRecommendation {
  agentId: string;
  tier: AgentTier;
  openTasks: number;
  maxContextTokens: number | null;
}

/**
 * Local shortlist. With `router: true` the answer becomes `{ candidates, router }`, where router is
 * the extensao-mcp suggestion (or why it is unavailable); without it the shape is unchanged.
 */
export async function recommendAgents(
  env: WorkflowEnv & RouterEnv,
  input: { capability: unknown; project_slug?: unknown; weight?: unknown; limit?: unknown; router?: unknown; title?: unknown },
): Promise<AgentRecommendation[] | { candidates: AgentRecommendation[]; router: RouterSuggestion }> {
  if (input.router !== undefined && typeof input.router !== "boolean") throw invalid("router must be a boolean");
  const title = input.title === undefined ? null : reqString(input.title, "title", 200);
  const capability = oneOf(input.capability, "capability", AGENT_CAPABILITIES);
  const requestedWeight = input.weight === undefined ? "light" : oneOf(input.weight, "weight", ["light", "heavy"] as const);
  const weight = capability === "review" ? "heavy" : requestedWeight;
  const limit = input.limit === undefined ? 3 : reqInt(input.limit, "limit", 1, 10);
  const projectId = input.project_slug === undefined ? null : (await getProject(env, input.project_slug)).id;
  const profiles = projectId === null ? await withEvidence(env, await rotationProfiles(env)) : await withWorkTimes(env, await liveProfiles(env, projectId));
  const load = agentLoad(await loadOpenTasks(env, projectId), profiles);
  const candidates = rankAgents(profiles, load, capability, weight).slice(0, limit).map((profile) => ({
    agentId: profile.agentId, tier: profile.tier, openTasks: load.get(profile.agentId) ?? 0, maxContextTokens: profile.maxContextTokens,
  }));
  if (input.router !== true) return candidates;
  const router = await suggestFromRouter(env, { title: title ?? `${capability} task`, kind: capability, weight });
  return { candidates, router };
}
