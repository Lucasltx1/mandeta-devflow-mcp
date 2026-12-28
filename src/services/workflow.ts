/**
 * Workflow service (docs/SPEC.md "Requisitos funcionais" 1): projects, tasks with dependencies,
 * claim / heartbeat / handoff / complete / update. Leases go through AgentCoordinatorDO (atomic);
 * this layer adds what the DO does not check: project scoping, assignee and dependencies.
 *
 * Tasks are addressed by project slug + `seq` (the task number inside the project).
 */
import type {
  AcquireFileLockInput,
  AcquireFileLockResult,
  ClaimTaskInput,
  ClaimTaskResult,
  ExpiredLeaseSweep,
  FileLock,
  HeartbeatResult,
  ReleaseFileLockResult,
  ReleaseTaskResult,
} from "../do/coordinator";
import { CoordinatorInputError, normalizeLockPath } from "../do/coordinator";
import { logger } from "../logger";
import {
  ServiceError,
  agentId,
  invalid,
  oneOf,
  optString,
  parseJsonArray,
  projectSlug,
  reqInt,
  reqString,
  stringArray,
  withoutCredential,
} from "./errors";
import { recordRunStatement } from "./latency";
import { latestCheckpoint, saveCheckpoint, validateCheckpoint, type StoredCheckpoint } from "./checkpoints";
import { listOperatorActions, type OperatorAction } from "./operator-actions";
import { TASK_WEIGHTS, agentFamily, agentTier, assertCanTake, canTake, type TaskWeight } from "./tiers";
import { WEBSITE_SECURITY_CRITERIA, websiteSecurityFlag } from "./website-security";

const log = logger.child({ component: "workflow" });

export const TASK_KINDS = ["build", "ui", "test"] as const;
export const TASK_STATUSES = ["PENDING", "IN_PROGRESS", "REVIEW", "COMPLETE", "BLOCKED"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const MAX_TASKS_PER_PROJECT = 200;
const MAX_TEXT = 20_000;

export interface WorkflowEnv {
  readonly DB: D1Database;
  readonly GITHUB_REPO_OWNER: string;
  readonly GITHUB_REPO_NAME: string;
  readonly GITHUB_DEFAULT_BRANCH: string;
}

/** The subset of AgentCoordinatorDO used here (RPC stub or the object itself). */
export interface CoordinatorApi {
  claimTask(input: ClaimTaskInput): Promise<ClaimTaskResult>;
  heartbeatTask(input: ClaimTaskInput): Promise<HeartbeatResult>;
  releaseTaskLease(input: { taskId: number; agent: string }): Promise<ReleaseTaskResult>;
  releaseTaskFileLocks(input: { taskId: number; agent: string }): Promise<void>;
  acquireFileLock(input: AcquireFileLockInput): Promise<AcquireFileLockResult>;
  releaseFileLock(input: { path: string; agent: string }): Promise<ReleaseFileLockResult>;
  listFileLocks(filter?: { agent?: string }): Promise<FileLock[]>;
  releaseExpiredLeases(now?: number, limit?: number): Promise<ExpiredLeaseSweep>;
}

// ---------------------------------------------------------------------------------------------
// Rows and DTOs
// ---------------------------------------------------------------------------------------------

export interface ProjectRow {
  id: number;
  slug: string;
  name: string;
  summary: string | null;
  spec_md: string | null;
  repo_owner: string | null;
  repo_name: string | null;
  default_branch: string;
  created_at: number;
}

export interface TaskRow {
  id: number;
  auto_routed?: number;
  project_id: number;
  seq_num: number;
  title: string;
  description: string | null;
  kind: TaskKind;
  status: TaskStatus;
  assignee: string | null;
  claimed_by: string | null;
  lease_expires_at: number | null;
  files_json: string;
  acceptance_json: string;
  website_security: number;
  spec_sections_json: string;
  verify_cmd: string | null;
  depends_on_json: string;
  branch_name: string | null;
  pr_url: string | null;
  report: string | null;
  implemented_by: string | null;
  reviewer: string | null;
  review_feedback: string | null;
  review_rounds: number;
  weight: TaskWeight;
  parent_task_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface Task {
  readonly autoRouted?: true;
  readonly id: number;
  readonly projectId: number;
  readonly seq: number;
  readonly title: string;
  readonly description: string | null;
  readonly kind: TaskKind;
  readonly status: TaskStatus;
  readonly assignee: string | null;
  readonly claimedBy: string | null;
  readonly leaseExpiresAt: number | null;
  readonly files: string[];
  readonly acceptance: string[];
  readonly websiteSecurity?: true;
  readonly specSections: string[];
  readonly verify: string | null;
  readonly dependsOn: number[];
  readonly branchName: string | null;
  readonly prUrl: string | null;
  readonly report: string | null;
  readonly implementedBy: string | null;
  readonly reviewer: string | null;
  readonly reviewFeedback: string | null;
  readonly reviewRounds: number;
  readonly weight: TaskWeight;
  readonly parentTaskId: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function toTask(row: TaskRow): Task {
  const acceptance = parseJsonArray<string>(row.acceptance_json);
  const websiteSecurity = row.website_security === 1;
  return {
    id: row.id,
    projectId: row.project_id,
    seq: row.seq_num,
    title: row.title,
    description: row.description,
    kind: row.kind,
    status: row.status,
    ...(row.auto_routed === 1 ? { autoRouted: true as const } : {}),
    assignee: row.assignee,
    claimedBy: row.claimed_by,
    leaseExpiresAt: row.lease_expires_at,
    files: parseJsonArray<string>(row.files_json),
    acceptance: websiteSecurity ? [...new Set([...Object.values(WEBSITE_SECURITY_CRITERIA), ...acceptance])] : acceptance,
    ...(websiteSecurity ? { websiteSecurity: true } : {}),
    specSections: parseJsonArray<string>(row.spec_sections_json),
    verify: row.verify_cmd,
    dependsOn: parseJsonArray<number>(row.depends_on_json),
    branchName: row.branch_name,
    prUrl: row.pr_url,
    report: row.report,
    implementedBy: row.implemented_by,
    reviewer: row.reviewer,
    reviewFeedback: row.review_feedback,
    reviewRounds: row.review_rounds,
    weight: row.weight,
    parentTaskId: row.parent_task_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

export async function getProject(env: WorkflowEnv, slug: unknown): Promise<ProjectRow> {
  const row = await env.DB.prepare("SELECT * FROM projects WHERE slug = ?1").bind(projectSlug(slug)).first<ProjectRow>();
  if (row === null) throw new ServiceError("not_found", `project '${String(slug)}' not found`);
  return row;
}

/** Most recent projects only: the list feeds error details and project resolution, never a full export. */
export const MAX_LISTED_PROJECTS = 50;

export async function listProjects(env: WorkflowEnv): Promise<ProjectRow[]> {
  return (await env.DB.prepare("SELECT * FROM projects ORDER BY created_at DESC, id DESC LIMIT ?1").bind(MAX_LISTED_PROJECTS).all<ProjectRow>()).results;
}

export async function listTasks(env: WorkflowEnv, projectId: number): Promise<Task[]> {
  const { results } = await env.DB.prepare("SELECT * FROM tasks WHERE project_id = ?1 ORDER BY seq_num")
    .bind(projectId)
    .all<TaskRow>();
  return results.map(toTask);
}

export async function getTask(env: WorkflowEnv, projectId: number, seq: unknown): Promise<Task> {
  const row = await env.DB.prepare("SELECT * FROM tasks WHERE project_id = ?1 AND seq_num = ?2")
    .bind(projectId, reqInt(seq, "task", 1, 1_000_000))
    .first<TaskRow>();
  if (row === null) throw new ServiceError("not_found", `task ${String(seq)} not found`);
  return toTask(row);
}

export async function getTaskById(env: WorkflowEnv, taskId: unknown): Promise<Task> {
  const row = await env.DB.prepare("SELECT * FROM tasks WHERE id = ?1")
    .bind(reqInt(taskId, "taskId", 1, Number.MAX_SAFE_INTEGER))
    .first<TaskRow>();
  if (row === null) throw new ServiceError("not_found", `task id ${String(taskId)} not found`);
  return toTask(row);
}

/** Dependencies (by seq) that are not COMPLETE yet. */
export function unmetDependencies(task: Task, all: readonly Task[]): number[] {
  const status = new Map(all.map((t) => [t.seq, t.status]));
  return task.dependsOn.filter((seq) => status.get(seq) !== "COMPLETE");
}

/** `claude:tests` and `claude.reviewer` are the same agent family as `claude`. */
export function rootAgent(agent: string): string {
  return agent.split(/[:.]/, 1)[0] ?? agent;
}

/** Subagents (`claude:tests`, `claude.reviewer`) may act on tasks assigned to their parent. */
export function agentMatchesAssignee(agent: string, assignee: string | null): boolean {
  return assignee === null || agent === assignee || agent.startsWith(`${assignee}:`) || agent.startsWith(`${assignee}.`);
}

/** Validates depends_on seqs: exist, not self, no cycles. `deps` maps seq → depends_on. */
export function assertAcyclic(deps: ReadonlyMap<number, readonly number[]>): void {
  const state = new Map<number, "visiting" | "done">();
  const visit = (seq: number, path: number[]): void => {
    if (state.get(seq) === "done") return;
    if (state.get(seq) === "visiting") throw invalid(`dependency cycle: ${[...path, seq].join(" -> ")}`);
    state.set(seq, "visiting");
    for (const dep of deps.get(seq) ?? []) {
      if (!deps.has(dep)) throw invalid(`task ${seq} depends on unknown task ${dep}`);
      if (dep === seq) throw invalid(`task ${seq} depends on itself`);
      visit(dep, [...path, seq]);
    }
    state.set(seq, "done");
  };
  for (const seq of deps.keys()) visit(seq, []);
}

// ---------------------------------------------------------------------------------------------
// create_project / project_status
// ---------------------------------------------------------------------------------------------

export interface NewTaskInput {
  title: unknown;
  description?: unknown;
  kind?: unknown;
  weight?: unknown;
  assignee?: unknown;
  files?: unknown;
  acceptance?: unknown;
  website_security?: unknown;
  spec_sections?: unknown;
  verify?: unknown;
  depends_on?: unknown;
}

export function normalizeNewTask(raw: NewTaskInput, seq: number) {
  const dependsOn = Array.isArray(raw.depends_on)
    ? raw.depends_on.map((d, i) => reqInt(d, `tasks[${seq}].depends_on[${i}]`, 1, MAX_TASKS_PER_PROJECT))
    : raw.depends_on === undefined || raw.depends_on === null
      ? []
      : (() => {
          throw invalid(`tasks[${seq}].depends_on must be an array`);
        })();
  return {
    seq,
    title: reqString(raw.title, `tasks[${seq}].title`, 300),
    description: optString(raw.description, `tasks[${seq}].description`, MAX_TEXT),
    kind: raw.kind === undefined ? "build" : oneOf(raw.kind, `tasks[${seq}].kind`, TASK_KINDS),
    weight: raw.weight === undefined ? "heavy" : oneOf(raw.weight, `tasks[${seq}].weight`, TASK_WEIGHTS),
    assignee: raw.assignee === undefined || raw.assignee === null ? null : agentId(raw.assignee, `tasks[${seq}].assignee`),
    files: stringArray(raw.files, `tasks[${seq}].files`, 100, 1024),
    acceptance: stringArray(raw.acceptance, `tasks[${seq}].acceptance`, 50, 2000),
    websiteSecurity: websiteSecurityFlag(raw.website_security, `tasks[${seq}].website_security`),
    specSections: stringArray(raw.spec_sections, `tasks[${seq}].spec_sections`, 50, 200),
    verify: optString(raw.verify, `tasks[${seq}].verify`, 1000),
    dependsOn: [...new Set(dependsOn)],
  };
}

export async function createProject(
  env: WorkflowEnv,
  input: { slug: unknown; name: unknown; summary?: unknown; spec_md?: unknown; tasks?: unknown; website_security?: unknown },
  autoRoute = false,
): Promise<{ project: ProjectRow; tasks: Task[] }> {
  const slug = projectSlug(input.slug);
  const name = reqString(input.name, "name", 200);
  const summary = optString(input.summary, "summary", 5_000);
  const specMd = optString(input.spec_md, "spec_md", 500_000);
  const websiteSecurity = websiteSecurityFlag(input.website_security, "website_security");
  const rawTasks = input.tasks === undefined ? [] : input.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length > MAX_TASKS_PER_PROJECT) {
    throw invalid(`tasks must be an array of at most ${MAX_TASKS_PER_PROJECT} items`);
  }
  const tasks = rawTasks.map((t, i) => normalizeNewTask((t ?? {}) as NewTaskInput, i + 1));
  assertAcyclic(new Map(tasks.map((t) => [t.seq, t.dependsOn])));

  const existing = await env.DB.prepare("SELECT id FROM projects WHERE slug = ?1").bind(slug).first();
  if (existing !== null) throw new ServiceError("conflict", `project '${slug}' already exists`);

  // One batch = one transaction: the project and all its tasks are created together or not at all.
  const statements = [
    env.DB.prepare(
      `INSERT INTO projects (slug, name, summary, spec_md, repo_owner, repo_name, default_branch)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    ).bind(slug, name, summary, specMd, env.GITHUB_REPO_OWNER || null, env.GITHUB_REPO_NAME || null, env.GITHUB_DEFAULT_BRANCH || "main"),
    ...tasks.map((t) =>
      env.DB.prepare(
        `INSERT INTO tasks (project_id, seq_num, title, description, kind, assignee, files_json, acceptance_json,
                            spec_sections_json, verify_cmd, depends_on_json, weight, website_security, auto_routed)
         VALUES ((SELECT id FROM projects WHERE slug = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
      ).bind(
        slug, t.seq, t.title, t.description, t.kind, t.assignee, JSON.stringify(t.files), JSON.stringify(t.acceptance),
        JSON.stringify(t.specSections), t.verify, JSON.stringify(t.dependsOn), t.weight, Number(websiteSecurity || t.websiteSecurity), Number(autoRoute && t.assignee === null),
      ),
    ),
  ];
  await env.DB.batch(statements);
  const project = await getProject(env, slug);
  log.info("project.created", { slug, tasks: tasks.length });
  return { project, tasks: await listTasks(env, project.id) };
}

/** What project_status shows per task by default; the long text fields come with detail=true. */
export type TaskSummary = Pick<
  Task,
  "seq" | "title" | "kind" | "weight" | "status" | "assignee" | "claimedBy" | "leaseExpiresAt" | "dependsOn" | "parentTaskId" | "prUrl" | "implementedBy" | "reviewer" | "reviewRounds" | "updatedAt"
>;

function summarizeTask(t: Task): TaskSummary {
  return {
    seq: t.seq, title: t.title, kind: t.kind, weight: t.weight, status: t.status, assignee: t.assignee, claimedBy: t.claimedBy,
    leaseExpiresAt: t.leaseExpiresAt, dependsOn: t.dependsOn, parentTaskId: t.parentTaskId, prUrl: t.prUrl,
    implementedBy: t.implementedBy, reviewer: t.reviewer, reviewRounds: t.reviewRounds, updatedAt: t.updatedAt,
  };
}

export interface ProjectStatus {
  readonly project: Pick<ProjectRow, "id" | "slug" | "name" | "summary">;
  readonly counts: Record<TaskStatus, number>;
  readonly tasks: readonly (Task | TaskSummary)[];
  /** Ready-to-claim tasks (PENDING with all dependencies COMPLETE), grouped by assignee. */
  readonly next: { assignee: string | null; seq: number; title: string }[];
  /** Tasks waiting for review_task, with who implemented them and who should review. */
  readonly reviews: { seq: number; title: string; implementedBy: string | null; reviewer: string | null; prUrl: string | null }[];
  /** Calls the operator credential made for an agent family (on_behalf), most recent 50. */
  readonly operatorActions: readonly OperatorAction[];
}

export async function projectStatus(env: WorkflowEnv, slug: unknown, options: { detail?: unknown } = {}): Promise<ProjectStatus> {
  if (options.detail !== undefined && typeof options.detail !== "boolean") throw invalid("detail must be a boolean");
  const project = await getProject(env, slug);
  const tasks = await listTasks(env, project.id);
  const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
  for (const t of tasks) counts[t.status]++;
  const next = tasks
    .filter((t) => t.status === "PENDING" && unmetDependencies(t, tasks).length === 0)
    .map((t) => ({ assignee: t.assignee, seq: t.seq, title: t.title }));
  const reviews = tasks
    .filter((t) => t.status === "REVIEW")
    .map((t) => ({ seq: t.seq, title: t.title, implementedBy: t.implementedBy, reviewer: t.reviewer, prUrl: t.prUrl }));
  return {
    project: { id: project.id, slug: project.slug, name: project.name, summary: project.summary },
    counts,
    tasks: options.detail === true ? tasks : tasks.map(summarizeTask),
    next,
    reviews,
    operatorActions: await listOperatorActions(env, project.id),
  };
}

// ---------------------------------------------------------------------------------------------
// claim / heartbeat / handoff / complete / update
// ---------------------------------------------------------------------------------------------

export interface TaskRef {
  project_slug: unknown;
  task?: unknown;
}

export interface ClaimResult {
  readonly task: Task;
  readonly lease: Extract<ClaimTaskResult, { ok: true }>["lease"];
  /** Where the previous holder stopped: last checkpoint and handoff of the task, if any. */
  readonly checkpoint: StoredCheckpoint | null;
  readonly handoff: Handoff | null;
}

/**
 * Runs the reactive-handoff sweep (lease expiry) before reading tasks, so an expired lease is
 * recovered and routed instead of being taken over silently. A failing sweep never blocks a claim.
 */
/** The claim path only clears a few: the DO alarm sweeps the rest, so a backlog never slows a claim. */
export const INLINE_SWEEP_LIMIT = 5;

async function sweepExpiredLeases(coord: CoordinatorApi): Promise<void> {
  try {
    await coord.releaseExpiredLeases(undefined, INLINE_SWEEP_LIMIT);
  } catch (error) {
    log.warn("claim.expired_sweep_failed", { error });
  }
}

/**
 * Claims a task (or, without `task`, the lowest ready task assigned to the agent). Checks
 * assignee and dependencies, then delegates the atomic lease to the DO.
 */
export async function claimTask(
  env: WorkflowEnv,
  coord: CoordinatorApi,
  input: TaskRef & { agent: unknown; lease_ttl_sec?: unknown },
): Promise<ClaimResult> {
  const agent = agentId(input.agent);
  const project = await getProject(env, input.project_slug);
  await sweepExpiredLeases(coord);
  const all = await listTasks(env, project.id);
  let task: Task | undefined;
  if (input.task === undefined || input.task === null) {
    const tier = await agentTier(env, agent);
    task = all.find(
      (t) =>
        t.status === "PENDING" &&
        t.assignee !== null &&
        agentMatchesAssignee(agent, t.assignee) &&
        canTake(tier, t.weight) &&
        unmetDependencies(t, all).length === 0,
    );
    if (task === undefined) throw new ServiceError("not_found", `no ready task for '${agent}' in '${project.slug}'`);
  } else {
    task = await getTask(env, project.id, input.task);
  }
  if (task.autoRouted && task.assignee === null) throw new ServiceError("conflict", "waiting for executor_poll");
  if (!agentMatchesAssignee(agent, task.assignee)) {
    throw new ServiceError("forbidden", `task ${task.seq} is assigned to '${task.assignee}'`, { assignee: task.assignee });
  }
  await assertCanTake(env, agent, task.weight, `task ${task.seq}`);
  const unmet = unmetDependencies(task, all);
  if (unmet.length > 0) throw new ServiceError("conflict", `task ${task.seq} waits for tasks ${unmet.join(", ")}`, { unmet });

  const result = await coord.claimTask({
    taskId: task.id,
    agent,
    expectedAssignee: task.assignee,
    ...(input.lease_ttl_sec === undefined ? {} : { leaseTtlSec: reqInt(input.lease_ttl_sec, "lease_ttl_sec", 30, 86_400) }),
  });
  if (!result.ok) {
    if (result.reason === "already_claimed") {
      throw new ServiceError("conflict", `task ${task.seq} is claimed by '${result.claimedBy}'`, {
        claimedBy: result.claimedBy,
        leaseExpiresAt: result.leaseExpiresAt,
      });
    }
    if (result.reason === "quota_exhausted") {
      throw new ServiceError("conflict", `'${agent}' reported exhausted quota and cannot claim until ${new Date(result.cooldownUntil).toISOString()}`, {
        cooldownUntil: result.cooldownUntil,
      });
    }
    if (result.reason === "lease_recovered") {
      throw new ServiceError("conflict", `task ${task.seq}: the lease of '${result.previousHolder}' had expired and was just handed off; call claim_task again`, {
        previousHolder: result.previousHolder,
      });
    }
    throw new ServiceError(result.reason === "not_found" ? "not_found" : "conflict", `task ${task.seq} is not claimable (${result.reason})`);
  }
  await liftThrottle(env, agent);
  const [handoff] = await listHandoffs(env, { taskId: task.id, limit: 1 });
  return { task: await getTaskById(env, task.id), lease: result.lease, checkpoint: await latestCheckpoint(env, task.id), handoff: handoff ?? null };
}

/** Renews the lease; an optional checkpoint is validated first and stored only if the renewal succeeds. */
export async function heartbeatTask(
  env: WorkflowEnv,
  coord: CoordinatorApi,
  input: TaskRef & { agent: unknown; lease_ttl_sec?: unknown; checkpoint?: unknown },
): Promise<Extract<HeartbeatResult, { ok: true }>["lease"] & { checkpointId: number | null }> {
  const agent = agentId(input.agent);
  const checkpoint = input.checkpoint === undefined || input.checkpoint === null ? null : validateCheckpoint(input.checkpoint);
  const project = await getProject(env, input.project_slug);
  const task = await getTask(env, project.id, input.task);
  const result = await coord.heartbeatTask({
    taskId: task.id,
    agent,
    ...(input.lease_ttl_sec === undefined ? {} : { leaseTtlSec: reqInt(input.lease_ttl_sec, "lease_ttl_sec", 30, 86_400) }),
  });
  if (!result.ok) {
    throw new ServiceError(result.reason === "not_found" ? "not_found" : "conflict", `heartbeat refused: ${result.reason}`);
  }
  await liftThrottle(env, agent);
  const checkpointId = checkpoint === null ? null : await saveCheckpoint(env, task.id, agent, checkpoint);
  return { ...result.lease, checkpointId };
}

/** An agent that claims or heartbeats has tokens again: lift its family's throttle (never exhausted). */
async function liftThrottle(env: WorkflowEnv, agent: string): Promise<void> {
  await env.DB.prepare("UPDATE agent_profiles SET quota_status = 'available', updated_at = ?1 WHERE agent_id = ?2 AND quota_status = 'throttled'")
    .bind(Date.now(), agentFamily(agent))
    .run();
}

/**
 * Agent-facing file lock: the agent must hold the task (IN_PROGRESS, claimed by it), so every lock
 * belongs to a claim and is released or renewed with it.
 */
export async function acquireTaskFileLock(
  env: WorkflowEnv,
  coord: CoordinatorApi,
  input: TaskRef & { agent: unknown; path: unknown; ttl_sec?: unknown },
): Promise<Awaited<ReturnType<CoordinatorApi["acquireFileLock"]>>> {
  const agent = agentId(input.agent);
  const path = lockPath(input.path);
  const ttlSec = input.ttl_sec === undefined ? undefined : reqInt(input.ttl_sec, "ttl_sec", 30, 86_400);
  const project = await getProject(env, input.project_slug);
  const task = await getTask(env, project.id, input.task);
  if (task.status !== "IN_PROGRESS" || task.claimedBy !== agent) {
    throw new ServiceError("forbidden", `'${agent}' does not hold task ${task.seq}; claim it before locking files`, {
      status: task.status,
      claimedBy: task.claimedBy,
    });
  }
  // The coordinator checks the lease again, atomically with the insert (the read above may be stale).
  return coord.acquireFileLock({ path, agent, taskId: task.id, requireHolder: true, ...(ttlSec === undefined ? {} : { ttlSec }) });
}

/** Agent-facing release: the path is validated here, so a bad path never becomes an error thrown inside the DO. */
export async function releaseTaskFileLock(
  coord: CoordinatorApi,
  input: { agent: unknown; path: unknown },
): Promise<Awaited<ReturnType<CoordinatorApi["releaseFileLock"]>>> {
  const agent = agentId(input.agent);
  return coord.releaseFileLock({ path: lockPath(input.path), agent });
}

/**
 * Validates and normalizes a lock path at the service boundary with the coordinator's own rules.
 * An error thrown by a DO RPC method is logged as uncaught on the DO side even when the caller
 * handles it (seen in the workers test runtime), so invalid input is refused before the call.
 */
function lockPath(raw: unknown): string {
  try {
    return normalizeLockPath(raw);
  } catch (error) {
    if (error instanceof CoordinatorInputError) throw invalid(error.message);
    throw error;
  }
}

/** The agent must hold the lease (IN_PROGRESS) or be the assignee of an unclaimed task. */
export function assertActsOn(task: Task, agent: string): void {
  const holds = task.status === "IN_PROGRESS" && task.claimedBy === agent;
  const owns = task.claimedBy === null && task.assignee !== null && agentMatchesAssignee(agent, task.assignee);
  if (!holds && !owns) {
    throw new ServiceError("forbidden", `'${agent}' neither holds nor owns task ${task.seq}`, {
      claimedBy: task.claimedBy,
      assignee: task.assignee,
    });
  }
}

/** REVIEW must go through review_task and BLOCKED split parents wait for their children. */
const HANDOFF_STATUSES: ReadonlySet<string> = new Set(["PENDING", "IN_PROGRESS"]);

/** Structured transfer: records task_handoffs, reassigns to `to_agent`, returns the task to PENDING. */
export async function handoffTask(
  env: WorkflowEnv,
  coord: CoordinatorApi,
  input: TaskRef & { from_agent: unknown; to_agent: unknown; summary: unknown; files_touched?: unknown; next_steps?: unknown },
): Promise<{ task: Task; handoffId: number }> {
  const from = agentId(input.from_agent, "from_agent");
  const to = agentId(input.to_agent, "to_agent");
  if (from === to) throw invalid("from_agent and to_agent must differ");
  const summary = withoutCredential(reqString(input.summary, "summary", MAX_TEXT), "summary");
  const files = stringArray(input.files_touched, "files_touched", 200, 1024);
  const nextSteps = withoutCredential(optString(input.next_steps, "next_steps", MAX_TEXT), "next_steps");
  const project = await getProject(env, input.project_slug);
  const task = await getTask(env, project.id, input.task);
  if (!HANDOFF_STATUSES.has(task.status)) {
    throw new ServiceError("conflict", `task ${task.seq} is ${task.status}; only PENDING or IN_PROGRESS tasks can be handed off`);
  }
  assertActsOn(task, from);
  await assertCanTake(env, to, task.weight, `task ${task.seq}`);

  const now = Date.now();
  const expected = `id = ?1 AND assignee IS ?2 AND claimed_by IS ?3 AND status = ?4 AND updated_at = ?6
    AND (claimed_by IS NULL OR lease_expires_at > ?5)`;
  const snapshot = [task.id, task.assignee, task.claimedBy, task.status, now, task.updatedAt] as const;
  const [inserted] = await env.DB.batch<{ id: number }>([
    env.DB.prepare(
      `INSERT INTO task_handoffs (task_id, from_agent, to_agent, summary, files_touched_json, next_steps)
       SELECT id, ?7, ?8, ?9, ?10, ?11 FROM tasks WHERE ${expected} RETURNING id`,
    ).bind(...snapshot, from, to, summary, JSON.stringify(files), nextSteps),
    env.DB.prepare(
      `UPDATE tasks SET auto_routed = 0, assignee = ?7, status = 'PENDING', claimed_by = NULL, lease_expires_at = NULL, updated_at = ?5
        WHERE ${expected}`,
    ).bind(...snapshot, to),
  ]);
  const handoffId = inserted?.results[0]?.id;
  if (handoffId === undefined) throw new ServiceError("conflict", `task ${task.seq} changed or its lease expired before handoff`);
  if (task.claimedBy !== null) {
    try {
      await coord.releaseTaskFileLocks({ taskId: task.id, agent: from });
    } catch (error) {
      // The task is already reassigned. The coordinator expires any remaining locks on their existing TTL.
      log.warn("task.handoff_lock_cleanup_failed", { taskId: task.id, error });
    }
  }
  log.info("task.handoff", { taskId: task.id, from, to });
  return { task: await getTaskById(env, task.id), handoffId };
}

export const COMPLETION_STATUSES = ["COMPLETE", "REVIEW", "BLOCKED"] as const;

/**
 * When the last child of a split task is COMPLETE, the parent goes from BLOCKED back to PENDING for
 * the agent that split it (its assignee). Run it in the same batch as the write that completes the
 * child: if that write matched nothing, the child is still open and this statement is a no-op.
 */
export function resumeParentStatement(env: WorkflowEnv, parentTaskId: number, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE tasks SET status = 'PENDING', updated_at = ?1
      WHERE id = ?2 AND status = 'BLOCKED'
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE parent_task_id = ?2 AND status <> 'COMPLETE') RETURNING id`,
  ).bind(now, parentTaskId);
}

/** Finishes a claimed task: sets status/report (+ PR/branch) and drops the lease, then the file locks. */

export async function completeTask(
  env: WorkflowEnv,
  coord: CoordinatorApi,
  input: TaskRef & { agent: unknown; status: unknown; report: unknown; pr_url?: unknown; branch_name?: unknown },
  options: { requireLiveLease?: boolean } = {},
): Promise<Task> {
  const agent = agentId(input.agent);
  const requested = oneOf(input.status, "status", COMPLETION_STATUSES);
  // Work by an agent on probation is always reviewed, with or without a pull request.
  const status = requested === "COMPLETE" && (await agentTier(env, agent)) === "probation" ? "REVIEW" : requested;
  const report = withoutCredential(reqString(input.report, "report", MAX_TEXT), "report");
  const prUrl = optString(input.pr_url, "pr_url", 500);
  if (prUrl !== null && !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/.test(prUrl)) {
    throw invalid("pr_url must be a https://github.com/<owner>/<repo>/pull/<n> URL");
  }
  const branch = optString(input.branch_name, "branch_name", 255);
  const project = await getProject(env, input.project_slug);
  const task = await getTask(env, project.id, input.task);
  // Work with a pull request goes through review_task; it cannot be closed directly.
  // The checks below use the status the task will get: work on probation already goes to REVIEW.
  if (status === "COMPLETE" && task.websiteSecurity === true) {
    throw new ServiceError("conflict", `task ${task.seq} requires website security evidence: submit it with status REVIEW`);
  }
  if (status === "COMPLETE" && (prUrl ?? task.prUrl) !== null) {
    throw new ServiceError("conflict", `task ${task.seq} has a pull request: complete it with status REVIEW and let another agent run review_task`);
  }

  // The lease ends in the same write as the status change, so a failing coordinator cannot leave a
  // finished task with a holder; the parent of a last child resumes in the same transaction.
  // An agent credential also needs a live lease at the moment of the write: a lease that ran out
  // while its pull request was being checked does not finish the task.
  const now = Date.now();
  const leaseClause = options.requireLiveLease === true ? " AND lease_expires_at IS NOT NULL AND lease_expires_at > ?5" : "";
  const resumesParent = status === "COMPLETE" && task.parentTaskId !== null;
  const runs = status === "BLOCKED" ? [] : [recordRunStatement(env.DB, task.id, agent, now)];
  const results = await env.DB.batch<{ id: number }>([
    ...runs,
    env.DB.prepare(
      `UPDATE tasks SET status = ?1, report = ?2, pr_url = COALESCE(?3, pr_url), branch_name = COALESCE(?4, branch_name),
                        updated_at = ?5, implemented_by = ?7, claimed_by = NULL, lease_expires_at = NULL
        WHERE id = ?6 AND status = 'IN_PROGRESS' AND claimed_by = ?7${leaseClause} RETURNING id`,
    ).bind(status, report, prUrl, branch, now, task.id, agent),
    ...(resumesParent ? [resumeParentStatement(env, task.parentTaskId, now)] : []),
  ]);
  const [updated, ...followUps] = results.slice(runs.length);
  if ((updated?.results.length ?? 0) === 0) {
    const current = await getTaskById(env, task.id);
    const lease = current.leaseExpiresAt === null ? "none" : current.leaseExpiresAt > now ? "live" : "expired";
    throw new ServiceError(
      "conflict",
      `task ${task.seq} is not IN_PROGRESS under '${agent}'${leaseClause === "" ? "" : " with a live lease"} (status ${current.status}, claimed_by ${current.claimedBy ?? "none"}, lease ${lease})`,
    );
  }
  try {
    await coord.releaseTaskFileLocks({ taskId: task.id, agent });
  } catch (error) {
    // The task is already finished; leftover locks expire on their existing TTL.
    log.warn("task.release_after_complete_failed", { taskId: task.id, error });
  }
  log.info("task.completed", { taskId: task.id, agent, status, ...(status === requested ? {} : { requested }) });
  if (resumesParent && (followUps.at(-1)?.results.length ?? 0) > 0) log.info("task.parent_resumed", { parentId: task.parentTaskId });
  return getTaskById(env, task.id);
}

/**
 * Edits a non-COMPLETE task: text fields, assignee, dependencies, or `reset` (back to PENDING,
 * clearing claim, lease, report and the holder's file locks).
 */
export async function updateTask(
  env: WorkflowEnv,
  coord: CoordinatorApi,
  input: TaskRef & {
    title?: unknown;
    description?: unknown;
    kind?: unknown;
    weight?: unknown;
    assignee?: unknown;
    reviewer?: unknown;
    acceptance?: unknown;
    files?: unknown;
    verify?: unknown;
    depends_on?: unknown;
    reset?: unknown;
  },
): Promise<Task> {
  const project = await getProject(env, input.project_slug);
  const task = await getTask(env, project.id, input.task);
  if (task.status === "COMPLETE") throw new ServiceError("conflict", `task ${task.seq} is COMPLETE and cannot be edited`);

  const sets: string[] = [];
  const values: unknown[] = [];
  const set = (column: string, value: unknown): void => {
    values.push(value);
    sets.push(`${column} = ?${values.length}`);
  };
  if (input.title !== undefined) set("title", reqString(input.title, "title", 300));
  if (input.description !== undefined) set("description", optString(input.description, "description", MAX_TEXT));
  if (input.kind !== undefined) set("kind", oneOf(input.kind, "kind", TASK_KINDS));
  if (input.weight !== undefined) set("weight", oneOf(input.weight, "weight", TASK_WEIGHTS));
  const reset = input.reset === true;
  if (input.assignee !== undefined) {
    const assignee = input.assignee === null ? null : agentId(input.assignee, "assignee");
    // Moving a claimed task would leave assignee != claimed_by; reset (or handoff) drops the claim first.
    if (!reset && task.claimedBy !== null && assignee !== task.assignee) {
      throw new ServiceError("conflict", `task ${task.seq} is claimed by ${task.claimedBy}; use handoff_task or reset to reassign it`);
    }
    set("assignee", assignee);
    set("auto_routed", 0);
  }
  if (input.reviewer !== undefined) {
    const reviewer = input.reviewer === null ? null : agentId(input.reviewer, "reviewer");
    const assignee = input.assignee === undefined ? task.assignee : input.assignee === null ? null : agentId(input.assignee, "assignee");
    const implementer = (reset ? null : task.implementedBy) ?? assignee;
    if (reviewer !== null && implementer !== null && rootAgent(reviewer) === rootAgent(implementer)) {
      throw invalid(`reviewer '${reviewer}' is in the same agent family as the implementer '${implementer}'`);
    }
    set("reviewer", reviewer);
  }
  if (input.acceptance !== undefined) set("acceptance_json", JSON.stringify(stringArray(input.acceptance, "acceptance", 50, 2000)));
  if (input.files !== undefined) set("files_json", JSON.stringify(stringArray(input.files, "files", 100, 1024)));
  if (input.verify !== undefined) set("verify_cmd", optString(input.verify, "verify", 1000));
  if (input.depends_on !== undefined) {
    if (!Array.isArray(input.depends_on)) throw invalid("depends_on must be an array");
    const deps = [...new Set(input.depends_on.map((d, i) => reqInt(d, `depends_on[${i}]`, 1, 1_000_000)))];
    const all = await listTasks(env, project.id);
    assertAcyclic(new Map(all.map((t) => [t.seq, t.seq === task.seq ? deps : t.dependsOn])));
    set("depends_on_json", JSON.stringify(deps));
  }
  if (reset) {
    // A split parent must wait for its children; resetting it would let it close before them.
    const openChild = await env.DB.prepare("SELECT seq_num FROM tasks WHERE parent_task_id = ?1 AND status <> 'COMPLETE' LIMIT 1")
      .bind(task.id)
      .first<{ seq_num: number }>();
    if (openChild !== null) {
      throw new ServiceError("conflict", `task ${task.seq} has open subtasks (e.g. ${openChild.seq_num}); finish or reset them first`);
    }
    set("status", "PENDING");
    set("claimed_by", null);
    set("lease_expires_at", null);
    set("report", null);
    // A reset starts the task over: the previous implementer and review round no longer apply.
    set("implemented_by", null);
    set("review_feedback", null);
    set("review_rounds", 0);
    set("reviewed_at", null);
  }
  if (sets.length === 0) throw invalid("nothing to update");
  set("updated_at", Date.now());
  // Optimistic guard on the fields this decision read, not only updated_at: a claim in the same
  // millisecond keeps updated_at equal but changes status and claimed_by.
  const base = values.length;
  values.push(task.id, task.updatedAt, task.status, task.claimedBy, task.assignee);
  const result = await env.DB.prepare(
    `UPDATE tasks SET ${sets.join(", ")}
      WHERE id = ?${base + 1} AND updated_at = ?${base + 2} AND status = ?${base + 3} AND claimed_by IS ?${base + 4} AND assignee IS ?${base + 5}
        AND status <> 'COMPLETE'`,
  )
    .bind(...values)
    .run();
  if ((result.meta.changes ?? 0) === 0) {
    throw new ServiceError("conflict", `task ${task.seq} changed while it was being updated; read it again and retry`);
  }
  // Only after the write succeeded: a rejected reset keeps the holder's locks. The coordinator skips
  // the cleanup if the same agent has claimed the task again in the meantime.
  if (reset && task.claimedBy !== null) {
    try {
      await coord.releaseTaskFileLocks({ taskId: task.id, agent: task.claimedBy });
    } catch (error) {
      log.warn("task.reset_lock_cleanup_failed", { taskId: task.id, error });
    }
  }
  log.info("task.updated", { taskId: task.id, fields: sets.length - 1, reset });
  return getTaskById(env, task.id);
}

export interface Handoff {
  readonly id: number;
  readonly taskId: number;
  readonly fromAgent: string;
  readonly toAgent: string;
  readonly summary: string;
  readonly filesTouched: string[];
  readonly nextSteps: string | null;
  readonly kind: "manual" | "rebalance" | "lease_expired";
  readonly createdAt: number;
}

export async function listHandoffs(env: WorkflowEnv, filter: { taskId?: number; limit?: number } = {}): Promise<Handoff[]> {
  const limit = Math.min(Math.max(filter.limit ?? 20, 1), 200);
  const stmt =
    filter.taskId === undefined
      ? env.DB.prepare("SELECT * FROM task_handoffs ORDER BY created_at DESC, id DESC LIMIT ?1").bind(limit)
      : env.DB.prepare("SELECT * FROM task_handoffs WHERE task_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2").bind(filter.taskId, limit);
  const { results } = await stmt.all<{
    id: number; task_id: number; from_agent: string; to_agent: string; summary: string; files_touched_json: string; next_steps: string | null;
    kind: Handoff["kind"]; created_at: number;
  }>();
  return results.map((r) => ({
    id: r.id,
    taskId: r.task_id,
    fromAgent: r.from_agent,
    toAgent: r.to_agent,
    summary: r.summary,
    filesTouched: parseJsonArray<string>(r.files_touched_json),
    nextSteps: r.next_steps,
    kind: r.kind,
    createdAt: r.created_at,
  }));
}
