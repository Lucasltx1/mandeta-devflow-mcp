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

const isFilled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

function asPick(value: unknown): RouterPick | null {
  if (!value || typeof value !== "object") return null;
  const { id, family } = value as Record<string, unknown>;
  return isFilled(id) && isFilled(family) ? { id, family } : null;
}

function unavailable(reason: RouterUnavailableReason, detail?: Record<string, unknown>): RouterSuggestion {
  log.warn("router suggestion unavailable", { reason, ...detail });
  return { status: "unavailable", reason };
}

/** Same normalization as the router (trim + lower case), so " CODEX " and "codex" are one family. */
function sameFamily(a: RouterPick, b: RouterPick): boolean {
  return a.family.trim().toLowerCase() === b.family.trim().toLowerCase();
}

/**
 * Validates a dry-run answer: 200, dry_run: true, { implementer, review: { status, reviewer } }
 * where "assigned" carries a reviewer of another family and "queued" carries null.
 */
function parseSuggestion(status: number, body: unknown): RouterSuggestion {
  if (status === 503) return unavailable("no_agent");
  if (status < 200 || status > 299) return unavailable("error", { status });
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  // A 201 or a missing dry_run means the router recorded a task: not the contract asked for.
  if (status !== 200 || record.dry_run !== true) return unavailable("invalid_response", { status });
  const review = record.review && typeof record.review === "object" ? record.review as Record<string, unknown> : {};
  const implementer = asPick(record.implementer);
  if (!implementer) return unavailable("invalid_response");
  if (review.status === "queued" && review.reviewer === null) return { status: "ok", implementer, reviewer: null };
  const reviewer = asPick(review.reviewer);
  if (review.status !== "assigned" || !reviewer) return unavailable("invalid_response");
  // The router never pairs one family with itself; refuse a response that does.
  if (reviewer && sameFamily(reviewer, implementer)) return unavailable("invalid_response");
  // Nor reviews an agent's own work, whatever families the answer claims.
  if (reviewer && reviewer.id.trim() === implementer.id.trim()) return unavailable("invalid_response");
  return { status: "ok", implementer, reviewer };
}

class RouterDeadline extends Error {
  override readonly name = "TimeoutError";
}

/**
 * One deadline for the whole exchange (headers and body). On expiry the request is aborted and
 * the caller gets the local ranking, even if the binding ignores the abort signal.
 */
export async function suggestFromRouter(env: RouterEnv, query: RouterQuery): Promise<RouterSuggestion> {
  const { ROUTER: router, ROUTER_ADMIN_TOKEN: token } = env;
  if (!router || !token) return unavailable("not_configured");

  const controller = new AbortController();
  const exchange = (async () => {
    const response = await router.fetch(ROUTE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...query, dry_run: true }),
      signal: controller.signal,
    });
    const body: unknown = response.ok ? await response.json().catch(() => null) : null;
    if (!response.ok) await response.body?.cancel().catch(() => {});
    return { status: response.status, body };
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RouterDeadline("router did not answer in time"));
    }, ROUTER_TIMEOUT_MS);
  });

  try {
    const { status, body } = await Promise.race([exchange, deadline]);
    return parseSuggestion(status, body);
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    // Only our own deadline is named here; a name chosen by the binding is not logged.
    return name === "TimeoutError" ? unavailable("timeout") : unavailable("error");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // The losing exchange may still reject (aborted); it is already accounted for.
    exchange.catch(() => {});
  }
}
