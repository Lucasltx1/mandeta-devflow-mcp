/**
 * Review gate for what Hermes learns (super-ai-model FR 6). A learned memory or skill is never
 * promoted directly: it is stored as a draft in `learning_drafts` with a `review_loops` row
 * (target `draft:<id>`). Another agent family reviews it (up to max_rounds, then the operator);
 * only an approved draft is promoted, a rejected one is discarded.
 *
 *   Hermes ─ holdForReview ─> draft(pending) + loop(pending)
 *   reviewer (other family) ─ reviewLearning ─> submitReview ─┬─ approved  -> promote
 *                                                             ├─ pending   -> next round
 *                                                             └─ escalated -> operator (/superai panel)
 *   operator decision / cron cycle ─ settleDraft(s) ─> promote approved, discard rejected
 *
 * Promotion: a memory goes through saveMemory (D1 + Vectorize, credential filter); a skill goes
 * through the skill proposer (PR that still needs review_skill and the operator's merge).
 * A draft is claimed ('promoting') before promotion so two settlers never promote it twice; a
 * failed promotion returns it to 'pending' and the next settle (the cron cycle) retries it.
 */
import type { AppEnv } from "../env";
import { GitHubClient } from "../github/client";
import { logger as rootLogger, type Logger } from "../logger";
import { ServiceError, agentId as validAgentId, reqInt } from "../services/errors";
import { saveMemory, type MemoryEnv } from "../services/memory";
import { proposeSkill } from "../services/skills";
import { agentFamily } from "../services/tiers";
import type { SkillProposal, SkillProposer } from "./hermes";
import { MAX_REVIEW_ROUNDS, reviewLoopFromRow, type ReviewLoop } from "./models";
import { getReviewLoop, openReviewLoop, submitReview, type ReviewVerdict } from "./review-loop";

export const DRAFT_KINDS = ["memory", "skill"] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];
export type DraftStatus = "pending" | "promoting" | "promoted" | "discarded";
/** A 'promoting' claim older than this is considered abandoned and taken over. */
export const PROMOTION_LEASE_MS = 10 * 60 * 1000;
const DRAFT_TARGET_PREFIX = "draft:";
const MAX_LIST = 100;

export interface MemoryDraftPayload {
  readonly category: string;
  readonly content: string;
  readonly tags: readonly string[];
}

export interface HoldInput {
  readonly kind: DraftKind;
  readonly projectSlug: string;
  readonly authorAgent: string;
  readonly title: string;
  readonly payload: MemoryDraftPayload | SkillProposal;
  readonly cycleId?: number;
}

export interface LearningDraft {
  readonly id: number;
  readonly kind: DraftKind;
  readonly projectSlug: string;
  readonly authorAgent: string;
  readonly title: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: DraftStatus;
  readonly reviewLoopId: number | null;
  readonly promotedRef: string | null;
}

export interface SettleDeps {
  readonly env: MemoryEnv;
  readonly proposeSkill?: SkillProposer;
  readonly logger?: Logger;
  readonly now?: () => number;
}

export type SettleOutcome =
  | { readonly outcome: "promoted"; readonly ref: string }
  | { readonly outcome: "discarded"; readonly reason: string }
  | { readonly outcome: "waiting"; readonly reason: string };

interface DraftRow {
  readonly id: number;
  readonly kind: DraftKind;
  readonly project_slug: string;
  readonly author_agent: string;
  readonly title: string;
  readonly payload_json: string;
  readonly status: DraftStatus;
  readonly review_loop_id: number | null;
  readonly promoted_ref: string | null;
}

function draftFromRow(row: DraftRow): LearningDraft {
  return Object.freeze({
    id: row.id,
    kind: row.kind,
    projectSlug: row.project_slug,
    authorAgent: row.author_agent,
    title: row.title,
    payload: Object.freeze(JSON.parse(row.payload_json) as Record<string, unknown>),
    status: row.status,
    reviewLoopId: row.review_loop_id,
    promotedRef: row.promoted_ref,
  });
}

export const draftTargetId = (draftId: number): string => `${DRAFT_TARGET_PREFIX}${draftId}`;

function draftIdOf(loop: ReviewLoop): number | null {
  if (!loop.targetId.startsWith(DRAFT_TARGET_PREFIX)) return null;
  const id = Number(loop.targetId.slice(DRAFT_TARGET_PREFIX.length));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function loadDraft(db: D1Database, id: number): Promise<LearningDraft> {
  const row = await db.prepare("SELECT * FROM learning_drafts WHERE id = ?1").bind(id).first<DraftRow>();
  if (row === null) throw new ServiceError("not_found", `learning draft ${id} not found`);
  return draftFromRow(row);
}

/**
 * Stores a draft and opens its review loop. If the loop cannot be opened (e.g. the author is not
 * a registered family) the draft is removed, so no draft exists without a loop.
 */
export async function holdForReview(db: D1Database, input: HoldInput, maxRounds = MAX_REVIEW_ROUNDS): Promise<{ draftId: number; loopId: number }> {
  const row = await db
    .prepare(
      `INSERT INTO learning_drafts (kind, project_slug, author_agent, title, payload_json, cycle_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id`,
    )
    .bind(input.kind, input.projectSlug, input.authorAgent, input.title, JSON.stringify(input.payload), input.cycleId ?? null)
    .first<{ id: number }>();
  if (row === null) throw new Error("learning_drafts insert returned no row");
  try {
    const loop = await openReviewLoop(db, { targetType: input.kind, targetId: draftTargetId(row.id), authorAgent: input.authorAgent }, maxRounds);
    await db.prepare("UPDATE learning_drafts SET review_loop_id = ?2 WHERE id = ?1").bind(row.id, loop.id).run();
    return { draftId: row.id, loopId: loop.id as number };
  } catch (error) {
    await db.prepare("DELETE FROM learning_drafts WHERE id = ?1").bind(row.id).run();
    throw error;
  }
}

/** True when a draft with the same title is still waiting for review (exact-repeat guard). */
export async function hasOpenDraft(db: D1Database, projectSlug: string, kind: DraftKind, title: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 FROM learning_drafts WHERE project_slug = ?1 AND kind = ?2 AND title = ?3 AND status IN ('pending', 'promoting') LIMIT 1")
    .bind(projectSlug, kind, title)
    .first();
  return row !== null;
}

export interface PendingReview {
  readonly loopId: number;
  readonly round: number;
  readonly maxRounds: number;
  readonly reviewers: readonly string[];
  readonly draft: LearningDraft;
}

/**
 * Drafts waiting for a reviewer verdict, oldest first. With `reviewer`, drafts authored by the
 * reviewer's own family are left out (it could not review them anyway).
 */
export async function listPendingReviews(db: D1Database, options: { reviewer?: string; limit?: unknown } = {}): Promise<PendingReview[]> {
  const limit = reqInt(options.limit ?? 20, "limit", 1, MAX_LIST);
  const { results } = await db
    .prepare(
      `SELECT d.*, l.id AS loop_id, l.target_type, l.target_id, l.round, l.max_rounds, l.status AS loop_status,
              l.reviewers_json, l.author_agent AS loop_author
       FROM learning_drafts d JOIN review_loops l ON l.id = d.review_loop_id
       WHERE d.status = 'pending' AND l.status = 'pending'
       ORDER BY l.updated_at, l.id LIMIT ?1`,
    )
    .bind(MAX_LIST)
    .all<DraftRow & Record<string, unknown>>();
  const family = options.reviewer === undefined ? null : agentFamily(options.reviewer);
  return results
    .filter((row) => family === null || agentFamily(row.author_agent) !== family)
    .slice(0, limit)
    .map((row) => {
      const loop = reviewLoopFromRow({
        ...row,
        id: row.loop_id,
        status: row.loop_status,
        author_agent: row.loop_author,
      });
      return Object.freeze({ loopId: loop.id as number, round: loop.round, maxRounds: loop.maxRounds, reviewers: loop.reviewers, draft: draftFromRow(row) });
    });
}

/** Claims a pending (or abandoned 'promoting') draft for promotion. */
async function claim(db: D1Database, id: number, now: number): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE learning_drafts SET status = 'promoting', updated_at = ?2
       WHERE id = ?1 AND (status = 'pending' OR (status = 'promoting' AND updated_at < ?3))
       RETURNING id`,
    )
    .bind(id, now, now - PROMOTION_LEASE_MS)
    .first();
  return row !== null;
}

async function finish(db: D1Database, id: number, status: "pending" | "promoted" | "discarded", ref: string | null, now: number): Promise<void> {
  await db
    .prepare("UPDATE learning_drafts SET status = ?2, promoted_ref = ?3, updated_at = ?4 WHERE id = ?1 AND status = 'promoting'")
    .bind(id, status, ref, now)
    .run();
}

async function discardPending(db: D1Database, id: number, now: number): Promise<boolean> {
  const row = await db
    .prepare("UPDATE learning_drafts SET status = 'discarded', updated_at = ?2 WHERE id = ?1 AND status = 'pending' RETURNING id")
    .bind(id, now)
    .first();
  return row !== null;
}

async function promote(deps: SettleDeps, draft: LearningDraft): Promise<string> {
  if (draft.kind === "memory") {
    const p = draft.payload;
    const memory = await saveMemory(deps.env, {
      project_slug: draft.projectSlug,
      category: p.category,
      title: draft.title,
      content: p.content,
      tags: p.tags,
      author_agent: draft.authorAgent,
    });
    return `memory:${memory.id}`;
  }
  if (deps.proposeSkill === undefined) throw new ServiceError("conflict", "no skill proposer wired");
  const p = draft.payload;
  const proposal: SkillProposal = {
    name: String(p.name),
    content: String(p.content),
    rationale: typeof p.rationale === "string" ? p.rationale : "Proposed by Hermes idle learning.",
  };
  return (await deps.proposeSkill(draft.authorAgent, proposal)).prUrl;
}

/**
 * Applies the loop's outcome to its draft: approved -> promote, rejected -> discard, anything else
 * -> nothing yet. Infrastructure failures during promotion leave the draft pending (retried by the
 * next settle) and are re-thrown; a validation refusal (ServiceError invalid_input) discards it.
 */
export async function settleDraft(deps: SettleDeps, loop: ReviewLoop): Promise<SettleOutcome> {
  const now = deps.now ?? Date.now;
  const log = deps.logger ?? rootLogger.child({ component: "superai.learning_drafts" });
  const db = deps.env.DB;
  const draftId = draftIdOf(loop);
  if (draftId === null) return { outcome: "waiting", reason: "not a learning draft" };
  const draft = await loadDraft(db, draftId);
  if (draft.status === "promoted") return { outcome: "promoted", ref: draft.promotedRef ?? "" };
  if (draft.status === "discarded") return { outcome: "discarded", reason: "already discarded" };

  if (loop.status === "rejected") {
    await discardPending(db, draftId, now());
    log.info("superai.learning_draft.discarded", { draftId, loopId: loop.id, kind: draft.kind });
    return { outcome: "discarded", reason: "rejected" };
  }
  if (loop.status !== "approved") return { outcome: "waiting", reason: `review ${loop.status}` };
  if (draft.kind === "skill" && deps.proposeSkill === undefined) return { outcome: "waiting", reason: "no skill proposer wired" };
  if (!(await claim(db, draftId, now()))) return { outcome: "waiting", reason: "promotion in progress" };

  try {
    const ref = await promote(deps, draft);
    await finish(db, draftId, "promoted", ref, now());
    log.info("superai.learning_draft.promoted", { draftId, loopId: loop.id, kind: draft.kind });
    return { outcome: "promoted", ref };
  } catch (error) {
    if (error instanceof ServiceError && error.code === "invalid_input") {
      await finish(db, draftId, "discarded", null, now());
      log.warn("superai.learning_draft.refused", { draftId, loopId: loop.id, kind: draft.kind });
      return { outcome: "discarded", reason: "refused at promotion" };
    }
    await finish(db, draftId, "pending", null, now());
    log.error("superai.learning_draft.promotion_failed", { draftId, loopId: loop.id, kind: draft.kind, error });
    throw error;
  }
}

/**
 * Settles every draft whose loop is already closed (approved or rejected) but not applied yet:
 * operator decisions, promotions that failed earlier, skills approved where no proposer was wired.
 * One failure never blocks the others.
 */
export async function settleDrafts(deps: SettleDeps, limit = 20): Promise<{ promoted: number; discarded: number; failed: number }> {
  const log = deps.logger ?? rootLogger.child({ component: "superai.learning_drafts" });
  const { results } = await deps.env.DB
    .prepare(
      `SELECT l.* FROM learning_drafts d JOIN review_loops l ON l.id = d.review_loop_id
       WHERE d.status IN ('pending', 'promoting') AND l.status IN ('approved', 'rejected')
       ORDER BY d.id LIMIT ?1`,
    )
    .bind(reqInt(limit, "limit", 1, MAX_LIST))
    .all<Record<string, unknown>>();
  const counts = { promoted: 0, discarded: 0, failed: 0 };
  for (const row of results) {
    try {
      const result = await settleDraft(deps, reviewLoopFromRow(row));
      if (result.outcome === "promoted") counts.promoted += 1;
      if (result.outcome === "discarded") counts.discarded += 1;
    } catch (error) {
      counts.failed += 1;
      log.warn("superai.learning_draft.settle_failed", { loopId: row.id, error });
    }
  }
  return counts;
}

export interface ReviewLearningInput {
  readonly loopId: unknown;
  /** Authenticated reviewer identity (from the credential, never from a request body). */
  readonly reviewer: string;
  readonly verdict: unknown;
}

export interface ReviewLearningResult {
  readonly loop: ReviewLoop;
  readonly draftId: number;
  readonly settle: SettleOutcome | { readonly outcome: "deferred"; readonly reason: string };
}

/**
 * A reviewer verdict on a learning draft. Same rules as submitReview (other family, registered,
 * 3-round breaker). On approval the draft is promoted at once; if promotion fails the verdict
 * stands and the cron cycle retries the promotion.
 */
export async function reviewLearning(deps: SettleDeps, input: ReviewLearningInput): Promise<ReviewLearningResult> {
  const reviewer = validAgentId(input.reviewer, "reviewer");
  const current = await getReviewLoop(deps.env.DB, input.loopId);
  const draftId = draftIdOf(current);
  if (draftId === null) throw new ServiceError("not_found", `review loop ${current.id} is not a learning draft`);
  const loop = await submitReview(deps.env.DB, { loopId: current.id, reviewer, verdict: input.verdict as ReviewVerdict }, deps.logger);
  try {
    return { loop, draftId, settle: await settleDraft(deps, loop) };
  } catch {
    return { loop, draftId, settle: { outcome: "deferred", reason: "promotion failed; the next cycle retries it" } };
  }
}

/** Skill proposer backed by services/skills.ts and the GitHub client (Worker env). */
export function githubSkillProposer(env: AppEnv): SkillProposer {
  return async (agent, proposal) => {
    const result = await proposeSkill(env, new GitHubClient(env), {
      name: proposal.name,
      content: proposal.content,
      rationale: proposal.rationale,
      agent,
    });
    return { prUrl: result.pullRequest.url };
  };
}
