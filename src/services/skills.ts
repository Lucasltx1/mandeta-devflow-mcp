/**
 * Lifecycle of agent-proposed skills (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)",
 * task 19): PROPOSED -> APPROVED (two heavy reviewers of distinct families, none from the author's
 * family; one when only one heavy family other than the author's exists, see requiredApprovals)
 * -> ACTIVE (operator merged the PR and main has the approved content) -> REVOKED.
 * Any agent revokes immediately. The server never writes to the default branch: proposals and
 * removals go through a work branch and a pull request (GitHubClient refuses the default branch).
 */
import { logger } from "../logger";
import type { CommitFilesInput } from "../github/types";
import { agentId, oneOf, optString, reqString, ServiceError } from "./errors";
import { prNumberInRepo } from "./review";
import { parseVerdict, TRUSTED_ASSOCIATIONS } from "../../scripts/release-gate-core";
import { skillContentSha, skillNameFromPath, skillPath, validateSkillContent, validateSkillName } from "./skill-format";
import { agentFamily, assertHeavy, heavyFamilies } from "./tiers";
import type { CoordinatorApi, WorkflowEnv } from "./workflow";

const log = logger.child({ component: "skills" });

export const MAX_PROPOSALS_PER_DAY = 5;
export const REQUIRED_APPROVALS = 2;

/**
 * Approvals a proposal by `authorFamily` needs, given the heavy families: REQUIRED_APPROVALS from
 * distinct non-author families, lowered to 1 when only one such family exists, so a proposal can
 * still be approved; the operator's merge is then the second check. With none it stays at
 * REQUIRED_APPROVALS: nobody can approve. Lowering a tier never undoes a recorded approval.
 */
export function approvalsNeeded(heavy: readonly string[], authorFamily: string): number {
  const eligible = new Set(heavy.filter((family) => family !== authorFamily)).size;
  return eligible === 0 ? REQUIRED_APPROVALS : Math.min(REQUIRED_APPROVALS, eligible);
}

export async function requiredApprovals(env: WorkflowEnv, authorAgent: string): Promise<number> {
  return approvalsNeeded(await heavyFamilies(env), agentFamily(authorAgent));
}
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RATIONALE = 4_000;
const MAX_FEEDBACK = 8_000;
/** A little above MAX_SKILL_BYTES: a merged file over the limit cannot match the approved sha anyway. */
const MAX_SKILL_FETCH_BYTES = 64 * 1024;
export const SKILL_VERDICTS = ["APPROVED", "CHANGES_REQUESTED", "REJECTED"] as const;
export type SkillVerdict = (typeof SKILL_VERDICTS)[number];
/** revoked_by for rows the server retires itself (superseded or removed from main). */
export const SYSTEM_AGENT = "system";
/** APPROVED skills checked against main on each push, newest first (reconciles merges that a webhook missed). */
const MAX_APPROVED_CHECKED = 20;

/** The GitHub operations the skill lifecycle needs (GitHubClient in production, fakes in tests). */
export interface SkillRepoPort {
  createBranch(name: string): Promise<{ branch: string }>;
  commitFiles(input: CommitFilesInput): Promise<{ commitSha: string }>;
  openPullRequest(input: { head: string; title: string; body?: string }): Promise<{ number: number; url: string }>;
  getPullRequestHead(number: number): Promise<{ headSha: string; state: string }>;
  listPullRequestFiles(number: number): Promise<{ files: { path: string; status: string; previousPath: string | null }[]; truncated: boolean }>;
  commentPr(number: number, body: string): Promise<{ id: number; url: string }>;
  /** Deletes an issue comment by id (only ever one this service just posted). */
  deletePrComment(commentId: number): Promise<void>;
  listPrComments(number: number): Promise<readonly { body: string; url: string; authorAssociation: string; updatedAt: string }[]>;
  getRawFile(path: string, ref: string, maxBytes?: number): Promise<{ bytes: Uint8Array } | null>;
  /** Whether `path` exists at `ref`, proven by the Git tree; throws when it cannot be confirmed. */
  pathExists(path: string, ref: string): Promise<boolean>;
}

/** The coordinator's locks (AgentCoordinatorDO), used to reconcile one skill at a time. */
export type SkillLocks = Pick<CoordinatorApi, "acquireFileLock" | "releaseFileLock">;

/** Reads files of the repository at a ref, and serializes per-skill reconciliation with `locks`. */
export type SkillFileReader = Pick<SkillRepoPort, "getRawFile" | "pathExists"> & { readonly locks: SkillLocks };

/** How long a reconciliation may hold a skill's lock: far above its few GitHub reads. */
const SKILL_LOCK_TTL_SEC = 120;
/** How long a delivery waits for another delivery reconciling the same skill. */
export const SKILL_LOCK_WAIT_MS = 15_000;
const SKILL_LOCK_POLL_MS = 250;
/** Skills reconciled at once: each holds only its own lock, so distinct skills never contend. */
const RECONCILE_CONCURRENCY = 8;

export interface SkillReview {
  readonly agent: string;
  readonly family: string;
  readonly verdict: SkillVerdict;
  readonly feedback: string | null;
  readonly at: number;
}

export interface Skill {
  readonly id: number;
  readonly name: string;
  readonly version: string;
  readonly status: "PROPOSED" | "APPROVED" | "ACTIVE" | "REVOKED" | "REJECTED";
  readonly authorAgent: string;
  readonly description: string;
  readonly contentSha: string;
  readonly prUrl: string | null;
  readonly reviews: SkillReview[];
  readonly revokedBy: string | null;
  readonly revokeReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface SkillRow {
  id: number; name: string; version: string; status: Skill["status"]; author_agent: string; description: string;
  content: string; content_sha: string; pr_url: string | null; reviews_json: string; revoked_by: string | null;
  revoke_reason: string | null; created_at: number; updated_at: number;
}

const COLUMNS =
  "id, name, version, status, author_agent, description, content, content_sha, pr_url, reviews_json, revoked_by, revoke_reason, created_at, updated_at";

function toSkill(r: SkillRow): Skill {
  return {
    id: r.id, name: r.name, version: r.version, status: r.status, authorAgent: r.author_agent, description: r.description,
    contentSha: r.content_sha, prUrl: r.pr_url, reviews: JSON.parse(r.reviews_json) as SkillReview[], revokedBy: r.revoked_by,
    revokeReason: r.revoke_reason, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function inFlight(env: WorkflowEnv, name: string): Promise<SkillRow | null> {
  return env.DB.prepare(`SELECT ${COLUMNS} FROM skills WHERE name = ?1 AND status IN ('PROPOSED', 'APPROVED')`).bind(name).first<SkillRow>();
}

async function active(env: WorkflowEnv, name: string): Promise<SkillRow | null> {
  return env.DB.prepare(`SELECT ${COLUMNS} FROM skills WHERE name = ?1 AND status = 'ACTIVE'`).bind(name).first<SkillRow>();
}

function prNumber(env: WorkflowEnv, url: string | null): number | null {
  return url === null ? null : prNumberInRepo(url, env.GITHUB_REPO_OWNER, env.GITHUB_REPO_NAME);
}

/** Exact family match in SQL (`claude`, `claude:x`, `claude.x`), case-sensitive like agentFamily. */
const FAMILY_SQL = "(author_agent = ?1 OR substr(author_agent, 1, length(?1) + 1) IN (?1 || ':', ?1 || '.'))";

const versionParts = (v: string): number[] => v.split(".").map(Number);
/** Semantic version comparison of `major.minor.patch` strings (validated by skill-format). */
export function compareVersions(a: string, b: string): number {
  const [pa, pb] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** sha256 of a file at `ref`, or null when it does not exist there. */
async function fileSha(files: Pick<SkillRepoPort, "getRawFile">, path: string, ref: string): Promise<string | null> {
  const file = await files.getRawFile(path, ref, MAX_SKILL_FETCH_BYTES);
  return file === null ? null : skillContentSha(new TextDecoder().decode(file.bytes));
}

// ---------------------------------------------------------------------------------- propose

async function assertProposalAllowed(env: WorkflowEnv, name: string, version: string, sha: string): Promise<void> {
  if ((await inFlight(env, name)) !== null) throw new ServiceError("conflict", `skill '${name}' already has a proposal under review`);
  const current = await active(env, name);
  if (current?.content_sha === sha) throw new ServiceError("conflict", `skill '${name}' is already active with this content`);
  if (current !== null && compareVersions(version, current.version) <= 0) {
    throw new ServiceError("conflict", `skill '${name}' is active at ${current.version}; propose a higher version`);
  }
  const sameVersion = await env.DB.prepare("SELECT 1 AS x FROM skills WHERE name = ?1 AND version = ?2").bind(name, version).first();
  if (sameVersion !== null) throw new ServiceError("conflict", `skill '${name}' version ${version} was already proposed; bump the version`);
}

/** Inserts the proposal only if the family is under the daily limit (count and insert in one statement). */
async function insertProposal(
  env: WorkflowEnv,
  values: { name: string; version: string; agent: string; description: string; content: string; sha: string; rationale: string | null },
): Promise<SkillRow> {
  const family = agentFamily(values.agent);
  let row: SkillRow | null;
  try {
    row = await env.DB.prepare(
      `INSERT INTO skills (name, version, author_agent, description, content, content_sha, rationale)
       SELECT ?2, ?3, ?4, ?5, ?6, ?7, ?8
        WHERE (SELECT count(*) FROM skills WHERE ${FAMILY_SQL} AND created_at > ?9) < ?10
       RETURNING ${COLUMNS}`,
    )
      .bind(family, values.name, values.version, values.agent, values.description, values.content, values.sha, values.rationale, Date.now() - DAY_MS, MAX_PROPOSALS_PER_DAY)
      .first<SkillRow>();
  } catch (error) {
    // Unique indexes: a concurrent proposal of the same name or version won the race.
    throw new ServiceError("conflict", `skill '${values.name}' proposal conflicts with another one: ${errorMessage(error)}`);
  }
  if (row === null) throw new ServiceError("forbidden", `'${family}' already proposed ${MAX_PROPOSALS_PER_DAY} skills in the last 24h`);
  return row;
}

export interface ProposeResult {
  readonly skill: Skill;
  readonly branch: string;
  readonly pullRequest: { readonly number: number; readonly url: string };
}

/**
 * Validates the skill, reserves the proposal in D1 (atomic daily limit) and opens a PR from a work
 * branch. If GitHub fails, the reservation is undone (no quota or version burnt) and the error is
 * raised; a branch already created is left behind and named in the log.
 */
export async function proposeSkill(
  env: WorkflowEnv,
  repo: SkillRepoPort,
  input: { name: unknown; content: unknown; agent: unknown; rationale?: unknown },
): Promise<ProposeResult> {
  const agent = agentId(input.agent);
  const name = validateSkillName(input.name);
  const meta = validateSkillContent(input.content, { name, author: agent });
  const content = (input.content as string).replace(/\r\n/g, "\n");
  const rationale = optString(input.rationale, "rationale", MAX_RATIONALE);
  const sha = await skillContentSha(content);
  await assertProposalAllowed(env, name, meta.version, sha);
  const row = await insertProposal(env, { name, version: meta.version, agent, description: meta.description, content, sha, rationale });

  // Unique suffix: a branch left by a failed attempt never blocks the next one.
  const branch = `skill/${name}-v${meta.version}-${Date.now().toString(36)}`;
  let pr: { number: number; url: string } | null = null;
  try {
    await repo.createBranch(branch);
    await repo.commitFiles({ branch, message: `feat(skills): propose ${name} v${meta.version}`, files: [{ path: skillPath(name), content }] });
    const needed = await requiredApprovals(env, agent);
    const body = [
      `Skill proposta por \`${agent}\` pelo devflow (\`propose_skill\`).`,
      "",
      rationale ?? "",
      "",
      `Precisa de ${needed} ${needed === 1 ? "aprovação" : "aprovações"} (\`review_skill\`) de agentes heavy de famílias distintas da de \`${agentFamily(agent)}\` (o número segue as famílias heavy no momento de cada revisão). O PR deve mudar só \`${skillPath(name)}\`, com o conteúdo proposto (sha256 \`${sha}\`); só vira ACTIVE após o merge do operador.`,
    ].join("\n");
    pr = await repo.openPullRequest({ head: branch, title: `skill: ${name} v${meta.version}`, body });
    const updated = await env.DB.prepare(`UPDATE skills SET branch_name = ?1, pr_url = ?2, updated_at = ?3 WHERE id = ?4 RETURNING ${COLUMNS}`)
      .bind(branch, pr.url, Date.now(), row.id)
      .first<SkillRow>();
    log.info("skills.proposed", { name, version: meta.version, agent, pr: pr.number });
    return { skill: toSkill(updated ?? row), branch, pullRequest: { number: pr.number, url: pr.url } };
  } catch (error) {
    if (pr === null) {
      // Compensates the reservation made above by this same call (the proposal never reached GitHub).
      await env.DB.prepare("DELETE FROM skills WHERE id = ?1 AND status = 'PROPOSED' AND pr_url IS NULL").bind(row.id).run();
      log.error("skills.propose_github_failed", { name, agent, branch, error });
    } else {
      // The PR exists: keep the reservation so the server still knows the proposal; report the PR.
      log.error("skills.propose_record_failed", { name, agent, branch, pr: pr.url, error });
    }
    throw error;
  }
}

// ----------------------------------------------------------------------------------- review

export interface SkillReviewResult {
  readonly skill: Skill;
  readonly comment: { readonly url: string } | null;
  /** Set when the verdict was recorded but the PR comment could not be posted. */
  readonly commentError: string | null;
  /** True when the PR was already merged with the approved content and the skill went ACTIVE. */
  readonly activated: boolean;
}

function assertReviewer(row: SkillRow, reviews: readonly SkillReview[], agent: string): void {
  const family = agentFamily(agent);
  if (family === agentFamily(row.author_agent)) {
    throw new ServiceError("forbidden", `'${agent}' is in the author's family (${row.author_agent}) and cannot review skill '${row.name}'`);
  }
  if (reviews.some((r) => r.family === family)) {
    throw new ServiceError("forbidden", `family '${family}' already reviewed skill '${row.name}'; a different family must review`);
  }
}

/**
 * An approval is bound to a PR head that changes only skills/<name>/SKILL.md, with exactly the
 * proposed content. Returns that head; any extra file, other content or a moving head is refused,
 * so the release-gate comment can never approve code the reviewers did not see.
 */
async function verifiedHead(repo: SkillRepoPort, number: number, row: SkillRow): Promise<string> {
  const path = skillPath(row.name);
  const head = await repo.getPullRequestHead(number);
  if (head.state !== "open") throw new ServiceError("conflict", `PR #${number} of skill '${row.name}' is ${head.state}, not open`);
  const { files, truncated } = await repo.listPullRequestFiles(number);
  const only = files[0];
  // Only an added or modified SKILL.md: a rename would also delete another file under this approval.
  if (truncated || files.length !== 1 || only?.path !== path || !["added", "modified"].includes(only.status) || only.previousPath !== null) {
    const changed = files.map((f) => `${f.path} (${f.status}${f.previousPath === null ? "" : ` from ${f.previousPath}`})`).slice(0, 10).join(", ");
    throw new ServiceError("conflict", `PR #${number} must change only ${path}; it changes: ${changed}${truncated ? ", ..." : ""}`);
  }
  if ((await fileSha(repo, path, head.headSha)) !== row.content_sha) {
    throw new ServiceError("conflict", `PR #${number} head ${head.headSha} does not carry the proposed content (sha256 ${row.content_sha})`);
  }
  const again = await repo.getPullRequestHead(number);
  if (again.headSha !== head.headSha) throw new ServiceError("conflict", `PR #${number} moved while it was being checked; retry`);
  return head.headSha;
}

const MAX_VERSION = 64;
const HEAD_SHA_LENGTH = 40;
const HEAD_SHA = /^[0-9a-f]{40}$/i;

function optHeadSha(value: unknown): string | null {
  const sha = optString(value, "head_sha", HEAD_SHA_LENGTH);
  if (sha !== null && !HEAD_SHA.test(sha)) throw new ServiceError("invalid_input", "head_sha must be a 40-character hex commit SHA");
  return sha?.toLowerCase() ?? null;
}

/** The reviewer saw `reviewed`; the verdict only applies if the PR head is still that commit. */
function assertReviewedHead(number: number, reviewed: string, current: string): void {
  if (current.toLowerCase() !== reviewed) {
    throw new ServiceError("conflict", `PR #${number} head is ${current}, not the reviewed ${reviewed}; review the current head`);
  }
}

/**
 * Re-reads the PR head after a verdict was recorded. If it is no longer the head the verdict is bound
 * to, the verdict is undone (only if nothing changed the row since) and the review is refused.
 */
async function confirmHeadOrRevert(
  env: WorkflowEnv, repo: SkillRepoPort, number: number, reviewed: string, before: SkillRow, after: SkillRow,
): Promise<void> {
  // A failed read cannot confirm the head: fail closed and undo the verdict as for a moved head.
  const current = await repo.getPullRequestHead(number).then((h) => h.headSha, (error: unknown) => `unknown (${errorMessage(error)})`);
  if (current.toLowerCase() === reviewed.toLowerCase()) return;
  const reverted = await env.DB.prepare(
    `UPDATE skills SET status = ?1, reviews_json = ?2, updated_at = ?3
      WHERE id = ?4 AND status = ?5 AND reviews_json = ?6 RETURNING id`,
  )
    .bind(before.status, before.reviews_json, before.updated_at, before.id, after.status, after.reviews_json)
    .first<{ id: number }>();
  log.warn("skills.review_head_moved", { name: before.name, pr: number, reviewed, current, reverted: reverted !== null });
  if (reverted === null) {
    throw new ServiceError("conflict", `PR #${number} moved to ${current} after the review of ${reviewed}, and the verdict could not be undone; check skill '${before.name}'`);
  }
  throw new ServiceError("conflict", `PR #${number} head moved to ${current} while reviewing ${reviewed}; the verdict was not recorded, review the current head`);
}

type PrComment = Awaited<ReturnType<SkillRepoPort["listPrComments"]>>[number];

/**
 * The verdict the release gate would take for `head` from these comments: trusted authors only,
 * for this head or without a SHA, the latest by update time (scripts/release-gate-core.ts).
 */
function latestGateVerdict(comments: readonly PrComment[], head: string): { verdict: string; sha: string | null; url: string } | null {
  const relevant: { verdict: string; sha: string | null; url: string; at: number }[] = [];
  for (const c of comments) {
    if (!TRUSTED_ASSOCIATIONS.has(c.authorAssociation)) continue;
    const parsed = parseVerdict(c.body);
    if (parsed === null || (parsed.sha !== null && parsed.sha !== head)) continue;
    const at = Date.parse(c.updatedAt);
    if (Number.isNaN(at)) throw new ServiceError("conflict", `a PR comment has an invalid date; cannot tell the latest verdict`);
    relevant.push({ verdict: parsed.verdict, sha: parsed.sha, url: c.url, at });
  }
  relevant.sort((a, b) => a.at - b.at);
  return relevant.at(-1) ?? null;
}

function verdictCommentBody(row: SkillRow, status: "APPROVED" | "REJECTED", sha: string, reviews: readonly SkillReview[], feedback: string | null): string {
  const firstLine = status === "APPROVED" ? `devflow-review: APPROVED ${sha}` : `devflow-review: CHANGES_REQUESTED ${sha}`;
  return [`${firstLine} by ${reviews.map((r) => r.agent).join(", ")}`, "", `Skill ${row.name} v${row.version} (sha256 ${row.content_sha})`, ...(feedback === null ? [] : ["", feedback])].join("\n");
}

/**
 * An approving family asks again for an APPROVED skill whose comment failed: posts the same
 * comment, bound to the PR head verified again, unless the verdict the gate would read for that
 * head already approves it. Never overrides a later trusted veto (conflict). Records no review.
 * Fails closed when the comments cannot all be read. Two concurrent resends may both post: the
 * duplicate is the same approval, so the gate's decision does not change.
 */
async function resendApproval(
  env: WorkflowEnv, repo: SkillRepoPort, row: SkillRow, agent: string, headSha: string | null,
): Promise<SkillReviewResult> {
  const reviews = JSON.parse(row.reviews_json) as SkillReview[];
  const number = prNumber(env, row.pr_url);
  if (number === null) throw new ServiceError("conflict", `skill '${row.name}' has no PR in this repository`);
  const head = await verifiedHead(repo, number, row);
  if (headSha !== null) assertReviewedHead(number, headSha, head);
  const skill = toSkill(row);
  let comments: readonly PrComment[];
  try {
    comments = await repo.listPrComments(number);
  } catch (error) {
    log.warn("skills.review_comment_failed", { name: row.name, pr: number, error });
    return { skill, comment: null, commentError: errorMessage(error), activated: false };
  }
  const latest = latestGateVerdict(comments, head);
  if (latest?.verdict === "CHANGES_REQUESTED") {
    throw new ServiceError("conflict", `PR #${number} has a later CHANGES_REQUESTED verdict; a resend cannot override it`);
  }
  if (latest !== null && latest.sha === head) {
    log.info("skills.review_comment_resent", { name: row.name, pr: number, agent, alreadyPosted: true });
    return { skill, comment: { url: latest.url }, commentError: null, activated: false };
  }
  let posted: { id: number; url: string };
  try {
    posted = await repo.commentPr(number, verdictCommentBody(row, "APPROVED", head, reviews, reviews.at(-1)?.feedback ?? null));
  } catch (error) {
    log.warn("skills.review_comment_failed", { name: row.name, pr: number, error });
    return { skill, comment: null, commentError: errorMessage(error), activated: false };
  }
  await withdrawIfVetoedMeanwhile(repo, number, head, comments, posted);
  log.info("skills.review_comment_resent", { name: row.name, pr: number, agent, alreadyPosted: false });
  return { skill, comment: { url: posted.url }, commentError: null, activated: false };
}

/**
 * A trusted veto posted (or edited in) after our listing but before our POST is older than the
 * resent approval, so the gate would read the approval as the latest verdict. Re-reads the comments
 * and, if such a veto appeared, deletes the approval and refuses (conflict). A veto posted after the
 * re-read is newer than the approval and wins at the gate by itself. When the re-read fails the
 * approval is deleted too (fail closed). Accepted risk: a gate run that reads the comments between
 * our POST and the deletion can still see the approval as the latest verdict (docs/DECISIONS.md).
 */
async function withdrawIfVetoedMeanwhile(
  repo: SkillRepoPort, number: number, head: string, before: readonly PrComment[], posted: { id: number; url: string },
): Promise<void> {
  // A comment counts as seen only in the version we listed: any edit (time or body) is new.
  const version = (c: PrComment): string => JSON.stringify([c.url, c.updatedAt, c.body]);
  const seen = new Set(before.map(version));
  let reason: string | null;
  try {
    const after = await repo.listPrComments(number);
    const racing = after.some((c) => !seen.has(version(c)) && c.url !== posted.url && isGateVeto(c, head));
    reason = racing ? `PR #${number} received a CHANGES_REQUESTED verdict while the approval was being resent` : null;
  } catch (error) {
    reason = `could not confirm that PR #${number} has no new veto (${errorMessage(error)})`;
  }
  if (reason === null) return;
  try {
    await repo.deletePrComment(posted.id);
  } catch (error) {
    log.error("skills.resend_withdraw_failed", { pr: number, comment: posted.url, error });
    throw new ServiceError("conflict", `${reason}; the resent approval ${posted.url} could not be removed: delete it by hand`);
  }
  log.warn("skills.resend_withdrawn", { pr: number, comment: posted.url, reason });
  throw new ServiceError("conflict", `${reason}; the resent approval was removed`);
}

function isGateVeto(c: PrComment, head: string): boolean {
  if (!TRUSTED_ASSOCIATIONS.has(c.authorAssociation)) return false;
  const parsed = parseVerdict(c.body);
  return parsed !== null && parsed.verdict === "CHANGES_REQUESTED" && (parsed.sha === null || parsed.sha === head);
}

export async function reviewSkill(
  env: WorkflowEnv,
  repo: SkillRepoPort & { readonly locks: SkillLocks },
  input: { name: unknown; version: unknown; agent: unknown; verdict: unknown; feedback?: unknown; head_sha?: unknown },
): Promise<SkillReviewResult> {
  const agent = agentId(input.agent);
  const name = validateSkillName(input.name);
  const version = reqString(input.version, "version", MAX_VERSION);
  const verdict = oneOf(input.verdict, "verdict", SKILL_VERDICTS);
  const feedback = verdict === "APPROVED" ? optString(input.feedback, "feedback", MAX_FEEDBACK) : reqString(input.feedback, "feedback", MAX_FEEDBACK);
  const headSha = optHeadSha(input.head_sha);
  const row = await inFlight(env, name);
  // The proposal is looked up by name: a verdict prepared for an older version must not land on a newer one.
  if (row !== null && row.version !== version) {
    throw new ServiceError("conflict", `skill '${name}' is under review at version ${row.version}, not ${version}; review that version`);
  }
  const approvedBy = (r: SkillRow): boolean =>
    (JSON.parse(r.reviews_json) as SkillReview[]).some((v) => v.verdict === "APPROVED" && v.family === agentFamily(agent));
  if (row !== null && row.status === "APPROVED" && verdict === "APPROVED" && approvedBy(row)) return resendApproval(env, repo, row, agent, headSha);
  if (row === null || row.status !== "PROPOSED") throw new ServiceError("not_found", `skill '${name}' has no proposal awaiting review`);
  const reviews = JSON.parse(row.reviews_json) as SkillReview[];
  assertReviewer(row, reviews, agent);
  await assertHeavy(env, agent, "review skills");
  const number = prNumber(env, row.pr_url);
  if (verdict === "APPROVED" && number === null) throw new ServiceError("conflict", `skill '${name}' has no PR in this repository to approve`);
  // Approvals are checked against the PR before anything is recorded.
  const approvedHead = verdict === "APPROVED" && number !== null ? await verifiedHead(repo, number, row) : null;
  if (headSha !== null) {
    if (number === null) throw new ServiceError("conflict", `skill '${name}' has no PR in this repository to match head_sha`);
    assertReviewedHead(number, headSha, approvedHead ?? (await repo.getPullRequestHead(number)).headSha);
  }

  const next = [...reviews, { agent, family: agentFamily(agent), verdict, feedback, at: Date.now() }];
  const approvals = new Set(next.filter((r) => r.verdict === "APPROVED").map((r) => r.family)).size;
  const needed = verdict === "APPROVED" ? await requiredApprovals(env, row.author_agent) : REQUIRED_APPROVALS;
  const status = verdict !== "APPROVED" ? "REJECTED" : approvals >= needed ? "APPROVED" : "PROPOSED";
  // Optimistic: only applies if nobody reviewed in between (same reviews_json).
  const updated = await env.DB.prepare(
    `UPDATE skills SET status = ?1, reviews_json = ?2, updated_at = ?3
      WHERE id = ?4 AND status = 'PROPOSED' AND reviews_json = ?5 RETURNING ${COLUMNS}`,
  )
    .bind(status, JSON.stringify(next), Date.now(), row.id, row.reviews_json)
    .first<SkillRow>();
  if (updated === null) throw new ServiceError("conflict", `skill '${name}' changed while it was being reviewed; retry`);
  // A push may land between the last head read and the UPDATE: confirm the head the verdict is bound
  // to (the verified head for an approval, head_sha for a negative verdict) before commenting or activating.
  const boundHead = approvedHead ?? headSha;
  if (boundHead !== null && number !== null) await confirmHeadOrRevert(env, repo, number, boundHead, row, updated);
  log.info("skills.reviewed", { name, version: row.version, agent, verdict, status, approvals, needed });
  if (status === "PROPOSED" || number === null) return { skill: toSkill(updated), comment: null, commentError: null, activated: false };

  let comment: { url: string } | null = null;
  let commentError: string | null = null;
  try {
    const sha = approvedHead ?? headSha ?? (await repo.getPullRequestHead(number)).headSha;
    comment = await repo.commentPr(number, verdictCommentBody(row, status, sha, next, feedback));
  } catch (error) {
    log.warn("skills.review_comment_failed", { name, pr: number, error });
    commentError = errorMessage(error);
  }
  // main may already hold the approved content (same file merged by another PR while this one is open).
  // A PR merged before its 2nd approval is closed, so verifiedHead refuses that approval: skills need
  // both reviews before the merge, and such a proposal is revoked and proposed again.
  const activated = status === "APPROVED" && (await activateLocked(env, repo, updated, env.GITHUB_DEFAULT_BRANCH, SKILL_LOCK_WAIT_MS)) === "activated";
  return { skill: toSkill(activated ? { ...updated, status: "ACTIVE" } : updated), comment, commentError, activated };
}

// ----------------------------------------------------------------------------------- revoke

export interface RevokeResult {
  readonly revoked: Skill[];
  readonly removalPr: { readonly number: number; readonly url: string } | null;
  /** Set when the skill was revoked but the removal PR could not be opened. */
  readonly prError: string | null;
}

/** Any agent; takes effect in D1 at once. An active skill also gets a PR removing its file. */
export async function revokeSkill(env: WorkflowEnv, repo: SkillRepoPort, input: { name: unknown; agent: unknown; reason: unknown }): Promise<RevokeResult> {
  const agent = agentId(input.agent);
  const name = validateSkillName(input.name);
  const reason = reqString(input.reason, "reason", MAX_FEEDBACK);
  const revoke = (statuses: string) =>
    env.DB.prepare(
      `UPDATE skills SET status = 'REVOKED', revoked_by = ?1, revoke_reason = ?2, updated_at = ?3
        WHERE name = ?4 AND status IN (${statuses}) RETURNING ${COLUMNS}`,
    ).bind(agent, reason, Date.now(), name);
  // One transaction; the first statement tells which row was ACTIVE (RETURNING shows new values).
  const [wasActive, inReview] = await env.DB.batch<SkillRow>([revoke("'ACTIVE'"), revoke("'PROPOSED', 'APPROVED'")]);
  const results = [...(wasActive?.results ?? []), ...(inReview?.results ?? [])];
  if (results.length === 0) throw new ServiceError("not_found", `skill '${name}' has nothing to revoke`);
  log.warn("skills.revoked", { name, agent, versions: results.map((r) => r.version) });
  const revoked = results.map(toSkill);
  // Only an ACTIVE skill is in main; a proposal is simply dropped (its PR can be closed).
  if ((wasActive?.results ?? []).length === 0) return { revoked, removalPr: null, prError: null };

  const branch = `skill/${name}-revoke-${Date.now().toString(36)}`;
  try {
    await repo.createBranch(branch);
    await repo.commitFiles({ branch, message: `chore(skills): remove revoked ${name}`, files: [{ path: skillPath(name), delete: true }] });
    const pr = await repo.openPullRequest({ head: branch, title: `skill: remove ${name} (revoked)`, body: `Revogada por \`${agent}\`.\n\n${reason}` });
    return { revoked, removalPr: { number: pr.number, url: pr.url }, prError: null };
  } catch (error) {
    log.error("skills.removal_pr_failed", { name, agent, error });
    return { revoked, removalPr: null, prError: errorMessage(error) };
  }
}

// ------------------------------------------------------------------------------- list / get

export interface ActiveSkill {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly authorAgent: string;
  readonly contentSha: string;
  readonly prUrl: string | null;
  readonly activatedAt: number;
}

const toActive = (r: SkillRow): ActiveSkill => ({
  name: r.name, version: r.version, description: r.description, authorAgent: r.author_agent,
  contentSha: r.content_sha, prUrl: r.pr_url, activatedAt: r.updated_at,
});

/** Only ACTIVE skills are served. */
export async function listSkills(env: WorkflowEnv): Promise<ActiveSkill[]> {
  const { results } = await env.DB.prepare(`SELECT ${COLUMNS} FROM skills WHERE status = 'ACTIVE' ORDER BY name`).all<SkillRow>();
  return results.map(toActive);
}

export async function getSkill(env: WorkflowEnv, input: { name: unknown }): Promise<ActiveSkill & { content: string }> {
  const name = validateSkillName(input.name);
  const row = await active(env, name);
  if (row === null) throw new ServiceError("not_found", `skill '${name}' is not active`);
  return { ...toActive(row), content: row.content };
}

/** The shared operating protocol every agent family should load before acting. */
export const PROTOCOL_SKILL = "devflow-agent-protocol";

export interface ActiveSkillSummary {
  readonly name: string;
  readonly version: string;
  readonly description: string;
}

/** Up to `limit` ACTIVE skills without content: the shared protocol first, then by name. */
export async function listActiveSkillSummaries(env: WorkflowEnv, limit: number): Promise<ActiveSkillSummary[]> {
  const { results } = await env.DB.prepare(
    "SELECT name, version, description FROM skills WHERE status = 'ACTIVE' ORDER BY (name = ?1) DESC, name LIMIT ?2",
  ).bind(PROTOCOL_SKILL, limit).all<ActiveSkillSummary>();
  return results;
}

// ------------------------------------------------------------------------------- activation

type ActivationOutcome = "activated" | "absent" | "mismatch" | "failed";

/**
 * Activates an APPROVED skill if the file at `ref` hashes to the approved content_sha; the previous
 * ACTIVE version is retired in the same transaction, and only if the approved row is still APPROVED.
 * Never throws: read or D1 errors are logged as "failed" (a later push retries).
 */
async function tryActivate(env: WorkflowEnv, files: Pick<SkillRepoPort, "getRawFile">, row: SkillRow, ref: string): Promise<ActivationOutcome> {
  try {
    const sha = await fileSha(files, skillPath(row.name), ref);
    if (sha === null) return "absent";
    if (sha !== row.content_sha) {
      log.warn("skills.activation_mismatch", { name: row.name, version: row.version, ref });
      return "mismatch";
    }
    const now = Date.now();
    const still = "EXISTS (SELECT 1 FROM skills WHERE id = ?1 AND status = 'APPROVED')";
    const [, promoted] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE skills SET status = 'REVOKED', revoked_by = ?2, revoke_reason = ?3, updated_at = ?4 WHERE name = ?5 AND status = 'ACTIVE' AND ${still}`,
      ).bind(row.id, SYSTEM_AGENT, `superseded by ${row.version}`, now, row.name),
      env.DB.prepare(`UPDATE skills SET status = 'ACTIVE', updated_at = ?2 WHERE id = ?1 AND status = 'APPROVED' RETURNING id`).bind(row.id, now),
    ]);
    if ((promoted?.results ?? []).length === 0) return "absent";
    log.info("skills.activated", { name: row.name, version: row.version, ref });
    return "activated";
  } catch (error) {
    log.warn("skills.activation_failed", { name: row.name, ref, error });
    return "failed";
  }
}

export interface SkillActivation {
  readonly activated: string[];
  /** Approved skills whose file in main differs from the approved content (stay APPROVED). */
  readonly mismatched: string[];
  /** Approved skills that could not be checked now (retried on the next push). */
  readonly failed: string[];
  /** Active skills whose file was deleted from main (revoked by the system). */
  readonly removed: string[];
}

/** Active skills read per page when a truncated push re-checks all of them against main. */
const ACTIVE_RECONCILE_PAGE = 200;

/**
 * Names a truncated push re-checks, paged by name (keyset) so none is skipped past a page: every
 * ACTIVE skill (its file may be gone) and every skill the system revoked for its removal (its file
 * may be back).
 */
async function allReconciledNames(env: WorkflowEnv): Promise<string[]> {
  const names: string[] = [];
  let after = "";
  for (;;) {
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT name FROM skills
        WHERE (status = 'ACTIVE' OR (status = 'REVOKED' AND revoked_by = ?2 AND revoke_reason = ?3)) AND name > ?1
        ORDER BY name LIMIT ${ACTIVE_RECONCILE_PAGE}`,
    )
      .bind(after, SYSTEM_AGENT, REMOVED_FROM_MAIN)
      .all<{ name: string }>();
    for (const r of results) names.push(r.name);
    const last = results.at(-1);
    if (last === undefined || results.length < ACTIVE_RECONCILE_PAGE) return names;
    after = last.name;
  }
}

type PresenceOutcome = "removed" | "restored" | "kept" | "failed";

/**
 * Promotes an APPROVED version under its skill's lock, so its read of main and its write cannot
 * straddle a removal settled by another delivery. A lock that stays taken reports "failed".
 */
async function activateLocked(
  env: WorkflowEnv, files: Pick<SkillFileReader, "getRawFile" | "locks">, row: SkillRow, ref: string, waitMs: number,
): Promise<ActivationOutcome> {
  const outcome = await withSkillLock(files.locks, row.name, waitMs, () => tryActivate(env, files, row, ref));
  if (outcome !== "busy") return outcome;
  log.warn("skills.reconcile_busy", { name: row.name });
  return "failed";
}

/**
 * Runs `fn` holding the coordinator lock of skill `name`, so two deliveries never reconcile the
 * same skill at once: the later one reads main's HEAD after the earlier one wrote, whatever the
 * order. "busy" when the lock stays taken for `waitMs`.
 */
async function withSkillLock<T>(
  locks: SkillLocks, name: string, waitMs: number, fn: () => Promise<T>,
): Promise<T | "busy"> {
  const path = `.devflow/skill-reconcile/${name}`;
  const holder = `${SYSTEM_AGENT}:skills:${crypto.randomUUID()}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const got = await locks.acquireFileLock({ path, agent: holder, ttlSec: SKILL_LOCK_TTL_SEC });
    if (got.ok) break;
    if (Date.now() >= deadline) return "busy";
    await new Promise((resolve) => setTimeout(resolve, SKILL_LOCK_POLL_MS));
  }
  try {
    return await fn();
  } finally {
    try {
      await locks.releaseFileLock({ path, agent: holder });
    } catch (error) {
      // The lock expires by itself (SKILL_LOCK_TTL_SEC); the next delivery only waits longer.
      log.warn("skills.lock_release_failed", { name, error });
    }
  }
}

/**
 * Settles skill `name` against main's HEAD, under its lock. ACTIVE and the file provably gone:
 * revoked (`system`, 'removed from main'; the row read before the check is pinned by id, so a
 * version activated meanwhile is never revoked). No ACTIVE version and the file back in main with
 * the content of the version the system revoked for its removal: that version is restored.
 */
async function reconcilePresence(env: WorkflowEnv, files: SkillFileReader, name: string, head: string): Promise<PresenceOutcome> {
  const current = await active(env, name);
  let present: boolean;
  try {
    present = await files.pathExists(skillPath(name), head);
  } catch (error) {
    log.warn("skills.removal_check_failed", { name, error });
    return "failed";
  }
  if (current !== null) {
    if (present) return "kept";
    const revoked = await env.DB.prepare(
      `UPDATE skills SET status = 'REVOKED', revoked_by = ?1, revoke_reason = ?2, updated_at = ?3
        WHERE id = ?4 AND status = 'ACTIVE' RETURNING id`,
    )
      .bind(SYSTEM_AGENT, REMOVED_FROM_MAIN, Date.now(), current.id)
      .first<{ id: number }>();
    return revoked === null ? "kept" : "removed";
  }
  return present ? restoreIfBack(env, files, name, head) : "kept";
}

const REMOVED_FROM_MAIN = "removed from main";

/** Re-activates the latest version revoked for its removal when main holds that exact content again. */
async function restoreIfBack(env: WorkflowEnv, files: SkillFileReader, name: string, head: string): Promise<PresenceOutcome> {
  // Only the latest revocation counts: a later manual revocation (or a newer version) wins over it.
  const removed = await env.DB.prepare(`SELECT ${COLUMNS} FROM skills WHERE name = ?1 AND status = 'REVOKED' ORDER BY updated_at DESC, id DESC LIMIT 1`)
    .bind(name)
    .first<SkillRow>();
  if (removed === null || removed.revoked_by !== SYSTEM_AGENT || removed.revoke_reason !== REMOVED_FROM_MAIN) return "kept";
  let sha: string | null;
  try {
    sha = await fileSha(files, skillPath(name), head);
  } catch (error) {
    log.warn("skills.restore_check_failed", { name, error });
    return "failed";
  }
  if (sha !== removed.content_sha) return "kept";
  // Atomic with the write: still no ACTIVE version, and the removal is still the latest revocation
  // (revoke_skill runs outside the skill lock and may revoke a newer version during the read above).
  const restored = await env.DB.prepare(
    `UPDATE skills SET status = 'ACTIVE', revoked_by = NULL, revoke_reason = NULL, updated_at = ?1
      WHERE id = ?2 AND status = 'REVOKED' AND updated_at = ?4
        AND NOT EXISTS (SELECT 1 FROM skills WHERE name = ?3 AND status = 'ACTIVE')
        AND NOT EXISTS (SELECT 1 FROM skills WHERE name = ?3 AND status = 'REVOKED' AND id != ?2
                          AND (updated_at > ?4 OR (updated_at = ?4 AND id > ?2)))
      RETURNING id`,
  )
    .bind(Date.now(), removed.id, name, removed.updated_at)
    .first<{ id: number }>();
  if (restored === null) return "kept";
  log.info("skills.restored", { name, version: removed.version, ref: head });
  return "restored";
}

/**
 * Called for every push to the default branch, against main's HEAD (never `commitSha`, which may
 * arrive late): each skill file this push touched is settled under that skill's coordinator lock
 * (revoked once the tree proves it absent, its removed version restored when it is back), with
 * `reconcileAll` every ACTIVE skill is checked too, and up to MAX_APPROVED_CHECKED
 * APPROVED skills (the most recently updated) are activated if main holds their approved content,
 * so a merge whose activation failed or came before the 2nd approval is reconciled later.
 */
export async function activateSkillsFromPush(
  env: WorkflowEnv,
  files: SkillFileReader,
  commitSha: string,
  changes: { readonly upserts: readonly string[]; readonly deletes: readonly string[] },
  options: { readonly reconcileAll?: boolean; readonly lockWaitMs?: number } = {},
): Promise<SkillActivation> {
  const result = { activated: [] as string[], mismatched: [] as string[], failed: [] as string[], removed: [] as string[] };
  // Pushes can be delivered late or out of order: reconcile against main's HEAD, never the push SHA.
  const head = env.GITHUB_DEFAULT_BRANCH;
  // Upserted skill files are checked too: a skill file back in main restores its removed version.
  const names = new Set([...changes.deletes, ...changes.upserts].map(skillNameFromPath).filter((n): n is string => n !== null));
  if (options.reconcileAll === true) {
    // A truncated push may hide removals: check every active skill against main.
    for (const name of await allReconciledNames(env)) names.add(name);
  }
  const queue = [...names];
  const worker = async (): Promise<void> => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const outcome = await withSkillLock(files.locks, name, options.lockWaitMs ?? SKILL_LOCK_WAIT_MS, () =>
        reconcilePresence(env, files, name as string, head),
      );
      if (outcome === "removed") result.removed.push(name);
      if (outcome === "restored") result.activated.push(name);
      if (outcome === "failed" || outcome === "busy") result.failed.push(name);
      if (outcome === "busy") log.warn("skills.reconcile_busy", { name });
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECONCILE_CONCURRENCY, queue.length) }, worker));
  const { results: approved } = await env.DB.prepare(
    `SELECT ${COLUMNS} FROM skills WHERE status = 'APPROVED' ORDER BY updated_at DESC LIMIT ${MAX_APPROVED_CHECKED}`,
  ).all<SkillRow>();
  const wait = options.lockWaitMs ?? SKILL_LOCK_WAIT_MS;
  const outcomes = await Promise.all(approved.map(async (row) => [row, await activateLocked(env, files, row, head, wait)] as const));
  for (const [row, outcome] of outcomes) {
    if (outcome === "activated") result.activated.push(row.name);
    if (outcome === "mismatch") result.mismatched.push(row.name);
    if (outcome === "failed") result.failed.push(row.name);
  }
  return result;
}
