import { isAdmin, unauthorized } from "../services/auth.ts";
import { enqueueDispatch, scheduleTaskDispatches } from "../services/dispatch.ts";
import { effectiveQuota, quotaPeriod, recordQuotaHistory, type Clock } from "../services/quota.ts";
import {
  normalizeFamily,
  parseRouteRequest,
  ReviewerFamilyConflictError,
  previewRoute,
  routeTask,
  TaskConflictError,
  type RouteRecord,
  type RoutingAgent,
  type RoutingStore,
  type Selection,
} from "../services/router.ts";
import type { AgentRow, WorkerEnv } from "../types";

function parseSpecialties(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function toRoutingAgent(row: AgentRow, period: string): RoutingAgent {
  return {
    id: row.id,
    family: row.family,
    specialties: parseSpecialties(row.specialties),
    max_weight: row.max_weight,
    daily_quota: row.daily_quota,
    used_quota: effectiveQuota(row, period),
    active: row.active === 1,
  };
}

function describeRoute(record: RouteRecord): string {
  const reviewer = record.reviewer
    ? `reviewer ${record.reviewer.agent.id} (${record.reviewer.agent.family})`
    : "review queued: no agent from another family available";
  return `implementer ${record.implementer.agent.id}: ${record.implementer.reason}; ${reviewer}`;
}

export function createD1RoutingStore(db: D1Database, period = quotaPeriod()): RoutingStore {
  return {
    async listActiveAgents() {
      const { results } = await db.prepare("SELECT * FROM agents WHERE active = 1").all<AgentRow>();
      // The same-family check at write time compares stored families with plain equality,
      // which is only sound for canonical values. A row migration 0002 could not normalize
      // (e.g. Unicode spaces) stays out of routing until POST /agents re-registers it.
      const legacy = results.filter((row) => row.family !== normalizeFamily(row.family));
      if (legacy.length > 0) {
        console.warn(JSON.stringify({
          event: "route.skip_non_canonical_family", agent_ids: legacy.map((row) => row.id),
        }));
      }
      return results.filter((row) => !legacy.includes(row)).map((row) => toRoutingAgent(row, period));
    },
    async reserveQuota(agentId) {
      // Conditional update is atomic in D1, so concurrent routes cannot overrun the quota.
      const [result] = await db.batch([
        db.prepare(`
          UPDATE agents
          SET used_quota = CASE WHEN quota_period = ?2 THEN used_quota + 1 ELSE 1 END,
              quota_period = ?2
          WHERE id = ?1 AND active = 1 AND (quota_period IS NULL OR quota_period <= ?2)
            AND CASE WHEN quota_period = ?2 THEN used_quota ELSE 0 END < daily_quota
        `).bind(agentId, period),
        recordQuotaHistory(db, agentId, period),
      ]);
      return result.meta.changes === 1;
    },
    async releaseQuota(agentId) {
      await db.batch([
        db.prepare(`
          UPDATE agents SET used_quota = used_quota - 1
          WHERE id = ?1 AND quota_period = ?2 AND used_quota > 0
        `).bind(agentId, period),
        recordQuotaHistory(db, agentId, period),
      ]);
    },
    async recordRoute(record) {
      const { taskId, request, implementer, reviewer } = record;
      const reviewerId = reviewer?.agent.id ?? null;
      let inserted: number;
      try {
        // Families are re-read inside the batch (one transaction), so a concurrent
        // POST /agents cannot slip a same-family reviewer in: the task row is only
        // written when the pair still differs, and the log only when the task was.
        const [taskInsert] = await db.batch([
          db.prepare(`
            INSERT INTO tasks (id, title, kind, weight, status, assignee_id, reviewer_id, pr_url)
            SELECT ?1, ?2, ?3, ?4, 'assigned', ?5, ?6, ?7
            WHERE ?6 IS NULL OR NOT EXISTS (
              SELECT 1 FROM agents i, agents r
              WHERE i.id = ?5 AND r.id = ?6 AND i.family = r.family)
          `).bind(taskId, request.title, request.kind, request.weight, implementer.agent.id, reviewerId,
            request.prUrl ?? null),
          db.prepare(`
            INSERT INTO routing_logs (id, task_id, selected_agent_id, reason, score)
            SELECT ?1, ?2, ?3, ?4, ?5
            WHERE changes() = 1 AND EXISTS (
              SELECT 1 FROM tasks WHERE id = ?2 AND assignee_id = ?3 AND reviewer_id IS ?6)
          `).bind(crypto.randomUUID(), taskId, implementer.agent.id,
            describeRoute(record), implementer.score, reviewerId),
          // The reviewer is notified when the task enters review (completeImplementation).
          enqueueDispatch(db, taskId, implementer.agent.id, "implementer", "assigned"),
        ]);
        inserted = taskInsert?.meta.changes ?? 0;
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed: tasks\.id/.test(error.message)) {
          throw new TaskConflictError(taskId);
        }
        throw error;
      }
      if (inserted !== 1) {
        if (reviewerId === null) throw new Error(`Task ${taskId} was not recorded`);
        throw new ReviewerFamilyConflictError(implementer.agent.id, reviewerId);
      }
    },
  };
}

function serializeSelection(selection: Selection) {
  return {
    id: selection.agent.id,
    family: selection.agent.family,
    score: selection.score,
    reason: selection.reason,
  };
}

export async function handleRoute(
  request: Request,
  env: WorkerEnv,
  store?: RoutingStore,
  clock?: Clock,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (!isAdmin(request, env)) return unauthorized();

  const parsed = parseRouteRequest(await request.json().catch(() => null));
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: 400 });
  }

  try {
    if (parsed.value.dryRun) {
      const preview = await previewRoute(store ?? createD1RoutingStore(env.DB, quotaPeriod(clock)), parsed.value);
      if (!preview) return Response.json({ error: "No agent available for this task" }, { status: 503 });
      return Response.json({
        dry_run: true,
        implementer: serializeSelection(preview.implementer),
        review: preview.reviewer
          ? { status: "assigned", reviewer: serializeSelection(preview.reviewer) }
          : { status: "queued", reviewer: null },
      });
    }
    const result = await routeTask(
      store ?? createD1RoutingStore(env.DB, quotaPeriod(clock)), parsed.value, () => crypto.randomUUID(),
    );
    if (!result.ok) {
      return Response.json({ error: "No agent available for this task" }, { status: 503 });
    }
    scheduleTaskDispatches(ctx, env, result.taskId);
    return Response.json({
      task_id: result.taskId,
      implementer: serializeSelection(result.implementer),
      review: result.reviewer
        ? { status: "assigned", reviewer: serializeSelection(result.reviewer) }
        : { status: "queued", reviewer: null },
    }, { status: 201 });
  } catch (error) {
    if (error instanceof TaskConflictError) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    console.error("POST /route failed", error);
    return Response.json({ error: "Routing failed" }, { status: 500 });
  }
}
