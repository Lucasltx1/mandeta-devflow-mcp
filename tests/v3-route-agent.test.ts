import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { CONTRACT_VERSION } from "../src/contracts/v3";
import { circuitStub } from "../src/do/provider-circuit";
import type { AppEnv } from "../src/env";
import worker from "../src/index";
import {
  registerAgentProfile, registerModel, registerProvider, registerRuntime, registerWorker,
} from "../src/services/agent-registry";
import { reserveBudget } from "../src/services/run-budget";
import { harness } from "./fakes";
import { seedProject, testSecrets, uniqueSlug } from "./helpers";

const AGENT_FIXTURE = "test-route-agent-bearer-0000000000001";
const UNGRANTED_FIXTURE = "test-route-agent-bearer-0000000000002";
const READER_FIXTURE = "test-route-reader-bearer-0000000000003";
const requests = { required_capabilities: ["build"] };
const agentId = "builder";
const estimate = { agentId, tokens: 20, costUsdMicros: 5, latencyMs: 100 };

function projectSettings(killSwitchEnabled: boolean) {
  return {
    capabilities: ["build", "test"],
    policy: { maxAutonomyLevel: 3, maxTokensPerRun: 100, maxCostUsdMicrosPerRun: 50, killSwitchEnabled },
    remainingBudget: { tokens: 80, costUsdMicros: 30 },
    estimates: [estimate],
  };
}

async function rpc<T>(env: AppEnv, bearer: string, method: string, params?: unknown): Promise<T> {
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
  const body = await response.json<{ result?: T; error?: { message: string } }>();
  if (body.result === undefined) throw new Error(body.error?.message ?? "Missing MCP result");
  return body.result;
}

function call(env: AppEnv, bearer: string, args: Record<string, unknown>) {
  return rpc<{ isError?: boolean; content: { text: string }[] }>(
    env, bearer, "tools/call", { name: "route_agent", arguments: args },
  );
}

function resultData(result: Awaited<ReturnType<typeof call>>): unknown {
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0]?.text ?? "");
}

describe("route_agent via authenticated MCP", () => {
  let baseEnv: AppEnv;
  let routingEnv: AppEnv;
  let ownProject: string;
  let otherProject: string;
  let providerId: string;

  beforeEach(async () => {
    baseEnv = {
      ...harness().env,
      MCP_AGENT_TOKENS: JSON.stringify({ codex: AGENT_FIXTURE, claude: UNGRANTED_FIXTURE }),
      MCP_READ_ONLY_TOKEN: READER_FIXTURE,
    };
    const [own, other] = await Promise.all([seedProject([]), seedProject([])]);
    ownProject = own.slug;
    otherProject = other.slug;
    providerId = uniqueSlug("provider");
    const runtimeId = uniqueSlug("runtime");
    await Promise.all([
      registerProvider(baseEnv, { providerId, displayName: "Test provider" }),
      registerRuntime(baseEnv, { runtimeId, displayName: "Test runtime" }),
    ]);
    await Promise.all([
      registerModel(baseEnv, { providerId, modelId: providerId, displayName: "Test model" }),
      registerWorker(baseEnv, { runtimeId, workerId: runtimeId, displayName: "Test worker" }),
    ]);
    await Promise.all([ownProject, otherProject].map((projectId) => registerAgentProfile(baseEnv, {
      version: CONTRACT_VERSION, projectId, agentId, displayName: "Test builder",
      capabilities: ["build", "test"], runtimeId, providerId, modelId: providerId, workerId: runtimeId, enabled: true,
    })));
    const config = {
      agentGrants: { codex: { projectId: ownProject, capabilities: ["build"] } },
      projects: { [ownProject]: projectSettings(false), [otherProject]: projectSettings(true) },
    };
    routingEnv = Object.assign({}, baseEnv, { V3_ROUTING_CONFIG: JSON.stringify(config) });
  });

  it("derives the agent's project and returns the registry route", async () => {
    const result = await call(routingEnv, AGENT_FIXTURE, requests);
    expect(resultData(result)).toMatchObject({ status: "selected", projectId: ownProject, agentId, providerId, estimate });
  });

  it("rejects projects and capabilities beyond the agent's grant", async () => {
    const cases = [
      [AGENT_FIXTURE, { ...requests, project_slug: otherProject }],
      [AGENT_FIXTURE, { ...requests, required_capabilities: ["build", "test"] }],
      [UNGRANTED_FIXTURE, { ...requests, project_slug: ownProject }],
    ] as const;
    for (const [bearer, args] of cases) {
      const result = await call(routingEnv, bearer, args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/^forbidden:/);
    }
  });

  it("lets the operator select configured projects and reports an active kill switch", async () => {
    const operator = testSecrets.MCP_AUTH_TOKEN;
    const opened = await call(routingEnv, operator, { project_slug: ownProject, required_capabilities: ["test"] });
    expect(resultData(opened)).toMatchObject({ status: "selected", projectId: ownProject, agentId });
    const blocked = await call(routingEnv, operator, { ...requests, project_slug: otherProject });
    expect(resultData(blocked)).toEqual({ status: "blocked", reason: "kill_switch_enabled", projectId: otherProject });
    const missing = await call(routingEnv, operator, requests);
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toMatch(/^invalid_input: project_slug/);
  });

  it("returns no route when the operator's budget or requested autonomy excludes the candidate", async () => {
    const context = {
      ...projectSettings(false),
      remainingBudget: { tokens: estimate.tokens - 1, costUsdMicros: estimate.costUsdMicros },
    };
    const constrained = Object.assign({}, baseEnv, {
      V3_ROUTING_CONFIG: { agentGrants: {}, projects: { [ownProject]: context } },
    });
    const operator = testSecrets.MCP_AUTH_TOKEN;
    expect(resultData(await call(constrained, operator, { ...requests, project_slug: ownProject })))
      .toEqual({ status: "no_route", projectId: ownProject });
    expect(resultData(await call(routingEnv, operator, { ...requests, project_slug: ownProject, autonomy_level: 4 })))
      .toEqual({ status: "no_route", projectId: ownProject });
  });

  it("routes on the balance left by the project's runs", async () => {
    const limit = projectSettings(false).remainingBudget;
    const reserve = (projectId: string, tokens: number) =>
      reserveBudget(baseEnv.DB, { projectId, runId: uniqueSlug("run") }, { tokens, costUsdMicros: 1 }, limit);
    await reserve(otherProject, limit.tokens);
    await reserve(ownProject, limit.tokens - estimate.tokens);
    expect(resultData(await call(routingEnv, AGENT_FIXTURE, requests))).toMatchObject({ status: "selected", agentId });
    await reserve(ownProject, 1);
    expect(resultData(await call(routingEnv, AGENT_FIXTURE, requests))).toEqual({ status: "no_route", projectId: ownProject });
  });

  it("answers no route when only the cost balance is gone", async () => {
    const limit = projectSettings(false).remainingBudget;
    await reserveBudget(baseEnv.DB, { projectId: ownProject, runId: "run-1" },
      { tokens: 1, costUsdMicros: limit.costUsdMicros - estimate.costUsdMicros + 1 }, limit);
    expect(resultData(await call(routingEnv, AGENT_FIXTURE, requests))).toEqual({ status: "no_route", projectId: ownProject });
  });

  it("rejects injected permissions and refuses to route without valid server configuration", async () => {
    const injected = await call(routingEnv, AGENT_FIXTURE, {
      ...requests, permissions: { projectId: otherProject, capabilities: ["build", "test"] },
    });
    expect(injected.isError).toBe(true);
    for (const env of [Object.assign({}, baseEnv, { V3_ROUTING_CONFIG: undefined }), Object.assign({}, baseEnv, { V3_ROUTING_CONFIG: "{invalid" })]) {
      const result = await call(env, AGENT_FIXTURE, requests);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/^not_configured:/);
    }
  });

  it("does not expose route_agent to the read-only credential", async () => {
    const result = await rpc<{ tools: { name: string }[] }>(routingEnv, READER_FIXTURE, "tools/list");
    expect(result.tools.map(({ name }) => name)).not.toContain("route_agent");
  });

  it("releases a half-open circuit probe without recording a provider outcome", async () => {
    const circuit = circuitStub(baseEnv.PROVIDER_CIRCUIT_DO, ownProject, providerId);
    const settings = { failureThreshold: 1, cooldownMs: 30_000, probeTimeoutMs: 30_000 };
    const past = Date.now() - 60_000;
    const attempt = await circuit.acquire(past, settings);
    if (attempt === null) throw new Error("Expected a fresh circuit");
    await circuit.finish(attempt, "provider_failure", past, settings);
    const first = await call(routingEnv, AGENT_FIXTURE, requests);
    expect(resultData(first)).toMatchObject({ status: "selected" });
    const second = await call(routingEnv, AGENT_FIXTURE, requests);
    expect(resultData(second)).toMatchObject({ status: "selected" });
  });
});
