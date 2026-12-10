import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const configFile = new URL("./mcp-config.json", import.meta.url);
const timeout = 15_000;

export async function verifyCopilotConnection(client, requiredTools) {
  const identityResult = await client.callTool(
    { name: "connection_identity", arguments: {} },
    undefined,
    { timeout },
  );
  const identityText = identityResult.content?.[0];
  if (identityResult.isError || identityText?.type !== "text") {
    throw new Error("The endpoint did not return a DevFlow credential identity. Check the server deployment and access.");
  }

  let identity;
  try {
    identity = JSON.parse(identityText.text);
  } catch {
    throw new Error("The endpoint did not return a DevFlow credential identity. Check the server deployment and access.");
  }
  if (identity?.mode !== "agent" || identity.agent !== "copilot") {
    throw new Error("The endpoint requires a credential bound to the copilot agent family.");
  }

  const available = new Set();
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, { timeout });
    for (const tool of page.tools) available.add(tool.name);
    cursor = page.nextCursor;
  } while (cursor);

  if (requiredTools.some((tool) => !available.has(tool))) {
    throw new Error("The DevFlow endpoint does not expose all tools in the Copilot configuration.");
  }
}

async function main() {
  const token = process.env.DEVFLOW_COPILOT_TOKEN;
  if (!token) {
    console.error("Set DEVFLOW_COPILOT_TOKEN through your secret manager and retry.");
    process.exitCode = 1;
    return;
  }

  const { mcpServers } = JSON.parse(readFileSync(configFile, "utf8"));
  const config = mcpServers["devflow-cloud"];
  const client = new Client({ name: "devflow-copilot-smoke", version: "1.0.0" });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
    });
    await client.connect(transport, { timeout });
    await verifyCopilotConnection(client, config.tools);
    console.log("DevFlow Cloud authenticated the copilot family and exposes its workflow tools.");
  } finally {
    await client.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => {
    console.error("Copilot MCP check failed. Verify the endpoint deployment and the credential bound to copilot.");
    process.exitCode = 1;
  });
}
