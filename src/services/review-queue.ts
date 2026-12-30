/** Tasks in REVIEW that a family may review now, across projects: what a local runner polls (docs/AUTONOMOUS_FLOW.md). */
import { ServiceError } from "./errors";
import { getAgentProfile, routingAvailable } from "./rebalancer";
import { assertCanReview, prNumberInRepo } from "./review";
import { getProject, toTask, type TaskRow, type WorkflowEnv } from "./workflow";

export const MAX_QUEUED_REVIEWS = 20;
/** Rows read per call; far above the reviews that wait at once. */
const MAX_REVIEWS_SCANNED = 500;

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

/** Oldest delivery first. Website tasks are left out: approving them needs evidence from a real browser. */
export async function reviewQueue(env: WorkflowEnv, family: string, projectSlug?: unknown): Promise<{ reviews: QueuedReview[] }> {
  const project = projectSlug === undefined ? null : await getProject(env, projectSlug);
  const profile = await getAgentProfile(env, family);
  if (profile === null || profile.tier !== "heavy" || !routingAvailable(profile)) return { reviews: [] };
  const { results } = await env.DB.prepare(
    `SELECT t.*, p.slug AS project_slug FROM tasks t JOIN projects p ON p.id = t.project_id
      WHERE t.status = 'REVIEW' AND t.pr_url IS NOT NULL AND t.website_security = 0 AND (?1 IS NULL OR t.project_id = ?1)
      ORDER BY t.updated_at, t.id LIMIT ?2`,
  ).bind(project?.id ?? null, MAX_REVIEWS_SCANNED).all<TaskRow & { project_slug: string }>();
  const reviews = results.flatMap((row): QueuedReview[] => {
    const prNumber = row.pr_url === null ? null : prNumberInRepo(row.pr_url, env.GITHUB_REPO_OWNER, env.GITHUB_REPO_NAME);
    if (prNumber === null || !mayReview(row, family)) return [];
    return [{ projectSlug: row.project_slug, task: row.seq_num, prNumber, updatedAt: row.updated_at }];
  });
  return { reviews: reviews.slice(0, MAX_QUEUED_REVIEWS) };
}
