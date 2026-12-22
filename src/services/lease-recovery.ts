/**
 * Reactive handoff on lease expiry (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)",
 * task 18). An agent that runs out of tokens cannot write its own handoff, so when its lease
 * expires the server does it: the task returns to PENDING, a `lease_expired` handoff is built from
 * the last checkpoint, the holder's family is marked throttled, and the task is reassigned to the
 * best compatible agent (tier x weight, capability, evidence of execution, load) or left without an owner.
 *
 * Called from AgentCoordinatorDO (alarm and the sweep that runs before each claim).
 */
import { logger } from "../logger";
import { describeCheckpoint, latestCheckpoints, type StoredCheckpoint } from "./checkpoints";
import { agentLoad, rotationProfiles, pickTarget, withEvidence, type AgentProfile } from "./rebalancer";
import { agentFamily } from "./tiers";
import { toTask, type Task, type TaskRow, type WorkflowEnv } from "./workflow";

const log = logger.child({ component: "lease-recovery" });

export const MAX_PER_SWEEP = 100;
export const UNASSIGNED = "unassigned";

export interface ExpiredLease {
  readonly taskId: number;
  readonly holder: string;
  readonly leaseExpiresAt: number;
}

export interface LeaseRecovery {
  readonly taskId: number;
  readonly holder: string;
  /** New assignee, or null when no compatible agent is available. */
  readonly to: string | null;
  readonly handoffId: number;
  readonly checkpointId: number | null;
}

export async function findExpiredLeases(env: Pick<WorkflowEnv, "DB">, now: number, limit: number = MAX_PER_SWEEP): Promise<ExpiredLease[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PER_SWEEP) throw new RangeError(`limit must be 1..${MAX_PER_SWEEP}`);
  const { results } = await env.DB.prepare(
    `SELECT id, claimed_by, lease_expires_at FROM tasks
      WHERE status = 'IN_PROGRESS' AND claimed_by IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?1
      ORDER BY lease_expires_at LIMIT ?2`,
  )
    .bind(now, limit)
    .all<{ id: number; claimed_by: string; lease_expires_at: number }>();
  return results.map((r) => ({ taskId: r.id, holder: r.claimed_by, leaseExpiresAt: r.lease_expires_at }));
}

/** The holder's family is treated as throttled when choosing who takes over. */
function withHolderThrottled(profiles: readonly AgentProfile[], family: string): AgentProfile[] {
  return profiles.map((p) => (p.agentId === family && p.quotaStatus === "available" ? { ...p, quotaStatus: "throttled" } : p));
}

/**
 * What routing needs for a batch of expired leases, read once: profiles, the expired tasks, the
 * open tasks of their projects (for load) and their last checkpoints. A fixed number of queries
 * however many leases the batch has; each recovery then updates it in memory for the next one.
 */
export interface RecoveryContext {
  readonly profiles: AgentProfile[];
  readonly presence: Map<string, number>;
  readonly tasks: Map<number, Task>;
  readonly openByProject: Map<number, Task[]>;
  readonly checkpoints: Map<number, StoredCheckpoint>;
}

export async function loadRecoveryContext(env: WorkflowEnv, leases: readonly ExpiredLease[]): Promise<RecoveryContext> {
  const ids = JSON.stringify(leases.map((l) => l.taskId));
  const [profiles, open, checkpoints, presence] = await Promise.all([
    rotationProfiles(env).then((loaded) => withEvidence(env, loaded)),
    env.DB.prepare(
      `SELECT * FROM tasks WHERE status <> 'COMPLETE'
          AND project_id IN (SELECT project_id FROM tasks WHERE id IN (SELECT value FROM json_each(?1)))
        ORDER BY project_id, seq_num`,
    )
      .bind(ids)
      .all<TaskRow>(),
    latestCheckpoints(env, leases.map((l) => l.taskId)),
    env.DB.prepare(`SELECT project_id, agent_id, expires_at FROM executor_presence WHERE project_id IN
      (SELECT project_id FROM tasks WHERE id IN (SELECT value FROM json_each(?1)))`).bind(ids)
      .all<{ project_id: number; agent_id: string; expires_at: number }>(),
  ]);
  const openByProject = new Map<number, Task[]>();
  for (const task of open.results.map(toTask)) openByProject.set(task.projectId, [...(openByProject.get(task.projectId) ?? []), task]);
  const tasks = new Map([...openByProject.values()].flat().map((t) => [t.id, t]));
  return { profiles, tasks, openByProject, checkpoints,
    presence: new Map(presence.results.map(r => [r.project_id + ":" + r.agent_id, r.expires_at])),
  };
}

/** The recovery as the next routing decision in the same batch must see it. */
function applyRecovery(ctx: RecoveryContext, task: Task, family: string, to: string | null): void {
  const moved: Task = { ...task, status: "PENDING", claimedBy: null, leaseExpiresAt: null, assignee: to };
  ctx.tasks.set(task.id, moved);
  ctx.openByProject.set(task.projectId, (ctx.openByProject.get(task.projectId) ?? []).map((t) => (t.id === task.id ? moved : t)));
  ctx.profiles.splice(0, ctx.profiles.length, ...withHolderThrottled(ctx.profiles, family));
}

/**
 * Recovers one expired lease. Returns null when the lease was no longer the expired one (renewed,
 * completed or already recovered by a concurrent sweep): the conditional UPDATE decides the winner
 * and the unique (task_id, expired_lease_at) index keeps the handoff to exactly one.
 */
export async function recoverExpiredLease(
  env: WorkflowEnv,
  lease: ExpiredLease,
  now: number,
  context?: RecoveryContext,
): Promise<LeaseRecovery | null> {
  const ctx = context ?? (await loadRecoveryContext(env, [lease]));
  const task = ctx.tasks.get(lease.taskId);
  // Not among the open tasks loaded for the batch: it was completed (or removed) since the scan.
  if (task === undefined) return null;
  const family = agentFamily(lease.holder);
  const checkpoint = ctx.checkpoints.get(task.id) ?? null;
  const profiles = withHolderThrottled(ctx.profiles, family).filter(p =>
    !task.autoRouted || (ctx.presence.get(task.projectId + ":" + p.agentId) ?? 0) > now);
  const open = ctx.openByProject.get(task.projectId) ?? [];
  const target = pickTarget({ ...task, assignee: family }, profiles, agentLoad(open, profiles));
  // An existing PR is bound to its author's family branch. Polling deliberately
  // skips rework, so never orphan it or send it to an incompatible branch.
  const to = task.autoRouted && task.prUrl ? family : target?.agentId ?? null;

  const summary =
    checkpoint === null
      ? `Lease de '${lease.holder}' expirou sem complete_task e sem checkpoint. Recomece do último commit da branch da tarefa.`
      : `Lease de '${lease.holder}' expirou sem complete_task. Último checkpoint (${checkpoint.agent}, ${new Date(checkpoint.createdAt).toISOString()}):\n${describeCheckpoint(checkpoint)}`;
  const guard = "EXISTS (SELECT 1 FROM tasks WHERE id = ?1 AND status = 'PENDING' AND claimed_by IS NULL AND updated_at = ?2)";

  const [released, handoff] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE tasks SET status = 'PENDING', claimed_by = NULL, lease_expires_at = NULL, assignee = ?1, updated_at = ?2
        WHERE id = ?3 AND status = 'IN_PROGRESS' AND claimed_by = ?4 AND lease_expires_at = ?5 AND lease_expires_at <= ?2
       RETURNING id`,
    ).bind(to, now, task.id, lease.holder, lease.leaseExpiresAt),
    env.DB.prepare(
      `INSERT OR IGNORE INTO task_handoffs (task_id, from_agent, to_agent, summary, files_touched_json, next_steps, kind, expired_lease_at)
       SELECT ?1, ?3, ?4, ?5, ?6, ?7, 'lease_expired', ?8 WHERE ${guard}
       RETURNING id`,
    ).bind(
      task.id, now, lease.holder, to ?? UNASSIGNED, summary, JSON.stringify(checkpoint?.files_touched ?? []), checkpoint?.next_steps ?? null,
      lease.leaseExpiresAt,
    ),
    env.DB.prepare(
      `INSERT INTO agent_profiles (agent_id, display_name, quota_status, updated_at)
       SELECT ?3, ?3, 'throttled', ?2 WHERE ${guard}
       ON CONFLICT(agent_id) DO UPDATE SET
         quota_status = CASE WHEN agent_profiles.quota_status = 'exhausted' THEN 'exhausted' ELSE 'throttled' END,
         updated_at = excluded.updated_at`,
    ).bind(task.id, now, family),
  ]);
  if ((released?.results.length ?? 0) === 0) return null;
  applyRecovery(ctx, task, family, to);
  const handoffId = (handoff?.results[0] as { id?: number } | undefined)?.id ?? 0;
  log.info("lease.recovered", { taskId: task.id, holder: lease.holder, to, handoffId, checkpoint: checkpoint?.id ?? null });
  return { taskId: task.id, holder: lease.holder, to, handoffId, checkpointId: checkpoint?.id ?? null };
}

export interface LeaseBatch {
  /** Expired leases found (at most the limit). */
  readonly found: number;
  readonly recoveries: LeaseRecovery[];
  readonly failures: { readonly lease: ExpiredLease; readonly error: unknown }[];
}

/**
 * Recovers up to `limit` expired leases, oldest first, with one context load for the whole batch.
 * One failing lease does not stop the others; the caller decides what a failure means.
 */
export async function recoverExpiredLeases(env: WorkflowEnv, now: number, limit: number = MAX_PER_SWEEP): Promise<LeaseBatch> {
  const leases = await findExpiredLeases(env, now, limit);
  if (leases.length === 0) return { found: 0, recoveries: [], failures: [] };
  let ctx: RecoveryContext;
  try {
    ctx = await loadRecoveryContext(env, leases);
  } catch (error) {
    return { found: leases.length, recoveries: [], failures: leases.map((lease) => ({ lease, error })) };
  }
  const recoveries: LeaseRecovery[] = [];
  const failures: { lease: ExpiredLease; error: unknown }[] = [];
  for (const lease of leases) {
    try {
      const recovery = await recoverExpiredLease(env, lease, now, ctx);
      if (recovery !== null) recoveries.push(recovery);
    } catch (error) {
      failures.push({ lease, error });
    }
  }
  return { found: leases.length, recoveries, failures };
}
