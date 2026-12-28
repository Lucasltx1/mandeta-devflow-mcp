/**
 * Worker entry (docs/SPEC.md "Arquitetura"): routes /mcp, /webhooks/github, /superai/*, /api/agents/* and /v3/orchestrator/*;
 * anything else is 404. Also the INDEX_QUEUE consumer, the super-ai Cron Trigger and the
 * AgentCoordinatorDO and ProviderCircuitDO exports.
 */
import { AGENT_ROUTE_PREFIX, handleAgentRoute, MAX_AGENT_BODY_BYTES } from "./agent-routes";
import { authenticate, authErrorResponse } from "./auth";
import { boundRequestBody, MAX_MCP_BODY_BYTES } from "./body-limit";
import { getCoordinator } from "./do/coordinator";
import type { AppEnv } from "./env";
import { GitHubClient } from "./github/client";
import { handleGithubWebhook } from "./github/webhook";
import { enqueueReindex, handleIndexBatch } from "./indexing/queue-consumer";
import { logger } from "./logger";
import { handleMcpRequest } from "./mcp/server";
import { enforceRateLimit } from "./rate-limit";
import { handleOrchestratorRoute, ORCHESTRATOR_ROUTE_PREFIX } from "./run-routes";
import { isArtifactMaintenanceTime, maintainArtifacts, V3_MAINTENANCE_CRON } from "./services/artifact-maintenance";
import { isWatchTime, watchOrchestrator } from "./services/orchestrator-watch";
import { wakeAgents } from "./services/wake-agents";
import { sweepRuns } from "./services/run-delivery";
import type { CoordinatorApi } from "./services/workflow";
import { handleScheduled, SUPER_AI_CRON } from "./superai/cycle";
import { githubSkillProposer } from "./superai/learning-drafts";
import { handleSuperAiRoute } from "./superai/routes";
import { isSkillScanTime } from "./superai/skill-needs";

export { AgentCoordinatorDO } from "./do/coordinator";
export { ProviderCircuitDO } from "./do/provider-circuit";

const log = logger.child({ component: "router" });

/** Adapts the DO RPC stub to the service-layer interface (RPC results are structured clones). */
export function coordinatorClient(env: Pick<AppEnv, "COORDINATOR_DO">): CoordinatorApi {
  const stub = getCoordinator(env);
  return {
    claimTask: (input) => stub.claimTask(input) as unknown as ReturnType<CoordinatorApi["claimTask"]>,
    heartbeatTask: (input) => stub.heartbeatTask(input) as unknown as ReturnType<CoordinatorApi["heartbeatTask"]>,
    releaseTaskLease: (input) => stub.releaseTaskLease(input) as unknown as ReturnType<CoordinatorApi["releaseTaskLease"]>,
    releaseTaskFileLocks: (input) => stub.releaseTaskFileLocks(input),
    acquireFileLock: (input) => stub.acquireFileLock(input) as unknown as ReturnType<CoordinatorApi["acquireFileLock"]>,
    releaseFileLock: (input) => stub.releaseFileLock(input) as unknown as ReturnType<CoordinatorApi["releaseFileLock"]>,
    listFileLocks: (filter) => stub.listFileLocks(filter ?? {}) as unknown as ReturnType<CoordinatorApi["listFileLocks"]>,
    releaseExpiredLeases: (now, limit) => stub.releaseExpiredLeases(now, limit) as unknown as ReturnType<CoordinatorApi["releaseExpiredLeases"]>,
  };
}

async function route(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/mcp") {
    const auth = await authenticate(request, env);
    if (!auth.ok) return authErrorResponse(auth);
    // This stateless server has no event stream to offer. A GET answered with a stream that ends at
    // once makes clients reconnect without pause; 405 tells them to stop. Checked before the rate
    // limit so that those requests do not use up the credential's budget.
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ success: false, data: null, error: "method_not_allowed" }), {
        status: 405,
        headers: { Allow: "POST", "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    const { principal } = auth;
    const limited = await enforceRateLimit(env.MCP_RATE_LIMITER, principal);
    if (limited !== null) return limited;
    const bounded = await boundRequestBody(request, MAX_MCP_BODY_BYTES);
    if (bounded instanceof Response) return bounded;
    return handleMcpRequest(bounded, {
      env,
      coord: coordinatorClient(env),
      readOnly: principal.kind === "read_only_bearer",
      waitUntil: (work) => ctx.waitUntil(work),
      ...(principal.kind === "agent_bearer" ? { agent: principal.agent } : {}),
    });
  }
  if (pathname === "/webhooks/github") {
    return handleGithubWebhook(
      request,
      env,
      {
        // Built per call: a missing GITHUB_TOKEN only fails skill activation (logged), never the webhook.
        getRawFile: (path, ref, maxBytes) => new GitHubClient(env).getRawFile(path, ref, maxBytes),
        pathExists: (path, ref) => new GitHubClient(env).pathExists(path, ref),
        locks: coordinatorClient(env),
      },
      (work) => ctx.waitUntil(work),
      () => enqueueReindex(env, "incremental"),
    );
  }
  if (pathname === "/superai" || pathname.startsWith("/superai/")) {
    const auth = await authenticate(request, env);
    if (!auth.ok) return authErrorResponse(auth);
    const limited = await enforceRateLimit(env.MCP_RATE_LIMITER, auth.principal);
    if (limited !== null) return limited;
    const bounded = await boundRequestBody(request, MAX_MCP_BODY_BYTES);
    if (bounded instanceof Response) return bounded;
    return handleSuperAiRoute(bounded, env, auth.principal);
  }
  if (pathname.startsWith(AGENT_ROUTE_PREFIX)) {
    const auth = await authenticate(request, env);
    if (!auth.ok) return authErrorResponse(auth);
    const limited = await enforceRateLimit(env.MCP_RATE_LIMITER, auth.principal);
    if (limited !== null) return limited;
    const bounded = await boundRequestBody(request, MAX_AGENT_BODY_BYTES);
    if (bounded instanceof Response) return bounded;
    return handleAgentRoute(bounded, env, coordinatorClient(env), auth.principal);
  }
  if (pathname.startsWith(ORCHESTRATOR_ROUTE_PREFIX)) return handleOrchestratorRoute(request, env);
  return new Response(JSON.stringify({ success: false, data: null, error: "not_found" }), {
    status: 404,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      log.error("request.unhandled", { method: request.method, path: new URL(request.url).pathname, error });
      return new Response(JSON.stringify({ success: false, data: null, error: "internal_error" }), {
        status: 500,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
  },

  async queue(batch, env): Promise<void> {
    await handleIndexBatch(batch, env);
  },

  /** Cron Triggers (wrangler.jsonc `triggers.crons`): V3 maintenance (artifacts and runs), the daily orchestrator check and the 24/7 super-ai cycle. */
  async scheduled(controller, env, ctx): Promise<void> {
    if (controller.cron === V3_MAINTENANCE_CRON) {
      const work = isArtifactMaintenanceTime(controller.scheduledTime) ? maintainArtifacts(env) : sweepRuns(env);
      ctx.waitUntil(work.then(() => undefined));
      // Independent waitUntil: a failed wakeup stays visible and cannot suppress V3 maintenance.
      ctx.waitUntil(wakeAgents(env).then(() => undefined));
      return;
    }
    // Apart from the cycle: neither waits for the other nor hides its failure.
    if (controller.cron === SUPER_AI_CRON && isWatchTime(controller.scheduledTime)) ctx.waitUntil(watchOrchestrator(env).then(() => undefined));
    ctx.waitUntil(handleScheduled(controller.cron, { env, proposeSkill: githubSkillProposer(env), healthGitHub: () => new GitHubClient(env), skillNeeds: () => new GitHubClient(env), skillScanSlot: isSkillScanTime(controller.scheduledTime) }).then(() => undefined));
  },
} satisfies ExportedHandler<AppEnv>;
