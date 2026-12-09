/**
 * Optional suggestion from the extensao-mcp router (extensao-mcp/docs/SPEC.md, "Integracao com o
 * devflow-cloud"). devflow-cloud stays the source of truth: the router is asked with dry_run, so
 * it neither records a task nor debits quota, and any failure falls back to the local ranking.
 *
 * The ROUTER Service Binding is not declared in wrangler.jsonc until the extensao-mcp Worker is
 * deployed; without it (or without ROUTER_ADMIN_TOKEN) the suggestion reports not_configured.
 */
import { logger } from "../logger";

const log = logger.child({ component: "router-client" });

export const ROUTER_TIMEOUT_MS = 3_000;
// The host is ignored by a Service Binding; only the path reaches the router Worker.
const ROUTE_URL = "https://extensao-mcp/route";

export interface RouterEnv {
  readonly ROUTER?: Fetcher;
  readonly ROUTER_ADMIN_TOKEN?: string;
}

export interface RouterPick {
  readonly id: string;
  readonly family: string;
}

export type RouterUnavailableReason = "not_configured" | "timeout" | "error" | "no_agent" | "invalid_response";

export type RouterSuggestion =
  | { readonly status: "ok"; readonly implementer: RouterPick; readonly reviewer: RouterPick | null }
  | { readonly status: "unavailable"; readonly reason: RouterUnavailableReason };

export interface RouterQuery {
  readonly title: string;
  readonly kind: string;
  readonly weight: "light" | "heavy";
}

function asPick(value: unknown): RouterPick | null {
  if (!value || typeof value !== "object") return null;
  const { id, family } = value as Record<string, unknown>;
  return typeof id === "string" && id && typeof family === "string" && family ? { id, family } : null;
}

function unavailable(reason: RouterUnavailableReason, detail?: Record<string, unknown>): RouterSuggestion {
  log.warn("router suggestion unavailable", { reason, ...detail });
  return { status: "unavailable", reason };
}

export async function suggestFromRouter(env: RouterEnv, query: RouterQuery): Promise<RouterSuggestion> {
  if (!env.ROUTER || !env.ROUTER_ADMIN_TOKEN) return unavailable("not_configured");

  let response: Response;
  try {
    response = await env.ROUTER.fetch(ROUTE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.ROUTER_ADMIN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...query, dry_run: true }),
      signal: AbortSignal.timeout(ROUTER_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    return name === "TimeoutError" ? unavailable("timeout") : unavailable("error", { error: name });
  }

  if (response.status === 503) return unavailable("no_agent");
  if (!response.ok) return unavailable("error", { status: response.status });

  // Same shape as a recorded route: { implementer, review: { status, reviewer } }.
  const body: unknown = await response.json().catch(() => null);
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const review = record.review && typeof record.review === "object" ? record.review as Record<string, unknown> : {};
  const implementer = asPick(record.implementer);
  const reviewer = review.reviewer === null ? null : asPick(review.reviewer);
  if (!implementer || (review.reviewer !== null && !reviewer)) return unavailable("invalid_response");
  // The router never pairs one family with itself; refuse a response that does.
  if (reviewer && reviewer.family === implementer.family) return unavailable("invalid_response");
  return { status: "ok", implementer, reviewer };
}
