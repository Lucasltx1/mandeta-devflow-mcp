/**
 * Tool access for agent-bound credentials (MCP_AGENT_TOKENS, src/auth.ts). An agent credential:
 * - cannot call operator tools (tiers, quotas, profiles, rebalancing, task edits, reindexing);
 * - acts only as its own family: every argument that names the acting agent must be that family
 *   or one of its subagents (`claude` covers `claude:tests`);
 * - writes git only on its family's branches (`<family>/...`), so it cannot push to another
 *   agent's work branch or open a PR from it. The default branch and `.github/` stay refused to
 *   every credential (src/github/client.ts).
 * Operator credentials (MCP_AUTH_TOKEN, Cloudflare Access) are not restricted here.
 */
import { ServiceError } from "../services/errors";
import { agentFamily } from "../services/tiers";

export const OPERATOR_TOOLS: ReadonlySet<string> = new Set([
  "set_agent_tier",
  "set_agent_quota",
  "configure_agent_profile",
  "rebalance_tasks",
  "update_task",
  "trigger_reindex",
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
  revoke_skill: ["agent"],
  acquire_file_lock: ["agent"],
  release_file_lock: ["agent"],
  save_memory: ["author_agent"],
};

/** Arguments that name the branch a GitHub write tool changes. */
export const BRANCH_ARGS: Readonly<Record<string, readonly string[]>> = {
  create_branch: ["name"],
  commit_files: ["branch"],
  open_pull_request: ["head"],
};

/** True when the tool needs a check for agent credentials. */
export function isGuardedTool(tool: string): boolean {
  return OPERATOR_TOOLS.has(tool) || ACTING_AGENT_ARGS[tool] !== undefined || BRANCH_ARGS[tool] !== undefined;
}

/** True when `branch` is a work branch of `family`: `<family>/<something>` (prefix case ignored). */
export function isFamilyBranch(branch: unknown, family: string): boolean {
  if (typeof branch !== "string") return false;
  const prefix = `${family.toLowerCase()}/`;
  const name = branch.trim();
  return name.length > prefix.length && name.toLowerCase().startsWith(prefix);
}

/** Returns the reason an agent credential bound to `family` may not make this call, or null. */
export function accessDenial(tool: string, args: Readonly<Record<string, unknown>>, family: string): ServiceError | null {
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
  for (const field of BRANCH_ARGS[tool] ?? []) {
    const value = args[field];
    if (!isFamilyBranch(value, family)) {
      return new ServiceError(
        "forbidden",
        `agent credentials of '${family}' write only on branches named '${family}/...' (field ${field}: '${String(value)}')`,
      );
    }
  }
  return null;
}
