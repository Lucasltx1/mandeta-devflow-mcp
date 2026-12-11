/**
 * Checks for agent-bound credentials that need the database or GitHub, run after the synchronous
 * ones in access.ts. They tie an agent's git writes to the task it holds:
 * - create_branch / commit_files / open_pull_request: the branch must be `<family>/<project>-<seq>`
 *   of a task that this family holds right now (IN_PROGRESS, lease not expired);
 * - open_pull_request: the base, if given, is exactly the repository's default branch;
 * - complete_task: the family holds the task with a live lease; on probation, ending in REVIEW
 *   also needs an open PR of the configured repository, from the task's branch in that same
 *   repository (not a fork) and against the default branch. BLOCKED needs no PR.
 * Operator credentials skip all of this.
 *
 * Residual window: the lease is checked right before the tool runs, not inside GitHub's own
 * requests. A lease that expires while commit_files or open_pull_request is talking to GitHub
 * does not stop that call.
 */
import type { GitHubClient } from "../github/client";
import { prNumberInRepo } from "../services/review";
import { ServiceError } from "../services/errors";
import { agentFamily, agentTier } from "../services/tiers";
import * as workflow from "../services/workflow";

/**
 * `<family>/<project-slug>-<seq>`; the last `-<digits>` is the task number. Lowercase only. The
 * family and slug limits are those of MCP_AGENT_TOKENS keys and projectSlug (src/services/errors.ts).
 */
const TASK_BRANCH_RE = /^([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9-]{0,99})-([1-9][0-9]{0,6})$/;

export interface TaskBranch {
  readonly family: string;
  readonly project: string;
  readonly seq: number;
}

/** Parses an agent work branch, or returns null when it does not have the task shape. */
export function parseTaskBranch(branch: unknown): TaskBranch | null {
  if (typeof branch !== "string") return null;
  const match = TASK_BRANCH_RE.exec(branch);
  if (match === null) return null;
  return { family: match[1]!, project: match[2]!, seq: Number(match[3]) };
}

export function taskBranchName(family: string, project: string, seq: number): string {
  return `${family}/${project}-${seq}`;
}

/** Arguments that name the branch a GitHub write tool changes. */
export const BRANCH_ARGS: Readonly<Record<string, string>> = {
  create_branch: "name",
  commit_files: "branch",
  open_pull_request: "head",
};

const forbidden = (message: string): ServiceError => new ServiceError("forbidden", message);

/** The task, or a forbidden naming it, when the project or task does not exist. */
async function findTask(env: workflow.WorkflowEnv, project: unknown, seq: unknown, what: string): Promise<{ slug: string; task: workflow.Task } | ServiceError> {
  try {
    const row = await workflow.getProject(env, project);
    return { slug: row.slug, task: await workflow.getTask(env, row.id, seq) };
  } catch (error) {
    if (error instanceof ServiceError && error.code === "not_found") return forbidden(`${what} names no task: ${error.message}`);
    throw error;
  }
}

/** Null when `family` holds `task` right now: IN_PROGRESS, claimed by the family, lease live. */
function holdDenial(task: workflow.Task, slug: string, family: string, action: string): ServiceError | null {
  const holder = task.claimedBy === null ? null : agentFamily(task.claimedBy);
  const live = task.leaseExpiresAt !== null && task.leaseExpiresAt > Date.now();
  if (task.status === "IN_PROGRESS" && holder === family && live) return null;
  const lease = task.leaseExpiresAt === null ? "none" : live ? "live" : "expired";
  return forbidden(`'${family}' does not hold task ${slug}#${task.seq} (status ${task.status}, claimed_by ${task.claimedBy ?? "none"}, lease ${lease}); claim it before ${action}`);
}

/** Null when `family` holds the task named by `branch` right now; otherwise the reason. */
async function heldTaskDenial(env: workflow.WorkflowEnv, branch: unknown, family: string, field: string): Promise<ServiceError | null> {
  const parsed = parseTaskBranch(branch);
  if (parsed === null || parsed.family !== family) {
    return forbidden(`agent credentials of '${family}' write only on '${family}/<project>-<seq>' branches (field ${field}: '${String(branch)}')`);
  }
  const found = await findTask(env, parsed.project, parsed.seq, `branch '${String(branch)}'`);
  if (found instanceof ServiceError) return found;
  return holdDenial(found.task, found.slug, family, "writing on its branch");
}

/** The base, when given, must be the default branch spelled exactly as GitHub reports it. */
async function pullRequestBaseDenial(github: GitHubClient, base: unknown): Promise<ServiceError | null> {
  if (base === undefined) return null;
  const defaultBranch = await github.getDefaultBranch();
  if (base === defaultBranch) return null;
  return forbidden(`agent credentials open pull requests only against '${defaultBranch}', spelled exactly (base: '${String(base)}')`);
}

/**
 * complete_task needs the task held with a live lease. Probation work that goes to REVIEW must
 * also point at its own open PR: head is the task's branch in this repository, base the default.
 */
async function completeDenial(
  env: workflow.WorkflowEnv,
  github: () => GitHubClient,
  args: Readonly<Record<string, unknown>>,
  family: string,
): Promise<ServiceError | null> {
  const found = await findTask(env, args.project_slug, args.task, "complete_task");
  if (found instanceof ServiceError) return null; // completeTask reports the missing project or task itself
  const held = holdDenial(found.task, found.slug, family, "completing it");
  if (held !== null) return held;
  if (args.status !== "REVIEW" && args.status !== "COMPLETE") return null;
  if (typeof args.agent !== "string" || (await agentTier(env, args.agent)) !== "probation") return null;

  const client = github();
  const expected = taskBranchName(family, found.slug, found.task.seq);
  const prUrl = typeof args.pr_url === "string" ? args.pr_url.trim() : "";
  const [owner, repo] = client.fullName.split("/") as [string, string];
  const number = prNumberInRepo(prUrl, owner, repo);
  if (number === null) {
    return forbidden(`'${family}' is on probation: REVIEW needs pr_url of an open pull request in ${client.fullName} from branch '${expected}'`);
  }
  const [pr, defaultBranch] = await Promise.all([client.getPullRequestRefs(number), client.getDefaultBranch()]);
  const sameRepo = pr.headRepo.toLowerCase() === client.fullName.toLowerCase();
  if (pr.state !== "open" || pr.merged || pr.headRef !== expected || !sameRepo || pr.baseRef !== defaultBranch) {
    return forbidden(
      `pull request #${number} must be open, from '${expected}' in ${client.fullName}, into '${defaultBranch}' ` +
        `(state ${pr.state}, head '${pr.headRepo}:${pr.headRef}', base '${pr.baseRef}')`,
    );
  }
  return null;
}

/** Returns the reason an agent credential of `family` may not make this call, or null. */
export async function agentWriteDenial(
  env: workflow.WorkflowEnv,
  github: () => GitHubClient,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  family: string,
): Promise<ServiceError | null> {
  const branchField = BRANCH_ARGS[tool];
  if (branchField !== undefined) {
    const held = await heldTaskDenial(env, args[branchField], family, branchField);
    if (held !== null) return held;
    if (tool === "open_pull_request") return pullRequestBaseDenial(github(), args.base);
    return null;
  }
  if (tool === "complete_task") return completeDenial(env, github, args, family);
  return null;
}
