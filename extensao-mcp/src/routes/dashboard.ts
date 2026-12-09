import { isAdmin, unauthorized } from "../services/auth.ts";
import { quotaPeriod, type Clock } from "../services/quota.ts";
import type { AgentRow, WorkerEnv } from "../types";
import { serializeAgent } from "./agents.ts";

export async function handleDashboard(request: Request, env: WorkerEnv, clock?: Clock): Promise<Response> {
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } });
  }
  if (!isAdmin(request, env)) return unauthorized();

  const period = quotaPeriod(clock);
  const [agents, taskCounts, tasks, routingLogs, quotaHistory] = await env.DB.batch([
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
    // Last 7 UTC days, today included; periods are ISO dates, so they compare as text.
    env.DB.prepare(`
      SELECT agent_id, period, used, daily_limit FROM quotas
      WHERE period > date(?1, '-7 days') AND period <= ?1
      ORDER BY agent_id, period
    `).bind(period),
  ]);
  return Response.json({
    agents: (agents.results as AgentRow[]).map((row) => serializeAgent(row, period)),
    task_counts: taskCounts.results,
    tasks: tasks.results,
    routing_logs: routingLogs.results,
    quota_history: quotaHistory.results,
  }, { headers: { "Cache-Control": "no-store" } });
}
