import type { AgentRow, WorkerEnv } from "../types";
import { serializeAgent } from "./agents.ts";

export async function handleDashboard(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } });
  }
  if (!env.ADMIN_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }

  const [agents, taskCounts, tasks, routingLogs] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM agents WHERE active = 1 ORDER BY id"),
    env.DB.prepare("SELECT status, COUNT(*) AS count FROM tasks GROUP BY status ORDER BY status"),
    env.DB.prepare(`
      SELECT id, title, kind, weight, status, assignee_id, reviewer_id, pr_url, created_at
      FROM tasks WHERE status IN ('pending', 'assigned', 'review_pending', 'in_review')
      ORDER BY created_at DESC, id DESC LIMIT 50
    `),
    env.DB.prepare(`
      SELECT id, task_id, selected_agent_id, reason, score, created_at
      FROM routing_logs ORDER BY created_at DESC, id DESC LIMIT 50
    `),
  ]);
  return Response.json({
    agents: (agents.results as AgentRow[]).map(serializeAgent),
    task_counts: taskCounts.results,
    tasks: tasks.results,
    routing_logs: routingLogs.results,
  }, { headers: { "Cache-Control": "no-store" } });
}
