import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { CONTRACT_VERSION, ExecutionGatewaySchemas } from "../src/contracts/v3";
import type { AppEnv } from "../src/env";
import worker from "../src/index";
import { createArtifactStore } from "../src/services/artifacts";
import { harness } from "./fakes";
import { seedProject, testSecrets, uniqueSlug } from "./helpers";

const AGENT_FIXTURE = "test-collect-agent-fixture-0000000001";
const UNGRANTED_FIXTURE = "test-collect-agent-fixture-0000000002";
const READER_FIXTURE = "test-collect-reader-fixture-000000001";
const OPERATOR_FIXTURE = testSecrets.MCP_AUTH_TOKEN;
const input = { version: CONTRACT_VERSION, runId: "run", requestId: "request" };
const mediaType = "text/plain";
const payload = "test payload";
const toolName = "collect_artifacts";

type ToolResult = { isError?: boolean; content: { text: string }[] };

async function rpc<T>(env: AppEnv, bearer: string, method: string, params?: unknown) {
  const request = new Request("https://devflow.test/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(200);
  return response.json<{ result?: T; error?: { message: string } }>();
}

function call(env: AppEnv, bearer: string, args: Record<string, unknown> = input) {
  return rpc<ToolResult>(env, bearer, "tools/call", { name: toolName, arguments: args });
}

function resultData({ result, error }: Awaited<ReturnType<typeof call>>) {
  expect(error).toBeUndefined();
  expect(result?.isError).not.toBe(true);
  return ExecutionGatewaySchemas.collect_artifacts.response.parse(JSON.parse(result?.content[0]?.text ?? ""));
}

function expectToolError({ result }: Awaited<ReturnType<typeof call>>, code: RegExp) {
  expect(result?.isError).toBe(true);
  expect(result?.content[0]?.text).toMatch(code);
}

describe("collect_artifacts via authenticated MCP", () => {
  let baseEnv: AppEnv;
  let scopedEnv: AppEnv;
  let ownProject: string;
  let otherProject: string;

  function put(project: string, run: string, id: string) {
    return createArtifactStore(baseEnv.V3_ARTIFACTS, baseEnv.DB).put(
      { version: CONTRACT_VERSION, projectId: project, runId: run },
      id,
      mediaType,
      new TextEncoder().encode(payload),
    );
  }

  beforeEach(async () => {
    baseEnv = {
      ...harness().env,
      MCP_AGENT_TOKENS: JSON.stringify({ codex: AGENT_FIXTURE, claude: UNGRANTED_FIXTURE }),
      MCP_READ_ONLY_TOKEN: READER_FIXTURE,
    };
    const [own, other] = await Promise.all([seedProject([]), seedProject([])]);
    ownProject = own.slug;
    otherProject = other.slug;
    scopedEnv = Object.assign({}, baseEnv, {
      V3_ROUTING_CONFIG: JSON.stringify({
        agentGrants: { codex: { projectId: ownProject, capabilities: ["build"] } },
        projects: {},
      }),
    });
  });

  it("derives the project from the agent grant and only returns metadata for the requested run", async () => {
    await Promise.all([
      put(ownProject, input.runId, "report"),
      put(ownProject, "run-other", "other-run"),
      put(otherProject, input.runId, "other-project"),
    ]);
    expect(resultData(await call(scopedEnv, AGENT_FIXTURE))).toEqual({
      version: CONTRACT_VERSION,
      projectId: ownProject,
      runId: input.runId,
      artifacts: [{ artifactId: "report", mediaType, sizeBytes: payload.length }],
    });
    expect(resultData(await call(scopedEnv, AGENT_FIXTURE, { ...input, project_slug: ownProject })).projectId)
      .toBe(ownProject);
  });

  it("rejects out-of-scope projects and agents without a grant", async () => {
    expectToolError(await call(scopedEnv, AGENT_FIXTURE, { ...input, project_slug: otherProject }), /^forbidden:/);
    expectToolError(await call(scopedEnv, UNGRANTED_FIXTURE, { ...input, project_slug: ownProject }), /^forbidden:/);
    expectToolError(await call(Object.assign({}, baseEnv, { V3_ROUTING_CONFIG: undefined }), AGENT_FIXTURE), /^not_configured:/);
  });

  it("lets operators list existing projects without a routing config and reports missing projects", async () => {
    await put(otherProject, input.runId, "operator-report");
    const other = await call(baseEnv, OPERATOR_FIXTURE, { ...input, project_slug: otherProject });
    expect(resultData(other)).toMatchObject({
      projectId: otherProject,
      artifacts: [{ artifactId: "operator-report", mediaType, sizeBytes: payload.length }],
    });
    const missing = await call(baseEnv, OPERATOR_FIXTURE, { ...input, project_slug: uniqueSlug("missing") });
    expectToolError(missing, /^not_found:/);
    expectToolError(await call(baseEnv, OPERATOR_FIXTURE), /^invalid_input: project_slug/);
  });

  it("round trips the contract cursor without omissions or duplicates", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `artifact-${String(i).padStart(3, "0")}`);
    await Promise.all(ids.map((id) => put(ownProject, input.runId, id)));
    const first = resultData(await call(scopedEnv, AGENT_FIXTURE));
    expect(first.artifacts.map(({ artifactId }) => artifactId)).toEqual(ids.slice(0, 100));
    expect(first.nextCursor).toBe(ids[99]);
    const second = resultData(await call(scopedEnv, AGENT_FIXTURE, { ...input, cursor: first.nextCursor }));
    expect(second.artifacts.map(({ artifactId }) => artifactId)).toEqual(ids.slice(100));
    expect(second.nextCursor).toBeUndefined();
  });

  it("filters by artifactId within the authorized scope and rejects artifactId with cursor", async () => {
    await Promise.all([
      put(ownProject, input.runId, "report-a"),
      put(ownProject, input.runId, "report-b"),
      put(ownProject, "run-other", "other-run"),
      put(otherProject, input.runId, "other-project"),
    ]);
    const found = resultData(await call(scopedEnv, AGENT_FIXTURE, { ...input, artifactId: "report-a" }));
    expect(found).toEqual({
      version: CONTRACT_VERSION,
      projectId: ownProject,
      runId: input.runId,
      artifacts: [{ artifactId: "report-a", mediaType, sizeBytes: payload.length }],
    });
    expect(found.nextCursor).toBeUndefined();

    expect(resultData(await call(scopedEnv, AGENT_FIXTURE, { ...input, artifactId: "other-run" })).artifacts).toEqual([]);
    expect(resultData(await call(scopedEnv, AGENT_FIXTURE, { ...input, artifactId: "other-project" })).artifacts).toEqual([]);
    expectToolError(await call(scopedEnv, AGENT_FIXTURE, { ...input, artifactId: "report-a", cursor: "report-a" }), /^invalid_input:/);
  });

  it("validates the V3 request and rejects a caller-supplied contract project ID", async () => {
    const invalidInputs = [
      { ...input, version: 2 },
      { ...input, requestId: undefined },
      { ...input, cursor: "a".repeat(129) },
      { ...input, projectId: otherProject },
    ];
    for (const args of invalidInputs) {
      const outcome = await call(scopedEnv, AGENT_FIXTURE, args);
      expect(outcome.error !== undefined || outcome.result?.isError === true).toBe(true);
    }
  });

  it("does not expose artifact collection to the status-only credential", async () => {
    const { result } = await rpc<{ tools: { name: string }[] }>(scopedEnv, READER_FIXTURE, "tools/list");
    expect(result?.tools.map(({ name }) => name)).toContain("project_status");
    expect(result?.tools.map(({ name }) => name)).not.toContain(toolName);
    const outcome = await call(scopedEnv, READER_FIXTURE, { ...input, project_slug: ownProject });
    expect(outcome.error !== undefined || outcome.result?.isError === true).toBe(true);
  });
});
