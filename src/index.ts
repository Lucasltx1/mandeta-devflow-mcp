import { handleAgents } from "./routes/agents.js";
import { handleRoute } from "./routes/route.js";
import type { WorkerEnv } from "./types";

export default {
  async fetch(request, env): Promise<Response> {
    switch (new URL(request.url).pathname) {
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
        return handleRoute(request, env);
      default:
        return new Response("Not Found", { status: 404 });
    }
  },
} satisfies ExportedHandler<WorkerEnv>;
