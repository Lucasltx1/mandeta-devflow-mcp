/**
 * The two routes the orchestrator calls (docs/adr/ADR-006-first-v3-run.md):
 * `POST /v3/orchestrator/checkpoint` and `POST /v3/orchestrator/resume`. V3_ORCHESTRATOR_TOKEN opens
 * only these. The body locates the run; agent, model and limits always come from D1.
 */
import { configuredBearers, timingSafeEqualString } from "./auth";
import { boundRequestBody } from "./body-limit";
import { ExecutionGatewaySchemas } from "./contracts/v3";
import { ConfigError, requireSecret, type AppEnv } from "./env";
import { logger } from "./logger";
import { SERVICE_ERROR_STATUS, ServiceError } from "./services/errors";
import { resumeRun, runCheckpoint } from "./services/run-steps";

export const ORCHESTRATOR_ROUTE_PREFIX = "/v3/orchestrator/";
const MAX_BODY_BYTES = 64 * 1024;
const log = logger.child({ component: "v3_run_routes" });

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
const failure = (status: number, error: string): Response => json(status, { success: false, data: null, error });

/** Fails closed when the token is missing, short or equal to any other credential. */
async function authorized(request: Request, env: AppEnv): Promise<boolean> {
  const expected = requireSecret(env, "V3_ORCHESTRATOR_TOKEN");
  const { V3_ORCHESTRATOR_TOKEN: _own, ...others } = env;
  if (configuredBearers(others).includes(expected) || env.ORCHESTRATOR_AUTH_TOKEN === expected) throw new ConfigError("V3_ORCHESTRATOR_TOKEN must differ from every other token");
  const presented = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  return presented !== undefined && timingSafeEqualString(presented, expected);
}

export async function handleOrchestratorRoute(request: Request, env: AppEnv): Promise<Response> {
  const operation = new URL(request.url).pathname.slice(ORCHESTRATOR_ROUTE_PREFIX.length);
  if (operation !== "checkpoint" && operation !== "resume") return failure(404, "not_found");
  if (request.method !== "POST") return failure(405, "method_not_allowed");
  try {
    if (!(await authorized(request, env))) return failure(401, "unauthorized");
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    log.error("v3.orchestrator_auth_not_configured", { reason: error.message });
    return failure(500, "auth_not_configured");
  }
  const bounded = await boundRequestBody(request, MAX_BODY_BYTES);
  if (bounded instanceof Response) return bounded;
  const body: unknown = await bounded.json().catch(() => null);
  try {
    if (operation === "checkpoint") {
      const input = ExecutionGatewaySchemas.checkpoint.request.safeParse(body);
      return input.success ? json(200, await runCheckpoint(env, input.data)) : failure(400, "invalid_input");
    }
    const input = ExecutionGatewaySchemas.resume.request.safeParse(body);
    return input.success ? json(200, await resumeRun(env, input.data, input.data.checkpointId)) : failure(400, "invalid_input");
  } catch (error) {
    if (error instanceof ServiceError) return failure(SERVICE_ERROR_STATUS[error.code], error.code);
    throw error;
  }
}
