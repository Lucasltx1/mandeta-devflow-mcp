import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { DevflowClient, isFailure, readArguments, runAll } from "./runner.ts";
import { FatalError, ProtocolError, ToolRefusal } from "./worker.ts";

/** Real HTTP and MCP, stateless like the Worker. `down` makes the next requests fail. */
async function withServer(run: (url: URL, state: { down: number }) => Promise<void>) {
  const state = { down: 0 };
  const http = createServer((request, response) => {
    if (state.down > 0) { state.down -= 1; response.writeHead(503).end(); return; }
    if (request.headers.authorization !== "Bearer good") { response.writeHead(401).end(); return; }
    const server = new McpServer({ name: "fake", version: "1" });
    const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
    server.registerTool("connection_identity", {}, () => text({ mode: "agent", agent: "codex" }));
    server.registerTool("project_status", {}, () => text({ tasks: [] }));
    server.registerTool("claim_task", {}, () => ({ content: [{ type: "text", text: "conflict: taken" }], isError: true }));
    server.registerTool("heartbeat_task", {}, () => ({ content: [{ type: "text", text: "internal_error: unexpected failure" }], isError: true }));
    server.registerTool("get_tree", {}, () => ({ content: [{ type: "text", text: "not json" }] }));
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true } as ConstructorParameters<typeof StreamableHTTPServerTransport>[0]);
    void server.connect(transport as Transport).then(() => transport.handleRequest(request, response));
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  try {
    await run(new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`), state);
  } finally {
    http.closeAllConnections();
    http.close();
  }
}

test("calls tools, separates refusals from outages and reconnects", () => withServer(async (url, state) => {
  const client = new DevflowClient("codex", "good", url);
  assert.deepEqual(await client.call("project_status", {}), { tasks: [] });
  await assert.rejects(client.call("claim_task", {}), error => error instanceof ToolRefusal && error.code === "conflict");
  await assert.rejects(client.call("get_tree", {}), ProtocolError);
  // A server fault is worth retrying, unlike a refusal.
  await assert.rejects(client.call("heartbeat_task", {}), error => error instanceof Error && !(error instanceof ToolRefusal) && !(error instanceof ProtocolError));
  state.down = 1;
  await assert.rejects(client.call("project_status", {}), error => !(error instanceof ToolRefusal) && !(error instanceof FatalError));
  assert.deepEqual(await client.call("project_status", {}), { tasks: [] });
  await client.close();
}));

test("a family's failure is shown while the others are still running", async () => {
  const shown: string[] = [];
  let release = () => {};
  const running = new Promise<void>(resolve => { release = resolve; });
  const all = runAll(["claude", "codex"], family => family === "claude" ? running : Promise.reject(new Error("Bearer secret-value")), (family, entry) => { shown.push(`${family} ${JSON.stringify(entry)}`); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown.length, 1);
  assert.match(shown[0]!, /^codex .*failed/);
  assert.ok(!shown[0]!.includes("secret-value"));
  release();
  assert.equal(await all, false);
  assert.equal(await runAll(["claude"], async () => undefined, () => assert.fail("nothing to show")), true);
});

test("a rejected or foreign credential is fatal", () => withServer(async url => {
  await assert.rejects(new DevflowClient("codex", "bad", url).call("project_status", {}), FatalError);
  await assert.rejects(new DevflowClient("claude", "good", url).call("project_status", {}), FatalError);
}));

test("a blocked task fails a --once run, and a watching runner only for its own faults", () => {
  assert.equal(isFailure("blocked", true), true);
  assert.equal(isFailure("blocked", false), false);
  assert.equal(isFailure("review_failed", true), true);
  assert.equal(isFailure("review_failed", false), false);
  for (const once of [true, false]) {
    for (const outcome of ["misconfigured", "refused"] as const) assert.equal(isFailure(outcome, once), true, outcome);
    for (const outcome of ["idle", "delivered", "reviewed", "quota", "lost", "stopped"] as const) assert.equal(isFailure(outcome, once), false, outcome);
  }
});

test("the project is optional, except to run assigned tasks", () => {
  assert.equal(readArguments(["demo"]).project, "demo");
  assert.equal(readArguments(["--once"]).project, null);
  assert.throws(() => readArguments(["--assigned"]), /needs a project/);
  assert.throws(() => readArguments(["demo", "other"]), /at most one/);
  assert.throws(() => readArguments(["Bad_Slug"]), /at most one/);
});
