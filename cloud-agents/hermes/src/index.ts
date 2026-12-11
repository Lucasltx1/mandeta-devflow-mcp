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
  type AgentConfig,
  type McpTarget,
  agentConfig,
  buildPrompt,
  checkMcpBody,
  decideOutbound,
  exceedsMcpBodyLimit,
  forwardRequest,
  isAuthorized,
  mcpTargetOf,
  parseRunRequest,
  truncate,
} from "./policy";

const SANDBOX_NAME = "hermes";
// A delivery turn reads the repo, commits and opens a PR, so it gets more than a claim did.
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1_000;
const RUN_TIMEOUT_MS = 20 * 60 * 1_000;
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/**
 * certifi's roots + the Containers CA, rebuilt by run-hermes as root (see Dockerfile). Hermes runs
 * as uid 10000 and may not be able to read CA_PATH itself.
 */
const CA_BUNDLE = "/etc/hermes-cloud/tls/ca-bundle.pem";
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
    let target: McpTarget;
    let config: AgentConfig;
    try {
      target = mcpTargetOf(this.env.DEVFLOW_MCP_URL);
      config = agentConfig(this.env.DEVFLOW_PROJECT, this.env.HERMES_AGENT_ID);
    } catch (error) {
      log("outbound.misconfigured", { error: String(error) });
      return new Response("outbound policy not configured\n", { status: 500 });
    }
    const decision = decideOutbound(url, request.method, target);
    if (decision.action === "deny") return deny(request, url, decision.reason);
    const token = decision.credential === "nvidia" ? this.env.NVIDIA_API_KEY : this.env.DEVFLOW_AGENT_TOKEN;
    if (!token) {
      log("outbound.credential_missing", { credential: decision.credential });
      return new Response("credential not configured\n", { status: 500 });
    }
    const headers = new Headers(request.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (decision.credential === "devflow" && decision.inspectBody) {
      // The bearer can do more than the agent should (e.g. complete_task); only allowed calls pass.
      if (exceedsMcpBodyLimit(request.headers.get("Content-Length"))) return deny(request, url, "body too large");
      const body = await request.text();
      const check = checkMcpBody(body, config);
      if (!check.ok) return deny(request, url, check.reason);
      log("outbound.allowed", { method: request.method, host: url.hostname, credential: decision.credential });
      return fetch(forwardRequest(request, headers, body));
    }
    log("outbound.allowed", { method: request.method, host: url.hostname, credential: decision.credential });
    return fetch(forwardRequest(request, headers));
  }
}

function deny(request: Request, url: URL, reason: string): Response {
  log("outbound.denied", { method: request.method, host: url.hostname, path: url.pathname, reason });
  return new Response(`${reason}\n`, { status: 403 });
}

export class HermesSandbox extends DurableObject<Env> {
  #busy = false;
  /** True only after this instance registered the intercepts and started the current container. */
  #configured = false;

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
        // run-hermes drops to the image's `hermes` user; HOME and XDG_RUNTIME_DIR live in its
        // HERMES_HOME (the image's /tmp/hermes-runtime is root-only). run-hermes enforces both.
        env: {
          HERMES_HOME,
          HOME: HERMES_HOME,
          XDG_RUNTIME_DIR: `${HERMES_HOME}/.runtime`,
          DEVFLOW_MCP_URL: this.env.DEVFLOW_MCP_URL,
          DEVFLOW_MCP_TOKEN: CREDENTIAL_PLACEHOLDER,
          NVIDIA_API_KEY: CREDENTIAL_PLACEHOLDER,
          CONTAINERS_CA: CA_PATH,
          SSL_CERT_FILE: CA_BUNDLE,
          REQUESTS_CA_BUNDLE: CA_BUNDLE,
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

  /**
   * Returns a container whose intercepts this instance registered. A container that is running
   * without that guarantee (a failed setup, or one inherited after the Durable Object restarted)
   * is destroyed and started again, so Hermes never runs without the Outbound proxy.
   */
  async #ensureStarted(): Promise<Container> {
    const container = this.ctx.container;
    if (!container) throw new Error("container binding is not configured");
    if (container.running && this.#configured) return container;
    this.#configured = false;
    if (container.running) {
      log("sandbox.reset", { sandbox: SANDBOX_NAME, reason: "running without confirmed intercepts" });
      await container.destroy();
    }
    const image = container.images.hermes;
    if (!image) throw new Error("image 'hermes' is not configured");
    // Intercepts first: the HTTPS one must exist before start() so the Containers CA file is
    // there when the container boots. They last for one container run.
    const exportsWithOutbound = this.ctx.exports as unknown as { Outbound: (opts: { props?: unknown }) => Fetcher };
    const outbound = exportsWithOutbound.Outbound({});
    await container.interceptOutboundHttps("*", outbound);
    await container.interceptAllOutboundHttp(outbound);
    try {
      // Only HTTP(S) leaves the container, and only through Outbound. Other ports time out.
      container.start({ image, instance: "lite", enableInternet: false, labels: { agent: SANDBOX_NAME } });
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    } catch (error) {
      if (container.running) await container.destroy().catch(() => undefined);
      throw error;
    }
    this.#configured = true;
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
    mcpTargetOf(env.DEVFLOW_MCP_URL);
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
