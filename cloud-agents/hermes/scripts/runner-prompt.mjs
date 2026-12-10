// Prints the fixed Hermes prompt for the GitHub Actions runner (.github/workflows/hermes-agent-run.yml).
// Reuses src/policy.ts (Node >= 22.18 strips its types), so the runner and the Worker validate
// the project, agent and task the same way and send the same prompt.
//
// Env: DEVFLOW_PROJECT, HERMES_AGENT_ID, TASK (optional, positive integer), DEVFLOW_MCP_URL.
// Exit 2 with a message on stderr on any invalid input.
import { agentConfig, buildPrompt, mcpTargetOf, parseRunRequest } from "../src/policy.ts";

try {
  mcpTargetOf(process.env.DEVFLOW_MCP_URL ?? "");
  const raw = (process.env.TASK ?? "").trim();
  if (raw !== "" && !/^[1-9][0-9]*$/.test(raw)) throw new Error("TASK must be a positive integer");
  const request = parseRunRequest(raw === "" ? undefined : { task: Number(raw) });
  const config = agentConfig(process.env.DEVFLOW_PROJECT, process.env.HERMES_AGENT_ID);
  process.stdout.write(buildPrompt(config, request));
} catch (error) {
  process.stderr.write(`runner-prompt: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
