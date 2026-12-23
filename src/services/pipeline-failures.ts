/**
 * Background work that failed and still needs someone: index runs and the daily skill scan. Read by
 * scripts/mcp-health.mjs, which writes a public issue, so an error is returned as a class and never
 * as its raw message.
 */
const INTERRUPTED_AFTER_MS = 60 * 60_000;
/** Workers AI answers this code when the account's daily free allocation is used up. */
const QUOTA_ERROR = /\b4006\b.*\bneurons\b/s;

export interface PipelineFailures {
  /**
   * Failed index runs with no successful manual reindex after them. A later webhook run repairs
   * nothing: it indexes only the files of its own push.
   */
  readonly indexing: {
    readonly failedRuns: number;
    readonly lastCommitSha: string | null;
    readonly lastFailedAt: number;
    readonly reason: "workers_ai_quota" | "other";
  } | null;
  /** The latest skill scan, when it failed or never recorded an outcome. */
  readonly skillScan: {
    readonly startedAt: number;
    readonly reason: "models_unavailable" | "interrupted" | "other";
  } | null;
}

type FailedRun = { failed: number; commit_sha: string | null; error_message: string | null; at: number };
type Scan = { outcome: string | null; detail: string | null; started_at: number };

function scanReason(scan: Scan): "models_unavailable" | "interrupted" | "other" {
  if (scan.outcome === null || scan.detail === "interrupted") return "interrupted";
  return scan.detail === "LlmUnavailableError" ? "models_unavailable" : "other";
}

export async function pipelineFailures(env: { readonly DB: D1Database }, now = Date.now()): Promise<PipelineFailures> {
  const [runs, scans] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COUNT(*) OVER () AS failed, commit_sha, error_message, COALESCE(finished_at, started_at) AS at FROM sync_runs
        WHERE status = 'error'
          AND id > COALESCE((SELECT MAX(id) FROM sync_runs WHERE "trigger" = 'manual' AND status = 'done'), 0)
        ORDER BY id DESC LIMIT 1`,
    ),
    // A scan still running says nothing yet, so the one before it counts.
    env.DB.prepare(
      "SELECT outcome, detail, started_at FROM skill_scans WHERE outcome IS NOT NULL OR started_at <= ?1 ORDER BY id DESC LIMIT 1",
    ).bind(now - INTERRUPTED_AFTER_MS),
  ]);
  const run = runs?.results[0] as FailedRun | undefined;
  const scan = scans?.results[0] as Scan | undefined;
  return {
    indexing: run === undefined ? null : {
      failedRuns: run.failed,
      lastCommitSha: run.commit_sha,
      lastFailedAt: run.at,
      reason: QUOTA_ERROR.test(run.error_message ?? "") ? "workers_ai_quota" : "other",
    },
    skillScan: scan === undefined || (scan.outcome !== null && scan.outcome !== "failed")
      ? null
      : { startedAt: scan.started_at, reason: scanReason(scan) },
  };
}
