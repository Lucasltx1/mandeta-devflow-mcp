/**
 * Audit trail of operator credentials acting for an agent family (migrations/0021). The MCP layer
 * (src/mcp/server.ts) records the call before it runs and marks the outcome afterwards, so a
 * failed insert refuses the action instead of letting it go unrecorded.
 */
import { agentId, invalid, projectSlug, withoutCredential } from "./errors";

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
 * The project slug as the services read it (trimmed, src/services/errors.ts projectSlug); null when
 * missing or invalid (the call then fails on its own and the row stays without a project).
 */
export function auditProjectSlug(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    return projectSlug(value);
  } catch {
    return null;
  }
}

async function projectIdOf(env: Env, value: unknown): Promise<number | null> {
  const slug = auditProjectSlug(value);
  if (slug === null) return null;
  const project = await env.DB.prepare("SELECT id FROM projects WHERE slug = ?").bind(slug).first<{ id: number }>();
  return project?.id ?? null;
}

/**
 * `command` decides its project only after interpreting the text (src/services/command-interpreter.ts):
 * it calls this, before running, with the scope it will run with (null for global actions).
 */
/** Returns the resolved project id (null when none applies or it does not exist): logs carry ids, never slugs. */
export async function setOperatorActionProject(env: Env, id: number, slug: string | null): Promise<number | null> {
  const projectId = await projectIdOf(env, slug);
  await env.DB.prepare("UPDATE operator_actions SET project_id = ? WHERE id = ?").bind(projectId, id).run();
  return projectId;
}

/**
 * Refuses a reason that holds one of the server's own bearers. They may be random strings without a
 * known prefix, so the generic credential filter does not catch them. The message never echoes them.
 */
export function withoutConfiguredBearer(reason: string, raw: unknown, bearers: readonly string[]): string {
  const texts = typeof raw === "string" ? [reason, raw] : [reason];
  if (bearers.some((bearer) => bearer !== "" && texts.some((text) => text.includes(bearer)))) {
    throw invalid("on_behalf_reason looks like it contains a credential; remove it and send again");
  }
  return reason;
}

/**
 * Validates every acting-agent field before it is recorded or logged: an id of the agent format
 * (agentId), with no credential and none of the server's own bearers. Errors never echo the value.
 */
export function checkActingAgents(input: Readonly<Record<string, unknown>>, fields: readonly string[], bearers: readonly string[]): void {
  for (const field of fields) {
    const value = input[field];
    if (value === undefined) continue;
    const id = agentId(value, field);
    withoutCredential(id, field);
    if (bearers.some((bearer) => id.includes(bearer))) {
      throw invalid(`${field} looks like it contains a credential; remove it and send again`);
    }
  }
}

export async function recordOperatorAction(
  env: Env,
  action: { projectSlug: unknown; task: unknown; tool: string; actingAgent: string; reason: string },
): Promise<{ readonly id: number; readonly projectId: number | null }> {
  const projectId = await projectIdOf(env, action.projectSlug);
  const task = typeof action.task === "number" && Number.isSafeInteger(action.task) && action.task > 0 ? action.task : null;
  const row = await env.DB.prepare(
    `INSERT INTO operator_actions (project_id, task_seq, tool, acting_agent, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(projectId, task, action.tool, action.actingAgent, action.reason, Date.now()).first<{ id: number }>();
  if (row === null) throw new Error("operator action was not recorded");
  return { id: row.id, projectId };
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
