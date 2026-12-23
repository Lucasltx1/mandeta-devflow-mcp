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
import { ServiceError, agentId as validAgentId, invalid, reqInt } from "../services/errors";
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
  /** The material it came from, cut to MAX_SOURCE_EXCERPT characters (MAX_SKILL_EVIDENCE for a skill). */
  readonly sourceExcerpt?: string;
  /** The skill scan that wrote it (skill-needs.ts). */
  readonly skillScanId?: number;
}

/** Longest skill draft, as the JSON the reviewer reads: it must see all of what the PR will carry. */
export const MAX_SKILL_DRAFT_CHARS = 12_000;

export const fitsReview = (skill: { readonly name?: unknown }): boolean => draftJson("skill", String(skill.name), skill).length <= MAX_SKILL_DRAFT_CHARS;

/** A draft as the reviewer reads it. */
export const draftJson = (kind: DraftKind, title: string, payload: object): string => JSON.stringify({ kind, title, ...payload }, null, 2);

/** Longest source excerpt kept with a draft (migration 0022). */
export const MAX_SOURCE_EXCERPT = 2_000;
/** Longest evidence kept with a skill draft (migration 0031): it comes from several incidents. */
export const MAX_SKILL_EVIDENCE = 7_000;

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
  /** Times the author revised it after feedback. */
  readonly revision: number;
  /** True between a changes_requested verdict and the author's revision. */
  readonly awaitingRevision: boolean;
  /** The material the learning came from (untrusted text); null for older drafts and skills without evidence. */
  readonly sourceExcerpt: string | null;
}

/** One reviewer verdict on a draft, with the reviewer's reason (untrusted text). */
export interface DraftFeedback {
  readonly round: number;
  readonly reviewer: string;
  readonly verdict: ReviewVerdict;
  readonly feedback: string | null;
}

/**
 * Whether the evidence kept with skill drafts may still go to a model: the repository can become
 * private after the scan, so the gateway asks it right before every such call. Not given: no restriction (the caller has no skill drafts from a scan).
 */
export type MayShareEvidence = () => Promise<boolean>;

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
  readonly revision: number;
  readonly awaiting_revision: number;
  readonly source_excerpt?: string | null;
  readonly skill_evidence?: string | null;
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
    revision: row.revision,
    awaitingRevision: row.awaiting_revision === 1,
    sourceExcerpt: row.skill_evidence ?? row.source_excerpt ?? null,
  });
}

/** Longest reviewer reason kept per verdict. */
export const MAX_FEEDBACK_CHARS = 1_000;

/** Optional reviewer reason: trimmed, control characters removed, at most MAX_FEEDBACK_CHARS. */
export function parseFeedback(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw invalid("feedback must be a string");
  const text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  if (text.length > MAX_FEEDBACK_CHARS) throw invalid(`feedback must have at most ${MAX_FEEDBACK_CHARS} characters`);
  return text === "" ? null : text;
}

/** Every verdict recorded on a draft, oldest first. */
export async function listFeedback(db: D1Database, draftId: number): Promise<DraftFeedback[]> {
  const { results } = await db
    .prepare("SELECT round, reviewer, verdict, feedback FROM learning_draft_feedback WHERE draft_id = ?1 ORDER BY id")
    .bind(draftId)
    .all<{ round: number; reviewer: string; verdict: ReviewVerdict; feedback: string | null }>();
  return results.map((row) => Object.freeze({ round: row.round, reviewer: row.reviewer, verdict: row.verdict, feedback: row.feedback }));
}

/** A draft as the /superai panel shows it: its loop's progress and every verdict with its reason. */
export interface DraftHistory {
  readonly id: number;
  readonly kind: DraftKind;
  readonly title: string;
  readonly authorAgent: string;
  readonly status: string;
  readonly promotedRef: string | null;
  readonly revision: number;
  readonly awaitingRevision: boolean;
  /** First characters of the memory content or skill rationale. */
  readonly excerpt: string;
  readonly loopStatus: string | null;
  readonly round: number;
  readonly maxRounds: number;
  readonly updatedAt: number;
  readonly feedback: readonly DraftFeedback[];
}

const EXCERPT_CHARS = 300;

function excerptOf(payloadJson: unknown): string {
  try {
    const payload = JSON.parse(String(payloadJson)) as Record<string, unknown>;
    const text = typeof payload.content === "string" && payload.category !== undefined ? payload.content : payload.rationale;
    return typeof text === "string" ? text.slice(0, EXCERPT_CHARS) : "";
  } catch {
    return "";
  }
}

/** The most recently changed drafts with their feedback, in two queries (no per-draft lookups). */
export async function listDraftHistory(db: D1Database, limit = 30): Promise<DraftHistory[]> {
  const bounded = reqInt(limit, "limit", 1, 100);
  const { results: drafts } = await db
    .prepare(
      `SELECT d.id, d.kind, d.title, d.author_agent, d.status, d.promoted_ref, d.revision, d.awaiting_revision,
              d.payload_json, MAX(d.updated_at, COALESCE(l.updated_at, 0)) AS updated_at,
              l.status AS loop_status, l.round, l.max_rounds
       FROM learning_drafts d LEFT JOIN review_loops l ON l.id = d.review_loop_id
       ORDER BY updated_at DESC, d.id DESC LIMIT ?1`,
    )
    .bind(bounded)
    .all<Record<string, unknown>>();
  if (drafts.length === 0) return [];
  const ids = drafts.map((d) => Number(d.id));
  const { results: rows } = await db
    .prepare(
      `SELECT draft_id, round, reviewer, verdict, feedback FROM learning_draft_feedback
       WHERE draft_id IN (SELECT value FROM json_each(?1)) ORDER BY id`,
    )
    .bind(JSON.stringify(ids))
    .all<{ draft_id: number; round: number; reviewer: string; verdict: ReviewVerdict; feedback: string | null }>();
  const byDraft = new Map<number, DraftFeedback[]>();
  for (const row of rows) {
    const list = byDraft.get(row.draft_id) ?? [];
    list.push(Object.freeze({ round: row.round, reviewer: row.reviewer, verdict: row.verdict, feedback: row.feedback }));
    byDraft.set(row.draft_id, list);
  }
  return drafts.map((d) =>
    Object.freeze({
      id: Number(d.id),
      kind: d.kind as DraftKind,
      title: String(d.title),
      authorAgent: String(d.author_agent),
      status: String(d.status),
      promotedRef: d.promoted_ref === null ? null : String(d.promoted_ref),
      revision: Number(d.revision ?? 0),
      awaitingRevision: Number(d.awaiting_revision) === 1,
      excerpt: excerptOf(d.payload_json),
      loopStatus: d.loop_status === null ? null : String(d.loop_status),
      round: Number(d.round ?? 0),
      maxRounds: Number(d.max_rounds ?? 0),
      updatedAt: Number(d.updated_at ?? 0),
      feedback: Object.freeze(byDraft.get(Number(d.id)) ?? []),
    }),
  );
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
 * a registered family) the draft is removed, so no draft exists without a loop. The loop and its
 * link to the draft are one transaction, so no open loop exists without a draft either.
 */
export async function holdForReview(db: D1Database, input: HoldInput, maxRounds = MAX_REVIEW_ROUNDS): Promise<{ draftId: number; loopId: number }> {
  const row = await db
    .prepare(
      `INSERT INTO learning_drafts (kind, project_slug, author_agent, title, payload_json, cycle_id, source_excerpt, skill_evidence, skill_scan_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) RETURNING id`,
    )
    .bind(
      input.kind,
      input.projectSlug,
      input.authorAgent,
      input.title,
      JSON.stringify(input.payload),
      input.cycleId ?? null,
      input.kind === "memory" ? (input.sourceExcerpt?.slice(0, MAX_SOURCE_EXCERPT) ?? null) : null,
      input.kind === "skill" ? (input.sourceExcerpt?.slice(0, MAX_SKILL_EVIDENCE) ?? null) : null,
      input.skillScanId ?? null,
    )
    .first<{ id: number }>();
  if (row === null) throw new Error("learning_drafts insert returned no row");
  try {
    const targetId = draftTargetId(row.id);
    const link = db
      .prepare(
        `UPDATE learning_drafts SET review_loop_id =
           (SELECT id FROM review_loops WHERE target_type = ?2 AND target_id = ?3 AND status = 'pending') WHERE id = ?1`,
      )
      .bind(row.id, input.kind, targetId);
    const loop = await openReviewLoop(db, { targetType: input.kind, targetId, authorAgent: input.authorAgent }, maxRounds, [link]);
    return { draftId: row.id, loopId: loop.id as number };
  } catch (error) {
    // Linked: the transaction went through and only its answer was lost, so the review goes on.
    await db.prepare("DELETE FROM learning_drafts WHERE id = ?1 AND review_loop_id IS NULL").bind(row.id).run();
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

/**
 * Titles of the drafts of `kind` created since `since`, newest first, whatever their status: a
 * discarded draft must not come back reworded, and a pending one is not in the memory search yet.
 */
export async function listRecentDraftTitles(db: D1Database, projectSlug: string, kind: DraftKind, since: number, limit = 40): Promise<string[]> {
  const bounded = reqInt(limit, "limit", 1, 100);
  const { results } = await db
    .prepare("SELECT title FROM learning_drafts WHERE project_slug = ?1 AND kind = ?2 AND created_at >= ?3 ORDER BY created_at DESC, id DESC LIMIT ?4")
    .bind(projectSlug, kind, since, bounded)
    .all<{ title: string }>();
  return results.map((row) => row.title);
}

export interface PendingReview {
  readonly loopId: number;
  readonly round: number;
  readonly maxRounds: number;
  readonly reviewers: readonly string[];
  readonly draft: LearningDraft;
  /** When this round opened (epoch ms). */
  readonly waitingSince: number;
  /** Earlier verdicts and reasons, so the next reviewer can check they were addressed. */
  readonly feedback: readonly DraftFeedback[];
}

/**
 * Drafts waiting for a reviewer verdict, oldest first. With `reviewer`, drafts authored by the
 * reviewer's own family are left out (it could not review them anyway). Drafts waiting for their
 * author's revision are left out too: reviewing the same text again would waste a round.
 */
export async function listPendingReviews(db: D1Database, options: { reviewer?: string; limit?: unknown; withoutSkills?: boolean } = {}): Promise<PendingReview[]> {
  const limit = reqInt(options.limit ?? 20, "limit", 1, MAX_LIST);
  const { results } = await db
    .prepare(
      `SELECT d.*, l.id AS loop_id, l.target_type, l.target_id, l.round, l.max_rounds, l.status AS loop_status,
              l.reviewers_json, l.author_agent AS loop_author,
              max(l.updated_at, d.updated_at) AS waiting_since
       FROM learning_drafts d JOIN review_loops l ON l.id = d.review_loop_id
       WHERE d.status = 'pending' AND d.awaiting_revision = 0 AND l.status = 'pending'
         AND (?2 = 0 OR d.kind <> 'skill')
       ORDER BY waiting_since, l.id LIMIT ?1`,
    )
    .bind(MAX_LIST, options.withoutSkills === true ? 1 : 0)
    .all<DraftRow & Record<string, unknown> & { waiting_since: number }>();
  const family = options.reviewer === undefined ? null : agentFamily(options.reviewer);
  const rows = results
    .filter((row) => family === null || agentFamily(row.author_agent) !== family)
    .slice(0, limit);
  const pending: PendingReview[] = [];
  for (const row of rows) {
    const loop = reviewLoopFromRow({
      ...row,
      id: row.loop_id,
      status: row.loop_status,
      author_agent: row.loop_author,
    });
    const feedback = loop.round === 0 ? [] : await listFeedback(db, row.id);
    pending.push(
      Object.freeze({ loopId: loop.id as number, round: loop.round, maxRounds: loop.maxRounds, reviewers: loop.reviewers, draft: draftFromRow(row), waitingSince: row.waiting_since, feedback }),
    );
  }
  return pending;
}

/** The author's drafts that received changes_requested and wait for a revision, oldest first. */
export async function listAwaitingRevision(db: D1Database, authorAgent: string, limit: number, withoutSkills = false): Promise<{ draft: LearningDraft; feedback: DraftFeedback[] }[]> {
  const { results } = await db
    .prepare(
      `SELECT d.* FROM learning_drafts d JOIN review_loops l ON l.id = d.review_loop_id
       WHERE d.author_agent = ?1 AND d.status = 'pending' AND d.awaiting_revision = 1 AND l.status = 'pending'
         AND (?3 = 0 OR d.kind <> 'skill')
       ORDER BY d.updated_at, d.id LIMIT ?2`,
    )
    .bind(authorAgent, reqInt(limit, "limit", 1, MAX_LIST), withoutSkills ? 1 : 0)
    .all<DraftRow>();
  const out: { draft: LearningDraft; feedback: DraftFeedback[] }[] = [];
  for (const row of results) out.push({ draft: draftFromRow(row), feedback: await listFeedback(db, row.id) });
  return out;
}

/**
 * The author gives up a draft waiting for its revision: it is discarded and its loop closed as
 * rejected, in one transaction. Returns false when the draft was no longer waiting.
 */
export async function withdrawDraft(db: D1Database, draftId: number, now: number): Promise<boolean> {
  const [discarded] = await db.batch([
    db
      .prepare(
        `UPDATE learning_drafts SET status = 'discarded', awaiting_revision = 0, updated_at = ?2
         WHERE id = ?1 AND status = 'pending' AND awaiting_revision = 1 RETURNING id`,
      )
      .bind(draftId, now),
    db
      .prepare(
        `UPDATE review_loops SET status = 'rejected', updated_at = ?2
         WHERE id = (SELECT review_loop_id FROM learning_drafts WHERE id = ?1 AND status = 'discarded') AND status = 'pending'`,
      )
      .bind(draftId, now),
  ]);
  return (discarded?.results.length ?? 0) === 1;
}

/**
 * Ends the wait for a revision: with `revised`, replaces title and payload with the new version;
 * without, keeps the draft as it is (the author could not revise it) so the review goes on.
 * Returns false when the draft is no longer waiting (closed or revised meanwhile).
 */
export async function finishRevision(
  db: D1Database,
  draftId: number,
  revised: { readonly title: string; readonly payload: MemoryDraftPayload | SkillProposal } | null,
  now: number,
): Promise<boolean> {
  const statement =
    revised === null
      ? db.prepare("UPDATE learning_drafts SET awaiting_revision = 0, updated_at = ?2 WHERE id = ?1 AND status = 'pending' AND awaiting_revision = 1 RETURNING id").bind(draftId, now)
      : db
          .prepare(
            `UPDATE learning_drafts SET title = ?3, payload_json = ?4, revision = revision + 1, awaiting_revision = 0, updated_at = ?2
             WHERE id = ?1 AND status = 'pending' AND awaiting_revision = 1 RETURNING id`,
          )
          .bind(draftId, now, revised.title, JSON.stringify(revised.payload));
  return (await statement.first()) !== null;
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
  /** `round` from listPendingReviews: refuses a verdict on a version that is no longer the current one. */
  readonly round: unknown;
  /** Authenticated reviewer identity (from the credential, never from a request body). */
  readonly reviewer: string;
  readonly verdict: unknown;
  /** Why: kept with the verdict and shown to the author before the next round. */
  readonly feedback?: unknown;
}

export interface ReviewLearningResult {
  readonly loop: ReviewLoop;
  readonly draftId: number;
  readonly settle: SettleOutcome | { readonly outcome: "deferred"; readonly reason: string };
}

/**
 * A reviewer verdict on a learning draft. Same rules as submitReview (other family, registered,
 * 3-round breaker). The verdict and its reason are kept; changes_requested on a loop that stays
 * open sends the draft back to its author for a revision before the next round. On approval the
 * draft is promoted at once; if promotion fails the verdict stands and the cron cycle retries it.
 */
export async function reviewLearning(deps: SettleDeps, input: ReviewLearningInput): Promise<ReviewLearningResult> {
  const reviewer = validAgentId(input.reviewer, "reviewer");
  const feedback = parseFeedback(input.feedback);
  const db = deps.env.DB;
  const current = await getReviewLoop(db, input.loopId);
  const draftId = draftIdOf(current);
  if (draftId === null) throw new ServiceError("not_found", `review loop ${current.id} is not a learning draft`);
  const waiting = await db.prepare("SELECT awaiting_revision FROM learning_drafts WHERE id = ?1").bind(draftId).first<{ awaiting_revision: number }>();
  if (waiting?.awaiting_revision === 1) {
    throw new ServiceError("conflict", `learning draft ${draftId} is waiting for its author's revision`);
  }
  const verdict = input.verdict as ReviewVerdict;
  // One transaction with the round: a second reviewer never sees the new round before awaiting_revision.
  const loop = await submitReview(db, { loopId: current.id, round: input.round, reviewer, verdict }, deps.logger, ({ round, status }) => [
    db
      .prepare("INSERT INTO learning_draft_feedback (draft_id, round, reviewer, verdict, feedback) SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0")
      .bind(draftId, round, reviewer, verdict, feedback),
    // Only a loop that stays open goes back to the author; an escalated one waits for the operator.
    ...(verdict === "changes_requested" && status === "pending"
      ? [
          db
            .prepare("UPDATE learning_drafts SET awaiting_revision = 1, updated_at = ?2 WHERE id = ?1 AND status = 'pending' AND changes() > 0")
            .bind(draftId, (deps.now ?? Date.now)()),
        ]
      : []),
  ]);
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
