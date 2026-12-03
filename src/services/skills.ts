/**
 * Lifecycle of agent-proposed skills (docs/SPEC.md "Camadas de agentes, checkpoints e skills (v2)",
 * task 19): PROPOSED -> APPROVED (two heavy reviewers of distinct families, none from the author's
 * family) -> ACTIVE (operator merged the PR and main has the approved content) -> REVOKED.
 * Any agent revokes immediately. The server never writes to the default branch: proposals and
 * removals go through a work branch and a pull request (GitHubClient refuses the default branch).
 */
import { logger } from "../logger";
import type { CommitFilesInput } from "../github/types";
import { agentId, invalid, oneOf, optString, reqString, ServiceError } from "./errors";
import { prNumberInRepo } from "./review";
import { skillContentSha, skillNameFromPath, skillPath, validateSkillContent, validateSkillName } from "./skill-format";
import { agentFamily, assertHeavy } from "./tiers";
import type { WorkflowEnv } from "./workflow";

const log = logger.child({ component: "skills" });

export const MAX_PROPOSALS_PER_DAY = 5;
export const REQUIRED_APPROVALS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RATIONALE = 4_000;
const MAX_FEEDBACK = 8_000;
/** A little above MAX_SKILL_BYTES: a merged file over the limit cannot match the approved sha anyway. */
const MAX_SKILL_FETCH_BYTES = 64 * 1024;
export const SKILL_VERDICTS = ["APPROVED", "CHANGES_REQUESTED", "REJECTED"] as const;
export type SkillVerdict = (typeof SKILL_VERDICTS)[number];
/** revoked_by for rows the server retires itself (superseded or removed from main). */
export const SYSTEM_AGENT = "system";

/** The GitHub operations the skill lifecycle needs (GitHubClient in production, fakes in tests). */
export interface SkillRepoPort {
  createBranch(name: string): Promise<{ branch: string }>;
  commitFiles(input: CommitFilesInput): Promise<{ commitSha: string }>;
  openPullRequest(input: { head: string; title: string; body?: string }): Promise<{ number: number; url: string }>;
  getPullRequestHead(number: number): Promise<{ headSha: string; state: string }>;
  commentPr(number: number, body: string): Promise<{ url: string }>;
}

/** Reads a file of the repository at a ref (null when absent). */
export interface SkillFileReader {
  getRawFile(path: string, ref: string, maxBytes?: number): Promise<{ bytes: Uint8Array } | null>;
}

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

// ---------------------------------------------------------------------------------- propose

async function assertProposalAllowed(env: WorkflowEnv, agent: string, name: string, version: string, sha: string): Promise<void> {
  const family = agentFamily(agent);
  const recent = await env.DB.prepare(
    "SELECT count(*) AS n FROM skills WHERE (author_agent = ?1 OR author_agent LIKE ?2 OR author_agent LIKE ?3) AND created_at > ?4",
  )
    .bind(family, `${family}:%`, `${family}.%`, Date.now() - DAY_MS)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MAX_PROPOSALS_PER_DAY) {
    throw new ServiceError("forbidden", `'${family}' already proposed ${MAX_PROPOSALS_PER_DAY} skills in the last 24h`);
  }
  if ((await inFlight(env, name)) !== null) throw new ServiceError("conflict", `skill '${name}' already has a proposal under review`);
  const current = await active(env, name);
  if (current?.content_sha === sha) throw new ServiceError("conflict", `skill '${name}' is already active with this content`);
  const sameVersion = await env.DB.prepare("SELECT 1 AS x FROM skills WHERE name = ?1 AND version = ?2").bind(name, version).first();
  if (sameVersion !== null) throw new ServiceError("conflict", `skill '${name}' version ${version} was already proposed; bump the version`);
}

export interface ProposeResult {
  readonly skill: Skill;
  readonly branch: string;
  readonly pullRequest: { readonly number: number; readonly url: string };
}

/**
 * Validates the skill, reserves the proposal in D1 (counts toward the daily limit) and opens a PR
 * from a work branch. If GitHub fails, the row is closed as REJECTED and the error is raised.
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
  await assertProposalAllowed(env, agent, name, meta.version, sha);

  let row: SkillRow | null;
  try {
    row = await env.DB.prepare(
      `INSERT INTO skills (name, version, author_agent, description, content, content_sha, rationale)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) RETURNING ${COLUMNS}`,
    )
      .bind(name, meta.version, agent, meta.description, content, sha, rationale)
      .first<SkillRow>();
  } catch (error) {
    // Unique indexes: a concurrent proposal of the same name or version won the race.
    throw new ServiceError("conflict", `skill '${name}' proposal conflicts with another one: ${errorMessage(error)}`);
  }
  if (row === null) throw new Error("skills insert returned no row");

  const branch = `skill/${name}-v${meta.version}`;
  try {
    await repo.createBranch(branch);
    await repo.commitFiles({ branch, message: `feat(skills): propose ${name} v${meta.version}`, files: [{ path: skillPath(name), content }] });
    const body = [
      `Skill proposta por \`${agent}\` pelo devflow (\`propose_skill\`).`,
      "",
      rationale ?? "",
      "",
      `Precisa de ${REQUIRED_APPROVALS} aprovações (\`review_skill\`) de agentes heavy de famílias distintas da de \`${agentFamily(agent)}\`. Só vira ACTIVE após o merge do operador com o conteúdo aprovado (sha256 \`${sha}\`).`,
    ].join("\n");
    const pr = await repo.openPullRequest({ head: branch, title: `skill: ${name} v${meta.version}`, body });
    const updated = await env.DB.prepare(`UPDATE skills SET branch_name = ?1, pr_url = ?2, updated_at = ?3 WHERE id = ?4 RETURNING ${COLUMNS}`)
      .bind(branch, pr.url, Date.now(), row.id)
      .first<SkillRow>();
    log.info("skills.proposed", { name, version: meta.version, agent, pr: pr.number });
    return { skill: toSkill(updated ?? row), branch, pullRequest: { number: pr.number, url: pr.url } };
  } catch (error) {
    await env.DB.prepare("UPDATE skills SET status = 'REJECTED', revoke_reason = ?1, updated_at = ?2 WHERE id = ?3")
      .bind(`github failed: ${errorMessage(error)}`.slice(0, 1_000), Date.now(), row.id)
      .run();
    log.error("skills.propose_github_failed", { name, agent, error });
    throw error;
  }
}

// ----------------------------------------------------------------------------------- review

export interface SkillReviewResult {
  readonly skill: Skill;
  readonly comment: { readonly url: string } | null;
  /** Set when the verdict was recorded but the PR comment could not be posted. */
  readonly commentError: string | null;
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

export async function reviewSkill(
  env: WorkflowEnv,
  repo: SkillRepoPort,
  input: { name: unknown; agent: unknown; verdict: unknown; feedback?: unknown },
): Promise<SkillReviewResult> {
  const agent = agentId(input.agent);
  const name = validateSkillName(input.name);
  const verdict = oneOf(input.verdict, "verdict", SKILL_VERDICTS);
  const feedback = verdict === "APPROVED" ? optString(input.feedback, "feedback", MAX_FEEDBACK) : reqString(input.feedback, "feedback", MAX_FEEDBACK);
  const row = await inFlight(env, name);
  if (row === null || row.status !== "PROPOSED") throw new ServiceError("not_found", `skill '${name}' has no proposal awaiting review`);
  const reviews = JSON.parse(row.reviews_json) as SkillReview[];
  assertReviewer(row, reviews, agent);
  await assertHeavy(env, agent, "review skills");

  const next = [...reviews, { agent, family: agentFamily(agent), verdict, feedback, at: Date.now() }];
  const approvals = new Set(next.filter((r) => r.verdict === "APPROVED").map((r) => r.family)).size;
  const status = verdict !== "APPROVED" ? "REJECTED" : approvals >= REQUIRED_APPROVALS ? "APPROVED" : "PROPOSED";
  // Optimistic: only applies if nobody reviewed in between (same reviews_json).
  const updated = await env.DB.prepare(
    `UPDATE skills SET status = ?1, reviews_json = ?2, updated_at = ?3
      WHERE id = ?4 AND status = 'PROPOSED' AND reviews_json = ?5 RETURNING ${COLUMNS}`,
  )
    .bind(status, JSON.stringify(next), Date.now(), row.id, row.reviews_json)
    .first<SkillRow>();
  if (updated === null) throw new ServiceError("conflict", `skill '${name}' changed while it was being reviewed; retry`);
  log.info("skills.reviewed", { name, version: row.version, agent, verdict, status });

  const number = prNumber(env, row.pr_url);
  if (status === "PROPOSED" || number === null) return { skill: toSkill(updated), comment: null, commentError: null };
  try {
    const head = await repo.getPullRequestHead(number);
    const firstLine = status === "APPROVED" ? `devflow-review: APPROVED ${head.headSha}` : `devflow-review: CHANGES_REQUESTED ${head.headSha}`;
    const body = [`${firstLine} by ${next.map((r) => r.agent).join(", ")}`, "", `Skill ${name} v${row.version} (sha256 ${row.content_sha})`, ...(feedback === null ? [] : ["", feedback])];
    const comment = await repo.commentPr(number, body.join("\n"));
    return { skill: toSkill(updated), comment, commentError: null };
  } catch (error) {
    log.warn("skills.review_comment_failed", { name, pr: number, error });
    return { skill: toSkill(updated), comment: null, commentError: errorMessage(error) };
  }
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
  const before = await active(env, name);
  const { results } = await env.DB.prepare(
    `UPDATE skills SET status = 'REVOKED', revoked_by = ?1, revoke_reason = ?2, updated_at = ?3
      WHERE name = ?4 AND status IN ('PROPOSED', 'APPROVED', 'ACTIVE') RETURNING ${COLUMNS}`,
  )
    .bind(agent, reason, Date.now(), name)
    .all<SkillRow>();
  if (results.length === 0) throw new ServiceError("not_found", `skill '${name}' has nothing to revoke`);
  log.warn("skills.revoked", { name, agent, versions: results.map((r) => r.version) });
  const revoked = results.map(toSkill);
  // Only an ACTIVE skill is in main; a proposal is simply dropped (its PR can be closed).
  if (before === null || !results.some((r) => r.id === before.id)) return { revoked, removalPr: null, prError: null };

  const branch = `skill/${name}-revoke-${Date.now()}`;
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

// ------------------------------------------------------------------------------- activation

export interface SkillActivation {
  readonly activated: string[];
  /** Approved skills whose file in main differs from the approved content (stay APPROVED). */
  readonly mismatched: string[];
  /** Active skills whose file was deleted from main (revoked by the system). */
  readonly removed: string[];
}

/**
 * Called for a push to the default branch: an APPROVED skill becomes ACTIVE only if the file in
 * main at `commitSha` hashes to the approved content_sha (the previous active version is retired);
 * an ACTIVE skill whose file was deleted is revoked. Never activates anything without a merge.
 */
export async function activateSkillsFromPush(
  env: WorkflowEnv,
  files: SkillFileReader,
  commitSha: string,
  changes: { readonly upserts: readonly string[]; readonly deletes: readonly string[] },
): Promise<SkillActivation> {
  const result: SkillActivation = { activated: [], mismatched: [], removed: [] };
  for (const path of changes.upserts) {
    const name = skillNameFromPath(path);
    if (name === null) continue;
    const row = await inFlight(env, name);
    if (row === null || row.status !== "APPROVED") continue;
    let sha: string | null = null;
    try {
      const file = await files.getRawFile(path, commitSha, MAX_SKILL_FETCH_BYTES);
      sha = file === null ? null : await skillContentSha(new TextDecoder().decode(file.bytes));
    } catch (error) {
      // Too large or unreadable: never activate on doubt (a later push touching the file retries).
      log.warn("skills.activation_read_failed", { name, commitSha, error });
    }
    if (sha !== row.content_sha) {
      log.warn("skills.activation_mismatch", { name, version: row.version, commitSha });
      result.mismatched.push(name);
      continue;
    }
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE skills SET status = 'REVOKED', revoked_by = ?1, revoke_reason = ?2, updated_at = ?3 WHERE name = ?4 AND status = 'ACTIVE'`,
      ).bind(SYSTEM_AGENT, `superseded by ${row.version}`, now, name),
      env.DB.prepare("UPDATE skills SET status = 'ACTIVE', updated_at = ?1 WHERE id = ?2 AND status = 'APPROVED'").bind(now, row.id),
    ]);
    log.info("skills.activated", { name, version: row.version, commitSha });
    result.activated.push(name);
  }
  for (const path of changes.deletes) {
    const name = skillNameFromPath(path);
    if (name === null) continue;
    const { results } = await env.DB.prepare(
      `UPDATE skills SET status = 'REVOKED', revoked_by = ?1, revoke_reason = 'removed from main', updated_at = ?2
        WHERE name = ?3 AND status = 'ACTIVE' RETURNING id`,
    )
      .bind(SYSTEM_AGENT, Date.now(), name)
      .all<{ id: number }>();
    if (results.length > 0) result.removed.push(name);
  }
  return result;
}
