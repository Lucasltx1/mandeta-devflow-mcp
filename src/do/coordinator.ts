/**
 * AgentCoordinatorDO (docs/SPEC.md "Arquitetura"): single global instance that serializes
 * `claim_task`, `heartbeat_task`, lease expiry and file locks.
 *
 * - Task leases live in D1 (`tasks.claimed_by`, `tasks.lease_expires_at`). Every mutation is one
 *   conditional UPDATE ... RETURNING, so it stays atomic even if two calls interleave across an
 *   await, and even against writers outside this DO.
 * - File locks live in this DO's SQLite (`file_locks`). Acquire/release run fully synchronously
 *   (no await), so they are atomic with respect to every other call into this object.
 * - An alarm releases expired leases (reactive handoff, services/lease-recovery) and purges expired
 *   locks. The same sweep runs before every claim, so an expired lease is never taken silently.
 */
import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../env";
import { logger } from "../logger";
import { MAX_PER_SWEEP, recoverExpiredLease, recoverExpiredLeases, type LeaseRecovery } from "../services/lease-recovery";
import { agentFamily } from "../services/tiers";

export const COORDINATOR_INSTANCE_NAME = "global";

export const DEFAULT_LEASE_TTL_SEC = 900;
export const MIN_LEASE_TTL_SEC = 30;
export const MAX_LEASE_TTL_SEC = 24 * 60 * 60;
export const DEFAULT_LOCK_TTL_SEC = 1800;
export const MIN_LOCK_TTL_SEC = 30;
export const MAX_LOCK_TTL_SEC = 24 * 60 * 60;
export const MAX_LOCK_PATH_LENGTH = 1024;
const ALARM_FALLBACK_MS = 60 * 60 * 1000;
/** Delay before retrying a sweep that failed, so a failing lease cannot make the alarm spin. */
const ALARM_RETRY_MS = 60 * 1000;

const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;

const log = logger.child({ component: "AgentCoordinatorDO" });

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export class CoordinatorInputError extends Error {
  override readonly name = "CoordinatorInputError";
}

export interface ClaimTaskInput {
  readonly taskId: number;
  readonly agent: string;
  readonly expectedAssignee?: string | null;
  readonly leaseTtlSec?: number;
}

export interface TaskLease {
  readonly taskId: number;
  readonly claimedBy: string;
  readonly leaseExpiresAt: number;
  readonly status: string;
}

export type ClaimTaskResult =
  | { readonly ok: true; readonly lease: TaskLease }
  | { readonly ok: false; readonly reason: "not_found" | "not_claimable"; readonly status?: string }
  /** The family reported exhausted quota (report_quota_exhausted) and its cooldown has not ended. */
  | { readonly ok: false; readonly reason: "quota_exhausted"; readonly cooldownUntil: number }
  /** The task had another agent's expired lease: it was just recovered (handoff, rerouting); claim again. */
  | { readonly ok: false; readonly reason: "lease_recovered"; readonly previousHolder: string }
  | {
      readonly ok: false;
      readonly reason: "already_claimed";
      readonly claimedBy: string;
      readonly leaseExpiresAt: number;
    };

export type HeartbeatResult =
  | { readonly ok: true; readonly lease: TaskLease }
  | { readonly ok: false; readonly reason: "not_found" | "not_holder" | "lease_expired" };

export type ReleaseTaskResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not_found" | "not_holder" };

export interface AcquireFileLockInput {
  readonly path: string;
  readonly agent: string;
  readonly taskId?: number | null;
  readonly ttlSec?: number;
  /** Agent-facing calls: only lock if `agent` holds a live lease on `taskId` (checked atomically). */
  readonly requireHolder?: boolean;
}

export interface FileLock {
  readonly path: string;
  readonly holderAgent: string;
  readonly taskId: number | null;
  readonly expiresAt: number;
}

export type AcquireFileLockResult =
  | { readonly ok: true; readonly lock: FileLock; readonly renewed: boolean }
  | { readonly ok: false; readonly reason: "conflict"; readonly conflict: FileLock }
  | { readonly ok: false; readonly reason: "not_holder" };

export type ReleaseFileLockResult =
  | { readonly ok: true; readonly released: boolean }
  | { readonly ok: false; readonly reason: "not_holder"; readonly holderAgent: string };

export interface ExpiredLeaseSweep {
  readonly releasedTaskIds: readonly number[];
  readonly purgedLocks: number;
  readonly recoveries: readonly LeaseRecovery[];
}

type LockRow = { path: string; holder_agent: string; task_id: number | null; expires_at: number };

// ---------------------------------------------------------------------------------------------
// Validation (pure, exported for tests)
// ---------------------------------------------------------------------------------------------

export function validateAgentId(agent: unknown): string {
  if (typeof agent !== "string" || !AGENT_ID_RE.test(agent)) {
    throw new CoordinatorInputError("agent must be 1-100 chars of [A-Za-z0-9_.:-]");
  }
  return agent;
}

export function validateTaskId(taskId: unknown): number {
  if (typeof taskId !== "number" || !Number.isSafeInteger(taskId) || taskId <= 0) {
    throw new CoordinatorInputError("taskId must be a positive integer");
  }
  return taskId;
}

export function validateTtlSec(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new CoordinatorInputError(`ttl must be an integer between ${min} and ${max} seconds`);
  }
  return value;
}

/**
 * Normalizes a repo-relative path: `\` → `/`, strips `./` and leading/trailing `/`, collapses
 * duplicate slashes. Rejects empty paths, `.`/`..` segments and control characters.
 */
export function normalizeLockPath(raw: unknown): string {
  if (typeof raw !== "string") throw new CoordinatorInputError("path must be a string");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new CoordinatorInputError("path contains control characters");
  const segments = raw
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) throw new CoordinatorInputError("path must not be empty");
  if (segments.includes("..")) throw new CoordinatorInputError("path must not contain '..'");
  const path = segments.join("/");
  if (path.length > MAX_LOCK_PATH_LENGTH) throw new CoordinatorInputError("path is too long");
  return path;
}

/** True when one path equals the other or is an ancestor directory of it. */
export function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function toFileLock(row: LockRow): FileLock {
  return { path: row.path, holderAgent: row.holder_agent, taskId: row.task_id, expiresAt: row.expires_at };
}

// ---------------------------------------------------------------------------------------------
// Durable Object
// ---------------------------------------------------------------------------------------------

export class AgentCoordinatorDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS file_locks (
          path         TEXT    PRIMARY KEY,
          holder_agent TEXT    NOT NULL,
          task_id      INTEGER,
          expires_at   INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_file_locks_expires ON file_locks (expires_at);
        CREATE INDEX IF NOT EXISTS idx_file_locks_holder ON file_locks (holder_agent);
        CREATE TABLE IF NOT EXISTS lease_ttl (
          task_id INTEGER PRIMARY KEY,
          ttl_sec INTEGER NOT NULL
        );
      `);
    });
  }

  // ------------------------------------------------------------------ task leases (D1)

  /**
   * Atomically claims a task for `agent`. Succeeds when the task is PENDING, IN_PROGRESS without a
   * holder or lease, or already held by the same agent (renews the lease). Another agent's expired
   * lease is never taken over silently: it goes through the reactive handoff first (lease_recovered).
   */
  async claimTask(input: ClaimTaskInput): Promise<ClaimTaskResult> {
    const taskId = validateTaskId(input.taskId);
    const agent = validateAgentId(input.agent);
    const ttlSec = validateTtlSec(input.leaseTtlSec, DEFAULT_LEASE_TTL_SEC, MIN_LEASE_TTL_SEC, MAX_LEASE_TTL_SEC);
    const now = Date.now();
    const expiresAt = now + ttlSec * 1000;

    const claimed = await this.env.DB.prepare(
      `UPDATE tasks
          SET claimed_by = ?1, lease_expires_at = ?2, status = 'IN_PROGRESS', updated_at = ?3,
              claimed_at = CASE WHEN status = 'IN_PROGRESS' AND claimed_by = ?1 AND lease_expires_at > ?3 THEN claimed_at ELSE ?3 END
        WHERE id = ?4
          AND (?5 = 0 OR assignee IS ?6)
          AND (
            status = 'PENDING'
            OR (status = 'IN_PROGRESS'
                AND (claimed_by IS NULL OR claimed_by = ?1 OR lease_expires_at IS NULL))
          )
          AND NOT EXISTS (SELECT 1 FROM agent_profiles WHERE agent_id = ?7 AND quota_status = 'exhausted' AND cooldown_until > ?3)
       RETURNING id, claimed_by, lease_expires_at, status`,
    )
      .bind(agent, expiresAt, now, taskId, input.expectedAssignee === undefined ? 0 : 1, input.expectedAssignee ?? null, agentFamily(agent))
      .first<{ id: number; claimed_by: string; lease_expires_at: number; status: string }>();

    if (claimed !== null) {
      this.rememberLeaseTtl(taskId, ttlSec);
      await this.scheduleAlarm(expiresAt);
      log.info("task.claimed", { taskId, agent, leaseExpiresAt: expiresAt });
      return {
        ok: true,
        lease: { taskId: claimed.id, claimedBy: claimed.claimed_by, leaseExpiresAt: claimed.lease_expires_at, status: claimed.status },
      };
    }

    const current = await this.env.DB.prepare(
      "SELECT status, assignee, claimed_by, lease_expires_at FROM tasks WHERE id = ?1",
    )
      .bind(taskId)
      .first<{ status: string; assignee: string | null; claimed_by: string | null; lease_expires_at: number | null }>();
    if (current === null) return { ok: false, reason: "not_found" };
    if (input.expectedAssignee !== undefined && current.assignee !== input.expectedAssignee) {
      return { ok: false, reason: "not_claimable", status: current.status };
    }
    if (current.status === "IN_PROGRESS" && current.claimed_by !== null && current.lease_expires_at !== null && current.lease_expires_at <= now) {
      const lease = { taskId, holder: current.claimed_by, leaseExpiresAt: current.lease_expires_at };
      if ((await recoverExpiredLease(this.env, lease, now)) !== null) {
        this.ctx.storage.sql.exec("DELETE FROM file_locks WHERE holder_agent = ? AND task_id = ?", lease.holder, taskId);
      }
      return { ok: false, reason: "lease_recovered", previousHolder: lease.holder };
    }
    if (current.status === "IN_PROGRESS" && current.claimed_by !== null && current.lease_expires_at !== null) {
      return { ok: false, reason: "already_claimed", claimedBy: current.claimed_by, leaseExpiresAt: current.lease_expires_at };
    }
    const cooling = await this.env.DB.prepare(
      "SELECT cooldown_until FROM agent_profiles WHERE agent_id = ?1 AND quota_status = 'exhausted' AND cooldown_until > ?2",
    )
      .bind(agentFamily(agent), now)
      .first<{ cooldown_until: number }>();
    if (cooling !== null) return { ok: false, reason: "quota_exhausted", cooldownUntil: cooling.cooldown_until };
    return { ok: false, reason: "not_claimable", status: current.status };
  }

  private rememberLeaseTtl(taskId: number, ttlSec: number): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO lease_ttl (task_id, ttl_sec) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET ttl_sec = excluded.ttl_sec",
      taskId,
      ttlSec,
    );
  }

  private leaseTtl(taskId: number): number | undefined {
    return this.ctx.storage.sql.exec<{ ttl_sec: number }>("SELECT ttl_sec FROM lease_ttl WHERE task_id = ?", taskId).toArray()[0]?.ttl_sec;
  }

  /** Renews the lease of a task still held (and not expired) by `agent`. */
  async heartbeatTask(input: ClaimTaskInput): Promise<HeartbeatResult> {
    const taskId = validateTaskId(input.taskId);
    const agent = validateAgentId(input.agent);
    // Without an explicit TTL the lease keeps the duration chosen at claim time (or the last one given).
    const ttlSec = validateTtlSec(input.leaseTtlSec ?? this.leaseTtl(taskId), DEFAULT_LEASE_TTL_SEC, MIN_LEASE_TTL_SEC, MAX_LEASE_TTL_SEC);
    const now = Date.now();
    const expiresAt = now + ttlSec * 1000;

    const renewed = await this.env.DB.prepare(
      `UPDATE tasks SET lease_expires_at = ?1, updated_at = ?2
        WHERE id = ?3 AND status = 'IN_PROGRESS' AND claimed_by = ?4 AND lease_expires_at > ?2
       RETURNING id, claimed_by, lease_expires_at, status`,
    )
      .bind(expiresAt, now, taskId, agent)
      .first<{ id: number; claimed_by: string; lease_expires_at: number; status: string }>();

    if (renewed !== null) {
      this.rememberLeaseTtl(taskId, ttlSec);
      // The holder's locks on this task live as long as its lease. Expiry is judged now, after the
      // D1 round trip: a lock that expired meanwhile may already belong to someone else's plans.
      this.ctx.storage.sql.exec(
        "UPDATE file_locks SET expires_at = MAX(expires_at, ?) WHERE holder_agent = ? AND task_id = ? AND expires_at > ?",
        expiresAt,
        agent,
        taskId,
        Date.now(),
      );
      await this.scheduleAlarm(expiresAt);
      return {
        ok: true,
        lease: { taskId: renewed.id, claimedBy: renewed.claimed_by, leaseExpiresAt: renewed.lease_expires_at, status: renewed.status },
      };
    }

    const current = await this.env.DB.prepare("SELECT claimed_by, lease_expires_at FROM tasks WHERE id = ?1")
      .bind(taskId)
      .first<{ claimed_by: string | null; lease_expires_at: number | null }>();
    if (current === null) return { ok: false, reason: "not_found" };
    if (current.claimed_by !== agent) return { ok: false, reason: "not_holder" };
    return { ok: false, reason: "lease_expired" };
  }

  /**
   * Drops the lease of a task held by `agent` without changing its status (used by complete/handoff
   * flows after they set the new status), and releases that agent's file locks for the task.
   */
  async releaseTaskLease(input: { readonly taskId: number; readonly agent: string }): Promise<ReleaseTaskResult> {
    const taskId = validateTaskId(input.taskId);
    const agent = validateAgentId(input.agent);
    const released = await this.env.DB.prepare(
      `UPDATE tasks SET claimed_by = NULL, lease_expires_at = NULL, updated_at = ?1
        WHERE id = ?2 AND claimed_by = ?3
       RETURNING id`,
    )
      .bind(Date.now(), taskId, agent)
      .first<{ id: number }>();
    if (released === null) {
      const exists = await this.env.DB.prepare("SELECT id FROM tasks WHERE id = ?1").bind(taskId).first();
      return { ok: false, reason: exists === null ? "not_found" : "not_holder" };
    }
    await this.releaseTaskFileLocks({ taskId, agent });
    return { ok: true };
  }

  /**
   * Drops `agent`'s locks on a task it no longer holds. Callers run it after the write that ended
   * the claim; if the same agent has claimed the task again since then, its locks belong to the new
   * claim and are kept.
   */
  async releaseTaskFileLocks(input: { readonly taskId: number; readonly agent: string }): Promise<void> {
    const taskId = validateTaskId(input.taskId);
    const agent = validateAgentId(input.agent);
    // Blocked so no other coordinator call (a new claim's lock) lands between the check and the delete.
    await this.ctx.blockConcurrencyWhile(async () => {
      const held = await this.env.DB.prepare("SELECT 1 AS held FROM tasks WHERE id = ?1 AND status = 'IN_PROGRESS' AND claimed_by = ?2")
        .bind(taskId, agent)
        .first<{ held: number }>();
      if (held !== null) return;
      this.ctx.storage.sql.exec("DELETE FROM file_locks WHERE holder_agent = ? AND task_id = ?", agent, taskId);
    });
  }

  /**
   * Recovers IN_PROGRESS tasks whose lease expired (reactive handoff: back to PENDING, handoff from
   * the last checkpoint, holder throttled, reassigned) and purges expired file locks. One failing
   * task does not stop the others; the sweep throws at the end so the alarm is retried.
   */
  async releaseExpiredLeases(now: number = Date.now(), limit: number = MAX_PER_SWEEP): Promise<ExpiredLeaseSweep> {
    const purgedLocks = this.purgeExpiredLocks(now);
    const { recoveries, failures: failed } = await recoverExpiredLeases(this.env, now, limit);
    for (const r of recoveries) this.ctx.storage.sql.exec("DELETE FROM file_locks WHERE holder_agent = ? AND task_id = ?", r.holder, r.taskId);
    for (const { lease, error } of failed) log.error("lease.recovery_failed", { taskId: lease.taskId, holder: lease.holder, error });
    const failures = failed.length;
    const releasedTaskIds = recoveries.map((r) => r.taskId);
    if (releasedTaskIds.length > 0 || purgedLocks > 0) {
      log.info("leases.expired_released", { releasedTaskIds, purgedLocks });
    }
    if (failures > 0) throw new Error(`${failures} expired lease(s) could not be recovered`);
    return { releasedTaskIds, purgedLocks, recoveries };
  }

  /** Always reschedules: after a failed sweep, retries in ALARM_RETRY_MS instead of relying on runtime retries. */
  override async alarm(): Promise<void> {
    let retryAt = 0;
    try {
      await this.releaseExpiredLeases();
    } catch (error) {
      log.error("alarm.sweep_failed", { error });
      retryAt = Date.now() + ALARM_RETRY_MS;
    }
    await this.rescheduleAlarm(retryAt);
  }

  // ------------------------------------------------------------------ file locks (DO SQLite)

  /**
   * Acquires (or renews) a lock on `path`. Fails with `conflict` if another agent holds a live lock
   * on the same path, an ancestor directory, or a descendant. All reads/writes run synchronously
   * before the first await (alarm scheduling), so check-and-insert is atomic.
   */
  async acquireFileLock(input: AcquireFileLockInput): Promise<AcquireFileLockResult> {
    const path = normalizeLockPath(input.path);
    const agent = validateAgentId(input.agent);
    const taskId = input.taskId === undefined || input.taskId === null ? null : validateTaskId(input.taskId);
    const ttlSec = validateTtlSec(input.ttlSec, DEFAULT_LOCK_TTL_SEC, MIN_LOCK_TTL_SEC, MAX_LOCK_TTL_SEC);
    if (input.requireHolder !== true) return this.lockPath(path, agent, taskId, ttlSec);
    if (taskId === null) throw new CoordinatorInputError("taskId is required to lock files for a task");
    // No other call into this DO (claims, lock cleanups) runs between the lease check and the insert,
    // so a lock is never created for a lease that just ended.
    return this.ctx.blockConcurrencyWhile(async () => {
      const held = await this.env.DB.prepare(
        "SELECT 1 AS held FROM tasks WHERE id = ?1 AND status = 'IN_PROGRESS' AND claimed_by = ?2 AND lease_expires_at > ?3",
      )
        .bind(taskId, agent, Date.now())
        .first<{ held: number }>();
      if (held === null) return { ok: false, reason: "not_holder" } as const;
      return this.lockPath(path, agent, taskId, ttlSec);
    });
  }

  private async lockPath(path: string, agent: string, taskId: number | null, ttlSec: number): Promise<AcquireFileLockResult> {
    const now = Date.now();
    const expiresAt = now + ttlSec * 1000;

    this.purgeExpiredLocks(now);
    const others = this.ctx.storage.sql
      .exec<LockRow>("SELECT path, holder_agent, task_id, expires_at FROM file_locks WHERE holder_agent != ?", agent)
      .toArray();
    const conflict = others.find((row) => pathsOverlap(row.path, path));
    if (conflict !== undefined) {
      log.info("lock.conflict", { path, agent, holderAgent: conflict.holder_agent });
      return { ok: false, reason: "conflict", conflict: toFileLock(conflict) };
    }

    const existing = this.ctx.storage.sql
      .exec<LockRow>("SELECT path, holder_agent, task_id, expires_at FROM file_locks WHERE path = ?", path)
      .toArray();
    this.ctx.storage.sql.exec(
      `INSERT INTO file_locks (path, holder_agent, task_id, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET holder_agent = excluded.holder_agent, task_id = excluded.task_id,
                                       expires_at = excluded.expires_at`,
      path,
      agent,
      taskId,
      expiresAt,
    );
    await this.scheduleAlarm(expiresAt);
    return { ok: true, lock: { path, holderAgent: agent, taskId, expiresAt }, renewed: existing.length > 0 };
  }

  /** Releases `path` if held by `agent`. Releasing a missing/expired lock is a no-op success. */
  releaseFileLock(input: { readonly path: string; readonly agent: string }): ReleaseFileLockResult {
    const path = normalizeLockPath(input.path);
    const agent = validateAgentId(input.agent);
    const now = Date.now();
    this.purgeExpiredLocks(now);
    const row = this.ctx.storage.sql
      .exec<Pick<LockRow, "holder_agent">>("SELECT holder_agent FROM file_locks WHERE path = ?", path)
      .toArray()[0];
    if (row === undefined) return { ok: true, released: false };
    if (row.holder_agent !== agent) return { ok: false, reason: "not_holder", holderAgent: row.holder_agent };
    this.ctx.storage.sql.exec("DELETE FROM file_locks WHERE path = ? AND holder_agent = ?", path, agent);
    return { ok: true, released: true };
  }

  /** Live (non-expired) locks, optionally filtered by holder. */
  listFileLocks(filter: { readonly agent?: string } = {}): FileLock[] {
    const now = Date.now();
    const rows =
      filter.agent === undefined
        ? this.ctx.storage.sql
            .exec<LockRow>(
              "SELECT path, holder_agent, task_id, expires_at FROM file_locks WHERE expires_at > ? ORDER BY path",
              now,
            )
            .toArray()
        : this.ctx.storage.sql
            .exec<LockRow>(
              "SELECT path, holder_agent, task_id, expires_at FROM file_locks WHERE expires_at > ? AND holder_agent = ? ORDER BY path",
              now,
              validateAgentId(filter.agent),
            )
            .toArray();
    return rows.map(toFileLock);
  }

  // ------------------------------------------------------------------ internals

  private purgeExpiredLocks(now: number): number {
    return this.ctx.storage.sql.exec("DELETE FROM file_locks WHERE expires_at <= ?", now).rowsWritten;
  }

  /** Moves the alarm earlier if `at` precedes the currently scheduled one. */
  private async scheduleAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }

  /** After a sweep, schedules the next alarm at the earliest pending lease/lock expiry, not before `notBefore`. */
  private async rescheduleAlarm(notBefore = 0): Promise<void> {
    const nextLock = this.ctx.storage.sql
      .exec<{ next: number | null }>("SELECT MIN(expires_at) AS next FROM file_locks")
      .toArray()[0]?.next;
    const nextLease = await this.env.DB.prepare(
      "SELECT MIN(lease_expires_at) AS next FROM tasks WHERE status = 'IN_PROGRESS' AND lease_expires_at IS NOT NULL",
    ).first<{ next: number | null }>();
    const candidates = [nextLock, nextLease?.next].filter((v): v is number => typeof v === "number");
    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(Math.max(Math.min(...candidates), notBefore));
    } else {
      // Leases may also be set by writers outside this DO; keep a slow safety sweep.
      await this.ctx.storage.setAlarm(Date.now() + ALARM_FALLBACK_MS);
    }
  }
}

/** Stub for the single global coordinator instance. */
export function getCoordinator(env: Pick<AppEnv, "COORDINATOR_DO">): DurableObjectStub<AgentCoordinatorDO> {
  return env.COORDINATOR_DO.get(env.COORDINATOR_DO.idFromName(COORDINATOR_INSTANCE_NAME));
}
