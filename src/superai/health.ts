/**
 * The daily MCP diagnosis as learning material. scripts/mcp-health.mjs keeps one issue open while a
 * limit is exceeded; here each finding becomes material for Hermes together with its recorded cause:
 *   - a family's low first-round approval: the reviewers' feedback on its latest pull requests;
 *   - a failing workflow: the failed step, which the script writes under the finding.
 * A finding with no recorded cause is dropped, because Hermes could only invent a lesson from a rate.
 *
 * The material goes to external LLM providers, so it carries only what is already public: nothing is
 * read while the configured repository is private (checked again after reading), and tasks of other repositories are skipped. D1's review_feedback is not used:
 * the approval that closes a task overwrites it.
 */
import type { GitHubClient } from "../github/client";
import type { MaterialItem } from "./hermes";
import { sha256Hex } from "./precheck";

/** Must match ISSUE_TITLE in scripts/mcp-health.mjs. */
export const HEALTH_ISSUE_TITLE = "Autodiagnóstico do MCP: limites ultrapassados";
export const HEALTH_ISSUE_AUTHOR = "github-actions[bot]";
const MAX_FINDINGS_PER_CYCLE = 5;
const MAX_PULLS_PER_FAMILY = 3;
const MAX_FEEDBACK_CHARS = 500;
const MAX_FINDING_KEY = 300;

const FAMILY_FINDING = /^- `([a-z0-9][a-z0-9_-]*)`: /i;
const WORKFLOW_FINDING = /^- (workflow ".+"): /;
const CAUSE_LINE = /^ {2}- causa: (.+)$/;
const CHANGES_REQUESTED = /^devflow-(?:postmerge-)?review: CHANGES_REQUESTED /;
const FEEDBACK_HEADING = "Feedback do revisor:\n";

export type HealthGitHub = Pick<GitHubClient, "fullName" | "isPublic" | "findOpenIssue" | "listPrComments">;

export interface HealthFinding {
  /** Stable name of the finding, without its numbers: `codex`, `workflow "Deploy"`. */
  readonly key: string;
  readonly causeHash: string;
  readonly material: MaterialItem;
}

/** Latest pull requests of this repository where the family had changes requested. */
async function reworkedPulls(db: D1Database, repo: string, family: string): Promise<number[]> {
  const prefix = `https://github.com/${repo}/pull/`;
  const { results } = await db
    .prepare(
      `SELECT CAST(substr(pr_url, length(?1) + 1) AS INTEGER) AS number, max(reviewed_at) AS reviewed FROM tasks
       WHERE lower(substr(pr_url, 1, length(?1))) = lower(?1) AND review_rounds > 0 AND reviewed_at IS NOT NULL
         AND (COALESCE(implemented_by, assignee) = ?2
              OR substr(COALESCE(implemented_by, assignee), 1, length(?2) + 1) IN (?2 || ':', ?2 || '.'))
       GROUP BY number HAVING number > 0 ORDER BY reviewed DESC LIMIT ?3`,
    )
    .bind(prefix, family, MAX_PULLS_PER_FAMILY)
    .all<{ number: number }>();
  // By number: the cause hash must not change when a later review only reorders the same pull requests.
  return results.map((row) => row.number).sort((x, y) => x - y);
}

/** The latest CHANGES_REQUESTED feedback on a pull request, as the Worker posted it (review.ts). */
async function latestFeedback(github: HealthGitHub, number: number): Promise<string | null> {
  const comments = await github.listPrComments(number);
  const body = comments.filter((c) => c.authorAssociation === "OWNER" && CHANGES_REQUESTED.test(c.body)).at(-1)?.body;
  const start = body?.indexOf(FEEDBACK_HEADING) ?? -1;
  if (body === undefined || start === -1) return null;
  const text = body.slice(start + FEEDBACK_HEADING.length).replace(/^> ?/gm, "").trim();
  return text === "" ? null : text.slice(0, MAX_FEEDBACK_CHARS);
}

async function familyCauses(db: D1Database, github: HealthGitHub, family: string): Promise<string[]> {
  const causes: string[] = [];
  for (const number of await reworkedPulls(db, github.fullName, family)) {
    const feedback = await latestFeedback(github, number);
    if (feedback !== null) causes.push(`PR #${number}: ${feedback}`);
  }
  return causes;
}

/** Failing workflows of a diagnosis that have a recorded cause. */
export function workflowFindings(issueBody: string): { readonly key: string; readonly line: string; readonly cause: string }[] {
  const lines = issueBody.split(/\r?\n/);
  return lines.flatMap((line, index) => {
    const key = WORKFLOW_FINDING.exec(line)?.[1]?.slice(0, MAX_FINDING_KEY);
    const cause = CAUSE_LINE.exec(lines[index + 1] ?? "")?.[1];
    return key === undefined || cause === undefined ? [] : [{ key, line: line.slice(2), cause }];
  });
}

/** Findings of the open diagnosis whose cause Hermes has not learned from yet. */
export async function unlearnedFindings(db: D1Database, github: HealthGitHub): Promise<HealthFinding[]> {
  const issue = await github.findOpenIssue(HEALTH_ISSUE_TITLE, HEALTH_ISSUE_AUTHOR);
  if (issue === null || !(await github.isPublic())) return [];
  const { results } = await db.prepare("SELECT finding, cause_hash FROM health_learning").all<{ finding: string; cause_hash: string }>();
  const learned = new Set(results.map((row) => `${row.cause_hash} ${row.finding}`));

  const findings: HealthFinding[] = [];
  const lines = issue.body.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const family = FAMILY_FINDING.exec(line)?.[1];
    const key = (family ?? WORKFLOW_FINDING.exec(line)?.[1])?.slice(0, MAX_FINDING_KEY);
    if (key === undefined) continue;
    const step = CAUSE_LINE.exec(lines[index + 1] ?? "")?.[1];
    const causes = family !== undefined ? await familyCauses(db, github, family) : step === undefined ? [] : [step];
    if (causes.length === 0) continue;
    const causeHash = await sha256Hex(causes.join("\n"));
    if (learned.has(`${causeHash} ${key}`)) continue;
    const content = `Measured: ${line.slice(2)}\nRecorded causes:\n${causes.map((cause) => `- ${cause}`).join("\n")}`;
    findings.push(Object.freeze({ key, causeHash, material: Object.freeze({ title: `MCP self-diagnosis: ${key}`.slice(0, 200), content, sourceUrl: issue.url }) }));
    if (findings.length === MAX_FINDINGS_PER_CYCLE) break;
  }
  // Comments written after a switch to private must not leave: drop everything if it happened meanwhile.
  return findings.length === 0 || (await github.isPublic()) ? findings : [];
}

export async function markFindingsLearned(db: D1Database, findings: readonly HealthFinding[], now: number): Promise<void> {
  if (findings.length === 0) return;
  const insert = db.prepare("INSERT OR IGNORE INTO health_learning (finding, cause_hash, learned_at) VALUES (?1, ?2, ?3)");
  await db.batch(findings.map((finding) => insert.bind(finding.key, finding.causeHash, now)));
}
