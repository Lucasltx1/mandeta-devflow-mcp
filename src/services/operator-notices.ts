/**
 * Notices for the operator (migrations/0028): conditions found by scheduled checks, one row per
 * kind, listed by list_operator_actions. A notice stays open while the condition persists and is
 * marked as resolved when it ends. Messages are written by the Worker: they never carry text
 * received from another service.
 */
const LIST_LIMIT = 50;

interface Env {
  readonly DB: D1Database;
}

export interface OperatorNotice {
  readonly kind: string;
  readonly message: string;
  readonly openedAt: number;
  readonly updatedAt: number;
  /** null while the condition persists. */
  readonly resolvedAt: number | null;
}

/** Opens the notice, or updates the open one. A resolved notice opens again with a new date. */
export function openNotice(env: Env, kind: string, message: string, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO operator_notices (kind, message, opened_at, updated_at) VALUES (?1, ?2, ?3, ?3)
     ON CONFLICT (kind) DO UPDATE SET
       message = excluded.message,
       opened_at = CASE WHEN resolved_at IS NULL THEN opened_at ELSE excluded.opened_at END,
       updated_at = excluded.updated_at,
       resolved_at = NULL`,
  ).bind(kind, message, now);
}

export function resolveNotice(env: Env, kind: string, now: number): D1PreparedStatement {
  return env.DB.prepare(
    "UPDATE operator_notices SET resolved_at = ?2, updated_at = ?2 WHERE kind = ?1 AND resolved_at IS NULL",
  ).bind(kind, now);
}

/** Open notices first, then the most recently resolved. */
export async function listOperatorNotices(env: Env): Promise<OperatorNotice[]> {
  const { results } = await env.DB.prepare(
    `SELECT kind, message, opened_at, updated_at, resolved_at FROM operator_notices
     ORDER BY resolved_at IS NOT NULL, updated_at DESC, kind LIMIT ?1`,
  ).bind(LIST_LIMIT).all<{ kind: string; message: string; opened_at: number; updated_at: number; resolved_at: number | null }>();
  return results.map((r) => ({
    kind: r.kind, message: r.message, openedAt: r.opened_at, updatedAt: r.updated_at, resolvedAt: r.resolved_at,
  }));
}
