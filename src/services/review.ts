/**
 * Review layer on the server (docs/SPEC.md "Fluxo de revisão e entrega", camada 2).
 *
 * A task with a pull request ends its implementation in REVIEW (complete_task). review_task lets a
 * different agent close it (APPROVED → COMPLETE) or send it back to the implementer
 * (CHANGES_REQUESTED → PENDING with feedback, or BLOCKED for the operator once it has been sent back
 * MAX_REVIEW_ROUNDS times). When the task has a PR in the configured repository,
 * the verdict is also posted on the PR, bound to the PR head SHA, in the format the release gate
 * reads: `devflow-review: <VERDICT> <head-sha> by <agent>`. Only heavy agents review (v2 tiers).
 */
import { logger } from "../logger";
import { ServiceError, agentId, invalid, oneOf, optString, reqString, withoutCredential } from "./errors";
import { enforceDemotion } from "./stats";
import { assertHeavy } from "./tiers";
import { formatWebsiteSecurityEvidence } from "./website-security";
import { agentMatchesAssignee, getProject, getTask, getTaskById, resumeParentStatement, rootAgent, type Task, type WorkflowEnv } from "./workflow";

export { rootAgent };

const log = logger.child({ component: "review" });

export const REVIEW_VERDICTS = ["APPROVED", "CHANGES_REQUESTED"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
/** The devolution that reaches this count blocks the task, so agents cannot loop without the operator. */
export const MAX_REVIEW_ROUNDS = 3;
const MAX_FEEDBACK = 20_000;

/** The GitHub operations review_task needs (GitHubClient in production, fakes in tests). */
export interface PullRequestPort {
  getPullRequestHead(number: number): Promise<{ headSha: string; state: string; merged?: boolean; draft?: boolean }>;
  commentPr(number: number, body: string): Promise<{ url: string }>;
}

export interface ReviewResult {
  readonly task: Task;
  /** The posted PR comment, or null when the task has no PR. */
  readonly comment: { readonly url: string } | null;
  /** Set when the verdict was recorded but the PR comment could not be posted. */
  readonly commentError: string | null;
}

/** PR number of a pull request URL in the configured repository, or null for another repository. */
export function prNumberInRepo(prUrl: string, owner: string, repo: string): number | null {
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)$/.exec(prUrl);
  if (match === null) return null;
  const sameRepo = match[1]!.toLowerCase() === owner.toLowerCase() && match[2]!.toLowerCase() === repo.toLowerCase();
  return sameRepo ? Number(match[3]) : null;
}

/**
 * The verdict comment. On an open PR it is the `devflow-review:` line the release gate reads. On a
 * merged PR it is a record only (`devflow-postmerge-review:`), which the gate ignores: a post-merge
 * approval must not clear a PR nobody reviewed before it shipped, and a post-merge veto must not
 * block deploys that include it (the fix ships in a new PR, reviewed on its own).
 */
/** Every line break a renderer may honor, lone CR and Unicode separators included. */
const LINE_BREAK = /\r\n|[\r\n\u0085\u2028\u2029]/;

/** Free text as one literal line: breaks collapsed, backticks replaced so the span cannot close. */
function codeSpan(value: string): string {
  return `\`${value.split(LINE_BREAK).map((part) => part.trim()).filter((part) => part !== "").join(" ").replaceAll("`", "'")}\``;
}

export function formatVerdictComment(
  verdict: ReviewVerdict,
  headSha: string,
  agent: string,
  task: Task,
  feedback: string | null,
  postMerge = false,
  operatorReason: string | null = null,
): string {
  // The release gate reads only the first line. Line 3 states who recorded the verdict, before any
  // free text: the task title goes on one line as a code span and the reviewer's feedback is quoted,
  // so neither can pass for the operator's note. Code spans also keep mentions and links inert.
  const authorship = operatorReason === null
    ? `Registrado por ${agent} com a credencial de agente.`
    : `Registrado pelo operador em nome de ${agent}: ${codeSpan(operatorReason)}`;
  const lines = [
    `${postMerge ? "devflow-postmerge-review" : "devflow-review"}: ${verdict} ${headSha} by ${agent}`,
    "",
    authorship,
    "",
    `Tarefa ${task.seq}: ${codeSpan(task.title)}`,
  ];
  if (feedback !== null && feedback.trim() !== "") {
    lines.push("", "Feedback do revisor:", ...feedback.trim().split(LINE_BREAK).map((line) => (line === "" ? ">" : `> ${line}`)));
  }
  return lines.join("\n");
}

export function assertCanReview(task: Task, agent: string): void {
  if (task.status !== "REVIEW") throw new ServiceError("conflict", `task ${task.seq} is ${task.status}, not REVIEW`);
  const implementer = task.implementedBy ?? task.assignee;
  if (implementer === null) {
    throw new ServiceError("conflict", `task ${task.seq} has no known implementer; set its assignee with update_task before reviewing`);
  }
  if (rootAgent(implementer) === rootAgent(agent)) {
    throw new ServiceError("forbidden", `'${agent}' implemented task ${task.seq} and cannot review it`, { implementedBy: implementer });
  }
  if (task.reviewer !== null && !agentMatchesAssignee(agent, task.reviewer)) {
    throw new ServiceError("forbidden", `task ${task.seq} must be reviewed by '${task.reviewer}'`, { reviewer: task.reviewer });
  }
}

/**
 * Records the verdict in D1 only if the task is still in REVIEW (two reviewers cannot both win) and, when the caller
 * says which version it reviewed, only if the task is still that version.
 */
async function recordVerdict(env: WorkflowEnv, task: Task, agent: string, verdict: ReviewVerdict, feedback: string | null, version: number | null): Promise<void> {
  const now = Date.now();
  // Pin the reviewer's family (codex, not codex:a) so another subagent of it can review later rounds.
  const reviewer = rootAgent(agent);
  const stmt =
    verdict === "APPROVED"
      ? env.DB.prepare(
          `UPDATE tasks SET status = 'COMPLETE', reviewer = COALESCE(reviewer, ?1), review_feedback = ?2, updated_at = ?3, reviewed_at = ?3
            WHERE id = ?4 AND status = 'REVIEW' AND (?5 IS NULL OR updated_at = ?5) RETURNING id`,
        ).bind(reviewer, feedback, now, task.id, version)
      : env.DB.prepare(
          // In SET, review_rounds is the value before this update, hence the + 1 in the comparison.
          `UPDATE tasks SET status = CASE WHEN review_rounds + 1 >= ?5 THEN 'BLOCKED' ELSE 'PENDING' END,
                            assignee = COALESCE(implemented_by, assignee), claimed_by = NULL,
                            lease_expires_at = NULL, reviewer = COALESCE(reviewer, ?1), review_feedback = ?2,
                            review_rounds = review_rounds + 1, updated_at = ?3, reviewed_at = ?3
            WHERE id = ?4 AND status = 'REVIEW' AND (?6 IS NULL OR updated_at = ?6) RETURNING id, status`,
        ).bind(reviewer, feedback, now, task.id, MAX_REVIEW_ROUNDS, version);
  // An approved last child resumes its split parent in the same transaction.
  const [updated, resumed] = await env.DB.batch<{ id: number; status?: string }>([
    stmt,
    ...(verdict === "APPROVED" && task.parentTaskId !== null ? [resumeParentStatement(env, task.parentTaskId, now)] : []),
  ]);
  if ((updated?.results.length ?? 0) === 0) throw new ServiceError("conflict", `task ${task.seq} changed or left REVIEW while it was being reviewed`);
  if (updated?.results[0]?.status === "BLOCKED") log.warn("task.review_limit_reached", { taskId: task.id, maxRounds: MAX_REVIEW_ROUNDS });
  if ((resumed?.results.length ?? 0) > 0) log.info("task.parent_resumed", { parentId: task.parentTaskId });
}

export async function reviewTask(
  env: WorkflowEnv,
  pulls: PullRequestPort,
  input: { project_slug: unknown; task?: unknown; agent: unknown; verdict: unknown; head_sha?: unknown; feedback?: unknown; website_security_evidence?: unknown; expected_updated_at?: unknown; require_draft?: unknown; operator_reason?: unknown },
): Promise<ReviewResult> {
  // Set only by the MCP operator registrar after on_behalf was checked and recorded (src/mcp/server.ts).
  const operatorReason = typeof input.operator_reason === "string" && input.operator_reason !== "" ? input.operator_reason : null;
  const agent = agentId(input.agent);
  const verdict = oneOf(input.verdict, "verdict", REVIEW_VERDICTS);
  const notes = withoutCredential(
    verdict === "CHANGES_REQUESTED" ? reqString(input.feedback, "feedback", MAX_FEEDBACK) : optString(input.feedback, "feedback", MAX_FEEDBACK),
    "feedback",
  );
  if (input.task === undefined || input.task === null) throw invalid("task is required");
  const version = input.expected_updated_at ?? null;
  if (version !== null && (typeof version !== "number" || !Number.isSafeInteger(version))) throw invalid("expected_updated_at must be the updatedAt of the reviewed task");
  if (input.require_draft !== undefined && typeof input.require_draft !== "boolean") throw invalid("require_draft must be a boolean");
  const project = await getProject(env, input.project_slug);
  const task = await getTask(env, project.id, input.task);
  assertCanReview(task, agent);
  await assertHeavy(env, agent, "review tasks");
  const feedback = verdict === "APPROVED" && task.websiteSecurity === true
    ? [notes, formatWebsiteSecurityEvidence(input.website_security_evidence)].filter(Boolean).join("\n\n")
    : notes;

  // Resolve the PR before changing state: an unreachable PR leaves the task untouched in REVIEW.
  const prNumber = task.prUrl === null ? null : prNumberInRepo(task.prUrl, env.GITHUB_REPO_OWNER, env.GITHUB_REPO_NAME);
  if (task.prUrl !== null && prNumber === null) {
    throw new ServiceError("conflict", `task ${task.seq} PR is not in ${env.GITHUB_REPO_OWNER}/${env.GITHUB_REPO_NAME}; review it there`, { prUrl: task.prUrl });
  }
  const head = prNumber === null ? null : await pulls.getPullRequestHead(prNumber);
  // A merged PR can still be reviewed after the fact (its head SHA is fixed and the verdict is posted
  // there); a PR closed without merge never shipped anything, so there is nothing to review.
  if (head !== null && head.state !== "open" && head.merged !== true) {
    throw new ServiceError("conflict", `task ${task.seq} PR #${prNumber} was closed without merge; review open or merged pull requests`);
  }
  let headSha: string | null = null;
  if (head !== null) {
    if (typeof input.head_sha !== "string" || !/^[0-9a-f]{40}$/i.test(input.head_sha)) {
      throw invalid("head_sha must be the full 40-character headSha returned by get_pr_diff for this pull request");
    }
    headSha = input.head_sha.toLowerCase();
    if (headSha !== head.headSha) {
      throw new ServiceError("conflict", `PR #${prNumber} head changed to ${head.headSha}; fetch the diff and review it again`, { headSha: head.headSha });
    }
  }
  if (input.require_draft === true && (head?.state !== "open" || head.draft !== true)) {
    throw new ServiceError("conflict", `task ${task.seq} has no open draft pull request; a person decides on this review`);
  }
  const postMerge = head !== null && head.state !== "open";

  await recordVerdict(env, task, agent, verdict, feedback, version);
  log.info("task.reviewed", { taskId: task.id, agent, verdict, pr: prNumber });
  const implementer = task.implementedBy ?? task.assignee;
  if (implementer !== null) {
    // Automatic demotion never blocks a verdict that is already recorded.
    try {
      await enforceDemotion(env, implementer);
    } catch (error) {
      log.error("task.demotion_check_failed", { taskId: task.id, implementer, error });
    }
  }
  const reviewed = await getTaskById(env, task.id);
  if (prNumber === null || headSha === null) return { task: reviewed, comment: null, commentError: null };

  try {
    // Keep detailed website evidence in the task record, out of the GitHub comment.
    const comment = await pulls.commentPr(prNumber, formatVerdictComment(verdict, headSha, agent, task, notes, postMerge, operatorReason));
    return { task: reviewed, comment: { url: comment.url }, commentError: null };
  } catch (error) {
    // The verdict stands; without the comment the release gate keeps blocking the deploy (fail closed).
    log.warn("task.review_comment_failed", { taskId: task.id, pr: prNumber, error });
    const reason = error instanceof Error ? error.message : "unknown error";
    // comment_pr refuses verdicts, so only the operator can post it by hand: the whole comment,
    // so the authorship line (and an operator's reason) is not lost.
    const body = formatVerdictComment(verdict, headSha, agent, task, notes, postMerge, operatorReason);
    return {
      task: reviewed,
      comment: null,
      commentError: `verdict recorded but the PR comment failed (${reason}); ask the operator to post this comment on PR #${prNumber}:\n\n${body}`,
    };
  }
}
