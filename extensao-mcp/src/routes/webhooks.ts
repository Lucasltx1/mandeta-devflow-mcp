import { githubPullRequestUrl } from "../services/github.ts";
import { scheduleTaskDispatches } from "../services/dispatch.ts";
import type { WorkerEnv } from "../types";
import { completeImplementation } from "./tasks.ts";

const reviewActions = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function handleGitHubWebhook(
  request: Request, env: WorkerEnv, ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  const secret = env.GITHUB_WEBHOOK_SECRET;
  if (!secret) return Response.json({ error: "Webhook unavailable" }, { status: 503 });

  const signature = /^sha256=([0-9a-f]{64})$/i.exec(request.headers.get("X-Hub-Signature-256") ?? "");
  if (!signature) return Response.json({ error: "Invalid signature" }, { status: 401 });
  const bytes = new Uint8Array(32);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(signature[1].slice(i * 2, i * 2 + 2), 16);
  }
  const body = await request.arrayBuffer();
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  );
  if (!await crypto.subtle.verify("HMAC", key, bytes, body)) {
    return Response.json({ error: "Invalid signature" }, { status: 401 });
  }
  if (request.headers.get("X-GitHub-Event") !== "pull_request") {
    return Response.json({ status: "ignored" }, { status: 202 });
  }

  let payload: Record<string, unknown> | null;
  try {
    payload = asObject(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body)));
  } catch {
    payload = null;
  }
  const pullRequest = asObject(payload?.pull_request);
  const prUrl = githubPullRequestUrl(pullRequest?.html_url);
  if (!prUrl || typeof payload?.action !== "string" || typeof pullRequest?.draft !== "boolean") {
    return Response.json({ error: "Invalid pull request payload" }, { status: 400 });
  }
  if (!reviewActions.has(payload.action) || pullRequest.draft) {
    return Response.json({ status: "ignored" }, { status: 202 });
  }

  // Only a PR URL already linked by a trusted caller may select a task.
  const { results } = await env.DB.prepare("SELECT id FROM tasks WHERE pr_url = ? LIMIT 2")
    .bind(prUrl).all<{ id: string }>();
  if (results.length !== 1) return Response.json({ status: "ignored" }, { status: 202 });
  const { id } = results[0];
  return completeImplementation(env.DB, id, prUrl, undefined, () => scheduleTaskDispatches(ctx, env, id));
}
