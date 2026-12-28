/** `POST /api/agents/:id/quota-exhausted`: lets a local runner report that an agent CLI ran out of tokens. */
import { z } from "zod";
import type { Principal } from "./auth";
import type { AppEnv } from "./env";
import { SERVICE_ERROR_STATUS, ServiceError } from "./services/errors";
import { MAX_QUOTA_ERROR_INPUT, reportQuotaExhausted } from "./services/quota-exhausted";
import { agentFamily } from "./services/tiers";
import type { CoordinatorApi } from "./services/workflow";

export const AGENT_ROUTE_PREFIX = "/api/agents/";
export const MAX_AGENT_BODY_BYTES = 64 * 1024;
const QUOTA_PATH = /^\/api\/agents\/([A-Za-z0-9_.:-]{1,100})\/quota-exhausted$/;
const quotaBody = z.strictObject({ cooldownUntil: z.int(), error: z.string().max(MAX_QUOTA_ERROR_INPUT).optional() });

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
}
const failure = (status: number, error: string, headers?: Record<string, string>): Response => json(status, { success: false, data: null, error }, headers);

/** An agent credential reports only its own family; operator credentials may report any. */
function mayReport(principal: Principal, agent: string): boolean {
  if (principal.kind === "read_only_bearer") return false;
  return principal.kind !== "agent_bearer" || principal.agent === agentFamily(agent);
}

export async function handleAgentRoute(request: Request, env: AppEnv, coord: CoordinatorApi, principal: Principal): Promise<Response> {
  const agent = QUOTA_PATH.exec(new URL(request.url).pathname)?.[1];
  if (agent === undefined) return failure(404, "not_found");
  if (request.method !== "POST") return failure(405, "method_not_allowed", { Allow: "POST" });
  if (!mayReport(principal, agent)) return failure(403, "forbidden");
  const input = quotaBody.safeParse(await request.json().catch(() => null));
  if (!input.success) return failure(400, "invalid_input");
  try {
    const data = await reportQuotaExhausted(env, coord, { agent, cooldown_until: input.data.cooldownUntil, error: input.data.error });
    return json(200, { success: true, data, error: null });
  } catch (error) {
    if (error instanceof ServiceError) return failure(SERVICE_ERROR_STATUS[error.code], `${error.code}: ${error.message}`);
    throw error;
  }
}
