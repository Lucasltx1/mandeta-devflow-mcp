/**
 * Daily MCP self-diagnosis (.github/workflows/mcp-health.yml). Reads agent_stats, the learning drafts
 * waiting for review, the open background failures and the GitHub API, applies the fixed limits below and keeps one issue open while
 * any of them is exceeded. No LLM and no write to devflow-cloud. A failed or malformed read fails the job: missing data is never reported as healthy.
 */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const ISSUE_TITLE = "Autodiagnóstico do MCP: limites ultrapassados";
export const LIMITS = Object.freeze({
  windowDays: 7,
  minReviewed: 5,
  minFirstRoundRate: 0.5,
  minRuns: 3,
  minFailures: 2, // one failure can be a race, such as a PR head moving during auto-merge
  maxFailureRate: 0.3,
  stalePrDays: 3,
  staleDraftDays: 3,
});
const BOT = "github-actions[bot]";
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const DAY_MS = 86_400_000;
const MAX_DATE_MS = 8.64e15; // beyond it toISOString throws
const PAGE = 100;
const MAX_PAGES = 10;
const TIMEOUT_MS = 20_000;

/** An error this script worded itself. Any other message may carry a server response and is not logged. */
class HealthError extends Error {}

export function safeMessage(error) {
  if (error instanceof HealthError) return error.message;
  if (!(error instanceof Error)) return "unknown error";
  return Number.isInteger(error.code) ? `${error.name} (${error.code})` : error.name;
}

const percent = (rate) => `${Math.round(rate * 100)}%`;

function agentFindings(stats) {
  return stats
    .filter((s) => s.tasksReviewed >= LIMITS.minReviewed && s.firstRoundApprovalRate < LIMITS.minFirstRoundRate)
    .map((s) => `\`${s.agent}\`: ${percent(s.firstRoundApprovalRate)} de aprovação na 1ª rodada em ${s.tasksReviewed} revisões`);
}

/** Pull request runs are left out: a red CI on a branch is the check doing its job. */
function failingWorkflows(runs, now) {
  const byName = new Map();
  for (const run of runs) {
    if (now - Date.parse(run.created_at) > LIMITS.windowDays * DAY_MS) continue; // the API filters by whole days
    if (run.event === "pull_request" || run.status !== "completed") continue;
    const { total, failures } = byName.get(run.name) ?? { total: 0, failures: [] };
    byName.set(run.name, { total: total + 1, failures: FAILED.has(run.conclusion) ? [...failures, run] : failures });
  }
  return [...byName]
    .filter(([, { total, failures }]) => total >= LIMITS.minRuns && failures.length >= LIMITS.minFailures && failures.length / total > LIMITS.maxFailureRate)
    .map(([name, { total, failures }]) => ({ name, total, failures }));
}

/** The cause line is read by src/superai/health.ts, which turns the finding into material for Hermes. */
function workflowFindings(runs, now, causes) {
  return failingWorkflows(runs, now).map(({ name, total, failures }) => {
    const cause = causes.has(name) ? `\n  - causa: ${causes.get(name)}` : "";
    return `workflow "${name}": ${failures.length} de ${total} execuções falharam em ${LIMITS.windowDays} dias${cause}`;
  });
}

/** The first failed step of the latest failure of each reported workflow; a job that never started has none. */
export async function failedSteps(api, runs, now) {
  const causes = new Map();
  for (const { name, failures } of failingWorkflows(runs, now)) {
    const latest = failures.reduce((a, b) => (Date.parse(b.created_at) > Date.parse(a.created_at) ? b : a));
    const jobs = await api.list(`/actions/runs/${latest.id}/jobs?filter=latest`, "jobs");
    const failed = jobs.flatMap((job) => (job.steps ?? []).filter((step) => FAILED.has(step.conclusion)).map((step) => `job "${job.name}", passo "${step.name}"`));
    if (failed.length > 0) causes.set(name, failed[0]);
  }
  return causes;
}

function pullFindings(pulls, now) {
  return pulls
    .filter((pr) => !pr.draft && now - Date.parse(pr.updated_at) > LIMITS.stalePrDays * DAY_MS)
    .map((pr) => `PR #${pr.number}: sem atividade há ${Math.floor((now - Date.parse(pr.updated_at)) / DAY_MS)} dias`);
}

function draftFindings(drafts, now) {
  const stale = drafts.filter((d) => now - d.waitingSince > LIMITS.staleDraftDays * DAY_MS).length;
  return stale === 0 ? [] : [`rascunhos de aprendizado: ${stale} sem veredito há mais de ${LIMITS.staleDraftDays} dias`];
}

const INDEX_REASONS = new Map([["workers_ai_quota", "cota diária do Workers AI esgotada"], ["other", "motivo em `index_status` ou nos logs do Worker"]]);
const SCAN_REASONS = new Map([["models_unavailable", "nenhum modelo respondeu"], ["interrupted", "interrompida antes de terminar"], ["other", "motivo no painel `/superai`"]]);

function pipelineFindings({ indexing, skillScan }) {
  const findings = [];
  if (indexing !== null) {
    const commit = indexing.lastCommitSha === null ? "" : `, a última no commit ${indexing.lastCommitSha.slice(0, 7)}`;
    findings.push(`indexação: ${indexing.failedRuns} com erro${commit} (${INDEX_REASONS.get(indexing.reason)}); rode \`trigger_reindex\` (incremental)`);
  }
  if (skillScan !== null) {
    findings.push(`varredura de skills: a última, de ${new Date(skillScan.startedAt).toISOString().slice(0, 16).replace("T", " ")} UTC, falhou (${SCAN_REASONS.get(skillScan.reason)})`);
  }
  return findings;
}

export function diagnose({ stats, runs, pulls, drafts = [], causes = new Map(), pipeline = { indexing: null, skillScan: null } }, now) {
  return [...agentFindings(stats), ...workflowFindings(runs, now, causes), ...pullFindings(pulls, now), ...draftFindings(drafts, now), ...pipelineFindings(pipeline)];
}

/** Opens, updates or closes the single issue; an unchanged diagnosis writes nothing. */
export async function syncIssue(api, findings) {
  const issues = await api.list("/issues?state=open");
  const open = issues.find((i) => i.title === ISSUE_TITLE && i.user?.login === BOT && !i.pull_request);
  if (findings.length === 0) {
    if (!open) return "healthy";
    await api.send("PATCH", `/issues/${open.number}`, { state: "closed", state_reason: "completed" });
    return "closed";
  }
  const body = findings.map((f) => `- ${f}`).join("\n");
  if (!open) {
    await api.send("POST", "/issues", { title: ISSUE_TITLE, body });
    return "opened";
  }
  if (open.body === body) return "unchanged";
  await api.send("PATCH", `/issues/${open.number}`, { body });
  return "updated";
}

export function githubApi({ repo, token, request = fetch }) {
  const call = async (method, path, body) => {
    const response = await request(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new HealthError(`GitHub ${method} ${path.split("?")[0]} returned ${response.status}`);
    return response.json();
  };
  return {
    send: call,
    async list(path, key) {
      const items = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const data = await call("GET", `${path}&per_page=${PAGE}&page=${page}`);
        const batch = key === undefined ? data : data[key];
        items.push(...batch);
        if (batch.length < PAGE) return items;
      }
      // GitHub stops at 1000 filtered runs, so a full last page cannot be told from a cut list.
      throw new HealthError(`GitHub GET ${path.split("?")[0]} reached ${MAX_PAGES * PAGE} items`);
    },
  };
}

function validStats(s) {
  if (typeof s?.agent !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(s.agent)) return false;
  if (!Number.isSafeInteger(s.tasksReviewed) || s.tasksReviewed < 0) return false;
  return s.tasksReviewed === 0 ? s.firstRoundApprovalRate === null : s.firstRoundApprovalRate >= 0 && s.firstRoundApprovalRate <= 1 && s.firstRoundApprovalRate !== null;
}

/** One query per day: GitHub cuts a filtered list at 1000 runs, and PR checks alone could fill a week. */
export async function readRuns(api, now) {
  const days = Array.from({ length: LIMITS.windowDays + 1 }, (_, i) => new Date(now - i * DAY_MS).toISOString().slice(0, 10));
  return (await Promise.all(days.map((day) => api.list(`/actions/runs?created=${day}`, "workflow_runs")))).flat();
}

async function readTool(client, name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: TIMEOUT_MS });
  if (result.isError || result.content?.[0]?.type !== "text") throw new HealthError(`${name} failed`);
  return JSON.parse(result.content[0].text);
}

/** include_own: the token is of the family that writes the drafts, which the default list hides. */
export async function readLearningDrafts(client) {
  const drafts = await readTool(client, "list_learning_reviews", { limit: PAGE, include_own: true });
  if (!Array.isArray(drafts) || !drafts.every((d) => Number.isSafeInteger(d?.waitingSince))) throw new HealthError("list_learning_reviews returned an unexpected answer");
  return drafts;
}

function validPipeline(p) {
  const { indexing, skillScan } = p ?? {};
  const indexingOk = indexing === null || (Number.isSafeInteger(indexing?.failedRuns) && indexing.failedRuns > 0 && INDEX_REASONS.has(indexing.reason)
    && (indexing.lastCommitSha === null || /^[0-9a-f]{40}$/.test(indexing.lastCommitSha)));
  const scanOk = skillScan === null || (Number.isSafeInteger(skillScan?.startedAt) && Math.abs(skillScan.startedAt) <= MAX_DATE_MS && SCAN_REASONS.has(skillScan.reason));
  return indexingOk && scanOk;
}

export async function readPipelineFailures(client) {
  const pipeline = await readTool(client, "pipeline_failures", {});
  if (!validPipeline(pipeline)) throw new HealthError("pipeline_failures returned an unexpected answer");
  return pipeline;
}

export async function readAgentStats(client) {
  const stats = await readTool(client, "agent_stats", {});
  if (!Array.isArray(stats) || stats.length === 0 || !stats.every(validStats)) throw new HealthError("agent_stats returned an unexpected answer");
  return stats;
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new HealthError(`${name} is not set`);
  return value;
}

async function main() {
  const api = githubApi({ repo: required("GITHUB_REPOSITORY"), token: required("GITHUB_TOKEN") });
  const token = required("DEVFLOW_MCP_TOKEN");
  const client = new Client({ name: "devflow-mcp-health", version: "1.0.0" });
  const now = Date.now();
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(required("DEVFLOW_MCP_URL")), {
      requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
    }), { timeout: TIMEOUT_MS });
    const [stats, drafts, pipeline, runs, pulls] = await Promise.all([
      readAgentStats(client),
      readLearningDrafts(client),
      readPipelineFailures(client),
      readRuns(api, now),
      api.list("/pulls?state=open"),
    ]);
    const findings = diagnose({ stats, runs, pulls, drafts, pipeline, causes: await failedSteps(api, runs, now) }, now);
    const outcome = process.env.DRY_RUN === "true" ? "dry run" : await syncIssue(api, findings);
    const lines = findings.length === 0 ? ["Nenhum limite ultrapassado."] : findings.map((f) => `- ${f}`);
    const summary = [`Famílias: ${stats.length}. Execuções: ${runs.length}. PRs abertos: ${pulls.length}. Issue: ${outcome}.`, "", ...lines, ""].join("\n");
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } finally {
    await client.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`MCP health check failed: ${safeMessage(error)}`);
    process.exitCode = 1;
  });
}
