import { githubPullRequestUrl } from "../services/github.ts";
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

export async function completeImplementation(db: D1Database, id: string, prUrl: string | null) {
  const store = createD1RoutingStore(db);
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
            AND r.active = 1 AND r.used_quota < r.daily_quota
            AND (tasks.weight = 'light' OR r.max_weight = 'heavy')
        ))
    `).bind(reviewer?.id ?? null, prUrl, id, task.assignee_id, family, reviewer?.family ?? null);
    if (!reviewer) {
      if ((await assignment.run()).meta.changes === 1) return reviewResponse(id, null);
      continue;
    }
    const [updated] = await db.batch([
      assignment,
      db.prepare("UPDATE agents SET used_quota = used_quota + 1 WHERE id = ? AND changes() = 1")
        .bind(reviewer.id),
    ]);
    if (updated.meta.changes === 1) return reviewResponse(id, reviewer.id);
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

export async function handleTaskCompletion(request: Request, env: WorkerEnv, encodedId: string) {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (!env.ADMIN_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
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
  return completeImplementation(env.DB, id, prUrl);
}
