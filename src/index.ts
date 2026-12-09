import { handleAgents } from "./routes/agents.ts";
import { handleDashboard } from "./routes/dashboard.ts";
import { handleRoute } from "./routes/route.ts";
import { handleTaskCompletion, handleTaskReview } from "./routes/tasks.ts";
import { handleGitHubWebhook } from "./routes/webhooks.ts";
import { DISPATCH_CRON, processDispatches } from "./services/dispatch.ts";
import { resetDailyQuota } from "./services/quota.ts";
import type { WorkerEnv } from "./types";

export default {
  async scheduled(controller, env): Promise<void> {
    if (controller.cron === "0 0 * * *") await resetDailyQuota(env);
    if (controller.cron === DISPATCH_CRON) await processDispatches(env);
  },
  async fetch(request, env, ctx?: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    switch (path) {
      case "/health":
        if (request.method !== "GET") {
          return new Response(null, { status: 405, headers: { Allow: "GET" } });
        }
        try {
          await env.DB.prepare("SELECT 1").first();
          return Response.json({ status: "ok" });
        } catch {
          return Response.json({ status: "unavailable" }, { status: 503 });
        }
      case "/agents":
        return handleAgents(request, env);
      case "/route":
        return handleRoute(request, env, undefined, undefined, ctx);
      case "/dashboard/data":
        return handleDashboard(request, env);
      case "/webhooks/github":
        return handleGitHubWebhook(request, env, ctx);
    }
    const completion = /^\/tasks\/([^/]+)\/complete$/.exec(path);
    if (completion) return handleTaskCompletion(request, env, completion[1], ctx);
    const review = /^\/tasks\/([^/]+)\/review$/.exec(path);
    if (review) return handleTaskReview(request, env, review[1], ctx);
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<WorkerEnv>;
