/**
 * Hermes cloud agent: a Worker that runs Hermes Agent (Nous Research) in a Cloudflare Container and
 * points it at the devflow-cloud MCP server with its own agent credential.
 *
 * Routes:
 *   GET  /health  liveness only, no secrets or configuration in the answer
 *   POST /run     Bearer RUN_TOKEN; body {} or {"task": n}; runs one Hermes turn that calls claim_task
 *
 * Credentials never enter the container: it runs with enableInternet=false, every HTTP/HTTPS
 * request it makes goes through Outbound below, which allows only NVIDIA NIM and the devflow host
 * and adds the matching bearer there.
 */
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  CREDENTIAL_PLACEHOLDER,
  agentConfig,
  buildPrompt,
  decideOutbound,
  devflowHostOf,
  isAuthorized,
  parseRunRequest,
  truncate,
} from "./policy";

const SANDBOX_NAME = "hermes";
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1_000;
const RUN_TIMEOUT_MS = 5 * 60 * 1_000;
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** The official image's data dir; /opt/hermes is its install dir and must not hold state. */
const HERMES_HOME = "/opt/data";

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

/** Receives every HTTP(S) request the container makes (see HermesSandbox.#ensureStarted). */
export class Outbound extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let devflowHost: string;
    try {
      devflowHost = devflowHostOf(this.env.DEVFLOW_MCP_URL);
    } catch (error) {
      log("outbound.misconfigured", { error: String(error) });
      return new Response("devflow host not configured\n", { status: 500 });
    }
    const decision = decideOutbound(url, devflowHost);
    if (decision.action === "deny") {
      log("outbound.denied", { method: request.method, host: url.hostname, reason: decision.reason });
      return new Response(`${decision.reason}\n`, { status: 403 });
    }
    const token = decision.credential === "nvidia" ? this.env.NVIDIA_API_KEY : this.env.DEVFLOW_AGENT_TOKEN;
    if (!token) {
      log("outbound.credential_missing", { credential: decision.credential });
      return new Response("credential not configured\n", { status: 500 });
    }
    log("outbound.allowed", { method: request.method, host: url.hostname, credential: decision.credential });
    const headers = new Headers(request.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(new Request(request, { headers }));
  }
}

export class HermesSandbox extends DurableObject<Env> {
  #busy = false;

  /** Runs one non-interactive Hermes turn. Throws "busy" if a run is already in progress. */
  async run(prompt: string): Promise<RunResult> {
    if (this.#busy) throw new Error("busy");
    this.#busy = true;
    const started = Date.now();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), RUN_TIMEOUT_MS);
    try {
      const container = await this.#ensureStarted();
      const process = await container.exec(["/usr/local/bin/run-hermes", prompt], {
        cwd: "/workspace",
        // exec() does not inherit start() env. Keys are placeholders; Outbound swaps in the real ones.
        env: {
          HERMES_HOME,
          DEVFLOW_MCP_URL: this.env.DEVFLOW_MCP_URL,
          DEVFLOW_MCP_TOKEN: CREDENTIAL_PLACEHOLDER,
          NVIDIA_API_KEY: CREDENTIAL_PLACEHOLDER,
          CONTAINERS_CA: CA_PATH,
          SSL_CERT_FILE: CA_PATH,
          REQUESTS_CA_BUNDLE: CA_PATH,
        },
        signal: abort.signal,
      });
      const output = await process.output();
      const decoder = new TextDecoder();
      return {
        exitCode: output.exitCode,
        stdout: truncate(decoder.decode(output.stdout)),
        stderr: truncate(decoder.decode(output.stderr)),
        durationMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
      this.#busy = false;
    }
  }

  async #ensureStarted(): Promise<Container> {
    const container = this.ctx.container;
    if (!container) throw new Error("container binding is not configured");
    if (container.running) return container;
    const image = container.images.hermes;
    if (!image) throw new Error("image 'hermes' is not configured");
    container.start({ image, instance: "lite", enableInternet: false, labels: { agent: SANDBOX_NAME } });
    // Only HTTP(S) leaves the container, and only through Outbound. Other ports time out.
    const exportsWithOutbound = this.ctx.exports as unknown as { Outbound: (opts: { props?: unknown }) => Fetcher };
    const outbound = exportsWithOutbound.Outbound({});
    await container.interceptAllOutboundHttp(outbound);
    await container.interceptOutboundHttps("*", outbound);
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    log("sandbox.started", { sandbox: SANDBOX_NAME });
    return container;
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") return undefined;
  return JSON.parse(text) as unknown;
}

async function handleRun(request: Request, env: Env): Promise<Response> {
  if (!isAuthorized(request.headers.get("Authorization"), env.RUN_TOKEN)) {
    return json({ error: "unauthorized" }, 401);
  }
  let prompt: string;
  try {
    devflowHostOf(env.DEVFLOW_MCP_URL);
    prompt = buildPrompt(agentConfig(env.DEVFLOW_PROJECT, env.HERMES_AGENT_ID), parseRunRequest(await readJson(request)));
  } catch (error) {
    const message = error instanceof SyntaxError ? "body must be JSON" : (error as Error).message;
    return json({ error: "invalid_request", message }, 400);
  }
  const stub = env.HERMES.getByName(SANDBOX_NAME) as unknown as DurableObjectStub<HermesSandbox>;
  try {
    const result = await stub.run(prompt);
    log("run.finished", { exitCode: result.exitCode, durationMs: result.durationMs });
    return json(result, result.exitCode === 0 ? 200 : 502);
  } catch (error) {
    if (error instanceof Error && error.message === "busy") return json({ error: "busy" }, 409);
    log("run.failed", { error: String(error) });
    return json({ error: "run_failed" }, 500);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET") return json({ ok: true });
    if (pathname === "/run") {
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      return handleRun(request, env);
    }
    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
