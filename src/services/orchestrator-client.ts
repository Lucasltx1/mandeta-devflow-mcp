/**
 * Client of the orchestrator's `GET /status` (orchestrator/README.md). Failures become a reason
 * chosen here, never the text of the answer or of the error: neither the bearer nor anything the
 * service sent can reach a log or a notice.
 */
import { z } from "zod";
import { ConfigError, MIN_SECRET_LENGTH } from "../env";

/** Render Free takes about a minute to start an idle service. */
export const STATUS_TIMEOUT_MS = 90_000;

export interface OrchestratorEnv {
  /** Origin of the Render service (wrangler.jsonc `vars`). */
  readonly ORCHESTRATOR_URL?: string;
  /** Same value as in Render, set with `wrangler secret put`. */
  readonly ORCHESTRATOR_AUTH_TOKEN?: string;
}

export interface OrchestratorConfig {
  readonly statusUrl: string;
  readonly token: string;
}

const size = z.number().int().nonnegative();
const statusSchema = z.object({
  database_size_bytes: size,
  checkpoint_schema_size_bytes: size,
  retention: z.object({
    days: z.number().int().positive().nullable(),
    last_sweep: z.object({ status: z.enum(["succeeded", "partial_failure", "failed", "skipped_locked"]) }).nullable(),
  }),
});
export type OrchestratorStatus = z.infer<typeof statusSchema>;

export type StatusFailure =
  | "timeout" | "unreachable" | "unauthorized" | "database_unavailable" | "status_busy" | "http_error" | "invalid_response";

export type StatusResult =
  | { readonly ok: true; readonly status: OrchestratorStatus }
  | { readonly ok: false; readonly reason: StatusFailure; readonly httpStatus: number | null };

export type StatusFetcher = (url: string, init: RequestInit) => Promise<Response>;

/** The configuration, or null while either value is missing (the integration is then off). */
export function orchestratorConfig(env: OrchestratorEnv): OrchestratorConfig | null {
  const { ORCHESTRATOR_URL: address, ORCHESTRATOR_AUTH_TOKEN: token } = env;
  if (!address || !token) return null;
  if (token.length < MIN_SECRET_LENGTH || !/^[\x21-\x7e]+$/.test(token)) {
    throw new ConfigError(`ORCHESTRATOR_AUTH_TOKEN must have at least ${MIN_SECRET_LENGTH} printable characters and no spaces`);
  }
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url === null || url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new ConfigError("ORCHESTRATOR_URL must be an https origin without path, credentials, query or fragment");
  }
  return { statusUrl: `${url.origin}/status`, token };
}

async function failureOf(response: Response): Promise<StatusFailure> {
  if (response.status !== 503) {
    await response.body?.cancel();
    return response.status === 401 ? "unauthorized" : "http_error";
  }
  // Render also answers 503 on its own, with a page instead of JSON.
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return body?.error === "database_unavailable" || body?.error === "status_busy" ? body.error : "http_error";
}

export async function fetchOrchestratorStatus(
  config: OrchestratorConfig, fetcher: StatusFetcher = (url, init) => fetch(url, init),
): Promise<StatusResult> {
  const signal = AbortSignal.timeout(STATUS_TIMEOUT_MS);
  let httpStatus: number | null = null;
  try {
    const response = await fetcher(config.statusUrl, {
      headers: { authorization: `Bearer ${config.token}`, accept: "application/json" },
      // Not followed, so the bearer never reaches another host; a 3xx is a failure below. The Workers
      // runtime refuses "error" without the fetch_redirect_error compatibility flag.
      redirect: "manual",
      signal,
    });
    httpStatus = response.status;
    if (response.status !== 200) return { ok: false, reason: await failureOf(response), httpStatus };
    const parsed = statusSchema.safeParse(await response.json().catch(() => null));
    if (parsed.success) return { ok: true, status: parsed.data };
    return { ok: false, reason: signal.aborted ? "timeout" : "invalid_response", httpStatus };
  } catch {
    return { ok: false, reason: signal.aborted ? "timeout" : "unreachable", httpStatus };
  }
}
