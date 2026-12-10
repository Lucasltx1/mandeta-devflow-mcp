import { githubPullRequestUrl } from "./github.ts";

export type Weight = "light" | "heavy";

export interface RoutingAgent {
  id: string;
  family: string;
  specialties: string[];
  max_weight: Weight;
  daily_quota: number;
  used_quota: number;
  active: boolean;
}

export interface RouteRequest {
  taskId: string | null;
  prUrl?: string;
  title: string;
  kind: string;
  weight: Weight;
  tags: string[];
  /** Suggest only: no task, routing log, quota debit or dispatch is written. */
  dryRun?: true;
}

export interface Selection {
  agent: RoutingAgent;
  score: number;
  reason: string;
}

export interface RouteRecord {
  taskId: string;
  request: RouteRequest;
  implementer: Selection;
  reviewer: Selection | null;
}

/** Storage boundary for routing; the D1 implementation lives next to the HTTP route. */
export interface RoutingStore {
  listActiveAgents(): Promise<RoutingAgent[]>;
  /** Atomically consumes one unit of quota; false when the agent is inactive or exhausted. */
  reserveQuota(agentId: string): Promise<boolean>;
  releaseQuota(agentId: string): Promise<void>;
  /**
   * Persists the task and its routing log atomically. Throws TaskConflictError if the task id
   * exists, and ReviewerFamilyConflictError (writing nothing) if, at write time, the reviewer
   * belongs to the implementer's current family.
   */
  recordRoute(record: RouteRecord): Promise<void>;
}

export type RouteResult =
  | { ok: true; taskId: string; implementer: Selection; reviewer: Selection | null }
  | { ok: false; reason: "no_agent_available" };

export class TaskConflictError extends Error {
  constructor(taskId: string) {
    super(`Task ${taskId} already exists`);
    this.name = "TaskConflictError";
  }
}

export class ReviewerFamilyConflictError extends Error {
  constructor(implementerId: string, reviewerId: string) {
    super(`Reviewer ${reviewerId} now shares the family of implementer ${implementerId}`);
    this.name = "ReviewerFamilyConflictError";
  }
}

// Agent families can change between reading the registry and writing the route.
const MAX_REVIEWER_ATTEMPTS = 3;

const MAX_TITLE_LENGTH = 200;
const MAX_TOKEN_LENGTH = 64;
const MAX_TASK_ID_LENGTH = 128;
const MAX_TAGS = 20;

// Score bands keep the ranking lexicographic: specialty > weight fit > lowest relative usage.
const SPECIALTY_SCORE = 4;
const WEIGHT_FIT_SCORE = 2;

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Canonical form of an agent family. POST /agents stores families in this form, so the
 * atomic same-family check in SQL can compare with plain equality and agree with the
 * selection done here (SQLite's trim/lower only handle spaces and ASCII).
 */
export function normalizeFamily(family: string): string {
  return normalize(family);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength;
}

export function parseRouteRequest(
  body: unknown,
): { ok: true; value: RouteRequest } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Expected a JSON object" };
  }
  const { task_id, title, kind, weight, tags, pr_url, dry_run } = body as Record<string, unknown>;
  const prUrl = githubPullRequestUrl(pr_url);

  if (task_id !== undefined && !isBoundedString(task_id, MAX_TASK_ID_LENGTH)) {
    return { ok: false, error: `task_id must be a non-empty string up to ${MAX_TASK_ID_LENGTH} chars` };
  }
  if (pr_url !== undefined && !prUrl) {
    return { ok: false, error: "pr_url must be a GitHub pull request URL" };
  }
  if (dry_run !== undefined && typeof dry_run !== "boolean") {
    return { ok: false, error: "dry_run must be a boolean" };
  }
  if (dry_run === true && (task_id !== undefined || pr_url !== undefined)) {
    return { ok: false, error: "dry_run does not record a task: drop task_id and pr_url" };
  }
  if (!isBoundedString(title, MAX_TITLE_LENGTH)) {
    return { ok: false, error: `title must be a non-empty string up to ${MAX_TITLE_LENGTH} chars` };
  }
  if (!isBoundedString(kind, MAX_TOKEN_LENGTH)) {
    return { ok: false, error: `kind must be a non-empty string up to ${MAX_TOKEN_LENGTH} chars` };
  }
  if (weight !== "light" && weight !== "heavy") {
    return { ok: false, error: "weight must be 'light' or 'heavy'" };
  }
  if (tags !== undefined && (!Array.isArray(tags) || tags.length > MAX_TAGS ||
      !tags.every((tag) => isBoundedString(tag, MAX_TOKEN_LENGTH)))) {
    return { ok: false, error: `tags must be up to ${MAX_TAGS} non-empty strings` };
  }

  return {
    ok: true,
    value: {
      taskId: task_id === undefined ? null : (task_id as string).trim(),
      ...(prUrl ? { prUrl } : {}),
      title: title.trim(),
      kind: normalize(kind),
      weight,
      tags: [...new Set(((tags as string[] | undefined) ?? []).map(normalize))],
      ...(dry_run === true ? { dryRun: true as const } : {}),
    },
  };
}

export function sameFamily(a: RoutingAgent, b: RoutingAgent): boolean {
  return normalize(a.family) === normalize(b.family);
}

function isEligible(agent: RoutingAgent, weight: Weight): boolean {
  return agent.active &&
    agent.used_quota < agent.daily_quota &&
    (weight === "light" || agent.max_weight === "heavy");
}

function scoreAgent(agent: RoutingAgent, request: RouteRequest): Selection {
  const wanted = new Set([request.kind, ...request.tags]);
  const matched = agent.specialties.map(normalize).filter((s) => wanted.has(s));
  const weightFit = agent.max_weight === request.weight;
  const usageRatio = agent.used_quota / agent.daily_quota;

  const score = (matched.length > 0 ? SPECIALTY_SCORE : 0) +
    (weightFit ? WEIGHT_FIT_SCORE : 0) +
    (1 - usageRatio);
  const reason = [
    matched.length > 0 ? `specialty match (${matched.join(", ")})` : "no specialty match",
    weightFit ? `weight fit (${request.weight})` : `can handle ${request.weight}`,
    `quota ${agent.used_quota}/${agent.daily_quota}`,
  ].join("; ");

  return { agent, score, reason };
}

export function selectAgent(
  agents: readonly RoutingAgent[],
  request: RouteRequest,
  options: { excludeFamily?: string; excludeIds?: ReadonlySet<string> } = {},
): Selection | null {
  const excludedFamily = options.excludeFamily === undefined ? null : normalize(options.excludeFamily);
  const candidates = agents
    .filter((agent) => isEligible(agent, request.weight))
    .filter((agent) => excludedFamily === null || normalize(agent.family) !== excludedFamily)
    .filter((agent) => !options.excludeIds?.has(agent.id))
    .map((agent) => scoreAgent(agent, request))
    .sort((a, b) => b.score - a.score || a.agent.id.localeCompare(b.agent.id));
  const selected = candidates[0];
  return selected ? { ...selected, score: Math.round(selected.score * 10_000) / 10_000 } : null;
}

/** Picks a heavy reviewer from another family; null means "queue the review". */
export function selectReviewer(
  agents: readonly RoutingAgent[],
  request: RouteRequest,
  implementer: RoutingAgent,
): Selection | null {
  return selectAgent(agents.filter((agent) => agent.max_weight === "heavy"), request, {
    excludeFamily: implementer.family,
  });
}

async function reserveImplementer(
  store: RoutingStore,
  agents: readonly RoutingAgent[],
  request: RouteRequest,
): Promise<Selection | null> {
  const lostRace = new Set<string>();
  // Bounded: each failed reservation removes one candidate.
  for (;;) {
    const selection = selectAgent(agents, request, { excludeIds: lostRace });
    if (!selection) return null;
    if (await store.reserveQuota(selection.agent.id)) return selection;
    lostRace.add(selection.agent.id);
  }
}

/** The pair routeTask would pick right now, from the current registry, without writing. */
export async function previewRoute(
  store: Pick<RoutingStore, "listActiveAgents">,
  request: RouteRequest,
): Promise<{ implementer: Selection; reviewer: Selection | null } | null> {
  const agents = await store.listActiveAgents();
  const implementer = selectAgent(agents, request);
  if (!implementer) return null;
  return { implementer, reviewer: selectReviewer(agents, request, implementer.agent) };
}

export async function routeTask(
  store: RoutingStore,
  request: RouteRequest,
  newTaskId: () => string,
): Promise<RouteResult> {
  const agents = await store.listActiveAgents();
  const implementer = await reserveImplementer(store, agents, request);
  if (!implementer) return { ok: false, reason: "no_agent_available" };

  const taskId = request.taskId ?? newTaskId();
  try {
    const recorded = await recordWithCrossFamilyReviewer(store, agents, request, implementer, taskId);
    return { ok: true, taskId, ...recorded };
  } catch (error) {
    await store.releaseQuota(implementer.agent.id).catch((releaseError: unknown) => {
      throw new AggregateError([error, releaseError], "Route not recorded and quota release failed");
    });
    throw error;
  }
}

/**
 * Records the route with a reviewer from another family. The store re-checks families inside
 * the write; on a conflict the registry is re-read and the reviewer re-selected, and after
 * MAX_REVIEWER_ATTEMPTS the review is queued rather than risk a same-family pair.
 * Returns the pair as written: the implementer carries the registry data of the attempt
 * that succeeded, so the response and the routing log show the family that was checked.
 */
async function recordWithCrossFamilyReviewer(
  store: RoutingStore,
  initialAgents: readonly RoutingAgent[],
  request: RouteRequest,
  selected: Selection,
  taskId: string,
): Promise<{ implementer: Selection; reviewer: Selection | null }> {
  let agents = initialAgents;
  let implementer = selected;
  // Keeps the last known registry data; an implementer missing from a re-read keeps it.
  const refresh = (): void => {
    const current = agents.find((a) => a.id === selected.agent.id);
    if (current) implementer = { ...implementer, agent: current };
  };
  for (let attempt = 1; attempt <= MAX_REVIEWER_ATTEMPTS; attempt++) {
    refresh();
    // Reviewer quota is only consumed when the review is actually assigned (task completion).
    const reviewer = selectReviewer(agents, request, implementer.agent);
    try {
      await store.recordRoute({ taskId, request, implementer, reviewer });
      return { implementer, reviewer };
    } catch (error) {
      if (!(error instanceof ReviewerFamilyConflictError)) throw error;
      agents = await store.listActiveAgents();
    }
  }
  refresh();
  await store.recordRoute({ taskId, request, implementer, reviewer: null });
  return { implementer, reviewer: null };
}
