/**
 * Pure rules for the Hermes cloud agent Worker. No Workers runtime imports, so they run in plain
 * Vitest. index.ts wires them to the Container, the outbound intercept and the HTTP routes.
 */

/** The only model host the sandbox may reach (NVIDIA NIM, OpenAI-compatible API). */
export const NVIDIA_HOST = "integrate.api.nvidia.com";

/** Placeholder the container sees instead of real keys; the Worker swaps in the real bearer. */
export const CREDENTIAL_PLACEHOLDER = "injected-by-worker";

/** Upper bound on characters of stdout/stderr returned by POST /run. */
export const MAX_OUTPUT_CHARS = 16_000;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Same shape devflow-cloud accepts for agent ids (src/services/errors.ts validateAgentId). */
const AGENT_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

export type OutboundDecision =
  | { action: "deny"; reason: string }
  | { action: "inject"; credential: "nvidia" | "devflow" };

/**
 * Every HTTP(S) request leaving the container passes here. Only HTTPS to NVIDIA or to the
 * configured devflow-cloud host goes out, and each gets its own bearer added by the Worker.
 */
export function decideOutbound(url: URL, devflowHost: string): OutboundDecision {
  if (url.protocol !== "https:") {
    return { action: "deny", reason: "only HTTPS leaves the sandbox" };
  }
  const host = url.hostname.toLowerCase();
  if (host === NVIDIA_HOST) return { action: "inject", credential: "nvidia" };
  if (host === devflowHost) return { action: "inject", credential: "devflow" };
  return { action: "deny", reason: `host ${host} is not allowed` };
}

/** Validates DEVFLOW_MCP_URL and returns its host. Throws on anything but an https URL. */
export function devflowHostOf(mcpUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(mcpUrl);
  } catch {
    throw new Error("DEVFLOW_MCP_URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") throw new Error("DEVFLOW_MCP_URL must use https");
  if (parsed.username || parsed.password) throw new Error("DEVFLOW_MCP_URL must not embed credentials");
  const host = parsed.hostname.toLowerCase();
  if (host === NVIDIA_HOST) throw new Error("DEVFLOW_MCP_URL must not point at the model host");
  return host;
}

export interface AgentConfig {
  project: string;
  agent: string;
}

/** Validates the project slug and agent id vars before they reach the prompt. */
export function agentConfig(project: string | undefined, agent: string | undefined): AgentConfig {
  if (!project || !SLUG_RE.test(project)) throw new Error("DEVFLOW_PROJECT must be a lowercase slug");
  if (!agent || !AGENT_RE.test(agent)) throw new Error("HERMES_AGENT_ID must be 1-100 chars of [A-Za-z0-9_.:-]");
  return { project, agent };
}

export type RunRequest = { task?: number };

/** Body of POST /run: empty, or {"task": <positive integer>}. Anything else is rejected. */
export function parseRunRequest(body: unknown): RunRequest {
  if (body === null || body === undefined) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new Error("body must be a JSON object");
  const keys = Object.keys(body);
  const unknown = keys.filter((k) => k !== "task");
  if (unknown.length > 0) throw new Error(`unknown field: ${unknown[0]}`);
  const task = (body as { task?: unknown }).task;
  if (task === undefined) return {};
  if (typeof task !== "number" || !Number.isSafeInteger(task) || task < 1) {
    throw new Error("task must be a positive integer");
  }
  return { task };
}

/**
 * The prompt is fixed by the Worker; the caller only picks a task number. Hermes calls the
 * devflow MCP tools with its own identity, so the task must be assigned to this agent id.
 */
export function buildPrompt(config: AgentConfig, request: RunRequest): string {
  const target = request.task === undefined ? "" : `, "task": ${request.task}`;
  return [
    `You are the DevFlow cloud agent "${config.agent}".`,
    `Use the devflow MCP server. Call the tool claim_task exactly once with arguments`,
    `{"project_slug": "${config.project}", "agent": "${config.agent}"${target}}.`,
    `Do not call any other tool that changes state. Reply with one line: CLAIMED <seq> <title>,`,
    `or NO_TASK <reason> if the tool returned an error or no task.`,
  ].join(" ");
}

/** Constant-time comparison of two strings (length differences still return early). */
export function safeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

/** Checks `Authorization: Bearer <token>` against the configured RUN_TOKEN (>= 32 chars). */
export function isAuthorized(header: string | null, runToken: string | undefined): boolean {
  if (!runToken || runToken.length < 32 || !header) return false;
  const match = /^Bearer (.+)$/.exec(header);
  return match !== null && safeEqual(match[1], runToken);
}

export function truncate(text: string, max = MAX_OUTPUT_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}
