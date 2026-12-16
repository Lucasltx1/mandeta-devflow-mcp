/**
 * Audit trail of operator credentials acting for an agent family (migrations/0014). The MCP layer
 * (src/mcp/server.ts) records the call before it runs and marks the outcome afterwards, so a
 * failed insert refuses the action instead of letting it go unrecorded.
 */
import { withoutCredential } from "./errors";

export const ON_BEHALF_REASON_MAX = 500;
const LIST_LIMIT = 50;

export interface OperatorAction {
  readonly tool: string;
  readonly actingAgent: string;
  readonly task: number | null;
  readonly recordedBy: "operator";
  readonly reason: string;
  readonly succeeded: boolean | null;
  readonly createdAt: number;
}

interface Env {
  readonly DB: D1Database;
}

/** One line, collapsed whitespace, no credentials; "" when nothing is left. */
export function normalizeReason(value: unknown): string {
  if (typeof value !== "string") return "";
  const reason = value.replace(/\s+/g, " ").trim();
  return withoutCredential(reason.slice(0, ON_BEHALF_REASON_MAX), "on_behalf_reason");
}

export async function recordOperatorAction(
  env: Env,
  action: { projectSlug: unknown; task: unknown; tool: string; actingAgent: string; reason: string },
): Promise<number> {
  const project = typeof action.projectSlug === "string"
    ? await env.DB.prepare("SELECT id FROM projects WHERE slug = ?").bind(action.projectSlug).first<{ id: number }>()
    : null;
  const task = typeof action.task === "number" && Number.isSafeInteger(action.task) && action.task > 0 ? action.task : null;
  const row = await env.DB.prepare(
    `INSERT INTO operator_actions (project_id, task_seq, tool, acting_agent, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(project?.id ?? null, task, action.tool, action.actingAgent, action.reason, Date.now()).first<{ id: number }>();
  if (row === null) throw new Error("operator action was not recorded");
  return row.id;
}

export async function markOperatorAction(env: Env, id: number, succeeded: boolean): Promise<void> {
  await env.DB.prepare("UPDATE operator_actions SET succeeded = ? WHERE id = ?").bind(succeeded ? 1 : 0, id).run();
}

/** Most recent operator actions of a project, oldest first. */
export async function listOperatorActions(env: Env, projectId: number): Promise<OperatorAction[]> {
  const { results } = await env.DB.prepare(
    `SELECT tool, acting_agent, task_seq, recorded_by, reason, succeeded, created_at FROM (
       SELECT * FROM operator_actions WHERE project_id = ? ORDER BY id DESC LIMIT ?
     ) ORDER BY id`,
  ).bind(projectId, LIST_LIMIT).all<{
    tool: string; acting_agent: string; task_seq: number | null; recorded_by: "operator"; reason: string; succeeded: number | null; created_at: number;
  }>();
  return results.map((r) => ({
    tool: r.tool,
    actingAgent: r.acting_agent,
    task: r.task_seq,
    recordedBy: r.recorded_by,
    reason: r.reason,
    succeeded: r.succeeded === null ? null : r.succeeded === 1,
    createdAt: r.created_at,
  }));
}
