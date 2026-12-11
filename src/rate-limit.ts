/**
 * Per-principal rate limit for /mcp (Workers Rate Limiting binding MCP_RATE_LIMITER, configured in
 * wrangler.jsonc). It runs after authentication, so one credential cannot exhaust another's budget,
 * and the key never carries a secret or personal data.
 */
import type { Principal } from "./auth";
import { logger } from "./logger";

const log = logger.child({ component: "rate-limit" });

/** Must match `simple.period` of MCP_RATE_LIMITER in wrangler.jsonc. */
export const RATE_LIMIT_PERIOD_SEC = 60;

export function rateLimitKey(principal: Principal): string {
  switch (principal.kind) {
    case "agent_bearer":
      return `agent:${principal.agent}`;
    case "access_service_token":
      return `service:${principal.clientId}`;
    case "bearer":
      return "operator";
    case "read_only_bearer":
      return "read_only";
    case "access_user":
      return "access_user";
  }
}

/**
 * Returns a 429 response when the principal is over its budget, otherwise null. A limiter error is
 * logged and the request goes on: the limiter protects capacity, while authentication already
 * decided access.
 */
export async function enforceRateLimit(limiter: RateLimit, principal: Principal): Promise<Response | null> {
  const key = rateLimitKey(principal);
  let allowed: boolean;
  try {
    allowed = (await limiter.limit({ key })).success;
  } catch (error) {
    log.error("rate_limit.check_failed", { key, error });
    return null;
  }
  if (allowed) return null;
  log.warn("rate_limit.exceeded", { key });
  return new Response(JSON.stringify({ success: false, data: null, error: "rate_limited" }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": String(RATE_LIMIT_PERIOD_SEC) },
  });
}
