/**
 * Audit trail of operator credentials acting for an agent family (migrations/0014). The MCP layer
 * (src/mcp/server.ts) records the call before it runs and marks the outcome afterwards, so a
 * failed insert refuses the action instead of letting it go unrecorded.
 */
import { projectSlug, withoutCredential } from "./errors";

export const ON_BEHALF_REASON_MAX = 500;
const LIST_LIMIT = 50;

export interface OperatorAction {
  /** Project slug, or null for calls without one (skills, locks, command without project). */
  readonly project: string | null;
  readonly tool: string;
  readonly actingAgent: string;
  readonly task: number | null;
  readonly recordedBy: "operator";
  readonly reason: string;
  /** null: outcome unknown (the call did not return, e.g. the Worker stopped). */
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
  // Cut by code point, never inside a surrogate pair.
  return withoutCredential(Array.from(reason).slice(0, ON_BEHALF_REASON_MAX).join(""), "on_behalf_reason");
}

/**
 * The project a call will act on, resolved like the services do: the slug is trimmed
 * (projectSlug), and `command` without one takes the only existing project. null when no
 * project applies or the slug is invalid (the call then fails on its own and is kept unscoped).
 */
export async function auditProjectSlug(
  value: unknown,
  implicitSingleProject: boolean,
  listSlugs: () => Promise<readonly string[]>,
): Promise<string | null> {
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return projectSlug(value);
    } catch {
      return null;
    }
  }
  if (!implicitSingleProject) return null;
  const slugs = await listSlugs();
  return slugs.length === 1 ? (slugs[0] ?? null) : null;
}

export async function recordOperatorAction(
  env: Env,
  action: { projectSlug: unknown; implicitSingleProject: boolean; task: unknown; tool: string; actingAgent: string; reason: string },
): Promise<number> {
  const slug = await auditProjectSlug(action.projectSlug, action.implicitSingleProject, async () => {
    const { results } = await env.DB.prepare("SELECT slug FROM projects LIMIT 2").all<{ slug: string }>();
    return results.map((r) => r.slug);
  });
  const project = slug === null ? null : await env.DB.prepare("SELECT id FROM projects WHERE slug = ?").bind(slug).first<{ id: number }>();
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

/**
 * Most recent operator actions, oldest first: of one project, or of every project (and calls
 * without one) when projectId is null.
 */
export async function listOperatorActions(env: Env, projectId: number | null): Promise<OperatorAction[]> {
  const { results } = await env.DB.prepare(
    `SELECT a.*, p.slug AS project_slug FROM (
       SELECT * FROM operator_actions WHERE ?1 IS NULL OR project_id = ?1 ORDER BY id DESC LIMIT ?2
     ) a LEFT JOIN projects p ON p.id = a.project_id ORDER BY a.id`,
  ).bind(projectId, LIST_LIMIT).all<{
    project_slug: string | null; tool: string; acting_agent: string; task_seq: number | null; recorded_by: "operator"; reason: string; succeeded: number | null; created_at: number;
  }>();
  return results.map((r) => ({
    project: r.project_slug,
    tool: r.tool,
    actingAgent: r.acting_agent,
    task: r.task_seq,
    recordedBy: r.recorded_by,
    reason: r.reason,
    succeeded: r.succeeded === null ? null : r.succeeded === 1,
    createdAt: r.created_at,
  }));
}
