/**
 * The 24/7 super-ai cycle (super-ai-model task 6), run by the Worker's Cron Trigger.
 *
 *   precheck (no LLM) ─┬─ ready tasks  -> record a `task` cycle; the executors pick the tasks up
 *                      ├─ changed sources -> Scout summaries -> Hermes idle learning
 *                      ├─ MCP diagnosis with a new cause (health.ts) -> Hermes idle learning
 *                      └─ nothing      -> Hermes records a `noop` cycle, 0 tokens, no LLM call
 *
 * Every model call goes through the LLM gateway (task 2), so the agent's daily budget and the
 * provider fallback apply. Provider keys are read only from Worker secrets (`wrangler secret put
 * GROQ_API_KEY` / `OPENROUTER_API_KEY`); a malformed key stops the cycle before any work.
 * Before the precheck, the cycle settles learning drafts whose review loop is already closed
 * (operator decisions, promotions that failed earlier): approved ones are promoted, rejected ones
 * discarded (learning-drafts.ts, FR 6). This never calls an LLM. Then the reviewer `argus`
 * (reviewer.ts) votes on up to 3 drafts still waiting; with no draft it makes no LLM call. A
 * reviewer failure is logged and never stops Hermes' part of the cycle.
 * Then, unless paused (below), Hermes revises up to 3 of its drafts that a reviewer sent back with changes_requested
 * (revision.ts), using the reviewers' feedback, so the next round reviews a new version.
 * While Hermes is paused by the operator or its daily budget ran out (FR 4), the cycle stops after
 * the reviewer: no source fetch and no model call until the 00:00 UTC reset.
 * Two fixed slots a day are not a cycle but the search for a skill the MCP needs (skill-needs.ts;
 * the second only repeats a failed first), so it costs the usual cycles no query or subrequest.
 * Overlapping runs are skipped: a cycle of the same agent still open for less than
 * IN_FLIGHT_WINDOW_MS means the previous run has not finished.
 */
import { logger as rootLogger, type Logger } from "../logger";
import type { MemoryEnv } from "../services/memory";
import { budgetBlock, type BudgetBlock } from "./budget";
import { loadSuperAiConfig } from "./config";
import { DEFAULT_LEARNER, fitMaterial, runIdleLearning, type Completer, type IdleLearningResult, type SkillProposer } from "./hermes";
import { markFindingsLearned, unlearnedFindings, type HealthFinding, type HealthGitHub } from "./health";
import { settleDrafts } from "./learning-drafts";
import { runLearningReview, type ReviewerResult } from "./reviewer";
import { reviseDrafts } from "./revision";
import { buildProviders, buildReviewerProviders, completeChat, type GatewayEnv, type LlmProvider } from "./llm-gateway";
import { markSourceSeen, precheck, touchSource, type Fetcher } from "./precheck";
import { summarizeChanges, type ScoutResult } from "./scout";
import { runSkillScan, type NeedsGitHub, type ScanResult } from "./skill-needs";

/** Every 30 minutes. Must match wrangler.jsonc `triggers.crons`. */
export const SUPER_AI_CRON = "*/30 * * * *";
/** Project whose memory receives what Hermes learns, unless SUPER_AI_PROJECT_SLUG overrides it. */
export const DEFAULT_LEARNING_PROJECT = "super-ai-model";
/** Longer than any bounded cycle (sources and model calls have their own timeouts). */
export const IN_FLIGHT_WINDOW_MS = 20 * 60 * 1000;

/** Drafts settled per cycle: a promoted memory takes six D1 calls, and Workers Free allows 50 per invocation. */
const MAX_SETTLED_PER_CYCLE = 3;
/**
 * Changed sources the Scout summarizes per cycle (about 4,500 tokens each); the others wait for the
 * next cycle. Sources are marked seen only after Hermes learned, so summarizing them all could spend
 * the day's budget before learning, and again every following day. Each one also takes four D1 calls
 * or more, and Workers Free allows 50 per invocation: with 15 sources, 5 at a time went over it.
 */
const MAX_SUMMARIES_PER_CYCLE = 3;

export type CycleEnv = MemoryEnv & GatewayEnv & { readonly SUPER_AI_PROJECT_SLUG?: string };

export interface CycleDeps {
  readonly env: CycleEnv;
  readonly fetcher?: Fetcher;
  /** Overrides the providers built from env (tests). */
  readonly providers?: readonly LlmProvider[];
  /** Promotes approved skill drafts as PRs; without it they wait for a context that has one. */
  readonly proposeSkill?: SkillProposer;
  /** Reads the daily MCP diagnosis; without it the cycle learns only from external sources. */
  readonly healthGitHub?: () => HealthGitHub;
  /** Reads the evidence for the daily skill scan and the repository's visibility; without it there is no scan. */
  readonly skillNeeds?: () => NeedsGitHub;
  /** This run is a skill scan slot (isSkillScanTime), not a learning cycle. */
  readonly skillScanSlot?: boolean;
  readonly logger?: Logger;
  readonly now?: () => number;
}

export type CycleResult =
  | { readonly action: "skipped"; readonly reason: "in_flight" }
  /** FR 4: the agent is paused by the operator or out of budget until 00:00 UTC; nothing fetched. */
  | { readonly action: "paused"; readonly reason: BudgetBlock; readonly review: ReviewerResult | null }
  /** A skill scan slot; null when today's scan already ran or the agent is paused or out of budget. */
  | { readonly action: "skill_scan"; readonly scan: ScanResult | null }
  | { readonly action: "task"; readonly cycleId: number; readonly readyTasks: number; readonly review: ReviewerResult | null }
  | {
      readonly action: "learn" | "noop";
      /** The reviewer's run in this cycle; null when it failed (logged). */
      readonly review: ReviewerResult | null;
      readonly scout: ScoutResult | null;
      readonly learning: IdleLearningResult;
      readonly sourceFailures: number;
    };

async function cycleInFlight(db: D1Database, agent: string, now: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS open FROM learning_cycles WHERE agent_id = ?1 AND finished_at IS NULL AND started_at > ?2 LIMIT 1")
    .bind(agent, now - IN_FLIGHT_WINDOW_MS)
    .first<{ open: number }>();
  return row !== null;
}

async function recordTaskCycle(db: D1Database, agent: string, readyTasks: number, now: number): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO learning_cycles (started_at, finished_at, mode, agent_id, tokens_used, result_summary)
       VALUES (?1, ?1, 'task', ?2, 0, ?3) RETURNING id`,
    )
    .bind(now, agent, `ready tasks: ${readyTasks}; left to the executors`)
    .first<{ id: number }>();
  if (row === null) throw new Error("learning_cycles insert returned no row");
  return row.id;
}

/** The gateway as Hermes, the Scout and the reviewer see it. Providers are built on first use. */
function gatewayCompleter(deps: CycleDeps, providers: () => readonly LlmProvider[], dailyTokenLimit: number, log: Logger): Completer {
  return async (agent, request, maySend) => {
    const result = await completeChat(
      { db: deps.env.DB, providers: providers(), dailyTokenLimit, logger: log, ...(maySend === undefined ? {} : { maySend }), ...(deps.now === undefined ? {} : { now: deps.now }) },
      agent,
      request,
    );
    return { text: result.text, provider: result.provider, tokensUsed: result.tokensUsed };
  };
}

/** The diagnosis is extra material: failing to read it is logged and never stops the cycle. */
async function readDiagnosis(deps: CycleDeps, agent: string, log: Logger): Promise<HealthFinding[]> {
  if (deps.healthGitHub === undefined) return [];
  try {
    return await unlearnedFindings(deps.env.DB, deps.healthGitHub());
  } catch (error) {
    log.warn("superai.cycle.diagnosis_failed", { agent, kind: error instanceof Error ? error.name : "Error" });
    return [];
  }
}

/** Asks GitHub every time, since the visibility can change between two model calls. Unknown counts as private. */
function evidenceGate(github: () => NeedsGitHub, log: Logger): () => Promise<boolean> {
  return async () => {
    try {
      return await github().isPublic();
    } catch (error) {
      log.warn("superai.cycle.visibility_unknown", { error });
      return false;
    }
  };
}

/** Runs one cycle for `agent`. Errors propagate after Hermes has recorded them. */
export async function runSuperAiCycle(deps: CycleDeps, agent = DEFAULT_LEARNER): Promise<CycleResult> {
  const now = deps.now ?? Date.now;
  const log = deps.logger ?? rootLogger.child({ component: "superai.cycle" });
  const config = loadSuperAiConfig(deps.env);
  const db = deps.env.DB;

  if (await cycleInFlight(db, agent, now())) {
    log.warn("superai.cycle.skipped", { agent, reason: "in_flight" });
    return { action: "skipped", reason: "in_flight" };
  }

  let built: readonly LlmProvider[] | null = null;
  const providers = (): readonly LlmProvider[] => (built ??= deps.providers ?? buildProviders(deps.env, deps.fetcher));
  const complete = gatewayCompleter(deps, providers, config.dailyTokenLimit, log);
  // The reviewer has its own model; Hermes' chain is only its fallback.
  const reviewerProviders = (): readonly LlmProvider[] => deps.providers ?? buildReviewerProviders(deps.env, deps.fetcher);
  const reviewerComplete = gatewayCompleter(deps, reviewerProviders, config.dailyTokenLimit, log);
  const learningProject = deps.env.SUPER_AI_PROJECT_SLUG?.trim() || DEFAULT_LEARNING_PROJECT;

  if (deps.skillNeeds !== undefined && deps.skillScanSlot === true) {
    if ((await budgetBlock(db, agent, now(), config.dailyTokenLimit)) !== null) return { action: "skill_scan", scan: null };
    const scan = await runSkillScan(
      { env: deps.env, github: deps.skillNeeds, complete: reviewerComplete, maxReviewRounds: config.reviewMaxRounds, logger: log, now },
      { agent, projectSlug: learningProject },
    );
    return { action: "skill_scan", scan };
  }

  const settled = await settleDrafts(
    { env: deps.env, logger: log, now, ...(deps.proposeSkill === undefined ? {} : { proposeSkill: deps.proposeSkill }) },
    MAX_SETTLED_PER_CYCLE,
  );
  const sharing = deps.skillNeeds === undefined ? {} : { mayShareEvidence: evidenceGate(deps.skillNeeds, log) };
  if (settled.promoted + settled.discarded + settled.failed > 0) log.info("superai.cycle.drafts_settled", { agent, ...settled });

  let review: ReviewerResult | null = null;
  try {
    review = await runLearningReview({
      env: deps.env,
      complete: reviewerComplete,
      ...sharing,
      logger: log,
      now,
      ...(deps.proposeSkill === undefined ? {} : { proposeSkill: deps.proposeSkill }),
    });
  } catch (error) {
    log.error("superai.cycle.reviewer_failed", { agent, kind: error instanceof Error ? error.name : "Error" });
  }

  // The reviewer has its own budget; Hermes' part of the cycle pauses while Hermes cannot spend.
  const blocked = await budgetBlock(db, agent, now(), config.dailyTokenLimit);
  if (blocked !== null) {
    log.warn("superai.cycle.paused", { agent, reason: blocked });
    return { action: "paused", reason: blocked, review };
  }

  // Drafts the reviewer sent back are revised before new learning, so the next round sees them.
  const revision = await reviseDrafts({ env: deps.env, complete, completeSkill: reviewerComplete, ...sharing, logger: log, now }, agent);
  if (revision.revised + revision.kept + revision.withdrawn > 0 || revision.stopped !== null) log.info("superai.cycle.drafts_revised", { agent, ...revision });

  const pre = await precheck({ db, ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }), now }, agent);
  if (pre.failures.length > 0) log.warn("superai.cycle.source_failures", { agent, failures: pre.failures });

  if (pre.action === "task") {
    const cycleId = await recordTaskCycle(db, agent, pre.readyTasks.length, now());
    log.info("superai.cycle.done", { agent, action: "task", cycleId, readyTasks: pre.readyTasks.length });
    return { action: "task", cycleId, readyTasks: pre.readyTasks.length, review };
  }

  const batch = pre.changes.slice(0, MAX_SUMMARIES_PER_CYCLE);
  const waiting = pre.changes.length - batch.length;
  if (waiting > 0) log.info("superai.cycle.changes_waiting", { agent, waiting });
  const scout =
    pre.action === "learn" ? await summarizeChanges({ db, complete, logger: log, now, deferMarkSeen: true }, agent, batch) : null;
  // Sources come least recently checked first: these go behind the waiting ones, so summaries that
  // are never usable cannot take every turn.
  if (waiting > 0) for (const change of batch) await touchSource(db, change.source.id, now());
  // Hermes gets only what fits one prompt; the rest stays unmarked and is summarized again next
  // cycle. Sources are marked seen only after Hermes consumed their material: if learning fails,
  // the next cycle sees the same change again instead of losing it.
  const diagnosis = await readDiagnosis(deps, agent, log);
  const { fits, deferred } = fitMaterial([...diagnosis.map((finding) => finding.material), ...(scout?.material ?? [])]);
  if (deferred.length > 0) log.warn("superai.cycle.material_deferred", { agent, used: fits.length, deferred: deferred.length });
  const learning = await runIdleLearning(
    { env: deps.env, complete, logger: log, now, maxReviewRounds: config.reviewMaxRounds },
    {
      projectSlug: learningProject,
      agentId: agent,
      material: fits,
      ...(scout === null ? {} : { noopSummary: scoutNoopSummary(scout, pre.changes.length, waiting) }),
    },
  );
  // An off-schema reply consumed nothing, so its sources stay unmarked like the deferred ones.
  const unread = learning.usableReply ? deferred : [...deferred, ...fits];
  const summaries = new Set(scout?.material ?? []);
  const unreadUrls = new Set(unread.filter((item) => summaries.has(item)).map((item) => item.sourceUrl));
  for (const change of scout?.seen ?? []) {
    if (!unreadUrls.has(change.source.url)) await markSourceSeen(db, change, now());
  }
  if (learning.usableReply) await markFindingsLearned(db, diagnosis.filter((finding) => fits.includes(finding.material)), now());
  const action = diagnosis.length > 0 ? "learn" : pre.action;
  log.info("superai.cycle.done", {
    agent,
    action,
    cycleId: learning.cycleId,
    summarized: scout?.summarized ?? 0,
    diagnosed: diagnosis.length,
    heldForReview: learning.heldForReview.length,
    tokens: (scout?.tokensUsed ?? 0) + learning.tokensUsed,
  });
  return { action, scout, learning, review, sourceFailures: pre.failures.length };
}

/**
 * Why a cycle with changed sources still gave Hermes no material. A noop cycle must record
 * tokens_used = 0 (schema), so the Scout's spend, which is charged to the agent's budget, goes here;
 * without it "nothing changed" and "the Scout discarded every change" look the same.
 */
export function scoutNoopSummary(scout: ScoutResult, changed: number, waiting: number): string {
  return `noop: scout found no relevant change (changed ${changed}, irrelevant ${scout.irrelevant}, failed ${scout.failed.length}, scout tokens ${scout.tokensUsed}${waiting > 0 ? `, waiting ${waiting}` : ""})`;
}

/** Entry for the scheduled handler: runs only on the super-ai cron, logs and re-throws failures. */
export async function handleScheduled(cron: string, deps: CycleDeps): Promise<CycleResult | null> {
  const log = deps.logger ?? rootLogger.child({ component: "superai.cycle" });
  if (cron !== SUPER_AI_CRON) {
    log.warn("superai.cycle.unknown_cron", { cron });
    return null;
  }
  try {
    return await runSuperAiCycle({ ...deps, logger: log });
  } catch (error) {
    log.error("superai.cycle.failed", { kind: error instanceof Error ? error.name : "Error" });
    throw error;
  }
}
