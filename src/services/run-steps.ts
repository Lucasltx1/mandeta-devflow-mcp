/**
 * Steps of a V3 run, called by the orchestrator (docs/adr/ADR-006-first-v3-run.md). Each call runs
 * at most one step. Whoever takes a step holds a token for STEP_LEASE_MS; a result that arrives
 * later, or from another holder, is refused.
 */
import { CONTRACT_VERSION, type ExecutionResponse, type ModelRequest, type ModelResponse } from "../contracts/v3";
import type { CircuitOutcome } from "../do/provider-circuit";
import { AgentRouter, type AgentRoute } from "./agent-router";
import { createArtifactStore } from "./artifacts";
import { ServiceError } from "./errors";
import { createModelGateway, TruncatedReplyError, workersAiAdapter } from "./model-gateway";
import { recordSpend, reserveBudget } from "./run-budget";
import {
  closeIdleRun, findRun, finishRun, generationLimit, isRunning, keyOf, loadRun, log, MAX_GENERATIONS, MAX_OUTPUT_TOKENS, MAX_WRITES,
  OUTPUT_ARTIFACT_ID, policyOf, RUN_AUTONOMY, RUN_CAPABILITY, RUN_MODELS, RUN_PROVIDER_ID, runReservation, stopReason, toStatus,
  type RunKey, type RunRow, type RunsEnv, type RunStatus,
} from "./runs";

export const STEP_LEASE_MS = 120_000;
/**
 * With 60 s, a run with a full prompt failed twice, probably on this limit. Change it together with
 * RESUME_TIMEOUT_SECONDS (orchestrator/app/worker_client.py), which must stay longer.
 */
export const MODEL_TIMEOUT_MS = 100_000;
/** Longer than the model call, so a slow success does not reopen the circuit. */
export const PROBE_TIMEOUT_MS = 115_000;

type Clock = () => number;

/** A finished run answers like one that does not exist. */
async function activeRun(env: RunsEnv, key: RunKey): Promise<RunRow> {
  const run = await findRun(env.DB, key);
  if (run === null || run.finished_at !== null || run.checkpoint === null) throw new ServiceError("not_found", "no active run");
  return run;
}

export async function runCheckpoint(env: RunsEnv, key: RunKey): Promise<ExecutionResponse<"checkpoint">> {
  const run = await activeRun(env, key);
  return { version: CONTRACT_VERSION, projectId: run.project_id, runId: run.run_id, checkpointId: run.checkpoint ?? "admitted" };
}

/** Runs the step after `checkpointId`. If the run is already past it, only reports the state. */
export async function resumeRun(env: RunsEnv, key: RunKey, checkpointId: string, clock: Clock = Date.now): Promise<RunStatus> {
  const run = await activeRun(env, key);
  if (run.checkpoint !== checkpointId || isRunning(run, clock())) return toStatus(run, clock());
  if (run.checkpoint === "closing") return toStatus(await finishRun(env, run, clock()), clock());
  if (stopReason(run, clock()) !== null) return toStatus(await stopIfDue(env, run, clock()), clock());
  const next = run.checkpoint === "admitted" ? await generate(env, run, clock) : await store(env, run, clock);
  return toStatus(next, clock());
}

async function stopIfDue(env: RunsEnv, run: RunRow, now: number): Promise<RunRow> {
  const stop = stopReason(run, now);
  return stop === null ? run : closeIdleRun(env.DB, run, stop.outcome, stop.failureCode, now);
}

/** Gives the step up. The attempt still counts, and the run stops here if it was the last one. */
async function endStep(env: RunsEnv, run: RunRow, now: number): Promise<RunRow> {
  const released = await env.DB.prepare(`
    UPDATE v3_runs SET step_token = NULL, step_expires_at = NULL, updated_at = ?4
    WHERE project_id = ?1 AND run_id = ?2 AND step_token = ?3 RETURNING *
  `).bind(run.project_id, run.run_id, run.step_token, now).first<RunRow>();
  return released === null ? loadRun(env.DB, keyOf(run)) : stopIfDue(env, released, now);
}

// ----------------------------------------------------------------------------------- generation

async function generate(env: RunsEnv, before: RunRow, clock: Clock): Promise<RunRow> {
  const now = clock();
  const limit = generationLimit(before.model_id);
  // The worst case is charged together with the attempt: if this call dies, the charge stays.
  const run = await env.DB.prepare(`
    UPDATE v3_runs SET step_token = ?3, step_expires_at = ?4, updated_at = ?5, generations = generations + 1,
      spent_tokens = spent_tokens + ?6, spent_cost_usd_micros = spent_cost_usd_micros + ?7
    WHERE project_id = ?1 AND run_id = ?2 AND checkpoint = 'admitted' AND cancel_requested = 0
      AND generations < ?8 AND (step_expires_at IS NULL OR step_expires_at <= ?5)
    RETURNING *
  `).bind(before.project_id, before.run_id, crypto.randomUUID(), now + STEP_LEASE_MS, now, limit.tokens, limit.costUsdMicros, MAX_GENERATIONS)
    .first<RunRow>();
  if (run === null) return loadRun(env.DB, keyOf(before));

  let route: AgentRoute | null = null;
  try {
    route = await routeOf(env, run);
    if (route !== null) await chargeBudget(env.DB, run, now);
  } catch (error) {
    if (route !== null) await report(run, route, "cancelled");
    await undoGeneration(env.DB, run, clock());
    throw error;
  }
  if (route === null) {
    log.warn("v3.run.no_route", keyOf(run));
    return undoGeneration(env.DB, run, clock());
  }

  let reply: GeneratedText;
  try {
    reply = await callModel(env, run);
  } catch (error) {
    log.warn("v3.run.generation_failed", { ...keyOf(run), generation: run.generations, kind: error instanceof Error ? error.name : "Error" });
    try {
      return await endStep(env, run, clock());
    } finally {
      await report(run, route, "provider_failure");
    }
  }
  try {
    return await storeReply(env.DB, run, reply, clock());
  } finally {
    await report(run, route, "success");
  }
}

/** The run's own agent, chosen under the policy it was admitted with. Null when it cannot run now. */
async function routeOf(env: RunsEnv, run: RunRow): Promise<AgentRoute | null> {
  const route = await new AgentRouter({ probeTimeoutMs: PROBE_TIMEOUT_MS }).route(
    env,
    { projectId: run.project_id, requiredCapabilities: [RUN_CAPABILITY], autonomyLevel: RUN_AUTONOMY },
    {
      permissions: { projectId: run.project_id, capabilities: [RUN_CAPABILITY] },
      policy: policyOf(run),
      // What this run reserved: the project's balance already excludes it.
      remainingBudget: runReservation(run.model_id),
      estimates: [{ agentId: run.agent_id, ...generationLimit(run.model_id), latencyMs: 0 }],
    },
  );
  if (route === null) return null;
  const { providerId, modelId } = route.agent.profile;
  if (providerId === run.provider_id && modelId === run.model_id) return route;
  // The registry changed after the admission: the run keeps the model it was admitted with.
  await report(run, route, "cancelled");
  return null;
}

/** Copies the run's charge to the budget before the model is called (run-budget.ts, recordSpend). */
async function chargeBudget(db: D1Database, run: RunRow, now: number): Promise<void> {
  const key = keyOf(run);
  const reservation = runReservation(run.model_id);
  // Repeating the reservation returns it, with what is recorded, or fails if it was closed.
  const { spent } = await reserveBudget(db, key, reservation, reservation, now);
  await recordSpend(db, key, spent, { tokens: run.spent_tokens, costUsdMicros: run.spent_cost_usd_micros }, now);
}

/** Nothing was called, so the attempt and its charge are taken back. */
async function undoGeneration(db: D1Database, run: RunRow, now: number): Promise<RunRow> {
  const limit = generationLimit(run.model_id);
  const undone = await db.prepare(`
    UPDATE v3_runs SET step_token = NULL, step_expires_at = NULL, updated_at = ?4, generations = generations - 1,
      spent_tokens = spent_tokens - ?5, spent_cost_usd_micros = spent_cost_usd_micros - ?6
    WHERE project_id = ?1 AND run_id = ?2 AND step_token = ?3 RETURNING *
  `).bind(run.project_id, run.run_id, run.step_token, now, limit.tokens, limit.costUsdMicros).first<RunRow>();
  return undone ?? loadRun(db, keyOf(run));
}

/** `text` is null when the answer was cut at the output limit. */
type GeneratedText = Pick<ModelResponse, "usage"> & { readonly text: string | null };

async function callModel(env: RunsEnv, run: RunRow): Promise<GeneratedText> {
  const gateway = createModelGateway({
    adapters: [workersAiAdapter(RUN_PROVIDER_ID, env.AI, RUN_MODELS)], timeoutMs: MODEL_TIMEOUT_MS, logger: log,
  });
  const reply: GeneratedText = await gateway.generate({
    version: CONTRACT_VERSION, ...keyOf(run), requestId: `${run.run_id}:generation-${run.generations}`,
    providerId: run.provider_id, modelId: run.model_id,
    messages: JSON.parse(run.prompt_json ?? "[]") as ModelRequest["messages"], maxOutputTokens: MAX_OUTPUT_TOKENS,
  }).catch((error: unknown) => {
    if (error instanceof TruncatedReplyError) return { usage: error.usage, text: null };
    throw error;
  });
  if (reply.text?.trim() === "") throw new Error("the model returned an empty text");
  return reply;
}

/**
 * Stores the text with its real usage. If a cancellation came meanwhile, the text is dropped. Without
 * a text the run fails at once: the same prompt would most likely be cut again, and charged again.
 */
async function storeReply(db: D1Database, run: RunRow, { text, usage }: GeneratedText, now: number): Promise<RunRow> {
  const limit = generationLimit(run.model_id);
  const stored = await db.prepare(`
    UPDATE v3_runs SET step_token = NULL, step_expires_at = NULL, updated_at = ?4,
      spent_tokens = spent_tokens - ?5 + ?6, spent_cost_usd_micros = spent_cost_usd_micros - ?7 + ?8,
      output_text = CASE cancel_requested WHEN 0 THEN ?9 END,
      checkpoint = CASE WHEN cancel_requested = 0 AND ?9 IS NOT NULL THEN 'generated' ELSE 'closing' END,
      outcome = CASE WHEN cancel_requested = 1 THEN 'cancelled' WHEN ?9 IS NULL THEN 'failed' END,
      failure_code = CASE WHEN cancel_requested = 0 AND ?9 IS NULL THEN 'output_truncated' END
    WHERE project_id = ?1 AND run_id = ?2 AND step_token = ?3 AND step_expires_at > ?4 RETURNING *
  `).bind(
    run.project_id, run.run_id, run.step_token, now, limit.tokens, usage.inputTokens + usage.outputTokens,
    limit.costUsdMicros, usage.costUsdMicros, text,
  ).first<RunRow>();
  if (stored !== null) return stored;
  log.warn("v3.run.late_result", { ...keyOf(run), step: "generation" });
  return loadRun(db, keyOf(run));
}

/** The run does not depend on the circuit record, so a failure to write it is only logged. */
async function report(run: RunRow, route: AgentRoute, outcome: CircuitOutcome): Promise<void> {
  try {
    await route.finish(outcome);
  } catch (error) {
    log.error("v3.run.circuit_report_failed", { ...keyOf(run), outcome, error });
  }
}

// ------------------------------------------------------------------------------------- artifact

async function store(env: RunsEnv, before: RunRow, clock: Clock): Promise<RunRow> {
  const now = clock();
  const token = crypto.randomUUID();
  const run = await env.DB.prepare(`
    UPDATE v3_runs SET step_token = ?3, step_expires_at = ?4, updated_at = ?5, writes = writes + 1
    WHERE project_id = ?1 AND run_id = ?2 AND checkpoint = 'generated' AND cancel_requested = 0
      AND writes < ?6 AND (step_expires_at IS NULL OR step_expires_at <= ?5)
    RETURNING *
  `).bind(before.project_id, before.run_id, token, now + STEP_LEASE_MS, now, MAX_WRITES).first<RunRow>();
  if (run === null) return loadRun(env.DB, keyOf(before));

  try {
    // A repeated write replaces the previous version, so the run lists one artifact at most.
    await createArtifactStore(env.V3_ARTIFACTS, env.DB, { now: clock }).put(
      { version: CONTRACT_VERSION, ...keyOf(run) }, OUTPUT_ARTIFACT_ID, "text/markdown", new TextEncoder().encode(run.output_text ?? ""),
      { ...keyOf(run), token },
    );
  } catch (error) {
    const reason = error instanceof ServiceError ? error.details?.reason : undefined;
    log.warn("v3.run.write_failed", { ...keyOf(run), write: run.writes, reason: reason ?? (error instanceof Error ? error.name : "Error") });
    const released = await endStep(env, run, clock());
    if (reason !== "quota_exceeded" || released.checkpoint !== "generated") return released;
    return closeIdleRun(env.DB, released, "failed", "artifact_quota_exceeded", clock());
  }
  // A cancellation that came during the write is too late: the artifact is stored.
  const stored = await env.DB.prepare(`
    UPDATE v3_runs SET step_token = NULL, step_expires_at = NULL, updated_at = ?4, checkpoint = 'closing', outcome = 'succeeded'
    WHERE project_id = ?1 AND run_id = ?2 AND step_token = ?3 AND step_expires_at > ?4 RETURNING *
  `).bind(run.project_id, run.run_id, run.step_token, clock()).first<RunRow>();
  if (stored !== null) return stored;
  log.warn("v3.run.late_result", { ...keyOf(run), step: "write" });
  return loadRun(env.DB, keyOf(run));
}
