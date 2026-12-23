/**
 * Cross-review engine for super-ai-model (task 5): agents review each other's skills and memories
 * in rounds stored in `review_loops`, with a hard circuit breaker.
 *
 * - The reviewer must come from a family other than the author's (`codex:tests` is codex), and
 *   both must be registered in agent_profiles.
 * - Each verdict consumes one round. `approved` closes the loop; `changes_requested` keeps it open
 *   until the last round, where the loop is escalated to the operator instead. `max_rounds` is at
 *   most 3 (model, config and CHECK constraint), so no loop runs past three rounds.
 * - At most one open loop per target (unique partial index, migration 0015).
 * - Every transition is one conditional UPDATE on (id, status = 'pending', round), so two
 *   concurrent verdicts for the same round cannot both count.
 *
 * Callers pass the reviewer identity they authenticated; this module trusts it but checks it is a
 * registered agent of another family.
 */
import type { Logger } from "../logger";
import { ServiceError, agentId as validAgentId, invalid, oneOf, reqInt } from "../services/errors";
import { agentFamily } from "../services/tiers";
import {
  MAX_REVIEW_ROUNDS,
  REVIEW_TARGET_TYPES,
  parseReviewLoop,
  reviewLoopFromRow,
  type ReviewLoop,
} from "./models";

export const REVIEW_VERDICTS = ["approved", "changes_requested"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export interface OpenReviewInput {
  readonly targetType: unknown;
  readonly targetId: unknown;
  readonly authorAgent: unknown;
  readonly maxRounds?: unknown;
}

export interface SubmitReviewInput {
  readonly loopId: unknown;
  readonly reviewer: unknown;
  readonly verdict: unknown;
  /** The loop's `round` when the reviewer read the material; a verdict on an older round is refused. */
  readonly round: unknown;
}

/** Writes that belong to the verdict, in the same transaction; each must be conditional on changes() > 0. */
export type VerdictWrites = (outcome: { readonly round: number; readonly status: ReviewLoop["status"] }) => D1PreparedStatement[];

async function requireRegistered(db: D1Database, agent: string, field: string): Promise<void> {
  const row = await db.prepare("SELECT 1 FROM agent_profiles WHERE agent_id = ?1").bind(agentFamily(agent)).first();
  if (row === null) throw new ServiceError("not_found", `${field} ${agent} is not a registered agent family`);
}

async function loadLoop(db: D1Database, id: number): Promise<ReviewLoop> {
  const row = await db.prepare("SELECT * FROM review_loops WHERE id = ?1").bind(id).first();
  if (row === null) throw new ServiceError("not_found", `review loop ${id} not found`);
  return reviewLoopFromRow(row);
}

export async function getReviewLoop(db: D1Database, loopId: unknown): Promise<ReviewLoop> {
  return loadLoop(db, reqInt(loopId, "loopId", 1, Number.MAX_SAFE_INTEGER));
}

/**
 * Opens a loop for a target. `maxRounds` defaults to the configured value and can only lower the
 * hard limit of 3. Throws conflict while another loop for the same target is still pending.
 * `alongside` runs in the same transaction, after the loop exists.
 */
export async function openReviewLoop(db: D1Database, input: OpenReviewInput, configuredMaxRounds = MAX_REVIEW_ROUNDS, alongside: readonly D1PreparedStatement[] = []): Promise<ReviewLoop> {
  const draft = parseReviewLoop({
    targetType: oneOf(input.targetType, "targetType", REVIEW_TARGET_TYPES),
    targetId: input.targetId,
    maxRounds: input.maxRounds ?? configuredMaxRounds,
    authorAgent: validAgentId(input.authorAgent, "authorAgent"),
  });
  const author = draft.authorAgent as string;
  await requireRegistered(db, author, "authorAgent");
  try {
    const insert = db
      .prepare(
        `INSERT INTO review_loops (target_type, target_id, max_rounds, author_agent)
         VALUES (?1, ?2, ?3, ?4) RETURNING *`,
      )
      .bind(draft.targetType, draft.targetId, draft.maxRounds, author);
    const [inserted] = await db.batch<Record<string, unknown>>([insert, ...alongside]);
    const row = inserted?.results[0];
    if (row === undefined) throw new Error("insert returned no row");
    return reviewLoopFromRow(row);
  } catch (error) {
    if (error instanceof Error && /UNIQUE/i.test(error.message)) {
      throw new ServiceError("conflict", `${draft.targetType} ${draft.targetId} already has an open review loop`);
    }
    throw error;
  }
}

/** Outcome of a verdict given the round it lands on. Pure, so the breaker is easy to test. */
export function nextStatus(verdict: ReviewVerdict, round: number, maxRounds: number): ReviewLoop["status"] {
  if (verdict === "approved") return "approved";
  return round >= maxRounds ? "escalated" : "pending";
}

/**
 * Records one verdict. Returns the updated loop; when it is `escalated` the operator must decide.
 * Throws forbidden for a same-family reviewer, conflict when the loop is closed or another verdict
 * for the same round landed first.
 */
export async function submitReview(db: D1Database, input: SubmitReviewInput, logger?: Logger, writes?: VerdictWrites): Promise<ReviewLoop> {
  const loopId = reqInt(input.loopId, "loopId", 1, Number.MAX_SAFE_INTEGER);
  const reviewer = validAgentId(input.reviewer, "reviewer");
  const verdict = oneOf(input.verdict, "verdict", REVIEW_VERDICTS);
  const seenRound = reqInt(input.round, "round", 0, MAX_REVIEW_ROUNDS);
  const loop = await loadLoop(db, loopId);

  if (loop.status !== "pending") throw new ServiceError("conflict", `review loop ${loopId} is already ${loop.status}`);
  if (seenRound !== loop.round) {
    throw new ServiceError("conflict", `review loop ${loopId} moved from round ${seenRound} to ${loop.round}; read the draft again`);
  }
  if (loop.authorAgent === null) {
    throw new ServiceError("conflict", `review loop ${loopId} has no recorded author; open a new loop`);
  }
  if (agentFamily(reviewer) === agentFamily(loop.authorAgent)) {
    throw new ServiceError("forbidden", `reviewer must be from a family other than ${agentFamily(loop.authorAgent)}`);
  }
  await requireRegistered(db, reviewer, "reviewer");
  if (loop.round >= loop.maxRounds) {
    // Unreachable through this module (the last round always closes the loop); refuse corrupt rows.
    throw invalid(`review loop ${loopId} has no rounds left`);
  }

  const round = loop.round + 1;
  const status = nextStatus(verdict, round, loop.maxRounds);
  const reviewers = loop.reviewers.includes(reviewer) ? loop.reviewers : [...loop.reviewers, reviewer];
  const update = db
    .prepare(
      `UPDATE review_loops
       SET round = ?3, status = ?4, reviewers_json = ?5, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
       WHERE id = ?1 AND status = 'pending' AND round = ?2
       RETURNING *`,
    )
    .bind(loopId, loop.round, round, status, JSON.stringify(reviewers));
  const [updatedRows] = await db.batch<Record<string, unknown>>([update, ...(writes?.({ round, status }) ?? [])]);
  const row = updatedRows?.results[0];
  if (row === undefined) throw new ServiceError("conflict", `review loop ${loopId} changed concurrently; read it again`);

  const updated = reviewLoopFromRow(row);
  if (updated.status === "escalated") {
    logger?.warn("superai.review.escalated", {
      loopId,
      targetType: updated.targetType,
      targetId: updated.targetId,
      rounds: updated.round,
    });
  }
  return updated;
}

/** Loops waiting for the operator, oldest first; bounded for the panel and the cycle. */
export async function listEscalated(db: D1Database, limit = 50): Promise<ReviewLoop[]> {
  const bounded = reqInt(limit, "limit", 1, 200);
  const { results } = await db
    .prepare("SELECT * FROM review_loops WHERE status = 'escalated' ORDER BY updated_at, id LIMIT ?1")
    .bind(bounded)
    .all();
  return results.map((row) => reviewLoopFromRow(row as Record<string, unknown>));
}
