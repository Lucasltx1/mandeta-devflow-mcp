/**
 * Local runner: polls DevFlow for each configured agent family, runs its CLI and reports exhausted quota.
 * Each family also reviews what the others delivered. Without PROJECT it only reviews, in every project.
 * Usage: node src/runner.ts [PROJECT] [--family NAME]... [--assigned] [--once] [--check] [--timeout-min N]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { runnerEnvironment } from "../../cloud-agents/process-env.mjs";
import { buildLaunch, buildReviewLaunch, canReview, envPrefix, type Launch, runCli, supportsFamily } from "./clis.ts";
import { checkReady, FatalError, ProtocolError, runFamily, ToolRefusal, type McpPort, type Outcome } from "./worker.ts";

const ENDPOINT = new URL("https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp");
const DEFAULT_TIMEOUT_MIN = 30;
const MAX_TIMEOUT_MIN = 240;
const CALL_TIMEOUT_MS = 30_000;
/** Error categories of src/mcp/server.ts that are faults, not answers: the same call may work later. */
const SERVER_FAULTS = new Set(["internal_error", "rate_limited", "github_error"]);

/** Connects on demand and again after a failure, checking each time who the credential belongs to. */
export class DevflowClient implements McpPort {
  #client: Client | null = null;
  readonly #family: string;
  readonly #token: string;
  readonly #endpoint: URL;

  constructor(family: string, token: string, endpoint: URL = ENDPOINT) {
    this.#family = family;
    this.#token = token;
    this.#endpoint = endpoint;
  }

  async #request(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });
    const content = Array.isArray(result.content) ? (result.content as { type: string; text?: string }[])[0] : undefined;
    if (result.isError === true) {
      const code = /^([a-z_]+):/.exec(content?.text ?? "")?.[1] ?? "unknown";
      throw SERVER_FAULTS.has(code) ? new Error(`${name}: server fault`) : new ToolRefusal(name, code);
    }
    if (content?.type !== "text" || content.text === undefined) throw new ProtocolError(`${name}: unexpected answer`);
    try {
      return JSON.parse(content.text);
    } catch {
      throw new ProtocolError(`${name}: answer is not JSON`);
    }
  }

  async #connect(): Promise<Client> {
    const client = new Client({ name: "devflow-runner", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(this.#endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${this.#token}` }, redirect: "error" },
    });
    await client.connect(transport as Transport, { timeout: CALL_TIMEOUT_MS });
    const identity = await this.#request(client, "connection_identity", {}) as { mode?: string; agent?: string };
    if (identity.mode !== "agent" || identity.agent !== this.#family) {
      await client.close();
      throw new FatalError(`credential does not belong to ${this.#family}`);
    }
    return client;
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      this.#client ??= await this.#connect();
      return await this.#request(this.#client, name, args);
    } catch (error) {
      if (error instanceof ToolRefusal || error instanceof ProtocolError) throw error;
      await this.close();
      const code = (error as { code?: unknown }).code;
      if (code === 401 || code === 403) throw new FatalError(`credential of ${this.#family} was rejected`);
      throw error;
    }
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = null;
    await client?.close();
  }
}

export function readArguments(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      family: { type: "string", multiple: true }, assigned: { type: "boolean", default: false }, once: { type: "boolean", default: false },
      check: { type: "boolean", default: false }, "timeout-min": { type: "string", default: String(DEFAULT_TIMEOUT_MIN) },
    },
  });
  const [project, ...rest] = positionals;
  const timeoutMin = Number(values["timeout-min"]);
  if (rest.length > 0 || (project !== undefined && !/^[a-z0-9-]{1,100}$/.test(project))) throw new Error("expected at most one project slug");
  if (project === undefined && values.assigned) throw new Error("--assigned needs a project");
  if (values.family?.some(family => !/^[a-z0-9-]{1,64}$/.test(family))) throw new Error("invalid family name");
  if (!Number.isInteger(timeoutMin) || timeoutMin < 1 || timeoutMin > MAX_TIMEOUT_MIN) throw new Error(`--timeout-min must be 1 to ${MAX_TIMEOUT_MIN}`);
  return { project: project ?? null, families: values.family ?? null, assigned: values.assigned, once: values.once, check: values.check, timeoutMs: timeoutMin * 60_000 };
}

/** Families named on the command line, or every one with a credential and a way to run. */
function selectFamilies(named: readonly string[] | null, project: string | null): string[] {
  const configured = Object.keys(process.env).flatMap(key => /^DEVFLOW_([A-Z0-9_]+)_TOKEN$/.exec(key)?.[1] ?? [])
    .map(name => name.toLowerCase().replaceAll("_", "-"));
  return named === null ? configured.filter(family => project === null ? canReview(family, process.env) : supportsFamily(family, process.env)) : [...new Set(named)];
}

function log(family: string, entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), family, ...entry }));
}

/** Connection errors may quote headers or URLs, so only messages written in this project are shown. */
function failureReason(error: unknown): string {
  if (error instanceof FatalError) return error.message;
  if (error instanceof ToolRefusal) return "refused by the server";
  return error instanceof ProtocolError ? "unexpected answer from the server" : "connection or local error";
}

/** Families are independent: one that fails is reported at once and the others go on. Returns whether all succeeded. */
export async function runAll(families: readonly string[], work: (family: string) => Promise<void>, report: typeof log): Promise<boolean> {
  const succeeded = await Promise.all(families.map(async family => {
    try {
      await work(family);
      return true;
    } catch (error) {
      report(family, { event: "failed", reason: failureReason(error) });
      return false;
    }
  }));
  return succeeded.every(Boolean);
}

/** With --once the outcome is that of the only task or review, so one that did not end is a failure; in watch mode it is just the last of many. */
export const isFailure = (outcome: Outcome, once: boolean): boolean => outcome === "misconfigured" || outcome === "refused" || (once && (outcome === "blocked" || outcome === "review_failed"));

async function main(): Promise<void> {
  const options = readArguments(process.argv.slice(2));
  const families = selectFamilies(options.families, options.project);
  if (families.length === 0) throw new Error("no family has both a DEVFLOW_<FAMILY>_TOKEN and a CLI");
  const stop = new AbortController(), kill = new AbortController();
  // First signal: finish the running task. Second: stop the CLIs too.
  const onSignal = () => {
    if (stop.signal.aborted) kill.abort();
    stop.abort();
  };
  process.on("SIGINT", onSignal).on("SIGTERM", onSignal);

  const work = async (family: string): Promise<void> => {
    const token = process.env[`${envPrefix(family)}_TOKEN`];
    if (!token) throw new FatalError(`missing ${envPrefix(family)}_TOKEN`);
    // An empty directory: the CLIs work through the MCP and have no reason to see local files.
    const cwd = mkdtempSync(join(tmpdir(), "devflow-runner-"));
    const mcp = new DevflowClient(family, token);
    try {
      const { project } = options;
      const reviews = canReview(family, process.env);
      if (project === null && !reviews) throw new FatalError(`${family} does not review: name a project`);
      const prepare = (build: () => Launch) => {
        try {
          return build();
        } catch (error) {
          throw new FatalError(error instanceof Error ? error.message : "could not prepare the CLI"); // local setup: retrying cannot help
        }
      };
      const taskLaunch = (task: number) => prepare(() => buildLaunch(family, project ?? "", task, process.env, cwd));
      taskLaunch(1); // fail before claiming anything when the CLI is missing; reviews use the same one
      if (options.check) {
        await checkReady(mcp, project, family);
        return log(family, { event: "ready" });
      }
      const run = (launch: Launch, signals: AbortSignal[]) => runCli(launch, {
        env: runnerEnvironment(process.env, envPrefix(family)), cwd, timeoutMs: options.timeoutMs, signal: AbortSignal.any([kill.signal, ...signals]),
      });
      const outcome = await runFamily({
        family, project, once: options.once, includeAssigned: options.assigned, timeoutMs: options.timeoutMs, mcp,
        run: (task, revoked) => run(taskLaunch(task), [revoked]),
        ...(reviews ? { review: request => run(prepare(() => buildReviewLaunch(family, request, process.env, cwd)), []) } : {}),
        signal: stop.signal, now: Date.now, log: entry => log(family, entry),
        sleep: (ms, signal) => delay(ms, undefined, signal === undefined ? {} : { signal }).catch(() => undefined),
      });
      if (isFailure(outcome, options.once)) process.exitCode = 1;
      log(family, { event: "finished", outcome });
    } finally {
      await mcp.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  };
  if (!await runAll(families, work, log)) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`runner: ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
}
