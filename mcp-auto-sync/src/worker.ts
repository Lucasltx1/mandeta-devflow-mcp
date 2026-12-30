/** One agent family's loop: poll, claim, run the CLI, then deliver, report exhausted quota or block the task. */
import { z } from "zod";
import { missingApproval, openedNoFile, readOpinion, type Opinion, type CliResult, type ReviewRequest } from "./clis.ts";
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
  /** Without a project the family only reviews, in every project. */
  readonly project: string | null;
  readonly once: boolean;
  /** Also run tasks explicitly assigned to the family, not only those routed to live executors. */
  readonly includeAssigned: boolean;
  readonly timeoutMs: number;
  readonly mcp: McpPort;
  /** Must stop the CLI when `signal` fires: the task is no longer this runner's. */
  readonly run: (task: number, signal: AbortSignal) => Promise<CliResult>;
  /** Absent when the family's CLI does not review. */
  readonly review?: (request: ReviewRequest) => Promise<CliResult>;
  readonly signal: AbortSignal;
  readonly now: () => number;
  /** Resolves early, without failing, when `signal` fires. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly log: (entry: Record<string, unknown>) => void;
}
export type Outcome = "idle" | "delivered" | "reviewed" | "review_failed" | "quota" | "blocked" | "lost" | "stopped" | "misconfigured" | "refused";

export const POLL_MS = 20_000;
/** Without a project nobody counts on this runner's presence, so it asks less often. */
export const REVIEW_POLL_MS = 60_000;
/** Around 75 thousand tokens, which the models still read with room for the files. */
const MAX_DIFF_BYTES = 300_000;
/** How long an opinion waits for the server or GitHub to come back; past that, the other reviews matter more. */
const OPINION_WAIT_MS = 3_600_000;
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

const queueAnswer = z.object({
  reviews: z.array(z.object({ projectSlug: z.string(), task: taskNumber, prNumber: taskNumber, updatedAt: z.number() })),
  next: z.object({ updated_at: z.number(), id: z.number() }).nullable(),
});
type QueuedReview = z.infer<typeof queueAnswer>["reviews"][number];
const diffAnswer = z.object({ headSha: z.string().regex(/^[0-9a-f]{40}$/), state: z.string(), draft: z.boolean(), truncated: z.boolean(), diff: z.string() });
/** What the reviewer reads about the task; the rest of the record is left out. */
const briefAnswer = z.object({
  seq: taskNumber, status: z.string(), updatedAt: z.number(), title: z.string(), description: z.string().nullish(), acceptance: z.array(z.string()).nullish(),
  verify: z.string().nullish(), files: z.array(z.string()).nullish(), implementedBy: z.string().nullish(), report: z.string().nullish(),
  reviewFeedback: z.string().nullish(), reviewRounds: z.number().nullish(),
});
type Brief = z.infer<typeof briefAnswer>;
const briefsAnswer = z.object({ tasks: z.array(briefAnswer) });
/** Set when the verdict is recorded but its comment, which the merge needs, did not reach the pull request. */
const verdictAnswer = z.object({ commentError: z.string().nullish() });
/** Approving a pull request that is out of draft merges and deploys it, and nobody asked for these reviews. */
const openDraft = (pull: z.infer<typeof diffAnswer>): boolean => pull.state === "open" && pull.draft;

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
export async function checkReady(mcp: McpPort, project: string | null, family: string): Promise<void> {
  if (project === null) await ask({ mcp }, "review_queue", {}, queueAnswer);
  else await readStatus({ mcp, project });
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
/** For what must not be lost: a watching runner waits out an outage, until stopped, answered with an error or past `deadline`. */
async function untilAnswered<T>(o: WorkerOptions, send: () => Promise<T>, deadline = Infinity): Promise<T> {
  for (;;) {
    try {
      return await send();
    } catch (error) {
      if (isFinal(error) || o.once || o.signal.aborted || o.now() >= deadline) throw error;
      await o.sleep(MAX_SLEEP_MS, o.signal);
    }
  }
}

async function reportQuota(o: WorkerOptions, quota: QuotaFailure): Promise<void> {
  const send = () => persist(o, "report_quota_exhausted", () => ask(o, "report_quota_exhausted", {
    agent: o.family, cooldown_until: Math.max(quota.cooldownUntil, o.now() + 1_000), error: quota.kind === "usage" ? "usage limit" : "rate limit",
  }, reportAnswer));
  if (!(await untilAnswered(o, send)).locksReleased) await untilAnswered(o, send);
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

interface StepResult { readonly outcome: Outcome; readonly quota?: QuotaFailure }
const cooldown = (quota?: QuotaFailure) => quota === undefined ? {} : { cooldownUntil: new Date(quota.cooldownUntil).toISOString() };

async function runTask(o: WorkerOptions, task: number, leaseTtlSec: number): Promise<StepResult> {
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

async function readBrief(o: WorkerOptions, item: QueuedReview): Promise<Brief | undefined> {
  const { tasks } = await ask(o, "project_status", { project_slug: item.projectSlug, detail: true }, briefsAnswer);
  return tasks.find(task => task.seq === item.task);
}

const sameDelivery = (task: Brief | undefined, item: QueuedReview): task is Brief => task?.status === "REVIEW" && task.updatedAt === item.updatedAt;

interface PreparedReview {
  readonly request: ReviewRequest;
  /** How many times the task had been returned when this review began. */
  readonly rounds: number;
}

/** Everything the reviewer needs, or why this delivery is not for an automatic review. */
async function prepareReview(o: WorkerOptions, item: QueuedReview): Promise<PreparedReview | string> {
  const brief = await readBrief(o, item);
  if (!sameDelivery(brief, item)) return "no longer waiting";
  const pull = await ask(o, "get_pr_diff", { number: item.prNumber, max_bytes: MAX_DIFF_BYTES }, diffAnswer);
  if (!openDraft(pull)) return "the pull request is not an open draft";
  if (pull.truncated) return "the diff is too long";
  const { status: _status, updatedAt: _updatedAt, ...task } = brief;
  const request = { project: item.projectSlug, task: item.task, prNumber: item.prNumber, headSha: pull.headSha, brief: JSON.stringify(task, null, 1), diff: pull.diff };
  return { request, rounds: brief.reviewRounds ?? 0 };
}

/**
 * Records the opinion with the family's own credential, only if what was reviewed is still what is there. Everything is
 * checked again on each attempt, because an outage may last; after one, the answer to a verdict already sent may be missing.
 */
async function recordOpinion(o: WorkerOptions, item: QueuedReview, { request, rounds }: PreparedReview, opinion: Opinion): Promise<Outcome> {
  const feedback = `${opinion.feedback}\n\nParecer de ${o.family}, gravado pelo executor local.`;
  // Another reviewer may have answered while this one waited, so the text tells whose verdict was recorded.
  const recorded = (task: Brief | undefined) => task?.reviewFeedback === feedback && (task.status === "COMPLETE" || (task.reviewRounds ?? 0) > rounds);
  let sent = false;
  const attempt = async (): Promise<Outcome> => {
    const task = await readBrief(o, item);
    if (sent && recorded(task)) return "reviewed";
    if (!sameDelivery(task, item)) return "lost";
    const pull = await ask(o, "get_pr_diff", { number: item.prNumber, max_bytes: 1024 }, diffAnswer);
    if (!openDraft(pull) || pull.headSha !== request.headSha) return "lost";
    sent = true;
    const { commentError } = await ask(o, "review_task", {
      project_slug: item.projectSlug, task: item.task, agent: o.family, head_sha: request.headSha, verdict: opinion.verdict, feedback,
      expected_updated_at: item.updatedAt, require_draft: true, // the server decides, should something change after the checks above
    }, verdictAnswer);
    if (commentError) o.log({ event: "verdict_not_published", project: item.projectSlug, task: item.task, pr: item.prNumber });
    return "reviewed";
  };
  try {
    return await untilAnswered(o, () => persist(o, "review_task", attempt), o.now() + OPINION_WAIT_MS);
  } catch (error) {
    if (isFinal(error) && !(error instanceof ToolRefusal)) throw error;
    if (!(error instanceof ToolRefusal)) {
      o.log({ event: "verdict_not_recorded", project: item.projectSlug, task: item.task });
      return "review_failed";
    }
    o.log({ event: "verdict_refused", project: item.projectSlug, task: item.task, code: error.code });
    return "review_failed";
  }
}

async function runReview(o: WorkerOptions, review: NonNullable<WorkerOptions["review"]>, item: QueuedReview, prepared: PreparedReview): Promise<StepResult> {
  const about = { project: item.projectSlug, task: item.task };
  for (let run = 1; run <= RUNS_PER_TASK; run += 1) {
    const result = await review(prepared.request);
    const opinion = readOpinion(o.family, result, prepared.request.headSha);
    if (opinion !== null) {
      const outcome = await recordOpinion(o, item, prepared, opinion);
      // The verdict stands: only a person can undo it, so a person has to see this.
      if (outcome === "reviewed" && opinion.verdict === "APPROVED" && openedNoFile(o.family, result)) o.log({ event: "shallow_review", ...about, pr: item.prNumber });
      return { outcome };
    }
    const quota = detectQuota(o.family, result, o.now());
    if (quota !== null) {
      await reportQuota(o, quota);
      return { outcome: "quota", quota };
    }
    if (o.signal.aborted) return { outcome: "stopped" };
    const tool = missingApproval(o.family, result);
    if (tool !== null) {
      o.log({ event: "missing_approval", tool });
      return { outcome: "misconfigured" };
    }
    o.log({ event: "run_failed", ...about, run, code: result.code, timedOut: result.timedOut });
  }
  return { outcome: "review_failed" };
}

async function reviewPage(o: WorkerOptions, after: z.infer<typeof queueAnswer>["next"]): Promise<z.infer<typeof queueAnswer>> {
  const args = { ...(o.project === null ? {} : { project_slug: o.project }), ...(after === null ? {} : { after }) };
  try {
    return await persist(o, "review_queue", () => ask(o, "review_queue", args, queueAnswer), o.signal);
  } catch (error) {
    if (!(error instanceof ToolRefusal)) throw error;
    throw new FatalError(`the server refused review_queue (${error.code}): check the project name`);
  }
}

/** Page by page: deliveries that are skipped here must not hide the ones behind them. */
async function* waitingReviews(o: WorkerOptions): AsyncGenerator<QueuedReview> {
  let next: z.infer<typeof queueAnswer>["next"] = null;
  do {
    const page = await reviewPage(o, next);
    yield* page.reviews;
    next = page.next;
  } while (next !== null);
}

/** Reviews the oldest delivery not in `skipped`, or returns null when there is none. */
async function reviewNext(o: WorkerOptions, review: NonNullable<WorkerOptions["review"]>, skipped: Set<string>): Promise<StepResult | null> {
  for await (const item of waitingReviews(o)) {
    if (o.signal.aborted) return null;
    const delivery = `${item.projectSlug}/${item.task}@${item.updatedAt}`;
    if (skipped.has(delivery)) continue;
    const about = { project: item.projectSlug, task: item.task, pr: item.prNumber };
    let prepared: PreparedReview | string;
    try {
      prepared = await prepareReview(o, item);
    } catch (error) {
      if (error instanceof FatalError) throw error;
      // One unreadable pull request must not hold the others; an outage is tried again at the next poll.
      if (isFinal(error)) skipped.add(delivery);
      o.log({ event: "review_unreadable", ...about });
      continue;
    }
    if (typeof prepared === "string") {
      skipped.add(delivery);
      o.log({ event: "review_skipped", ...about, reason: prepared });
      continue;
    }
    o.log({ event: "review_started", ...about });
    skipped.add(delivery); // before the CLI runs, so that no error can make it run again and again
    const result = await runReview(o, review, item, prepared);
    // Both mean that something changed: the quota came back, or there is a new commit to review.
    if (result.outcome === "quota" || result.outcome === "lost") skipped.delete(delivery);
    o.log({ event: result.outcome, ...about, ...cooldown(result.quota) });
    return result;
  }
  return null;
}

async function waitUntil(o: WorkerOptions, time: number): Promise<void> {
  while (!o.signal.aborted && o.now() < time) await o.sleep(Math.min(MAX_SLEEP_MS, time - o.now()), o.signal);
}

/** Reviews come first: they finish work that is already done. */
async function step(o: WorkerOptions, skipped: Set<string>): Promise<StepResult> {
  const reviewed = o.review === undefined ? null : await reviewNext(o, o.review, skipped);
  if (reviewed !== null) return reviewed;
  if (o.project === null || o.signal.aborted) return { outcome: "idle" };
  const leaseTtlSec = Math.ceil(o.timeoutMs / 1_000) + LEASE_MARGIN_SEC;
  const task = await claimFirst(o, await readyTasks(o), leaseTtlSec);
  if (typeof task !== "number") return { outcome: task };
  o.log({ event: "started", task });
  const result = await runTask(o, task, leaseTtlSec);
  o.log({ event: result.outcome, task, ...cooldown(result.quota) });
  return result;
}

/** Runs until the signal stops it, or for one step with `once`. Returns the last outcome. */
export async function runFamily(o: WorkerOptions): Promise<Outcome> {
  let last: Outcome = "idle";
  const skipped = new Set<string>();
  const pollMs = o.project === null ? REVIEW_POLL_MS : POLL_MS;
  while (!o.signal.aborted) {
    try {
      const { outcome, quota } = await step(o, skipped);
      last = outcome;
      if (o.once || outcome === "misconfigured") return last; // every other task would fail the same way
      await waitUntil(o, quota?.cooldownUntil ?? o.now() + pollMs);
    } catch (error) {
      if (o.once || error instanceof FatalError) throw error;
      // The message may quote a URL or header, so only its kind is logged.
      o.log({ event: "error", kind: error instanceof ToolRefusal ? "refused" : error instanceof ProtocolError ? "protocol" : "connection" });
      await waitUntil(o, o.now() + pollMs);
    }
  }
  return last;
}
