/**
 * Automatic correction of a failed production deploy (workflow_run webhook). The task goes to the
 * project of the merged PR and follows the normal claim, review and merge flow. Its text is written
 * here: a commit message or log is never copied into something an agent will read as its task.
 */
import { logger } from "../logger";
import { ServiceError } from "./errors";
import { openNotice, resolveNotice } from "./operator-notices";
import { getAgentProfile, rebalanceTask, routingAvailable } from "./rebalancer";
import { MAX_TASKS_PER_PROJECT, rootAgent, type WorkflowEnv } from "./workflow";

const log = logger.child({ component: "deploy-failures" });

/** Corrections created between two successful deploys, whatever tasks they came from. */
export const MAX_DEPLOY_CORRECTIONS = 3;
const NOTICE = "deploy_failed";
/** Failures no later deploy has fixed. */
const OPEN = "run_id > (SELECT last_success_run_id FROM deploy_state)";
/** GitHub ends a squash title with the PR number, and starts a merge commit with it. */
const MERGED_PR = /^Merge pull request #(\d+) |\(#(\d+)\)$/;

export interface DeployRun {
  readonly id: number;
  readonly headSha: string;
  readonly commitMessage: string;
}

export interface DeployFailure {
  readonly deploy: "failed";
  /** Number of the correction created by this event in its project; null when none was created. */
  readonly correctionTask: number | null;
}

type Source = { project_id: number; owner: string | null };

/** The task whose PR was merged by this commit, if any. */
async function sourceTask(env: WorkflowEnv, repoUrl: string, run: DeployRun): Promise<Source | null> {
  const match = MERGED_PR.exec(run.commitMessage.split(/\r?\n/, 1)[0] ?? "");
  const number = match?.[1] ?? match?.[2];
  if (number === undefined) return null;
  return env.DB.prepare(
    "SELECT project_id, COALESCE(implemented_by, assignee) AS owner FROM tasks WHERE lower(pr_url) = lower(?1) ORDER BY id DESC LIMIT 1",
  ).bind(`${repoUrl}/pull/${number}`).first<Source>();
}

/**
 * Records the failure once per commit. Changes no row for a repeated event or one that arrives after
 * a newer success; a commit that failed, was deployed and fails again counts as a new failure.
 */
function recordFailure(env: WorkflowEnv, run: DeployRun, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO deploy_failures (head_sha, run_id, created_at)
     SELECT ?1, ?2, ?3 WHERE ?2 > (SELECT last_success_run_id FROM deploy_state)
     ON CONFLICT (head_sha) DO UPDATE SET run_id = excluded.run_id, corrected = 0, task_id = NULL, created_at = excluded.created_at
      WHERE deploy_failures.run_id <= (SELECT last_success_run_id FROM deploy_state)`,
  ).bind(run.headSha, run.id, now);
}

/** One transaction: the commit is recorded once and creates at most one correction, within the limit. */
async function createCorrection(env: WorkflowEnv, source: Source, repoUrl: string, run: DeployRun, now: number): Promise<{ id: number; seq: number } | null> {
  const short = run.headSha.slice(0, 7);
  const description =
    `O deploy de produção do commit ${run.headSha} falhou. Log: ${repoUrl}/actions/runs/${run.id}\n\n` +
    "Descubra a causa no log e corrija em branch própria e PR. Se a causa estiver fora do código (credencial, cota ou indisponibilidade de serviço), " +
    "não altere código: conclua como BLOCKED explicando o que o operador precisa fazer.";
  const acceptance = ["Causa da falha identificada no relatório", "Correção em PR com CI verde, sem desativar testes nem etapas do deploy"];
  const [, inserted] = await env.DB.batch<{ id: number; seq_num: number }>([
    recordFailure(env, run, now),
    env.DB.prepare(
      `INSERT INTO tasks (project_id, seq_num, title, description, kind, weight, assignee, acceptance_json, verify_cmd,
                          auto_created_from_deploy_failure, deploy_attempt)
       SELECT ?1, (SELECT COALESCE(MAX(seq_num), 0) + 1 FROM tasks WHERE project_id = ?1), ?2, ?3, 'build', 'heavy', ?4, ?5, 'npm test', 1,
              (SELECT COUNT(*) + 1 FROM deploy_failures WHERE corrected = 1 AND ${OPEN})
        WHERE changes() > 0
          AND (SELECT COUNT(*) FROM deploy_failures WHERE corrected = 1 AND ${OPEN}) < ?6
          AND NOT EXISTS (SELECT 1 FROM deploy_failures f JOIN tasks t ON t.id = f.task_id WHERE f.${OPEN} AND t.status <> 'COMPLETE')
          AND (SELECT COUNT(*) FROM tasks WHERE project_id = ?1) < ?7
       RETURNING id, seq_num`,
    ).bind(
      source.project_id, `Corrigir falha no deploy de ${short}`, description, source.owner === null ? null : rootAgent(source.owner),
      JSON.stringify(acceptance), MAX_DEPLOY_CORRECTIONS, MAX_TASKS_PER_PROJECT,
    ),
    env.DB.prepare("UPDATE deploy_failures SET corrected = 1, task_id = last_insert_rowid() WHERE head_sha = ?1 AND changes() > 0").bind(run.headSha),
  ]);
  const task = inserted?.results[0];
  return task === undefined ? null : { id: task.id, seq: task.seq_num };
}

/** Hands the correction to an available family; without one it waits for its owner's quota. */
async function routeCorrection(env: WorkflowEnv, taskId: number, owner: string | null): Promise<void> {
  const profile = owner === null ? null : await getAgentProfile(env, rootAgent(owner));
  if (profile !== null && routingAvailable(profile) && profile.tier === "heavy") return;
  try {
    await rebalanceTask(env, { task_id: taskId });
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== "conflict") throw error;
    log.warn("deploy.correction_waiting", { taskId, error });
  }
}

async function noticeMessage(env: WorkflowEnv, repoUrl: string, run: DeployRun): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(corrected), 0) AS corrections, MAX(head_sha = ?1) AS open,
            MAX(CASE WHEN task_id IS NOT NULL AND (SELECT status FROM tasks WHERE id = task_id) <> 'COMPLETE' THEN 1 ELSE 0 END) AS correcting
       FROM deploy_failures WHERE ${OPEN}`,
  ).bind(run.headSha).first<{ corrections: number; open: number | null; correcting: number | null }>();
  // Recovered meanwhile, or a repeated event of an old failure.
  if (row === null || row.open !== 1) return null;
  const next = row.correcting === 1
    ? `Há uma tarefa de correção aberta (${row.corrections} de ${MAX_DEPLOY_CORRECTIONS})`
    : row.corrections >= MAX_DEPLOY_CORRECTIONS
      ? `O limite de ${MAX_DEPLOY_CORRECTIONS} correções automáticas foi atingido: a correção depende do operador`
      : "Nenhuma tarefa de correção foi criada: a correção depende do operador";
  return `O deploy de produção do commit ${run.headSha.slice(0, 7)} falhou. ${next}. Log: ${repoUrl}/actions/runs/${run.id}`;
}

export async function recordDeployFailure(env: WorkflowEnv, run: DeployRun, now = Date.now()): Promise<DeployFailure> {
  const repoUrl = `https://github.com/${env.GITHUB_REPO_OWNER}/${env.GITHUB_REPO_NAME}`;
  const source = await sourceTask(env, repoUrl, run);
  let correction: { id: number; seq: number } | null = null;
  if (source === null) {
    await recordFailure(env, run, now).run();
  } else {
    correction = await createCorrection(env, source, repoUrl, run, now);
  }
  // The notice comes before routing: the operator hears about the failure even if routing breaks.
  const message = await noticeMessage(env, repoUrl, run);
  if (message !== null) await openNotice(env, NOTICE, message, now).run();
  if (correction !== null) await routeCorrection(env, correction.id, source?.owner ?? null);
  log.warn("deploy.failed", { headSha: run.headSha, runId: run.id, correctionTaskId: correction?.id ?? null });
  return { deploy: "failed", correctionTask: correction?.seq ?? null };
}

/** Ends the failures up to this run and closes corrections nobody started: there is nothing left to fix. */
export async function recordDeploySuccess(env: WorkflowEnv, run: DeployRun, now = Date.now()): Promise<{ readonly deploy: "recovered" | "ok" }> {
  const [fixed] = await env.DB.batch<{ head_sha: string }>([
    env.DB.prepare(`SELECT head_sha FROM deploy_failures WHERE ${OPEN} AND run_id <= ?1 LIMIT 1`).bind(run.id),
    env.DB.prepare(
      `UPDATE tasks SET status = 'COMPLETE', report = ?2, updated_at = ?3
        WHERE status = 'PENDING' AND claimed_by IS NULL AND pr_url IS NULL
          AND id IN (SELECT task_id FROM deploy_failures WHERE ${OPEN} AND run_id <= ?1)`,
    ).bind(run.id, `Encerrada pelo sistema sem correção: o deploy do commit ${run.headSha.slice(0, 7)} concluiu com sucesso antes de alguém iniciar a tarefa.`, now),
    env.DB.prepare("UPDATE deploy_state SET last_success_run_id = ?1 WHERE last_success_run_id < ?1").bind(run.id),
  ]);
  if ((fixed?.results.length ?? 0) === 0) return { deploy: "ok" };
  const open = await env.DB.prepare(`SELECT 1 AS n FROM deploy_failures WHERE ${OPEN} LIMIT 1`).first();
  if (open === null) await resolveNotice(env, NOTICE, now).run();
  log.info("deploy.recovered", { headSha: run.headSha, runId: run.id });
  return { deploy: "recovered" };
}
