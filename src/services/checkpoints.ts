/**
 * Task checkpoints (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)", task 18).
 *
 * An agent sends a checkpoint with heartbeat_task at each relevant step. When its lease expires
 * (for example because it ran out of tokens), the reactive handoff is built from the last one.
 */
import { invalid, withoutCredential } from "./errors";

export const MAX_CHECKPOINT_BYTES = 8 * 1024;
export const CHECKPOINTS_KEPT = 20;
const CHECKPOINT_KEYS = new Set(["step", "files_touched", "decisions", "next_steps", "branch", "head_sha"]);
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,255}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;

export interface Checkpoint {
  readonly step: string;
  readonly files_touched: string[];
  readonly decisions: string[];
  readonly next_steps: string | null;
  readonly branch: string | null;
  readonly head_sha: string | null;
}

export interface StoredCheckpoint extends Checkpoint {
  readonly id: number;
  readonly taskId: number;
  readonly agent: string;
  readonly createdAt: number;
}

function text(value: unknown, field: string, max: number, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw invalid(`checkpoint.${field} is required`);
    return null;
  }
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw invalid(`checkpoint.${field} must be a non-empty string of at most ${max} chars`);
  }
  return value;
}

function list(value: unknown, field: string, maxItems: number, maxLen: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems) throw invalid(`checkpoint.${field} must be an array of at most ${maxItems} items`);
  return value.map((item, i) => {
    if (typeof item !== "string" || item === "" || item.length > maxLen) {
      throw invalid(`checkpoint.${field}[${i}] must be a non-empty string of at most ${maxLen} chars`);
    }
    return item;
  });
}

/** Validates a raw checkpoint: known keys only, field limits and at most 8 KB of UTF-8 JSON. */
export function validateCheckpoint(raw: unknown): Checkpoint {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalid("checkpoint must be an object");
  const unknown = Object.keys(raw).filter((k) => !CHECKPOINT_KEYS.has(k));
  if (unknown.length > 0) throw invalid(`checkpoint has unknown fields: ${unknown.join(", ")}`);
  const r = raw as Record<string, unknown>;
  const branch = text(r["branch"], "branch", 255, false);
  if (branch !== null && !BRANCH_RE.test(branch)) throw invalid("checkpoint.branch has invalid characters");
  const headSha = text(r["head_sha"], "head_sha", 40, false);
  if (headSha !== null && !SHA_RE.test(headSha)) throw invalid("checkpoint.head_sha must be 7-40 lowercase hex chars");
  const checkpoint: Checkpoint = {
    step: text(r["step"], "step", 2_000, true) ?? "",
    files_touched: list(r["files_touched"], "files_touched", 200, 1024),
    decisions: list(r["decisions"], "decisions", 50, 2_000),
    next_steps: text(r["next_steps"], "next_steps", 4_000, false),
    branch,
    head_sha: headSha,
  };
  const serialized = withoutCredential(JSON.stringify(checkpoint), "checkpoint");
  const bytes = new TextEncoder().encode(serialized).length;
  if (bytes > MAX_CHECKPOINT_BYTES) throw invalid(`checkpoint is ${bytes} bytes; the limit is ${MAX_CHECKPOINT_BYTES}`);
  return checkpoint;
}

/** Stores a checkpoint and keeps only the newest CHECKPOINTS_KEPT for the task (one transaction). */
export async function saveCheckpoint(env: { readonly DB: D1Database }, taskId: number, agent: string, checkpoint: Checkpoint): Promise<number> {
  const [inserted] = await env.DB.batch([
    env.DB.prepare("INSERT INTO task_checkpoints (task_id, agent, checkpoint_json) VALUES (?1, ?2, ?3) RETURNING id").bind(
      taskId,
      agent,
      JSON.stringify(checkpoint),
    ),
    env.DB.prepare(
      `DELETE FROM task_checkpoints WHERE task_id = ?1
         AND id NOT IN (SELECT id FROM task_checkpoints WHERE task_id = ?1 ORDER BY id DESC LIMIT ?2)`,
    ).bind(taskId, CHECKPOINTS_KEPT),
  ]);
  const id = (inserted?.results[0] as { id?: number } | undefined)?.id;
  if (id === undefined) throw new Error(`checkpoint insert for task ${taskId} returned no id`);
  return id;
}

interface CheckpointRow {
  id: number;
  task_id: number;
  agent: string;
  checkpoint_json: string;
  created_at: number;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function toStored(row: CheckpointRow): StoredCheckpoint {
  const parsed = JSON.parse(row.checkpoint_json) as Partial<Checkpoint>;
  return {
    id: row.id,
    taskId: row.task_id,
    agent: row.agent,
    createdAt: row.created_at,
    step: parsed.step ?? "",
    files_touched: strings(parsed.files_touched),
    decisions: strings(parsed.decisions),
    next_steps: parsed.next_steps ?? null,
    branch: parsed.branch ?? null,
    head_sha: parsed.head_sha ?? null,
  };
}

export async function latestCheckpoint(env: { readonly DB: D1Database }, taskId: number): Promise<StoredCheckpoint | null> {
  const row = await env.DB.prepare("SELECT * FROM task_checkpoints WHERE task_id = ?1 ORDER BY id DESC LIMIT 1")
    .bind(taskId)
    .first<CheckpointRow>();
  return row === null ? null : toStored(row);
}

/** Latest checkpoint of each task, in one query (lease sweeps load a whole batch at once). */
export async function latestCheckpoints(env: { readonly DB: D1Database }, taskIds: readonly number[]): Promise<Map<number, StoredCheckpoint>> {
  if (taskIds.length === 0) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT * FROM task_checkpoints WHERE id IN (
       SELECT MAX(id) FROM task_checkpoints WHERE task_id IN (SELECT value FROM json_each(?1)) GROUP BY task_id)`,
  )
    .bind(JSON.stringify(taskIds))
    .all<CheckpointRow>();
  return new Map(results.map((row) => [row.task_id, toStored(row)]));
}

export async function countCheckpoints(env: { readonly DB: D1Database }, taskId: number): Promise<number> {
  const row = await env.DB.prepare("SELECT count(*) AS n FROM task_checkpoints WHERE task_id = ?1").bind(taskId).first<{ n: number }>();
  return row?.n ?? 0;
}

/** Human-readable checkpoint for handoffs and context packs. */
export function describeCheckpoint(cp: Checkpoint): string {
  const lines = [
    `Passo: ${cp.step}`,
    cp.decisions.length > 0 ? `Decisões:\n${cp.decisions.map((d) => `- ${d}`).join("\n")}` : "",
    cp.files_touched.length > 0 ? `Arquivos: ${cp.files_touched.join(", ")}` : "",
    cp.branch === null ? "" : `Branch: ${cp.branch}${cp.head_sha === null ? "" : ` @ ${cp.head_sha}`}`,
    cp.next_steps === null ? "" : `Próximo: ${cp.next_steps}`,
  ];
  return lines.filter((l) => l !== "").join("\n");
}
