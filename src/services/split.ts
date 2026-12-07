/**
 * split_task (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)", task 17).
 *
 * A heavy agent splits a task it holds or owns into up to MAX_SUBTASKS children (light by default).
 * Depth is capped at 2: a child cannot be split again. The parent goes BLOCKED, assigned to the
 * splitter; when the last child is COMPLETE (complete_task or review_task APPROVED) it returns to
 * PENDING for the splitter to consolidate (workflow.resumeParentIfDone).
 */
import { logger } from "../logger";
import { ServiceError, agentId, invalid } from "./errors";
import { agentTier, assertHeavy, canTake } from "./tiers";
import {
  MAX_TASKS_PER_PROJECT,
  assertActsOn,
  getProject,
  getTask,
  listTasks,
  normalizeNewTask,
  type CoordinatorApi,
  type NewTaskInput,
  type Task,
  type WorkflowEnv,
} from "./workflow";

const log = logger.child({ component: "split" });

export const MAX_SUBTASKS = 8;

export interface SplitResult {
  readonly parent: Task;
  readonly children: Task[];
}

type Subtask = ReturnType<typeof normalizeNewTask>;

async function normalizeSubtasks(env: WorkflowEnv, raw: unknown, firstSeq: number): Promise<Subtask[]> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SUBTASKS) {
    throw invalid(`subtasks must be an array of 1 to ${MAX_SUBTASKS} items`);
  }
  const subtasks: Subtask[] = [];
  for (const [i, item] of raw.entries()) {
    const input = (item ?? {}) as NewTaskInput;
    if (input.depends_on !== undefined) throw invalid(`subtasks[${i}].depends_on is not supported: subtasks run in parallel`);
    const sub = normalizeNewTask({ ...input, weight: input.weight ?? "light" }, firstSeq + i);
    if (sub.assignee !== null && !canTake(await agentTier(env, sub.assignee), sub.weight)) {
      throw invalid(`subtasks[${i}].assignee '${sub.assignee}' cannot take a ${sub.weight} task`);
    }
    subtasks.push(sub);
  }
  return subtasks;
}

export async function splitTask(
  env: WorkflowEnv,
  coord: CoordinatorApi,
  input: { project_slug: unknown; task: unknown; agent: unknown; subtasks: unknown },
): Promise<SplitResult> {
  const agent = agentId(input.agent);
  await assertHeavy(env, agent, "split tasks");
  const project = await getProject(env, input.project_slug);
  const parent = await getTask(env, project.id, input.task);
  if (parent.parentTaskId !== null) throw invalid(`task ${parent.seq} is a subtask and cannot be split again (max depth 2)`);
  if (parent.status !== "PENDING" && parent.status !== "IN_PROGRESS") {
    throw new ServiceError("conflict", `task ${parent.seq} is ${parent.status}; only PENDING or IN_PROGRESS tasks can be split`);
  }
  assertActsOn(parent, agent);

  const all = await listTasks(env, project.id);
  if (all.some((t) => t.parentTaskId === parent.id)) throw new ServiceError("conflict", `task ${parent.seq} was already split`);
  const firstSeq = Math.max(0, ...all.map((t) => t.seq)) + 1;
  const subtasks = await normalizeSubtasks(env, input.subtasks, firstSeq);
  if (all.length + subtasks.length > MAX_TASKS_PER_PROJECT) {
    throw invalid(`project would exceed ${MAX_TASKS_PER_PROJECT} tasks`);
  }

  // One transaction, and the lease ends inside it. The parent update only matches the state read
  // above and only if the project stays within MAX_TASKS_PER_PROJECT, both checked inside the
  // transaction. Each insert runs only if the previous statement changed a row (changes() > 0), so
  // a parent update that matched nothing (a concurrent split or claim) inserts no children at all.
  // Children are numbered inside the transaction, so a concurrent split cannot take the same seq.
  const now = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE tasks SET status = 'BLOCKED', assignee = ?1, claimed_by = NULL, lease_expires_at = NULL, updated_at = ?2
        WHERE id = ?3 AND status = ?4 AND claimed_by IS ?5 AND updated_at = ?6
          AND (SELECT COUNT(*) FROM tasks WHERE project_id = ?7) + ?8 <= ?9 RETURNING id`,
    ).bind(agent, now, parent.id, parent.status, parent.claimedBy, parent.updatedAt, project.id, subtasks.length, MAX_TASKS_PER_PROJECT),
    ...subtasks.map((s) =>
      env.DB.prepare(
        `INSERT INTO tasks (project_id, seq_num, title, description, kind, weight, assignee, files_json, acceptance_json,
                            spec_sections_json, verify_cmd, depends_on_json, parent_task_id, website_security)
         SELECT ?1, (SELECT COALESCE(MAX(seq_num), 0) + 1 FROM tasks WHERE project_id = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, '[]', ?11, ?12
          WHERE changes() > 0`,
      ).bind(
        project.id, s.title, s.description, s.kind, s.weight, s.assignee, JSON.stringify(s.files),
        JSON.stringify(s.acceptance), JSON.stringify(s.specSections), s.verify, parent.id, Number(parent.websiteSecurity || s.websiteSecurity || false),
      ),
    ),
  ]);
  if ((results[0]?.results.length ?? 0) === 0) {
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?1").bind(project.id).first<{ n: number }>();
    if ((count?.n ?? 0) + subtasks.length > MAX_TASKS_PER_PROJECT) throw invalid(`project would exceed ${MAX_TASKS_PER_PROJECT} tasks`);
    throw new ServiceError("conflict", `task ${parent.seq} changed while being split; retry`);
  }
  if (parent.claimedBy !== null) {
    try {
      await coord.releaseTaskFileLocks({ taskId: parent.id, agent: parent.claimedBy });
    } catch (error) {
      // The split is stored; leftover locks expire on their existing TTL.
      log.warn("task.split_lock_cleanup_failed", { taskId: parent.id, error });
    }
  }

  log.info("task.split", { taskId: parent.id, agent, children: subtasks.length });
  const after = await listTasks(env, project.id);
  const updatedParent = after.find((t) => t.id === parent.id);
  if (updatedParent === undefined) throw new Error(`task ${parent.id} vanished after split`);
  return { parent: updatedParent, children: after.filter((t) => t.parentTaskId === parent.id) };
}
