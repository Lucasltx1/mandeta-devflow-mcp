/**
 * Hourly maintenance of V3 artifacts: finishes interrupted deletions and settles writes whose
 * outcome was unknown, without anyone asking. Each run does a bounded amount of work and the next
 * one continues. It has its own Cron Trigger, so it never shares D1 Free's 50 queries per
 * invocation with the super-ai cycle or with the runs.
 *
 * Live artifacts are removed by age only when V3_ARTIFACT_RETENTION_DAYS is set
 * (docs/adr/ADR-007-artifact-retention.md).
 */
import { ConfigError, type AppEnv } from "../env";
import { logger as rootLogger, type Logger } from "../logger";
import { createArtifactStore, type SweepResult } from "./artifacts";

/**
 * Minute 17: artifacts. Minutes 7 and 37: runs (run-delivery.ts). Away from the super-ai cycle, and
 * one trigger for both jobs because Workers Free allows 5 per account. Must match wrangler.jsonc.
 */
export const V3_MAINTENANCE_CRON = "7,17,37 * * * *";
const ARTIFACT_MINUTE = 17;
/** Longer than the 15 minutes a Cron Trigger may run. */
export const MAINTENANCE_LEASE_MS = 20 * 60 * 1000;
const JOB = "v3-artifact-maintenance";
const DAY_MS = 86_400_000;
const MAX_RETENTION_DAYS = 3650;

export type MaintenanceEnv = Pick<AppEnv, "DB" | "V3_ARTIFACTS"> & { readonly V3_ARTIFACT_RETENTION_DAYS?: string };

export function isArtifactMaintenanceTime(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCMinutes() === ARTIFACT_MINUTE;
}

/** The retention period, or null when unset: deleting cannot be undone, so it needs an explicit choice. */
export function artifactRetentionMs(env: Pick<MaintenanceEnv, "V3_ARTIFACT_RETENTION_DAYS">): number | null {
  const value = env.V3_ARTIFACT_RETENTION_DAYS;
  if (value === undefined) return null;
  const days = /^[0-9]{1,4}$/.test(value.trim()) ? Number(value) : 0;
  if (days < 1 || days > MAX_RETENTION_DAYS) {
    throw new ConfigError(`V3_ARTIFACT_RETENTION_DAYS must be a whole number of days from 1 to ${MAX_RETENTION_DAYS}`);
  }
  return days * DAY_MS;
}

/** Runs one sweep, or returns null when another one is still running. */
export async function maintainArtifacts(
  env: MaintenanceEnv, options: { now?: () => number; logger?: Logger } = {},
): Promise<SweepResult | null> {
  const now = options.now ?? Date.now;
  const log = options.logger ?? rootLogger.child({ component: "artifact_maintenance" });
  const retentionMs = artifactRetentionMs(env);
  const startedAt = now();
  const expiresAt = startedAt + MAINTENANCE_LEASE_MS;
  const lease = await env.DB.prepare(`
    INSERT INTO job_leases (name, expires_at) VALUES (?1, ?2)
    ON CONFLICT (name) DO UPDATE SET expires_at = ?2 WHERE expires_at <= ?3
    RETURNING expires_at
  `).bind(JOB, expiresAt, startedAt).first();
  if (lease === null) {
    log.warn("v3.artifact_maintenance.skipped", { reason: "in_flight" });
    return null;
  }
  try {
    const result = await createArtifactStore(env.V3_ARTIFACTS, env.DB, { now }).sweep(retentionMs);
    if (result.failed > 0) log.warn("v3.artifact_maintenance.partial", { ...result });
    else log.info("v3.artifact_maintenance.done", { ...result });
    return result;
  } finally {
    // Only this run's lease. If this fails, the lease expires before the next hour.
    await env.DB.prepare("DELETE FROM job_leases WHERE name = ?1 AND expires_at = ?2").bind(JOB, expiresAt).run();
  }
}
