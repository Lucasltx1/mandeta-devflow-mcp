/**
 * Daily check of the orchestrator, from the super-ai Cron Trigger: opens a notice for the operator
 * (operator-notices.ts) when the service does not answer, the retention sweep failed or the
 * checkpoint database is close to the Supabase Free limit, and resolves it when that ends.
 */
import { logger as rootLogger, type Logger } from "../logger";
import { openNotice, resolveNotice } from "./operator-notices";
import {
  fetchOrchestratorStatus, orchestratorConfig,
  type OrchestratorConfig, type OrchestratorEnv, type OrchestratorStatus, type StatusFailure, type StatusFetcher, type StatusResult,
} from "./orchestrator-client";

/** Failed attempts in a row before the service counts as unavailable. */
export const MAX_ATTEMPTS = 5;
export const RETRY_PAUSE_MS = 20_000;
/** While the first sweep runs. Shorter than the 15 idle minutes after which Render Free stops the service. */
export const SWEEP_PAUSE_MS = 60_000;
/** The last request starts by then and takes at most 90 s: under the 15 minutes of a Cron Trigger. */
export const WATCH_BUDGET_MS = 12 * 60_000;
export const DATABASE_LIMIT_BYTES = 500_000_000;
export const DATABASE_WARNING_RATIO = 0.8;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/**
 * Only the ticks of this UTC hour check: the invocation is shared with the super-ai cycle, and D1
 * Free allows 50 queries in each one. The second tick of the hour is the chance to run if the first is lost.
 */
const WATCH_HOUR_UTC = 9;
const JOB = "orchestrator-watch";
const GUIDE = "infra/README.md, seção \"Daily check\"";

export const NOTICE_UNAVAILABLE = "orchestrator_unavailable";
export const NOTICE_SWEEP = "orchestrator_sweep_failed";
export const NOTICE_DATABASE = "orchestrator_database_size";

export type WatchEnv = OrchestratorEnv & { readonly DB: D1Database };
export type WatchOutcome = "disabled" | "already_checked" | "checked" | "unavailable";

export interface WatchDeps {
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly fetcher?: StatusFetcher;
  readonly logger?: Logger;
}

const FAILURE_TEXT: Readonly<Record<StatusFailure, string>> = {
  timeout: "não respondeu a tempo",
  unreachable: "não aceitou a conexão",
  unauthorized: "recusou o token: ORCHESTRATOR_AUTH_TOKEN precisa ser igual no Worker e no Render",
  database_unavailable: "está no ar, mas não conseguiu consultar o banco",
  status_busy: "continuou ocupado com outra consulta de estado",
  http_error: "respondeu com erro",
  invalid_response: "respondeu em um formato inesperado",
};

export function isWatchTime(scheduledTime: number): boolean {
  return Math.floor((scheduledTime % DAY_MS) / HOUR_MS) === WATCH_HOUR_UTC;
}

/** One check per UTC day: the lease lasts until midnight and is never released earlier. */
async function claimDay(db: D1Database, now: number): Promise<boolean> {
  const midnight = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
  const row = await db.prepare(`
    INSERT INTO job_leases (name, expires_at) VALUES (?1, ?2)
    ON CONFLICT (name) DO UPDATE SET expires_at = ?2 WHERE expires_at <= ?3
    RETURNING expires_at
  `).bind(JOB, midnight, now).first();
  return row !== null;
}

/** The service starts its first sweep when it wakes up and reports nothing until that sweep ends. */
function sweepPending(status: OrchestratorStatus): boolean {
  return status.retention.days !== null && status.retention.last_sweep === null;
}

interface Reading {
  /** The last attempt: whether the service is available now. */
  readonly latest: StatusResult;
  /** The last valid answer, which a later failure does not undo. */
  readonly status: OrchestratorStatus | null;
}

/**
 * Repeats while the service is starting or its first sweep runs: the outcome of a sweep is only in
 * the memory of the service, so it is lost if nobody asks before Render stops it.
 */
async function readStatus(config: OrchestratorConfig, deps: WatchDeps): Promise<Reading> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const deadline = now() + WATCH_BUDGET_MS;
  let latest = await fetchOrchestratorStatus(config, deps.fetcher);
  let status = latest.ok ? latest.status : null;
  let failures = latest.ok ? 0 : 1;
  while (failures < MAX_ATTEMPTS && (latest.ok ? sweepPending(latest.status) : latest.reason !== "unauthorized")) {
    const pause = latest.ok ? SWEEP_PAUSE_MS : RETRY_PAUSE_MS;
    if (now() + pause > deadline) break;
    await sleep(pause);
    latest = await fetchOrchestratorStatus(config, deps.fetcher);
    failures = latest.ok ? 0 : failures + 1;
    if (latest.ok) status = latest.status;
  }
  return { latest, status };
}

function unavailableMessage(result: Extract<StatusResult, { ok: false }>): string {
  const code = result.httpStatus === null ? "" : ` (HTTP ${result.httpStatus})`;
  const cause = result.reason === "unauthorized" ? "" : " O projeto do Supabase pode estar pausado.";
  return `O orchestrator ${FAILURE_TEXT[result.reason]}${code}.${cause} Como conferir: ${GUIDE}.`;
}

function sweepNotice(env: WatchEnv, status: OrchestratorStatus, now: number): D1PreparedStatement[] {
  const { days, last_sweep: sweep } = status.retention;
  if (days === null || sweep?.status === "succeeded") return [resolveNotice(env, NOTICE_SWEEP, now)];
  // Another instance held the lock: nothing is known, so an open notice stays.
  if (sweep?.status === "skipped_locked") return [];
  const problem = sweep === null
    ? "O orchestrator não informou o resultado da varredura de retenção durante a verificação diária"
    : `A última varredura de retenção do orchestrator ${sweep.status === "failed" ? "falhou" : "terminou com falhas em algumas threads"}`;
  return [openNotice(env, NOTICE_SWEEP, `${problem}. Como conferir: ${GUIDE}.`, now)];
}

function databaseNotice(env: WatchEnv, status: OrchestratorStatus, now: number): D1PreparedStatement {
  const ratio = status.database_size_bytes / DATABASE_LIMIT_BYTES;
  if (ratio <= DATABASE_WARNING_RATIO) return resolveNotice(env, NOTICE_DATABASE, now);
  const megabytes = Math.round(status.database_size_bytes / 1_000_000);
  return openNotice(env, NOTICE_DATABASE,
    `O banco de checkpoints está com ${megabytes} MB, ${Math.floor(ratio * 100)}% dos 500 MB do plano gratuito do Supabase. O que fazer: ${GUIDE}.`, now);
}

export async function watchOrchestrator(env: WatchEnv, deps: WatchDeps = {}): Promise<WatchOutcome> {
  const now = deps.now ?? Date.now;
  const log = deps.logger ?? rootLogger.child({ component: "orchestrator_watch" });
  const config = orchestratorConfig(env);
  if (config === null) {
    log.info("orchestrator.watch.disabled", { reason: "not_configured" });
    return "disabled";
  }
  if (!(await claimDay(env.DB, now()))) return "already_checked";

  const { latest, status: lastStatus } = await readStatus(config, deps);
  if (!latest.ok) {
    log.warn("orchestrator.watch.unavailable", { reason: latest.reason, httpStatus: latest.httpStatus });
    await env.DB.batch([
      openNotice(env, NOTICE_UNAVAILABLE, unavailableMessage(latest), now()),
      // An earlier answer still tells the size. It had no sweep result, or the check would have ended there.
      ...(lastStatus === null ? [] : [databaseNotice(env, lastStatus, now())]),
    ]);
    return "unavailable";
  }
  const { status } = latest;
  await env.DB.batch([
    resolveNotice(env, NOTICE_UNAVAILABLE, now()),
    ...sweepNotice(env, status, now()),
    databaseNotice(env, status, now()),
  ]);
  log.info("orchestrator.watch.checked", {
    databaseSizeBytes: status.database_size_bytes,
    checkpointSchemaSizeBytes: status.checkpoint_schema_size_bytes,
    sweep: status.retention.last_sweep?.status ?? null,
  });
  return "checked";
}
