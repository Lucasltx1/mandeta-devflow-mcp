/** Shared fixtures for D1-backed tests. All values are test-only placeholders. */
import type { Logger } from "../src/logger";
import { reviewLearning, type ReviewLearningInput, type ReviewLearningResult, type SettleDeps } from "../src/superai/learning-drafts";
import type { ReviewLoop } from "../src/superai/models";
import { getReviewLoop, submitReview, type SubmitReviewInput } from "../src/superai/review-loop";
import { env } from "cloudflare:workers";
import type { TaskWeight } from "../src/services/tiers";
import type { Task, TaskKind, TaskStatus } from "../src/services/workflow";

let counter = 0;

/** Unique slug per call so test files/tests never collide on shared D1 state. */
export function uniqueSlug(prefix = "p"): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

export interface SeedTask {
  readonly title?: string;
  readonly kind?: TaskKind;
  readonly weight?: TaskWeight;
  readonly status?: TaskStatus;
  readonly assignee?: string | null;
  readonly claimedBy?: string | null;
  readonly leaseExpiresAt?: number | null;
  readonly specSections?: readonly string[];
}

/** Inserts a project and its tasks (seq 1..n). Returns project id/slug and task ids in order. */
export async function seedProject(
  tasks: readonly SeedTask[],
  extra: { slug?: string; specMd?: string | null; summary?: string | null } = {},
): Promise<{ projectId: number; slug: string; taskIds: number[] }> {
  const slug = extra.slug ?? uniqueSlug();
  const project = await env.DB.prepare(
    "INSERT INTO projects (slug, name, summary, spec_md) VALUES (?1, ?2, ?3, ?4) RETURNING id",
  )
    .bind(slug, `Project ${slug}`, extra.summary ?? "Test project", extra.specMd ?? null)
    .first<{ id: number }>();
  if (project === null) throw new Error("project insert failed");

  const taskIds: number[] = [];
  for (const [i, t] of tasks.entries()) {
    const row = await env.DB.prepare(
      `INSERT INTO tasks (project_id, seq_num, title, kind, status, assignee, claimed_by, lease_expires_at, spec_sections_json, weight)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) RETURNING id`,
    )
      .bind(
        project.id,
        i + 1,
        t.title ?? `Task ${i + 1}`,
        t.kind ?? "build",
        t.status ?? "PENDING",
        t.assignee ?? null,
        t.claimedBy ?? null,
        t.leaseExpiresAt ?? null,
        JSON.stringify(t.specSections ?? []),
        t.weight ?? "heavy",
      )
      .first<{ id: number }>();
    if (row === null) throw new Error("task insert failed");
    taskIds.push(row.id);
  }
  return { projectId: project.id, slug, taskIds };
}

export async function readTask(
  id: number,
): Promise<{ status: string; assignee: string | null; claimed_by: string | null; lease_expires_at: number | null }> {
  const row = await env.DB.prepare("SELECT status, assignee, claimed_by, lease_expires_at FROM tasks WHERE id = ?1")
    .bind(id)
    .first<{ status: string; assignee: string | null; claimed_by: string | null; lease_expires_at: number | null }>();
  if (row === null) throw new Error(`task ${id} not found`);
  return row;
}

/** In-memory Task for pure planner tests. */
export function makeTask(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return {
    projectId: 1,
    seq: overrides.id,
    title: `Task ${overrides.id}`,
    description: null,
    kind: "build",
    status: "PENDING",
    assignee: null,
    claimedBy: null,
    leaseExpiresAt: null,
    files: [],
    acceptance: [],
    specSections: [],
    verify: null,
    dependsOn: [],
    branchName: null,
    prUrl: null,
    report: null,
    implementedBy: null,
    reviewer: null,
    reviewFeedback: null,
    reviewRounds: 0,
    weight: "heavy",
    parentTaskId: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/** Workers AI / Vectorize stand-ins that always fail: retrieval must degrade, never crash. */
export const failingAi = {
  run: async (): Promise<never> => {
    throw new Error("AI unavailable in tests");
  },
} as unknown as Ai;

export const failingVectorize = {
  query: async (): Promise<never> => {
    throw new Error("Vectorize unavailable in tests");
  },
  upsert: async (): Promise<never> => {
    throw new Error("Vectorize unavailable in tests");
  },
} as unknown as VectorizeIndex;

/** Secrets are not in the generated Env type (wrangler secrets); tests read the test-only values. */
export const testSecrets = env as unknown as Required<import("../src/env").AppSecrets>;

/** A verdict from a reviewer that has just read the draft: takes the loop's current round unless given one. */
export async function reviewNow(deps: SettleDeps, input: Omit<ReviewLearningInput, "round"> & { round?: unknown }): Promise<ReviewLearningResult> {
  return reviewLearning(deps, { round: (await getReviewLoop(deps.env.DB, input.loopId)).round, ...input });
}

export async function submitNow(db: D1Database, input: Omit<SubmitReviewInput, "round">, logger?: Logger): Promise<ReviewLoop> {
  return submitReview(db, { round: (await getReviewLoop(db, input.loopId)).round, ...input }, logger);
}
