/**
 * Tool access for agent-bound credentials (MCP_AGENT_TOKENS, src/auth.ts). An agent credential:
 * - cannot call operator tools (tiers, quotas, profiles, rebalancing, task edits, reindexing);
 * - acts only as its own family: every argument that names the acting agent must be that family
 *   or one of its subagents (`claude` covers `claude:tests`);
 * - writes git only on the branch of a task it holds, `<family>/<project>-<seq>`, and opens PRs
 *   only against the default branch; on probation, REVIEW needs that branch's open PR. Those
 *   checks need the database and GitHub, so they live in agent-guards.ts. The default branch
 *   and `.github/` stay refused to every credential (src/github/client.ts).
 * Operator credentials (MCP_AUTH_TOKEN, Cloudflare Access) keep every tool, but act for an agent
 * family (an argument of ACTING_AGENT_ARGS) only with `on_behalf: true` and a non-empty
 * `on_behalf_reason`; the call is then recorded (src/services/operator-actions.ts). Agent
 * credentials cannot use on_behalf at all (ADRs #46/#47 of devflow-agent-identity).
 */
import { z } from "zod";
import { AgentProfileSchema, BudgetPolicySchema, CONTRACT_VERSION } from "../contracts/v3";
import { ConfigError, type AppEnv } from "../env";
import { MAX_DISCOVERY_LIMIT } from "../services/agent-registry";
import type { RoutingContext } from "../services/agent-router";
import { invalid, projectSlug, ServiceError } from "../services/errors";
import { BRANCH_ARGS } from "./agent-guards";
import { normalizeReason } from "../services/operator-actions";
import { agentFamily } from "../services/tiers";

export const OPERATOR_TOOLS: ReadonlySet<string> = new Set([
  "set_agent_tier",
  "set_agent_quota",
  "configure_agent_profile",
  "rebalance_tasks",
  "update_task",
  "trigger_reindex",
  "list_operator_actions",
  "manage_artifacts",
  "register_v3_agent",
]);

/** Arguments that name the agent performing the action (filters such as agent_stats.agent are not here). */
export const ACTING_AGENT_ARGS: Readonly<Record<string, readonly string[]>> = {
  command: ["agent"],
  claim_task: ["agent"],
  heartbeat_task: ["agent"],
  handoff_task: ["from_agent"],
  complete_task: ["agent"],
  split_task: ["agent"],
  review_task: ["agent"],
  propose_skill: ["agent"],
  review_skill: ["agent"],
  review_learning: ["agent"],
  revoke_skill: ["agent"],
  report_quota_exhausted: ["agent"],
  acquire_file_lock: ["agent"],
  release_file_lock: ["agent"],
  save_memory: ["author_agent"],
};

/** True when the tool needs a check for agent credentials. */
export function isGuardedTool(tool: string): boolean {
  return OPERATOR_TOOLS.has(tool) || ACTING_AGENT_ARGS[tool] !== undefined || BRANCH_ARGS[tool] !== undefined;
}

/** Arguments operator credentials add to act for an agent family. */
export const ON_BEHALF_ARGS = ["on_behalf", "on_behalf_reason"] as const;

function usesOnBehalf(args: Readonly<Record<string, unknown>>): boolean {
  return ON_BEHALF_ARGS.some((field) => args[field] !== undefined);
}

/** The agent this call acts as (first acting argument that is set), or null. */
export function actingAgent(tool: string, args: Readonly<Record<string, unknown>>): string | null {
  for (const field of ACTING_AGENT_ARGS[tool] ?? []) {
    const value = args[field];
    if (typeof value === "string") return value;
  }
  return null;
}

/**
 * Returns why an operator credential may not make this call, or null. A call that names an agent
 * needs on_behalf: true plus a reason; on_behalf on a call that names no agent is refused too.
 */
export function operatorDenial(tool: string, args: Readonly<Record<string, unknown>>): ServiceError | null {
  const fields = ACTING_AGENT_ARGS[tool];
  const named = (fields ?? []).some((field) => args[field] !== undefined && args[field] !== null);
  if (!named) {
    return usesOnBehalf(args)
      ? new ServiceError("forbidden", `on_behalf applies only to calls that name an agent; ${tool} names none here`)
      : null;
  }
  if (args.on_behalf !== true || normalizeReason(args.on_behalf_reason) === "") {
    return new ServiceError(
      "forbidden",
      `${tool} names an agent (${fields?.join(", ")}): operator credentials must send on_behalf: true and on_behalf_reason ` +
        "(why the operator records this for that agent), or the agent must use its own family credential",
    );
  }
  return null;
}

/** Returns the reason an agent credential bound to `family` may not make this call, or null. */
export function accessDenial(tool: string, args: Readonly<Record<string, unknown>>, family: string): ServiceError | null {
  if (usesOnBehalf(args)) {
    return new ServiceError("forbidden", "on_behalf is only for operator credentials; an agent credential acts as its own family");
  }
  if (OPERATOR_TOOLS.has(tool)) {
    return new ServiceError("forbidden", `${tool} is an operator tool; agent credentials cannot call it`);
  }
  for (const field of ACTING_AGENT_ARGS[tool] ?? []) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || agentFamily(value) !== family) {
      return new ServiceError(
        "forbidden",
        `'${String(value)}' is not an agent of this credential's family '${family}' (field ${field})`,
      );
    }
  }
  return null;
}

const routingProjectSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/);
const routingPolicy = BudgetPolicySchema.omit({ version: true, projectId: true });
const routingBudget = z.strictObject({
  tokens: BudgetPolicySchema.shape.maxTokensPerRun,
  costUsdMicros: BudgetPolicySchema.shape.maxCostUsdMicrosPerRun,
});
const { agentId, capabilities } = AgentProfileSchema.shape;

const routingConfig = z.strictObject({
  agentGrants: z.record(agentId, z.strictObject({ projectId: routingProjectSlug, capabilities })),
  projects: z.record(routingProjectSlug, z.strictObject({
    capabilities,
    policy: routingPolicy,
    remainingBudget: routingBudget,
    estimates: z.array(routingBudget.extend({ agentId, latencyMs: z.int().nonnegative() })).max(MAX_DISCOVERY_LIMIT),
  })),
});

/** Operator-managed Worker binding. Routing requires an explicit grant and project policy. */
function readRoutingConfig(env: AppEnv): z.output<typeof routingConfig> {
  const raw = "V3_ROUTING_CONFIG" in env ? env.V3_ROUTING_CONFIG : undefined;
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ConfigError("V3_ROUTING_CONFIG must be valid JSON");
    }
  }
  const config = routingConfig.safeParse(value);
  if (!config.success) throw new ConfigError("V3_ROUTING_CONFIG is missing or invalid");
  return config.data;
}

export function resolveArtifactProject(
  env: AppEnv,
  family: string | undefined,
  requestedProject: string | undefined,
): string {
  if (family === undefined) {
    if (requestedProject === undefined) throw invalid("project_slug is required for operator artifact collection");
    return projectSlug(requestedProject);
  }

  const { agentGrants } = readRoutingConfig(env);
  const grant = Object.hasOwn(agentGrants, family) ? agentGrants[family] : undefined;
  if (!grant || (requestedProject !== undefined && requestedProject !== grant.projectId)) {
    throw new ServiceError("forbidden", "Artifacts and runs are outside this credential's project scope");
  }
  return grant.projectId;
}

/** `remainingBudget` here is the configured limit; route on the balance from src/services/run-budget.ts. */
export function resolveRoutingContext(
  env: AppEnv,
  family: string | undefined,
  requestedProject: string | undefined,
  requiredCapabilities: readonly string[],
): RoutingContext {
  const config = readRoutingConfig(env);
  const grant = family !== undefined && Object.hasOwn(config.agentGrants, family)
    ? config.agentGrants[family] : undefined;
  if (family !== undefined && (!grant || (requestedProject !== undefined && requestedProject !== grant.projectId))) {
    throw new ServiceError("forbidden", "Routing is outside this credential's project scope");
  }
  const projectId = grant?.projectId ?? (requestedProject === undefined ? undefined : projectSlug(requestedProject));
  if (projectId === undefined) throw invalid("project_slug is required for operator routing");
  if (grant && requiredCapabilities.some((capability) => !grant.capabilities.includes(capability))) {
    throw new ServiceError("forbidden", "Routing capability is outside this credential's scope");
  }

  const settings = Object.hasOwn(config.projects, projectId) ? config.projects[projectId] : undefined;
  if (!settings) throw new ServiceError("not_found", "No routing policy configured for this project");
  const allowed = grant
    ? grant.capabilities.filter((capability) => settings.capabilities.includes(capability))
    : settings.capabilities;
  if (requiredCapabilities.some((capability) => !allowed.includes(capability))) {
    throw new ServiceError("forbidden", "Routing capability is outside the project's configured scope");
  }
  return {
    permissions: { projectId, capabilities: allowed },
    policy: { version: CONTRACT_VERSION, projectId, ...settings.policy },
    remainingBudget: settings.remainingBudget,
    estimates: settings.estimates,
  };
}
