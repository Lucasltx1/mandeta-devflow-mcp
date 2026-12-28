/**
 * POST /webhooks/github (docs/SPEC.md "Endpoints").
 *
 * 1. Verifies `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with GITHUB_WEBHOOK_SECRET) in
 *    constant time via WebCrypto; missing/invalid signature → 401, before any parsing.
 * 2. `ping` → 200. Events other than `push` and `workflow_run` → 202 ignored.
 * 3. `push` to the configured repository's default branch: collapses added/modified/removed files
 *    across commits (last action per path wins), records a `sync_runs` row (trigger=webhook) and
 *    publishes IndexJobMessage batches to INDEX_QUEUE.
 * 4. `workflow_run` of a production deploy: a failure creates a correction task, a success ends it.
 */
import { ConfigError, requireSecret, requireVar } from "../env";
import { logger } from "../logger";
import { recordDeployFailure, recordDeploySuccess } from "../services/deploy-failures";
import { activateSkillsFromPush, type SkillFileReader } from "../services/skills";
import { indexableFileRequests, validateRepoPath } from "./client";
import { GitHubInputError, type IndexJobMessage } from "./types";

export const SIGNATURE_HEADER = "X-Hub-Signature-256";
export const MAX_WEBHOOK_BYTES = 10 * 1024 * 1024;
/**
 * GitHub calls one queue message may plan. Workers Free allows 50 subrequests per invocation, and
 * the consumer runs one message per invocation (wrangler.jsonc max_batch_size = 1). In production,
 * runs planned at up to 40 calls passed at once, 45-48 only after retries, and 52 or more never
 * did: 35 leaves room for the client's own GET retries.
 */
export const GITHUB_CALLS_PER_MESSAGE = 35;
/** GitHub lists at most this many commits in a push payload; a push at the cap may hide paths. */
export const MAX_PUSH_COMMITS = 2048;
const QUEUE_BATCH_LIMIT = 100;
const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;

const log = logger.child({ component: "github.webhook" });
const encoder = new TextEncoder();

export interface WebhookEnv {
  readonly GITHUB_WEBHOOK_SECRET?: string;
  readonly GITHUB_REPO_OWNER: string;
  readonly GITHUB_REPO_NAME: string;
  readonly GITHUB_DEFAULT_BRANCH: string;
  readonly DB: D1Database;
  readonly INDEX_QUEUE: Queue<IndexJobMessage>;
}

interface PushCommit {
  readonly added?: unknown;
  readonly modified?: unknown;
  readonly removed?: unknown;
}

interface PushPayload {
  readonly ref?: unknown;
  readonly after?: unknown;
  readonly deleted?: unknown;
  readonly repository?: { readonly full_name?: unknown } | null;
  readonly commits?: unknown;
}

export interface FileChanges {
  readonly upserts: string[];
  readonly deletes: string[];
}

function json(status: number, data: unknown, error: string | null = null): Response {
  return new Response(JSON.stringify({ success: error === null, data, error }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

const DEPLOY_WORKFLOWS: ReadonlySet<unknown> = new Set([".github/workflows/deploy.yml", ".github/workflows/recover-deploy.yml"]);
/** What starts a deploy. A fork's pull_request run could copy the workflow path and the branch name. */
const DEPLOY_EVENTS: ReadonlySet<unknown> = new Set(["push", "repository_dispatch", "workflow_dispatch"]);
const DEPLOY_FAILURES: ReadonlySet<unknown> = new Set(["failure", "timed_out", "startup_failure"]);

interface WorkflowRunPayload {
  readonly action?: unknown;
  readonly repository?: { readonly full_name?: unknown } | null;
  readonly workflow_run?: {
    readonly id?: unknown;
    readonly path?: unknown;
    readonly event?: unknown;
    readonly head_branch?: unknown;
    readonly head_sha?: unknown;
    readonly conclusion?: unknown;
    readonly head_commit?: { readonly message?: unknown } | null;
  } | null;
}

async function handleWorkflowRun(env: WebhookEnv, payload: WorkflowRunPayload): Promise<Response> {
  const repo = `${requireVar(env, "GITHUB_REPO_OWNER")}/${requireVar(env, "GITHUB_REPO_NAME")}`;
  const fullName = payload.repository?.full_name;
  if (typeof fullName !== "string" || fullName.toLowerCase() !== repo.toLowerCase()) return json(202, { ignored: "repository_mismatch" });
  const run = payload.workflow_run;
  if (payload.action !== "completed" || !run || !DEPLOY_WORKFLOWS.has(run.path) || !DEPLOY_EVENTS.has(run.event) ||
      run.head_branch !== requireVar(env, "GITHUB_DEFAULT_BRANCH")) {
    return json(202, { ignored: "not_a_production_deploy" });
  }
  const failed = DEPLOY_FAILURES.has(run.conclusion);
  if (!failed && run.conclusion !== "success") return json(202, { ignored: "no_deploy_result" });
  if (typeof run.id !== "number" || !Number.isSafeInteger(run.id) || run.id <= 0 || typeof run.head_sha !== "string" || !/^[0-9a-f]{40}$/i.test(run.head_sha)) {
    return json(400, null, "invalid_payload");
  }
  const message = run.head_commit?.message;
  const deploy = { id: run.id, headSha: run.head_sha.toLowerCase(), commitMessage: typeof message === "string" ? message : "" };
  return json(202, failed ? await recordDeployFailure(env, deploy) : await recordDeploySuccess(env, deploy));
}

/** Constant-time check of `sha256=<hex>` against HMAC-SHA256(secret, body). */
export async function verifyWebhookSignature(
  secret: string,
  body: ArrayBuffer | Uint8Array,
  header: string | null,
): Promise<boolean> {
  if (header === null) return false;
  const match = SIGNATURE_RE.exec(header.trim());
  if (match === null) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  return crypto.subtle.verify("HMAC", key, hexToBytes(match[1] ?? ""), body);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Replays commits in order so the last action per path wins (rename = removed + added). */
export function collectFileChanges(commits: readonly PushCommit[]): FileChanges {
  const actions = new Map<string, "upsert" | "delete">();
  const apply = (paths: string[], action: "upsert" | "delete"): void => {
    for (const raw of paths) {
      try {
        actions.set(validateRepoPath(raw), action);
      } catch (error) {
        if (!(error instanceof GitHubInputError)) throw error;
        log.warn("webhook.path_skipped", { reason: error.message });
      }
    }
  };
  for (const commit of commits) {
    apply(stringList(commit.removed), "delete");
    apply([...stringList(commit.added), ...stringList(commit.modified)], "upsert");
  }
  const upserts: string[] = [];
  const deletes: string[] = [];
  for (const [path, action] of actions) (action === "upsert" ? upserts : deletes).push(path);
  return { upserts, deletes };
}

/**
 * Splits changes into queue messages of at most GITHUB_CALLS_PER_MESSAGE planned GitHub calls. The
 * cost depends on each path's depth, so a fixed number of files would not bound it. A path that
 * alone exceeds the budget gets its own message.
 */
export function buildIndexJobs(syncRunId: number, commitSha: string, changes: FileChanges): IndexJobMessage[] {
  const items: { path: string; del: boolean }[] = [
    ...changes.upserts.map((path) => ({ path, del: false })),
    ...changes.deletes.map((path) => ({ path, del: true })),
  ];
  const chunks: (typeof items)[] = [];
  let planned = 0;
  for (const item of items) {
    const cost = indexableFileRequests(item.path);
    const current = chunks[chunks.length - 1];
    if (current === undefined || planned + cost > GITHUB_CALLS_PER_MESSAGE) {
      chunks.push([item]);
      planned = cost;
    } else {
      current.push(item);
      planned += cost;
    }
  }
  return chunks.map((chunk) => ({
    type: "index_files",
    syncRunId,
    commitSha,
    upserts: chunk.filter((c) => !c.del).map((c) => c.path),
    deletes: chunk.filter((c) => c.del).map((c) => c.path),
  }));
}

async function readBody(request: Request): Promise<ArrayBuffer | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BYTES) return null;
  const body = await request.arrayBuffer();
  return body.byteLength > MAX_WEBHOOK_BYTES ? null : body;
}

async function enqueuePush(env: WebhookEnv, commitSha: string, changes: FileChanges, truncated: boolean): Promise<Response> {
  const filesTotal = changes.upserts.length + changes.deletes.length;
  const run = await env.DB.prepare(
    `INSERT INTO sync_runs ("trigger", commit_sha, status, files_total) VALUES ('webhook', ?1, 'queued', ?2) RETURNING id`,
  )
    .bind(commitSha, filesTotal)
    .first<{ id: number }>();
  if (run === null) throw new Error("sync_runs insert returned no row");

  const jobs = buildIndexJobs(run.id, commitSha, changes);
  try {
    for (let i = 0; i < jobs.length; i += QUEUE_BATCH_LIMIT) {
      await env.INDEX_QUEUE.sendBatch(jobs.slice(i, i + QUEUE_BATCH_LIMIT).map((body) => ({ body })));
    }
  } catch (error) {
    log.error("webhook.enqueue_failed", { syncRunId: run.id, error });
    await env.DB.prepare(
      "UPDATE sync_runs SET status = 'error', error_message = ?1, finished_at = ?2 WHERE id = ?3",
    )
      .bind("failed to enqueue index jobs", Date.now(), run.id)
      .run();
    return json(502, { syncRunId: run.id }, "enqueue_failed");
  }

  log.info("webhook.push_enqueued", {
    syncRunId: run.id,
    commitSha,
    upserts: changes.upserts.length,
    deletes: changes.deletes.length,
    messages: jobs.length,
  });
  return json(202, {
    syncRunId: run.id,
    commitSha,
    upserts: changes.upserts.length,
    deletes: changes.deletes.length,
    messages: jobs.length,
    ...(truncated ? { truncated: true } : {}),
  });
}

/**
 * Skill activation (task 19) runs on every push to the default branch, so an approved skill whose
 * activation failed earlier is reconciled. It never blocks indexing: failures are only logged.
 */
/** False when a skill could not be checked (logged); without `files` there is nothing to check. */
async function activateSkills(
  env: WebhookEnv, files: SkillFileReader | undefined, commitSha: string, changes: FileChanges, reconcileAll: boolean,
): Promise<boolean> {
  if (files === undefined) return true;
  try {
    const result = await activateSkillsFromPush(env, files, commitSha, changes, { reconcileAll });
    log.info("webhook.skills", { commitSha, ...result });
    if (result.failed.length > 0) log.error("webhook.skills_check_failed", { commitSha, failed: result.failed });
    return result.failed.length === 0;
  } catch (error) {
    log.error("webhook.skills_failed", { commitSha, error });
    return false;
  }
}

/** Keeps work running after the response (ctx.waitUntil in the Worker). */
export type Defer = (work: Promise<unknown>) => void;
/** Enqueues an incremental reindex of the default branch from its tree (truncated pushes). */
/** Re-enqueues indexing from main's tree; `treeTruncated` means GitHub listed only part of it. */
export type Reconcile = () => Promise<{ readonly treeTruncated?: boolean }>;

async function handlePush(
  env: WebhookEnv, payload: PushPayload, skillFiles?: SkillFileReader, defer?: Defer, reconcile?: Reconcile,
): Promise<Response> {
  const owner = requireVar(env, "GITHUB_REPO_OWNER");
  const repo = requireVar(env, "GITHUB_REPO_NAME");
  const defaultBranch = requireVar(env, "GITHUB_DEFAULT_BRANCH");

  const fullName = typeof payload.repository?.full_name === "string" ? payload.repository.full_name : "";
  if (fullName.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    log.warn("webhook.repository_mismatch", { fullName });
    return json(202, { ignored: "repository_mismatch" });
  }
  if (payload.ref !== `refs/heads/${defaultBranch}`) return json(202, { ignored: "not_default_branch" });
  if (payload.deleted === true) return json(202, { ignored: "branch_deleted" });
  if (typeof payload.after !== "string" || !/^[0-9a-f]{40}$/i.test(payload.after)) {
    return json(400, null, "invalid_payload");
  }

  const commits = Array.isArray(payload.commits) ? (payload.commits as PushCommit[]) : [];
  const commitSha = payload.after.toLowerCase();
  const changes = collectFileChanges(commits);
  const truncated = commits.length >= MAX_PUSH_COMMITS;
  // Background work never fails the delivery: it is deferred past the response when possible.
  const background = async (work: Promise<void>): Promise<void> => {
    if (defer === undefined) await work;
    else defer(work);
  };
  const hasChanges = changes.upserts.length > 0 || changes.deletes.length > 0;
  if (!hasChanges && !truncated) return json(202, { ignored: "no_file_changes" });
  // Indexing is enqueued first, so slow or failing skill checks can never lose it.
  const response = hasChanges ? await enqueuePush(env, commitSha, changes, truncated) : json(202, { commitSha, truncated: true });
  if (response.status !== 202) return response;
  if (truncated) {
    // Paths of the commits GitHub left out are unknown: reconcile the whole tree before answering,
    // so a failure shows as a failed delivery that GitHub can redeliver (jobs are idempotent).
    log.warn("webhook.push_truncated", { commitSha, commits: commits.length });
    const tree = await reconcileTree(reconcile, commitSha);
    if (tree !== "ok") return json(502, { commitSha, truncated: true }, tree);
    // Removals hidden by the truncation are only found by checking every active skill: run it now,
    // so a failed check fails the delivery instead of only being logged after the answer.
    if (!(await activateSkills(env, skillFiles, commitSha, changes, true))) {
      return json(502, { commitSha, truncated: true }, "skills_reconcile_failed");
    }
    return response;
  }
  // GitHub expects a quick answer; activation never fails the delivery (activateSkills logs its errors).
  await background(activateSkills(env, skillFiles, commitSha, changes, false).then(() => undefined));
  return response;
}

/** Why the reconcile failed (logged with a manual-reindex hint), or "ok". */
async function reconcileTree(
  reconcile: Reconcile | undefined, commitSha: string,
): Promise<"ok" | "reconcile_failed" | "reconcile_incomplete"> {
  const hint = "run trigger_reindex(mode=incremental)";
  if (reconcile === undefined) {
    log.error("webhook.reconcile_unavailable", { commitSha, hint });
    return "reconcile_failed";
  }
  let result: Awaited<ReturnType<Reconcile>>;
  try {
    result = await reconcile();
  } catch (error) {
    log.error("webhook.reconcile_failed", { commitSha, error, hint });
    return "reconcile_failed";
  }
  if (result.treeTruncated === true) {
    // GitHub listed only part of main's tree: paths deleted in the hidden commits stay indexed.
    log.error("webhook.reconcile_incomplete", { commitSha, hint: "tree too large for one listing; deletions need a manual check" });
    return "reconcile_incomplete";
  }
  log.info("webhook.reconcile_enqueued", { commitSha });
  return "ok";
}

/**
 * `skillFiles` reads main to activate merged skills; without it skills are not activated.
 * With `defer`, activation runs after the response instead of delaying it. `reconcile` runs before
 * the response when GitHub truncated the push's commit list (MAX_PUSH_COMMITS); then every
 * active skill is also checked against main.
 */
export async function handleGithubWebhook(
  request: Request, env: WebhookEnv, skillFiles?: SkillFileReader, defer?: Defer, reconcile?: Reconcile,
): Promise<Response> {
  if (request.method !== "POST") return json(405, null, "method_not_allowed");
  try {
    const secret = requireSecret(env, "GITHUB_WEBHOOK_SECRET");
    const body = await readBody(request);
    if (body === null) return json(413, null, "payload_too_large");

    if (!(await verifyWebhookSignature(secret, body, request.headers.get(SIGNATURE_HEADER)))) {
      log.warn("webhook.invalid_signature", { delivery: request.headers.get("X-GitHub-Delivery") });
      return json(401, null, "invalid_signature");
    }

    const event = request.headers.get("X-GitHub-Event");
    if (event === "ping") return json(200, { pong: true });
    if (event !== "push" && event !== "workflow_run") return json(202, { ignored: `event:${event ?? "unknown"}` });

    let payload: PushPayload;
    try {
      payload = JSON.parse(new TextDecoder().decode(body)) as PushPayload;
    } catch {
      return json(400, null, "invalid_json");
    }
    if (typeof payload !== "object" || payload === null) return json(400, null, "invalid_payload");
    if (event === "workflow_run") return await handleWorkflowRun(env, payload as WorkflowRunPayload);
    return await handlePush(env, payload, skillFiles, defer, reconcile);
  } catch (error) {
    if (error instanceof ConfigError) {
      log.error("webhook.misconfigured", { error });
      return json(500, null, "webhook_not_configured");
    }
    log.error("webhook.failed", { error });
    return json(500, null, "internal_error");
  }
}
