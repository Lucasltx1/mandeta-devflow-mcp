import { isAdmin, unauthorized } from "../services/auth.ts";
import { enqueueDispatch, scheduleTaskDispatches } from "../services/dispatch.ts";
import { githubPullRequestUrl } from "../services/github.ts";
import { quotaPeriod, recordQuotaHistory, type Clock } from "../services/quota.ts";
import { normalizeFamily, selectReviewer, type Weight } from "../services/router.ts";
import type { WorkerEnv } from "../types";
import { createD1RoutingStore } from "./route.ts";

interface Task {
  id: string;
  title: string;
  kind: string;
  weight: Weight;
  status: string;
  assignee_id: string | null;
  reviewer_id: string | null;
  pr_url: string | null;
  assignee_family: string | null;
}

export async function completeImplementation(
  db: D1Database, id: string, prUrl: string | null, clock?: Clock, onAssigned?: () => void,
) {
  const period = quotaPeriod(clock);
  const store = createD1RoutingStore(db, period);
  for (let attempt = 0; attempt < 3; attempt++) {
    const task = await db.prepare(`
      SELECT t.*, a.family AS assignee_family
      FROM tasks t LEFT JOIN agents a ON a.id = t.assignee_id WHERE t.id = ?
    `).bind(id).first<Task>();
    if (!task) return Response.json({ error: "Task not found" }, { status: 404 });
    if (prUrl && task.pr_url && prUrl !== task.pr_url) {
      return Response.json({ error: "Task is linked to a different pull request" }, { status: 409 });
    }
    if (task.status === "in_review" && task.reviewer_id) {
      return reviewResponse(id, task.reviewer_id);
    }
    if (!task.assignee_id || !task.assignee_family ||
        (task.status !== "assigned" && task.status !== "review_pending")) {
      return Response.json({ error: "Task cannot enter review from its current state" }, { status: 409 });
    }

    const family = task.assignee_family;
    const agents = family === normalizeFamily(family) ? await store.listActiveAgents() : [];
    const assignee = {
      id: task.assignee_id, family, specialties: [], max_weight: task.weight,
      active: true, daily_quota: 0, used_quota: 0,
    };
    const reviewer = selectReviewer(agents, {
      taskId: id, title: task.title, kind: task.kind, weight: task.weight, tags: [],
    }, assignee)?.agent;

    // Award the review and debit its quota as one transaction. The update checks the
    // same family snapshots and the live quota before either change is allowed.
    const assignment = db.prepare(`
      UPDATE tasks
      SET status = CASE WHEN ?1 IS NULL THEN 'review_pending' ELSE 'in_review' END,
          reviewer_id = ?1, pr_url = COALESCE(pr_url, ?2)
      WHERE id = ?3 AND status IN ('assigned', 'review_pending') AND assignee_id = ?4
        AND (pr_url IS NULL OR ?2 IS NULL OR pr_url = ?2)
        AND EXISTS (SELECT 1 FROM agents a WHERE a.id = ?4 AND a.family = ?5)
        AND (?1 IS NULL OR EXISTS (
          SELECT 1 FROM agents r
          WHERE r.id = ?1 AND r.id <> ?4 AND r.family = ?6 AND r.family <> ?5
            AND r.active = 1 AND (r.quota_period IS NULL OR r.quota_period <= ?7)
            AND CASE WHEN r.quota_period = ?7 THEN r.used_quota ELSE 0 END < r.daily_quota
            AND (tasks.weight = 'light' OR r.max_weight = 'heavy')
        ))
    `).bind(reviewer?.id ?? null, prUrl, id, task.assignee_id, family, reviewer?.family ?? null, period);
    if (!reviewer) {
      if ((await assignment.run()).meta.changes === 1) return reviewResponse(id, null);
      continue;
    }
    const [updated] = await db.batch([
      assignment,
      db.prepare(`
        UPDATE agents
        SET used_quota = CASE WHEN quota_period = ?2 THEN used_quota + 1 ELSE 1 END,
            quota_period = ?2
        WHERE id = ?1 AND changes() = 1
      `).bind(reviewer.id, period),
      recordQuotaHistory(db, reviewer.id, period),
      enqueueDispatch(db, id, reviewer.id, "reviewer", "in_review"),
    ]);
    if (updated.meta.changes === 1) {
      onAssigned?.();
      return reviewResponse(id, reviewer.id);
    }
  }
  return Response.json({ error: "Task or reviewer changed during assignment. Retry the request." }, { status: 409 });
}

function reviewResponse(taskId: string, reviewerId: string | null): Response {
  return Response.json({
    task_id: taskId,
    status: reviewerId ? "in_review" : "review_pending",
    reviewer_id: reviewerId,
  });
}

export async function handleTaskCompletion(
  request: Request, env: WorkerEnv, encodedId: string, ctx?: ExecutionContext,
) {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (!isAdmin(request, env)) return unauthorized();
  let id: string;
  let body: unknown;
  try {
    id = decodeURIComponent(encodedId);
    const raw = await request.text();
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return Response.json({ error: "Invalid task ID or JSON body" }, { status: 400 });
  }
  if (!id.trim() || id.length > 128 || !body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid task ID or JSON body" }, { status: 400 });
  }
  const { pr_url } = body as Record<string, unknown>;
  const prUrl = githubPullRequestUrl(pr_url);
  if (pr_url !== undefined && !prUrl) {
    return Response.json({ error: "pr_url must be a GitHub pull request URL" }, { status: 400 });
  }
  return completeImplementation(env.DB, id, prUrl, undefined, () => scheduleTaskDispatches(ctx, env, id));
}

export async function handleTaskReview(
  request: Request, env: WorkerEnv, encodedId: string, ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (!isAdmin(request, env)) return unauthorized();

  let id: string;
  let body: unknown;
  try {
    id = decodeURIComponent(encodedId);
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid task ID or JSON body" }, { status: 400 });
  }
  if (!id.trim() || id.length > 128 || !body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid task ID or JSON body" }, { status: 400 });
  }
  const { reviewer_id, verdict, note } = body as Record<string, unknown>;
  if (typeof reviewer_id !== "string" || !reviewer_id.trim() || reviewer_id.length > 128 ||
      (verdict !== "approved" && verdict !== "changes_requested") ||
      (note !== undefined && (typeof note !== "string" || note.length > 2000))) {
    return Response.json({ error: "Invalid review fields" }, { status: 400 });
  }

  const status = verdict === "approved" ? "done" : "assigned";
  const reviewerId = verdict === "approved" ? reviewer_id : null;
  try {
    const [updated] = await env.DB.batch([
      env.DB.prepare(`
        UPDATE tasks SET status = ?, reviewer_id = ?
        WHERE id = ? AND status = 'in_review' AND reviewer_id = ?
      `).bind(status, reviewerId, id, reviewer_id),
      env.DB.prepare(`
        INSERT INTO task_reviews (task_id, reviewer_id, verdict, note)
        SELECT ?, ?, ?, ? WHERE changes() = 1
      `).bind(id, reviewer_id, verdict, note ?? null),
      // changes_requested hands the task back: notify the implementer for the new round.
      enqueueDispatch(env.DB, id, null, "implementer", "assigned"),
    ]);
    if (updated.meta.changes === 1) {
      if (status === "assigned") scheduleTaskDispatches(ctx, env, id);
      return Response.json({ task_id: id, status, reviewer_id: reviewerId });
    }

    const task = await env.DB.prepare("SELECT 1 FROM tasks WHERE id = ?").bind(id).first();
    if (!task) return Response.json({ error: "Task not found" }, { status: 404 });
    return Response.json({ error: "Task is not in review for this reviewer" }, { status: 409 });
  } catch (error) {
    // The client gets a generic message; the cause goes to the Worker logs only.
    console.error(JSON.stringify({
      event: "task.review_failed", task_id: id,
      error: error instanceof Error ? error.message : String(error),
    }));
    return Response.json({ error: "Task review could not be saved" }, { status: 500 });
  }
}
