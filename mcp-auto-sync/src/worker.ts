/** One agent family's loop: poll, claim, run the CLI, then deliver, report exhausted quota or block the task. */
import { missingApproval, type CliResult } from "./clis.ts";
import { detectQuota, type QuotaFailure } from "./quota.ts";

/** The server answered and refused the call. Anything else thrown by McpPort is a connection problem. */
export class ToolRefusal extends Error {}
/** Retrying cannot help: rejected credential or wrong identity. */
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
  readonly run: (task: number) => Promise<CliResult>;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (entry: Record<string, unknown>) => void;
}
export type Outcome = "idle" | "delivered" | "quota" | "blocked" | "lost" | "stopped" | "misconfigured";

export const POLL_MS = 20_000;
const RETRY_MS = 5_000;
const MAX_SLEEP_MS = 60_000;
const LEASE_MARGIN_SEC = 300;
const RUNS_PER_TASK = 2;
const REPORT_ATTEMPTS = 5;
const DELIVERED = new Set(["REVIEW", "COMPLETE", "BLOCKED"]);

interface TaskView { readonly seq: number; readonly status: string; readonly assignee: string | null; readonly claimedBy: string | null }
interface StatusView { readonly tasks: TaskView[]; readonly next: { readonly seq: number; readonly assignee: string | null }[] }

/** Repeats a call through connection problems; a refusal is an answer and is not repeated. */
async function persist<T>(o: WorkerOptions, step: string, call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (error instanceof ToolRefusal || error instanceof FatalError || attempt === REPORT_ATTEMPTS) throw error;
      o.log({ event: "retry", step, attempt });
      await o.sleep(RETRY_MS * attempt);
    }
  }
}

const status = (o: WorkerOptions) => persist(o, "project_status", () => o.mcp.call("project_status", { project_slug: o.project })) as Promise<StatusView>;

async function readyTasks(o: WorkerOptions): Promise<number[]> {
  const { ready } = await o.mcp.call("executor_poll", { project_slug: o.project }) as { ready: number[] };
  const assigned = o.includeAssigned ? (await status(o)).next.filter(task => task.assignee === o.family).map(task => task.seq) : [];
  return [...new Set([...ready, ...assigned])].filter(task => Number.isSafeInteger(task) && task > 0);
}

async function claimFirst(o: WorkerOptions, tasks: readonly number[], leaseTtlSec: number): Promise<number | null> {
  for (const task of tasks) {
    try {
      await o.mcp.call("claim_task", { project_slug: o.project, task, agent: o.family, lease_ttl_sec: leaseTtlSec });
      return task;
    } catch (error) {
      if (!(error instanceof ToolRefusal)) throw error;
      o.log({ event: "claim_refused", task }); // taken by someone else, or the family is cooling down
    }
  }
  return null;
}

/** Sends a category, never the provider's text. Repeated once when old locks could not be released. */
async function reportQuota(o: WorkerOptions, quota: QuotaFailure): Promise<void> {
  const report = () => persist(o, "report_quota_exhausted", () => o.mcp.call("report_quota_exhausted", {
    agent: o.family, cooldown_until: Math.max(quota.cooldownUntil, o.now() + 1_000), error: quota.kind === "usage" ? "usage limit" : "rate limit",
  })) as Promise<{ locksReleased: boolean }>;
  if (!(await report()).locksReleased) await report();
}

async function runTask(o: WorkerOptions, task: number, leaseTtlSec: number): Promise<{ outcome: Outcome; quota?: QuotaFailure }> {
  const block = (report: string) => persist(o, "complete_task", () => o.mcp.call("complete_task", {
    project_slug: o.project, task, agent: o.family, status: "BLOCKED", report: `Executor local: ${report}`,
  }));
  let reason = "";
  for (let run = 1; run <= RUNS_PER_TASK; run += 1) {
    if (run > 1) await persist(o, "heartbeat_task", () => o.mcp.call("heartbeat_task", { project_slug: o.project, task, agent: o.family, lease_ttl_sec: leaseTtlSec }));
    const result = await o.run(task);
    const quota = detectQuota(o.family, result, o.now());
    if (quota !== null) {
      await reportQuota(o, quota);
      return { outcome: "quota", quota };
    }
    const current = (await status(o)).tasks.find(item => item.seq === task);
    if (current !== undefined && DELIVERED.has(current.status)) return { outcome: "delivered" };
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
  while (!o.signal.aborted && o.now() < time) await o.sleep(Math.min(MAX_SLEEP_MS, time - o.now()));
}

async function step(o: WorkerOptions): Promise<{ outcome: Outcome; quota?: QuotaFailure }> {
  const leaseTtlSec = Math.ceil(o.timeoutMs / 1_000) + LEASE_MARGIN_SEC;
  const task = await claimFirst(o, await readyTasks(o), leaseTtlSec);
  if (task === null) return { outcome: "idle" };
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
      o.log({ event: "error", kind: error instanceof ToolRefusal ? "refused" : "connection" });
      await waitUntil(o, o.now() + POLL_MS);
    }
  }
  return last;
}
