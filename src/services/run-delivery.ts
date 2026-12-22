/**
 * Hands V3 runs to the orchestrator (docs/adr/ADR-006-first-v3-run.md): right after `start`, and
 * again from a Cron Trigger for runs that stopped. The cron also ends, without the orchestrator,
 * the runs that are past their deadline or already have a result.
 */
import { CONTRACT_VERSION, ExecutionGatewaySchemas } from "../contracts/v3";
import { ConfigError, MIN_SECRET_LENGTH } from "../env";
import { closeIdleRun, finishRun, keyOf, log, stopReason, type RunRow, type RunsEnv } from "./runs";

/** `waitUntil` ends 30 seconds after the response. */
export const START_DELIVERY_TIMEOUT_MS = 25_000;
/** Render Free takes about a minute to start an idle service. */
export const SWEEP_DELIVERY_TIMEOUT_MS = 90_000;
export const ADMISSION_TIMEOUT_MS = 10 * 60 * 1000;
export const IDLE_MS = 5 * 60 * 1000;
/** Keeps one sweep within D1 Free's 50 queries. */
export const RUNS_PER_SWEEP = 3;
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface OrchestratorEnv {
  /** Origin of the orchestrator (wrangler.jsonc `vars`). */
  readonly ORCHESTRATOR_URL?: string;
  /** Same value as in Render, set with `wrangler secret put`. */
  readonly ORCHESTRATOR_AUTH_TOKEN?: string;
}
export type DeliveryEnv = RunsEnv & OrchestratorEnv;
export type DeliveryFetcher = (url: string, init: RequestInit) => Promise<Response>;

/** Where and how to deliver. Throws while the integration is not configured. */
export function deliveryTarget(env: OrchestratorEnv): { url: string; token: string } {
  const { ORCHESTRATOR_URL: address = "", ORCHESTRATOR_AUTH_TOKEN: token = "" } = env;
  if (token.length < MIN_SECRET_LENGTH || !/^[\x21-\x7e]+$/.test(token)) {
    throw new ConfigError(`ORCHESTRATOR_AUTH_TOKEN must have at least ${MIN_SECRET_LENGTH} printable characters and no spaces`);
  }
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url === null || url.protocol !== "https:" || url.href !== `${url.origin}/`) {
    throw new ConfigError("ORCHESTRATOR_URL must be an https origin without path, credentials, query or fragment");
  }
  return { url: `${url.origin}/v3/runs/start`, token };
}

/**
 * Returns whether the orchestrator accepted the run. A failure is only logged, by a reason written
 * here: the run stays in D1 and the next sweep delivers it again.
 */
export async function deliverRun(
  env: DeliveryEnv, run: RunRow, timeoutMs: number, fetcher: DeliveryFetcher = (url, init) => fetch(url, init),
): Promise<boolean> {
  const fail = (reason: string, status: number | null = null): false => {
    log.warn("v3.run.delivery_failed", { ...keyOf(run), reason, status });
    return false;
  };
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const { url, token } = deliveryTarget(env);
    const response = await fetcher(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        version: CONTRACT_VERSION, ...keyOf(run), requestId: run.request_id, taskId: run.task_id,
        agentId: run.agent_id, runtimeId: run.runtime_id, workerId: run.worker_id,
      }),
      // Never followed, so the bearer cannot reach another host. The Workers runtime refuses "error".
      redirect: "manual",
      signal,
    });
    if (response.status !== 202) {
      await response.body?.cancel();
      return fail("http_status", response.status);
    }
    // While it starts, Render may answer with a page of its own.
    const answer = ExecutionGatewaySchemas.start.response.safeParse(await readJson(response));
    if (!answer.success || answer.data.projectId !== run.project_id || answer.data.runId !== run.run_id) return fail("invalid_response", 202);
    log.info("v3.run.delivered", keyOf(run));
    return true;
  } catch (error) {
    if (error instanceof ConfigError) return fail("not_configured");
    return fail(signal.aborted ? "timeout" : "unreachable");
  }
}

async function readJson(response: Response): Promise<unknown> {
  if (response.body === null) return null;
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  }
}

/** Delivers again, or ends, up to RUNS_PER_SWEEP active runs with no step running. */
export async function sweepRuns(env: DeliveryEnv, options: { now?: () => number; fetcher?: DeliveryFetcher } = {}): Promise<number> {
  const now = (options.now ?? Date.now)();
  const { results } = await env.DB.prepare(`
    SELECT * FROM v3_runs WHERE finished_at IS NULL AND (step_expires_at IS NULL OR step_expires_at <= ?1)
      AND ((checkpoint IS NULL AND created_at <= ?2) OR deadline_at <= ?1 OR (checkpoint IS NOT NULL AND updated_at <= ?3))
    ORDER BY updated_at LIMIT ?4
  `).bind(now, now - ADMISSION_TIMEOUT_MS, now - IDLE_MS, RUNS_PER_SWEEP).all<RunRow>();
  // One run that fails must not stop the others.
  await Promise.all(results.map(async (run) => {
    try {
      await sweepRun(env, run, now, options.fetcher);
    } catch (error) {
      log.error("v3.run.sweep_failed", { ...keyOf(run), error });
    }
  }));
  return results.length;
}

async function sweepRun(env: DeliveryEnv, run: RunRow, now: number, fetcher?: DeliveryFetcher): Promise<void> {
  const stop = run.checkpoint === null ? { outcome: "failed" as const, failureCode: "admission_interrupted" } : stopReason(run, now);
  const current = stop === null ? run : await closeIdleRun(env.DB, run, stop.outcome, stop.failureCode, now);
  if (current.checkpoint === "closing") {
    await finishRun(env, current, now);
    return;
  }
  if (current.finished_at !== null) return;
  // Moves the run to the end of the queue, so one that never advances does not block the others.
  await env.DB.prepare("UPDATE v3_runs SET updated_at = ?3 WHERE project_id = ?1 AND run_id = ?2 AND finished_at IS NULL")
    .bind(run.project_id, run.run_id, now).run();
  await deliverRun(env, current, SWEEP_DELIVERY_TIMEOUT_MS, fetcher);
}
