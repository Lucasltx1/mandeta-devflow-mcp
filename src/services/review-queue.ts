/** Tasks in REVIEW that a family may review now, across projects: what a local runner polls (docs/AUTONOMOUS_FLOW.md). */
import { ServiceError } from "./errors";
import { getAgentProfile, routingAvailable } from "./rebalancer";
import { assertCanReview, prNumberInRepo } from "./review";
import { getProject, toTask, type TaskRow, type WorkflowEnv } from "./workflow";

export const MAX_QUEUED_REVIEWS = 20;
const PAGE_SIZE = 200;

export interface QueuedReview {
  readonly projectSlug: string;
  readonly task: number;
  readonly prNumber: number;
  /** Changes on every delivery, so a caller can tell a new delivery from the one it already tried. */
  readonly updatedAt: number;
}

function mayReview(row: TaskRow, family: string): boolean {
  try {
    assertCanReview(toTask(row), family); // the very rule review_task applies, so the two cannot drift apart
    return true;
  } catch (error) {
    if (error instanceof ServiceError) return false;
    throw error;
  }
}

/** Where a page ended; the next one starts after it. */
export interface ReviewCursor {
  readonly updated_at: number;
  readonly id: number;
}

/**
 * Oldest delivery first. Website tasks are left out: approving them needs evidence from a real browser.
 * `next` continues the list, so deliveries the caller cannot review never hide the ones behind them.
 */
export async function reviewQueue(
  env: WorkflowEnv,
  family: string,
  options: { projectSlug?: unknown; after?: ReviewCursor | undefined; pageSize?: number } = {},
): Promise<{ reviews: QueuedReview[]; next: ReviewCursor | null }> {
  const { projectSlug, pageSize = PAGE_SIZE } = options;
  const project = projectSlug === undefined ? null : await getProject(env, projectSlug);
  const profile = await getAgentProfile(env, family);
  const reviews: QueuedReview[] = [];
  if (profile === null || profile.tier !== "heavy" || !routingAvailable(profile)) return { reviews, next: null };
  let after = options.after ?? { updated_at: -1, id: 0 };
  for (;;) {
    const { results } = await env.DB.prepare(
      `SELECT t.*, p.slug AS project_slug FROM tasks t JOIN projects p ON p.id = t.project_id
        WHERE t.status = 'REVIEW' AND t.pr_url IS NOT NULL AND t.website_security = 0 AND (?1 IS NULL OR t.project_id = ?1)
          AND (t.updated_at > ?2 OR (t.updated_at = ?2 AND t.id > ?3))
        ORDER BY t.updated_at, t.id LIMIT ?4`,
    ).bind(project?.id ?? null, after.updated_at, after.id, pageSize).all<TaskRow & { project_slug: string }>();
    for (const row of results) {
      after = { updated_at: row.updated_at, id: row.id };
      const prNumber = row.pr_url === null ? null : prNumberInRepo(row.pr_url, env.GITHUB_REPO_OWNER, env.GITHUB_REPO_NAME);
      if (prNumber === null || !mayReview(row, family)) continue;
      reviews.push({ projectSlug: row.project_slug, task: row.seq_num, prNumber, updatedAt: row.updated_at });
      if (reviews.length === MAX_QUEUED_REVIEWS) return { reviews, next: after };
    }
    if (results.length < pageSize) return { reviews, next: null };
  }
}
