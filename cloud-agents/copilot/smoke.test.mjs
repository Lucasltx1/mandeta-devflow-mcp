import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { verifyCopilotConnection } from "./smoke.mjs";
import { runnerEnvironment } from "../process-env.mjs";

test("two process boundaries preserve Windows discovery and isolate family credentials", () => {
  const expected = { Path: "bin", ComSpec: "cmd.exe", PATHEXT: ".EXE", USERPROFILE: "profile", DEVFLOW_COPILOT_TOKEN: "fixture" };
  const pool = runnerEnvironment({ ...expected, DEVFLOW_COPILOT_EXECUTOR: "adapter", DEVFLOW_OTHER_TOKEN: "excluded",
    GITHUB_TOKEN: "excluded", NODE_OPTIONS: "excluded" }, "DEVFLOW_COPILOT", true);
  assert.deepEqual(pool, { ...expected, DEVFLOW_COPILOT_EXECUTOR: "adapter" });
  assert.deepEqual(runnerEnvironment(pool, "DEVFLOW_COPILOT"), expected);
});

const { mcpServers } = JSON.parse(readFileSync(new URL("./mcp-config.json", import.meta.url), "utf8"));
const config = mcpServers["devflow-cloud"];
const copilotIdentity = { mode: "agent", agent: "copilot" };

function fakeClient(identity, tools) {
  return {
    async callTool(request) {
      assert.deepEqual(request, { name: "connection_identity", arguments: {} });
      return { content: [{ type: "text", text: JSON.stringify(identity) }] };
    },
    async listTools(input) {
      if (!input) return { tools: tools.slice(0, 1).map((name) => ({ name })), nextCursor: "next" };
      assert.deepEqual(input, { cursor: "next" });
      return { tools: tools.slice(1).map((name) => ({ name })) };
    },
  };
}

test("the CLI configuration references the credential without embedding it and scopes the tool list", () => {
  assert.equal(config.type, "http");
  const endpoint = new URL(config.url);
  assert.equal(endpoint.origin, "https://mandeta-devflow-mcp.mandetalucas.workers.dev");
  assert.equal(endpoint.pathname, "/mcp");
  assert.deepEqual(config.headers, { Authorization: "Bearer ${DEVFLOW_COPILOT_TOKEN}" });
  assert.deepEqual(config.tools, [
    "connection_identity", "project_status", "claim_task", "get_context_pack", "get_file", "heartbeat_task",
    "acquire_file_lock", "release_file_lock", "create_branch", "commit_files", "open_pull_request", "complete_task",
  ]);
});

test("the smoke check verifies the Copilot identity and paginated tool catalog", async () => {
  await verifyCopilotConnection(fakeClient(copilotIdentity, config.tools), config.tools);
});

test("the smoke check rejects an operator credential or a different family", async () => {
  for (const identity of [{ mode: "operator" }, { mode: "agent", agent: "codex" }]) {
    await assert.rejects(verifyCopilotConnection(fakeClient(identity, config.tools), config.tools), /requires a credential bound/);
  }
});

test("the smoke check rejects malformed identity text", async () => {
  const malformedEndpoint = {
    async callTool() {
      return { content: [{ type: "text", text: "not json" }] };
    },
  };
  await assert.rejects(
    verifyCopilotConnection(malformedEndpoint, config.tools),
    /did not return a DevFlow credential identity/,
  );
});

test("the smoke check rejects a missing identity tool or an incomplete catalog", async () => {
  const olderEndpoint = { callTool: async () => ({ isError: true, content: [] }) };
  await assert.rejects(verifyCopilotConnection(olderEndpoint, config.tools), /did not return a DevFlow credential identity/);
  await assert.rejects(verifyCopilotConnection(fakeClient(copilotIdentity, ["connection_identity"]), config.tools), /does not expose all tools/);
});
