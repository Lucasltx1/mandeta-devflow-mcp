/**
 * Checks for agent-bound credentials that need the database or GitHub, run after the synchronous
 * ones in access.ts. They tie an agent's git writes to the task it holds:
 * - create_branch / commit_files / open_pull_request: the branch must be `<family>/<project>-<seq>`
 *   of a task that this family holds right now (IN_PROGRESS, lease not expired);
 * - open_pull_request: the base is the repository's default branch;
 * - complete_task by an agent on probation that ends in REVIEW: the PR must be an open PR of the
 *   configured repository whose head is that task's branch. BLOCKED needs no PR.
 * Operator credentials skip all of this.
 */
import type { GitHubClient } from "../github/client";
import { prNumberInRepo } from "../services/review";
import { ServiceError } from "../services/errors";
import { agentFamily, agentTier } from "../services/tiers";
import * as workflow from "../services/workflow";

/** `<family>/<project-slug>-<seq>`; the last `-<digits>` is the task number. Lowercase only. */
const TASK_BRANCH_RE = /^([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9-]{0,62})-([1-9][0-9]{0,6})$/;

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

/** Null when `family` holds the task named by `branch` right now; otherwise the reason. */
async function heldTaskDenial(env: workflow.WorkflowEnv, branch: unknown, family: string, field: string): Promise<ServiceError | null> {
  const parsed = parseTaskBranch(branch);
  if (parsed === null || parsed.family !== family) {
    return forbidden(`agent credentials of '${family}' write only on '${family}/<project>-<seq>' branches (field ${field}: '${String(branch)}')`);
  }
  let task: workflow.Task;
  try {
    const project = await workflow.getProject(env, parsed.project);
    task = await workflow.getTask(env, project.id, parsed.seq);
  } catch (error) {
    if (error instanceof ServiceError && error.code === "not_found") {
      return forbidden(`branch '${String(branch)}' names no task: ${error.message}`);
    }
    throw error;
  }
  const holder = task.claimedBy === null ? null : agentFamily(task.claimedBy);
  const live = task.leaseExpiresAt !== null && task.leaseExpiresAt > Date.now();
  if (task.status !== "IN_PROGRESS" || holder !== family || !live) {
    return forbidden(`'${family}' does not hold task ${parsed.project}#${parsed.seq} (status ${task.status}, claimed_by ${task.claimedBy ?? "none"}); claim it before writing on its branch`);
  }
  return null;
}

async function pullRequestBaseDenial(github: GitHubClient, base: unknown): Promise<ServiceError | null> {
  if (base === undefined) return null;
  const defaultBranch = await github.getDefaultBranch();
  if (typeof base === "string" && base.trim().toLowerCase() === defaultBranch.toLowerCase()) return null;
  return forbidden(`agent credentials open pull requests only against '${defaultBranch}' (base: '${String(base)}')`);
}

/** Probation work that goes to REVIEW must point at its own open PR, from the task's branch. */
async function reviewPullRequestDenial(
  env: workflow.WorkflowEnv,
  github: GitHubClient,
  args: Readonly<Record<string, unknown>>,
  family: string,
): Promise<ServiceError | null> {
  if (args.status !== "REVIEW" && args.status !== "COMPLETE") return null;
  if (typeof args.agent !== "string" || (await agentTier(env, args.agent)) !== "probation") return null;
  if (typeof args.project_slug !== "string" || typeof args.task !== "number") return null; // schema rejects these
  const expected = taskBranchName(family, args.project_slug, args.task);
  const prUrl = typeof args.pr_url === "string" ? args.pr_url.trim() : "";
  const [owner, repo] = github.fullName.split("/") as [string, string];
  const number = prNumberInRepo(prUrl, owner, repo);
  if (number === null) {
    return forbidden(`'${family}' is on probation: REVIEW needs pr_url of an open pull request in ${github.fullName} from branch '${expected}'`);
  }
  const pr = await github.getPullRequestRefs(number);
  if (pr.state !== "open" || pr.merged || pr.headRef !== expected) {
    return forbidden(`pull request #${number} must be open and come from '${expected}' (state ${pr.state}, head '${pr.headRef}')`);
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
  if (tool === "complete_task") return reviewPullRequestDenial(env, github(), args, family);
  return null;
}
