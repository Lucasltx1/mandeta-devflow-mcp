/** One agent family's loop: poll, claim, run the CLI, then deliver, report exhausted quota or block the task. */
import { z } from "zod";
import { missingApproval, type CliResult } from "./clis.ts";
import { detectQuota, type QuotaFailure } from "./quota.ts";

/** The server answered and refused the call; `code` is its error category. Other errors from McpPort are worth retrying. */
export class ToolRefusal extends Error {
  readonly code: string;
  constructor(tool: string, code: string) {
    super(`${tool}: ${code}`);
    this.code = code;
  }
}
/** The server's answer does not have the agreed shape: asking again gives the same answer. */
export class ProtocolError extends Error {}
/** Retrying cannot help: rejected credential, wrong identity, or a family or project the server refuses. */
export class FatalError extends Error {}

export interface McpPort {
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
}
export interface WorkerOptions {
  readonly family: string;
  readonly project: string;
  readonly once: boolean;
  /** Also run tasks explicitly assigned to the family, not only those routed to live executors. */
  readonly includeAssigned: boolean;
  readonly timeoutMs: number;
  readonly mcp: McpPort;
  /** Must stop the CLI when `signal` fires: the task is no longer this runner's. */
  readonly run: (task: number, signal: AbortSignal) => Promise<CliResult>;
  readonly signal: AbortSignal;
  readonly now: () => number;
  /** Resolves early, without failing, when `signal` fires. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly log: (entry: Record<string, unknown>) => void;
}
export type Outcome = "idle" | "delivered" | "quota" | "blocked" | "lost" | "stopped" | "misconfigured" | "refused";

export const POLL_MS = 20_000;
/** Well below any lease, so that a missed renewal or two costs nothing. */
export const RENEW_MS = 120_000;
const RETRY_MS = 5_000;
const MAX_SLEEP_MS = 60_000;
const LEASE_MARGIN_SEC = 300;
const RUNS_PER_TASK = 2;
const REPORT_ATTEMPTS = 5;
const DELIVERED = new Set(["REVIEW", "COMPLETE"]);
/** The agent closed the task itself, delivered or not. */
const isClosed = (status: string | undefined) => status === "BLOCKED" || (status !== undefined && DELIVERED.has(status));

const taskNumber = z.number().int().positive();
const pollAnswer = z.object({ ready: z.array(taskNumber) });
const profilesAnswer = z.array(z.object({ agentId: z.string(), routingEnabled: z.boolean() }));
const reportAnswer = z.object({ locksReleased: z.boolean() });
const statusAnswer = z.object({
  tasks: z.array(z.object({ seq: taskNumber, status: z.string(), assignee: z.string().nullable(), claimedBy: z.string().nullable() })),
  next: z.array(z.object({ seq: taskNumber, assignee: z.string().nullable() })),
});

async function ask<T>(o: Pick<WorkerOptions, "mcp">, name: string, args: Record<string, unknown>, answer: z.ZodType<T>): Promise<T> {
  const parsed = answer.safeParse(await o.mcp.call(name, args));
  if (!parsed.success) throw new ProtocolError(`${name}: unexpected answer`);
  return parsed.data;
}

const isFinal = (error: unknown) => error instanceof ToolRefusal || error instanceof FatalError || error instanceof ProtocolError;

/** Repeats a call through connection problems. An answer, even a refusal, is not repeated. `signal` cuts the waits short. */
async function persist<T>(o: WorkerOptions, step: string, call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (isFinal(error) || attempt === REPORT_ATTEMPTS || signal?.aborted) throw error;
      o.log({ event: "retry", step, attempt });
      await o.sleep(RETRY_MS * attempt, signal);
    }
  }
}

const readStatus = (o: Pick<WorkerOptions, "mcp" | "project">) => ask(o, "project_status", { project_slug: o.project }, statusAnswer);
const status = (o: WorkerOptions) => persist(o, "project_status", () => readStatus(o));

/** Read-only: executor_poll would register the family as live and attract tasks that nobody is about to run. */
export async function checkReady(mcp: McpPort, project: string, family: string): Promise<void> {
  await readStatus({ mcp, project });
  const profiles = await ask({ mcp }, "list_agent_profiles", {}, profilesAnswer);
  if (!profiles.some(profile => profile.agentId === family && profile.routingEnabled)) throw new FatalError(`${family} is not enabled on the server`);
}

async function poll(o: WorkerOptions): Promise<number[]> {
  try {
    return (await persist(o, "executor_poll", () => ask(o, "executor_poll", { project_slug: o.project }, pollAnswer), o.signal)).ready;
  } catch (error) {
    if (!(error instanceof ToolRefusal)) throw error;
    throw new FatalError(`the server refused executor_poll (${error.code}): check the project name and whether ${o.family} is enabled`);
  }
}

async function readyTasks(o: WorkerOptions): Promise<number[]> {
  const ready = await poll(o);
  const assigned = o.includeAssigned ? (await status(o)).next.filter(task => task.assignee === o.family).map(task => task.seq) : [];
  return [...new Set([...ready, ...assigned])];
}

/** Someone else took the task, or the family is cooling down. A re-routed task is refused as forbidden, like a real misconfiguration. */
async function isRace(o: WorkerOptions, task: number, refusal: ToolRefusal): Promise<boolean> {
  if (refusal.code === "conflict") return true;
  if (refusal.code !== "forbidden") return false;
  return (await status(o)).tasks.find(item => item.seq === task)?.assignee !== o.family;
}

async function claimFirst(o: WorkerOptions, tasks: readonly number[], leaseTtlSec: number): Promise<number | "idle" | "refused"> {
  let outcome: "idle" | "refused" = "idle";
  for (const task of tasks) {
    try {
      await o.mcp.call("claim_task", { project_slug: o.project, task, agent: o.family, lease_ttl_sec: leaseTtlSec });
      return task;
    } catch (error) {
      if (!(error instanceof ToolRefusal)) throw error; // not repeated: a claim whose answer was lost may have worked
      const race = await isRace(o, task, error);
      o.log({ event: race ? "claim_lost" : "claim_refused", task, code: error.code });
      if (!race) outcome = "refused";
    }
  }
  return outcome;
}

/**
 * Sends a category, never the provider's text. Repeated once when old locks could not be released.
 * In watch mode an outage only delays it: without the report the task would stay with a family that cannot work.
 */
async function reportQuota(o: WorkerOptions, quota: QuotaFailure): Promise<void> {
  const send = () => persist(o, "report_quota_exhausted", () => ask(o, "report_quota_exhausted", {
    agent: o.family, cooldown_until: Math.max(quota.cooldownUntil, o.now() + 1_000), error: quota.kind === "usage" ? "usage limit" : "rate limit",
  }, reportAnswer));
  const report = async () => {
    for (;;) {
      try {
        return await send();
      } catch (error) {
        if (isFinal(error) || o.once || o.signal.aborted) throw error;
        await o.sleep(MAX_SLEEP_MS, o.signal);
      }
    }
  };
  if (!(await report()).locksReleased) await report();
}

/** Keeps the lease while the CLI works, and stops the CLI if the task is no longer ours. */
async function runWithLease(o: WorkerOptions, task: number, leaseTtlSec: number): Promise<{ result: CliResult; lost: boolean }> {
  const finished = new AbortController(), revoked = new AbortController();
  const renew = async () => {
    for (;;) {
      await o.sleep(RENEW_MS, finished.signal);
      if (finished.signal.aborted) return;
      try {
        await o.mcp.call("heartbeat_task", { project_slug: o.project, task, agent: o.family, lease_ttl_sec: leaseTtlSec });
      } catch (error) {
        o.log({ event: "renewal_failed", task });
        if (!(error instanceof ToolRefusal)) continue; // the lease outlasts many missed renewals
        const current = await readStatus(o).catch(() => null);
        if (current === null) continue; // unknown for now: the next renewal is refused again
        const state = current.tasks.find(item => item.seq === task)?.status;
        if (!isClosed(state)) revoked.abort();
        return;
      }
    }
  };
  const renewal = renew();
  try {
    return { result: await o.run(task, revoked.signal), lost: revoked.signal.aborted };
  } finally {
    finished.abort();
    await renewal;
  }
}

async function runTask(o: WorkerOptions, task: number, leaseTtlSec: number): Promise<{ outcome: Outcome; quota?: QuotaFailure }> {
  const block = (report: string) => persist(o, "complete_task", () => o.mcp.call("complete_task", {
    project_slug: o.project, task, agent: o.family, status: "BLOCKED", report: `Executor local: ${report}`,
  }));
  let reason = "";
  for (let run = 1; run <= RUNS_PER_TASK; run += 1) {
    if (run > 1) await persist(o, "heartbeat_task", () => o.mcp.call("heartbeat_task", { project_slug: o.project, task, agent: o.family, lease_ttl_sec: leaseTtlSec }));
    const { result, lost } = await runWithLease(o, task, leaseTtlSec);
    const quota = detectQuota(o.family, result, o.now());
    if (quota !== null) {
      await reportQuota(o, quota);
      return { outcome: "quota", quota };
    }
    if (lost) return { outcome: "lost" };
    const current = (await status(o)).tasks.find(item => item.seq === task);
    if (isClosed(current?.status)) return { outcome: current?.status === "BLOCKED" ? "blocked" : "delivered" };
    if (current?.status !== "IN_PROGRESS" || current.claimedBy !== o.family) return { outcome: "lost" };
    if (o.signal.aborted) return { outcome: "stopped" }; // the lease expires and the server hands the task over
    const tool = missingApproval(o.family, result);
    if (tool !== null) {
      await block(`o CLI não tem aprovação para usar ${tool}. Aprove a ferramenta na configuração do CLI e devolva a tarefa à fila.`);
      return { outcome: "misconfigured" };
    }
    reason = result.timedOut ? "tempo esgotado" : result.code === 0 ? "o CLI terminou sem entregar a tarefa" : "o CLI terminou com erro";
    o.log({ event: "run_failed", task, run, code: result.code, timedOut: result.timedOut });
  }
  await block(`${reason} em ${RUNS_PER_TASK} execuções seguidas. A saída do CLI não é enviada; rode o CLI na máquina do executor para ver o motivo.`);
  return { outcome: "blocked" };
}

async function waitUntil(o: WorkerOptions, time: number): Promise<void> {
  while (!o.signal.aborted && o.now() < time) await o.sleep(Math.min(MAX_SLEEP_MS, time - o.now()), o.signal);
}

async function step(o: WorkerOptions): Promise<{ outcome: Outcome; quota?: QuotaFailure }> {
  const leaseTtlSec = Math.ceil(o.timeoutMs / 1_000) + LEASE_MARGIN_SEC;
  const task = await claimFirst(o, await readyTasks(o), leaseTtlSec);
  if (typeof task !== "number") return { outcome: task };
  o.log({ event: "started", task });
  const result = await runTask(o, task, leaseTtlSec);
  o.log({ event: result.outcome, task, ...(result.quota === undefined ? {} : { cooldownUntil: new Date(result.quota.cooldownUntil).toISOString() }) });
  return result;
}

/** Runs until the signal stops it, or for one step with `once`. Returns the last outcome. */
export async function runFamily(o: WorkerOptions): Promise<Outcome> {
  let last: Outcome = "idle";
  while (!o.signal.aborted) {
    try {
      const { outcome, quota } = await step(o);
      last = outcome;
      if (o.once || outcome === "misconfigured") return last; // every other task would fail the same way
      await waitUntil(o, quota?.cooldownUntil ?? o.now() + POLL_MS);
    } catch (error) {
      if (o.once || error instanceof FatalError) throw error;
      // The message may quote a URL or header, so only its kind is logged.
      o.log({ event: "error", kind: error instanceof ToolRefusal ? "refused" : error instanceof ProtocolError ? "protocol" : "connection" });
      await waitUntil(o, o.now() + POLL_MS);
    }
  }
  return last;
}
