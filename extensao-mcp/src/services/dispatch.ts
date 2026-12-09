import type { WorkerEnv } from "../types";
import type { Clock } from "./quota.ts";

type Role = "implementer" | "reviewer";
type AssignmentStatus = "assigned" | "in_review";

export const DISPATCH_CRON = "*/5 * * * *";
const SEND_TIMEOUT_MS = 10_000;
const LEASE_MS = 60_000;
const RETRY_BASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const BATCH_LIMIT = 50;
const encoder = new TextEncoder();

/**
 * Queues one delivery for the agent the task currently holds in `role`, if the task is in
 * `status` and the agent has a dispatch_url. The round is the number of verdicts already given,
 * so a replayed request is a no-op while a new review round notifies again.
 * Pass agentId = null to target whoever holds the role.
 */
export function enqueueDispatch(
  db: D1Database, taskId: string, agentId: string | null, role: Role, status: AssignmentStatus,
): D1PreparedStatement {
  const agentColumn = role === "implementer" ? "assignee_id" : "reviewer_id";
  return db.prepare(`
    INSERT INTO dispatches (id, task_id, agent_id, role, next_attempt_at, round)
    SELECT ?1, t.id, a.id, ?4, ?6, (SELECT COUNT(*) FROM task_reviews r WHERE r.task_id = t.id)
    FROM tasks t JOIN agents a ON a.id = t.${agentColumn}
    WHERE t.id = ?2 AND (?3 IS NULL OR a.id = ?3) AND t.status = ?5 AND a.dispatch_url IS NOT NULL
    ON CONFLICT(task_id, agent_id, role, round) DO NOTHING
  `).bind(crypto.randomUUID(), taskId, agentId, role, status, new Date().toISOString());
}

interface PendingDispatch {
  id: string;
  task_id: string;
  agent_id: string;
  role: Role;
  round: number;
  status: "pending" | "sending";
  attempts: number;
  next_attempt_at: string;
  dispatch_url: string;
  title: string;
  kind: string;
  weight: string;
  pr_url: string | null;
}

async function sendDispatch(delivery: PendingDispatch, key: CryptoKey): Promise<string | null> {
  const body = JSON.stringify({
    event: "task.assigned",
    dispatch_id: delivery.id,
    role: delivery.role,
    round: delivery.round,
    agent_id: delivery.agent_id,
    task: {
      id: delivery.task_id, title: delivery.title, kind: delivery.kind,
      weight: delivery.weight, pr_url: delivery.pr_url,
    },
  });
  try {
    const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
    const hex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const response = await fetch(delivery.dispatch_url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Extensao-Signature-256": `sha256=${hex}`,
        "X-Extensao-Delivery": delivery.id,
      },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      redirect: "manual",
    });
    if (response.body) await response.body.cancel().catch(() => {});
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return error.name;
    }
    return "SendError";
  }
}

export async function processDispatches(
  env: WorkerEnv, taskId?: string, clock: Clock = () => new Date(),
): Promise<void> {
  const { DB: db, DISPATCH_SECRET: secret } = env;
  const { results } = await db.prepare(`
    SELECT d.*, a.dispatch_url, t.title, t.kind, t.weight, t.pr_url
    FROM dispatches d
    JOIN agents a ON a.id = d.agent_id
    JOIN tasks t ON t.id = d.task_id
    WHERE d.status IN ('pending', 'sending') AND d.next_attempt_at <= ?1
      AND a.dispatch_url IS NOT NULL AND (?2 IS NULL OR d.task_id = ?2)
    ORDER BY d.next_attempt_at, d.id
    LIMIT ?3
  `).bind(clock().toISOString(), taskId ?? null, BATCH_LIMIT).all<PendingDispatch>();
  if (results.length === 0) return;
  if (!secret) {
    console.warn(JSON.stringify({ event: "dispatch.secret_missing", pending: results.length }));
    return;
  }

  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  for (const delivery of results) {
    const now = clock();
    // For sending rows the due time is the lease expiry, and fences stale completions.
    const lease = new Date(now.getTime() + LEASE_MS).toISOString();
    const claim = await db.prepare(`
      UPDATE dispatches SET status = 'sending', next_attempt_at = ?1
      WHERE id = ?2 AND status = ?3 AND next_attempt_at = ?4 AND next_attempt_at <= ?5
        AND attempts = ?6
        AND EXISTS (SELECT 1 FROM agents WHERE id = dispatches.agent_id AND dispatch_url = ?7)
    `).bind(lease, delivery.id, delivery.status, delivery.next_attempt_at, now.toISOString(),
      delivery.attempts, delivery.dispatch_url).run();
    if (claim.meta.changes !== 1) continue;

    const error = await sendDispatch(delivery, key);
    const attempts = delivery.attempts + Number(error !== null);
    const status = error === null ? "delivered" : attempts >= MAX_ATTEMPTS ? "failed" : "pending";
    const finishedAt = clock().getTime();
    const nextAttempt = status === "pending" ? finishedAt + RETRY_BASE_MS * 2 ** (attempts - 1) : finishedAt;
    await db.prepare(`
      UPDATE dispatches SET status = ?1, attempts = ?2, next_attempt_at = ?3, last_error = ?4
      WHERE id = ?5 AND status = 'sending' AND next_attempt_at = ?6
    `).bind(status, attempts, new Date(nextAttempt).toISOString(), error, delivery.id, lease).run();
  }
}

export function scheduleTaskDispatches(ctx: ExecutionContext | undefined, env: WorkerEnv, taskId: string): void {
  ctx?.waitUntil(processDispatches(env, taskId).catch(() => {
    console.error(JSON.stringify({ event: "dispatch.processing_failed" }));
  }));
}
