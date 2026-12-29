/**
 * mandeta-devflow-v3 task 7: V3 contracts (src/contracts/v3.ts), Agent Registry
 * (src/services/agent-registry.ts) and Agent Router (src/services/agent-router.ts) on the local D1.
 * mandeta-devflow-v3-runtime task 1: circuit state shared through ProviderCircuitDO.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  AgentProfileSchema,
  BudgetPolicySchema,
  ExecutionGatewaySchemas,
  ModelGatewaySchemas,
  type AgentProfile,
  type BudgetPolicy,
} from "../src/contracts/v3";
import {
  discoverAgents,
  getAgentProfile,
  registerAgentProfile,
  registerAgentWithComponents,
  registerModel,
  registerProvider,
  registerRuntime,
  registerWorker,
  setAgentTrustLevel,
} from "../src/services/agent-registry";
import type { CircuitOutcome, CircuitSettings } from "../src/do/provider-circuit";
import { AgentRouter, type RoutingContext, type RoutingRequest } from "../src/services/agent-router";
import { seedProject, uniqueSlug } from "./helpers";

const withCode = (code: string) => expect.objectContaining({ name: "ServiceError", code });
const OPERATOR = { operator: true } as const;

/** A project with two runtimes, two providers and a model on each; ids are unique per call. */
async function seedRegistry() {
  const { slug } = await seedProject([]);
  const suffix = uniqueSlug("v3");
  const ids = {
    runtime: `rt-${suffix}`,
    worker: `w-${suffix}`,
    otherRuntime: `rt2-${suffix}`,
    otherWorker: `w2-${suffix}`,
    provider: `pv-${suffix}`,
    model: `m-${suffix}`,
    otherProvider: `pv2-${suffix}`,
    otherModel: `m2-${suffix}`,
  };
  await registerRuntime(env, { runtimeId: ids.runtime, displayName: "OpenHands" });
  await registerRuntime(env, { runtimeId: ids.otherRuntime, displayName: "OpenCode" });
  await registerWorker(env, { workerId: ids.worker, runtimeId: ids.runtime, displayName: "worker 1" });
  await registerWorker(env, { workerId: ids.otherWorker, runtimeId: ids.otherRuntime, displayName: "worker 2" });
  await registerProvider(env, { providerId: ids.provider, displayName: "vLLM" });
  await registerProvider(env, { providerId: ids.otherProvider, displayName: "Workers AI" });
  await registerModel(env, { modelId: ids.model, providerId: ids.provider, displayName: "Qwen Coder" });
  await registerModel(env, { modelId: ids.otherModel, providerId: ids.otherProvider, displayName: "Llama 3.1 8B" });

  const profile = (agentId: string, overrides: Partial<AgentProfile> = {}): AgentProfile => ({
    version: 3,
    projectId: slug,
    agentId,
    displayName: agentId,
    capabilities: ["build"],
    runtimeId: ids.runtime,
    workerId: ids.worker,
    providerId: ids.provider,
    modelId: ids.model,
    enabled: true,
    ...overrides,
  });
  return { slug, ids, profile };
}

const agentIds = (routes: readonly { readonly profile: AgentProfile }[]) => routes.map(({ profile }) => profile.agentId);

describe("V3 contracts", () => {
  const scope = { version: 3, projectId: "p1", runId: "r1", requestId: "q1" } as const;

  it("exposes exactly the seven Execution Gateway operations of the SPEC", () => {
    expect(Object.keys(ExecutionGatewaySchemas).sort()).toEqual([
      "cancel",
      "checkpoint",
      "collect_artifacts",
      "heartbeat",
      "resume",
      "start",
      "status",
    ]);
  });

  it("accepts a valid start request and rejects unknown fields on extended schemas", () => {
    const start = { ...scope, taskId: "t1", agentId: "a1", runtimeId: "rt", workerId: "w" };

    expect(ExecutionGatewaySchemas.start.request.safeParse(start).success).toBe(true);
    expect(ExecutionGatewaySchemas.start.request.safeParse({ ...start, extra: 1 }).success).toBe(false);
    expect(ExecutionGatewaySchemas.status.request.safeParse({ ...scope, extra: 1 }).success).toBe(false);
  });

  it("rejects another contract version and identifiers with path characters or over 128 chars", () => {
    const parse = (overrides: Record<string, unknown>) => ExecutionGatewaySchemas.status.request.safeParse({ ...scope, ...overrides }).success;

    expect(parse({ version: 2 })).toBe(false);
    expect(parse({ runId: "../etc" })).toBe(false);
    expect(parse({ runId: "a".repeat(129) })).toBe(false);
    expect(parse({ runId: "a".repeat(128) })).toBe(true);
  });

  it("requires an ISO 8601 lease expiry on heartbeat", () => {
    const heartbeat = (leaseExpiresAt: string) =>
      ExecutionGatewaySchemas.heartbeat.response.safeParse({ version: 3, projectId: "p", runId: "r", leaseExpiresAt }).success;

    expect(heartbeat("2026-12-17T10:00:00Z")).toBe(true);
    expect(heartbeat("tomorrow")).toBe(false);
  });

  it("bounds the budget policy: autonomy 0-6 and non-negative integer limits", () => {
    const policy: BudgetPolicy = { version: 3, projectId: "p", maxAutonomyLevel: 6, maxTokensPerRun: 0, maxCostUsdMicrosPerRun: 0, killSwitchEnabled: false };

    expect(BudgetPolicySchema.safeParse(policy).success).toBe(true);
    expect(BudgetPolicySchema.safeParse({ ...policy, maxAutonomyLevel: 7 }).success).toBe(false);
    expect(BudgetPolicySchema.safeParse({ ...policy, maxTokensPerRun: -1 }).success).toBe(false);
    expect(BudgetPolicySchema.safeParse({ ...policy, maxCostUsdMicrosPerRun: 1.5 }).success).toBe(false);
  });

  it("rejects an agent profile with an empty display name", () => {
    const profile: AgentProfile = {
      version: 3,
      projectId: "p",
      agentId: "a",
      displayName: "",
      capabilities: [],
      runtimeId: "r",
      modelId: "m",
      providerId: "pv",
      workerId: "w",
      enabled: true,
    };

    expect(AgentProfileSchema.safeParse(profile).success).toBe(false);
  });

  it("validates checkpoint, resume and collect_artifacts payloads", () => {
    const artifact = { artifactId: "art-1", mediaType: "text/plain", sizeBytes: 10 };
    const runScope = { version: 3, projectId: "p", runId: "r" } as const;

    expect(ExecutionGatewaySchemas.checkpoint.response.safeParse({ ...runScope, checkpointId: "c1" }).success).toBe(true);
    expect(ExecutionGatewaySchemas.resume.request.safeParse(scope).success).toBe(false);
    expect(ExecutionGatewaySchemas.resume.request.safeParse({ ...scope, checkpointId: "c1" }).success).toBe(true);
    expect(ExecutionGatewaySchemas.collect_artifacts.response.safeParse({ ...runScope, artifacts: [artifact] }).success).toBe(true);
    expect(ExecutionGatewaySchemas.collect_artifacts.response.safeParse({ ...runScope, artifacts: [{ ...artifact, mediaType: "not a type" }] }).success).toBe(false);
    expect(ExecutionGatewaySchemas.collect_artifacts.response.safeParse({ ...runScope, artifacts: Array.from({ length: 101 }, () => artifact) }).success).toBe(false);
  });

  it("requires non-negative integer usage in a model response", () => {
    const usage = { inputTokens: 1, outputTokens: 2, costUsdMicros: 3 };
    const response = { ...scope, modelId: "m", providerId: "p", text: "ok", usage };

    expect(ModelGatewaySchemas.generate.response.safeParse(response).success).toBe(true);
    expect(ModelGatewaySchemas.generate.response.safeParse({ ...response, usage: { ...usage, costUsdMicros: -1 } }).success).toBe(false);
    expect(ModelGatewaySchemas.generate.response.safeParse({ ...response, usage: { inputTokens: 1, outputTokens: 2 } }).success).toBe(false);
  });

  it("rejects a model request without messages or with a role outside system/user/assistant", () => {
    const request = { ...scope, modelId: "m", providerId: "p", maxOutputTokens: 1 };

    expect(ModelGatewaySchemas.generate.request.safeParse({ ...request, messages: [{ role: "user", content: "hi" }] }).success).toBe(true);
    expect(ModelGatewaySchemas.generate.request.safeParse({ ...request, messages: [] }).success).toBe(false);
    expect(ModelGatewaySchemas.generate.request.safeParse({ ...request, messages: [{ role: "tool", content: "x" }] }).success).toBe(false);
  });
});

describe("Agent Registry v3", () => {
  it("registers a profile on probation whose contract part still validates against AgentProfileSchema", async () => {
    const { profile } = await seedRegistry();

    const stored = await registerAgentProfile(env, profile("agent-a"));

    expect(stored).toMatchObject({ trustLevel: "probation", revision: 1 });
    expect(AgentProfileSchema.safeParse(stored.profile).success).toBe(true);
  });

  it("stores repeated capabilities once, sorted", async () => {
    const { slug, profile } = await seedRegistry();

    await registerAgentProfile(env, profile("agent-a", { capabilities: ["test", "build", "test"] }));

    expect((await getAgentProfile(env, slug, "agent-a"))?.profile.capabilities).toEqual(["build", "test"]);
  });

  it("requires expectedRevision to update and refuses a stale revision", async () => {
    const { profile } = await seedRegistry();
    await registerAgentProfile(env, profile("agent-a"));

    await expect(registerAgentProfile(env, profile("agent-a"))).rejects.toThrow(withCode("conflict"));
    const updated = await registerAgentProfile(env, profile("agent-a", { displayName: "Agent A" }), { expectedRevision: 1 });
    await expect(registerAgentProfile(env, profile("agent-a"), { expectedRevision: 1 })).rejects.toThrow(withCode("conflict"));

    expect(updated).toMatchObject({ revision: 2, profile: { displayName: "Agent A" } });
  });

  it("refuses an update of a profile that does not exist", async () => {
    const { profile } = await seedRegistry();

    await expect(registerAgentProfile(env, profile("ghost"), { expectedRevision: 1 })).rejects.toThrow(withCode("not_found"));
  });

  it("refuses a worker from another runtime or a model from another provider", async () => {
    const { ids, profile } = await seedRegistry();

    await expect(registerAgentProfile(env, profile("x", { workerId: ids.otherWorker }))).rejects.toThrow(withCode("invalid_input"));
    await expect(registerAgentProfile(env, profile("x", { modelId: ids.otherModel }))).rejects.toThrow(withCode("invalid_input"));
  });

  it("refuses unknown references, an unknown project and fields outside the contract", async () => {
    const { profile } = await seedRegistry();

    await expect(registerAgentProfile(env, profile("x", { modelId: "missing" }))).rejects.toThrow(withCode("not_found"));
    await expect(registerAgentProfile(env, profile("x", { projectId: "no-such-project" }))).rejects.toThrow(withCode("not_found"));
    await expect(registerAgentProfile(env, { ...profile("x"), extra: 1 })).rejects.toThrow(withCode("invalid_input"));
  });

  it("never moves a model to another provider or a worker to another runtime", async () => {
    const { ids } = await seedRegistry();

    await expect(registerModel(env, { modelId: ids.model, providerId: ids.otherProvider, displayName: "moved" })).rejects.toThrow(withCode("conflict"));
    await expect(registerWorker(env, { workerId: ids.worker, runtimeId: ids.otherRuntime, displayName: "moved" })).rejects.toThrow(withCode("conflict"));
    await expect(registerWorker(env, { workerId: `new-${ids.worker}`, runtimeId: "missing", displayName: "w" })).rejects.toThrow(withCode("not_found"));
  });

  it("rejects a component row without a primary key at the database level", async () => {
    await expect(env.DB.prepare("INSERT INTO v3_providers (display_name) VALUES (?1)").bind("no id").run()).rejects.toThrow(/NOT NULL/);
  });

  it("discovers enabled agents in agent id order and filters by capability", async () => {
    const { slug, profile } = await seedRegistry();
    await registerAgentProfile(env, profile("b-agent"));
    await registerAgentProfile(env, profile("a-agent", { capabilities: ["build", "test"] }));
    await registerAgentProfile(env, profile("c-agent", { enabled: false }));

    expect(agentIds(await discoverAgents(env, slug))).toEqual(["a-agent", "b-agent"]);
    expect(agentIds(await discoverAgents(env, slug, { capability: "test" }))).toEqual(["a-agent"]);
  });

  it("hides an agent while any of its runtime, worker, provider or model is disabled", async () => {
    const { slug, ids, profile } = await seedRegistry();
    await registerAgentProfile(env, profile("a-agent"));
    const toggles: Record<string, (enabled: boolean) => Promise<void>> = {
      runtime: (enabled) => registerRuntime(env, { runtimeId: ids.runtime, displayName: "OpenHands", enabled }),
      worker: (enabled) => registerWorker(env, { workerId: ids.worker, runtimeId: ids.runtime, displayName: "worker 1", enabled }),
      provider: (enabled) => registerProvider(env, { providerId: ids.provider, displayName: "vLLM", enabled }),
      model: (enabled) => registerModel(env, { modelId: ids.model, providerId: ids.provider, displayName: "Qwen Coder", enabled }),
    };

    for (const [component, toggle] of Object.entries(toggles)) {
      await toggle(false);
      expect(agentIds(await discoverAgents(env, slug)), `${component} disabled`).toEqual([]);
      await toggle(true);
      expect(agentIds(await discoverAgents(env, slug)), `${component} enabled again`).toEqual(["a-agent"]);
    }
  });

  it("filters discovery by minimum trust level among agents of mixed trust", async () => {
    const { slug, profile } = await seedRegistry();
    await registerAgentProfile(env, profile("on-probation"));
    await registerAgentProfile(env, profile("light-agent"));
    await registerAgentProfile(env, profile("heavy-agent"));
    await setAgentTrustLevel(env, { projectId: slug, agentId: "light-agent", trustLevel: "light" }, OPERATOR);
    await setAgentTrustLevel(env, { projectId: slug, agentId: "heavy-agent", trustLevel: "heavy" }, OPERATOR);

    expect(agentIds(await discoverAgents(env, slug))).toEqual(["heavy-agent", "light-agent", "on-probation"]);
    expect(agentIds(await discoverAgents(env, slug, { minTrustLevel: "light" }))).toEqual(["heavy-agent", "light-agent"]);
    expect(agentIds(await discoverAgents(env, slug, { minTrustLevel: "heavy" }))).toEqual(["heavy-agent"]);
  });

  it("keeps projects isolated and removes profiles with their project", async () => {
    const { slug, profile } = await seedRegistry();
    const other = await seedRegistry();
    await registerAgentProfile(env, profile("a-agent"));

    expect(await discoverAgents(env, other.slug)).toEqual([]);
    await env.DB.prepare("DELETE FROM projects WHERE slug = ?1").bind(slug).run();
    expect(await getAgentProfile(env, slug, "a-agent")).toBeNull();
  });

  it("validates the discovery limit", async () => {
    const { slug } = await seedRegistry();

    await expect(discoverAgents(env, slug, { limit: 0 })).rejects.toThrow(withCode("invalid_input"));
    await expect(discoverAgents(env, slug, { limit: 201 })).rejects.toThrow(withCode("invalid_input"));
  });

  it("refuses an enabled profile with review below trust heavy", async () => {
    const { profile } = await seedRegistry();

    await expect(registerAgentProfile(env, profile("reviewer", { capabilities: ["review"] }))).rejects.toThrow(withCode("forbidden"));
  });

  it("lets only the operator change trust, then allows review and blocks a demotion while enabled", async () => {
    const { slug, profile } = await seedRegistry();
    const disabled = await registerAgentProfile(env, profile("reviewer", { capabilities: ["review"], enabled: false }));
    const change = { projectId: slug, agentId: "reviewer", trustLevel: "heavy" } as const;

    await expect(setAgentTrustLevel(env, change, { operator: false })).rejects.toThrow(withCode("forbidden"));
    const promoted = await setAgentTrustLevel(env, change, OPERATOR);
    const enabled = await registerAgentProfile(env, profile("reviewer", { capabilities: ["review"] }), { expectedRevision: promoted.revision });

    expect(promoted).toMatchObject({ trustLevel: "heavy", revision: disabled.revision + 1 });
    expect(enabled.profile.enabled).toBe(true);
    await expect(setAgentTrustLevel(env, { ...change, trustLevel: "light" }, OPERATOR)).rejects.toThrow(withCode("conflict"));
    expect(agentIds(await discoverAgents(env, slug, { minTrustLevel: "heavy" }))).toEqual(["reviewer"]);
  });

  it("reports an unknown agent when changing trust", async () => {
    const { slug } = await seedRegistry();

    await expect(setAgentTrustLevel(env, { projectId: slug, agentId: "ghost", trustLevel: "light" }, OPERATOR)).rejects.toThrow(withCode("not_found"));
  });
});

describe("registering an agent with its components", () => {
  const counts = async () => {
    const tables = ["v3_providers", "v3_models", "v3_runtimes", "v3_workers"];
    const results = await env.DB.batch<{ n: number }>(tables.map((table) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`)));
    return results.map(({ results: [row] }) => row?.n ?? -1);
  };

  it("creates what is missing and leaves an agent the router can discover", async () => {
    const { slug, profile } = await seedRegistry();
    const suffix = uniqueSlug("new");
    const fresh = { runtimeId: `rt-${suffix}`, workerId: `w-${suffix}`, providerId: `pv-${suffix}`, modelId: `m-${suffix}` };
    const saved = await registerAgentWithComponents(env, profile("writer", fresh));
    expect(saved).toMatchObject({ profile: { projectId: slug, agentId: "writer", ...fresh }, trustLevel: "probation", revision: 1 });
    expect(agentIds(await discoverAgents(env, slug))).toEqual(["writer"]);
  });

  it("leaves existing components unchanged, even a disabled one", async () => {
    const { slug, ids, profile } = await seedRegistry();
    await registerProvider(env, { providerId: ids.provider, displayName: "vLLM", enabled: false });
    const before = await counts();
    await registerAgentWithComponents(env, profile("writer"));
    expect(await counts()).toEqual(before);
    expect(await env.DB.prepare("SELECT display_name, enabled FROM v3_providers WHERE provider_id = ?1").bind(ids.provider).first())
      .toEqual({ display_name: "vLLM", enabled: 0 });
    expect(await discoverAgents(env, slug)).toEqual([]);
  });

  it("creates nothing when the worker or the model belongs elsewhere, or an ID holds a credential", async () => {
    const { ids, profile } = await seedRegistry();
    const before = await counts();
    const fresh = uniqueSlug("orphan");
    for (const overrides of [
      { runtimeId: fresh, workerId: ids.worker },
      { providerId: fresh, modelId: ids.model },
      { providerId: fresh, modelId: fresh, workerId: ids.otherWorker },
      { providerId: fresh, modelId: `ghp_${"a1B2".repeat(9)}` },
    ]) await expect(registerAgentWithComponents(env, profile("writer", overrides))).rejects.toEqual(withCode("invalid_input"));
    expect(await counts()).toEqual(before);
  });

  it("creates nothing when the profile itself is refused", async () => {
    const { profile } = await seedRegistry();
    await registerAgentWithComponents(env, profile("known"));
    const before = await counts();
    const fresh = uniqueSlug("orphan");
    const components = { runtimeId: fresh, workerId: fresh, providerId: fresh, modelId: fresh };
    const refusals: [AgentProfile, number | undefined, string][] = [
      [profile("writer", { ...components, displayName: `ghp_${"a1B2".repeat(9)}` }), undefined, "invalid_input"],
      [profile("writer", { ...components, capabilities: ["review"] }), undefined, "forbidden"],
      [profile("writer", components), 1, "not_found"],
      [profile("known", components), undefined, "conflict"],
      [profile("known", components), 7, "conflict"],
      [profile("known", components), 0, "invalid_input"],
    ];
    for (const [input, expectedRevision, code] of refusals) {
      await expect(registerAgentWithComponents(env, input, expectedRevision === undefined ? {} : { expectedRevision })).rejects.toEqual(withCode(code));
    }
    expect(await counts()).toEqual(before);
  });

  it("updates only with the current revision, and can disable the agent", async () => {
    const { slug, profile } = await seedRegistry();
    await registerAgentWithComponents(env, profile("writer"));
    await expect(registerAgentWithComponents(env, profile("writer", { enabled: false }))).rejects.toMatchObject({ code: "conflict", details: { revision: 1 } });
    const fresh = uniqueSlug("replacement");
    const updated = profile("writer", { enabled: false, runtimeId: fresh, workerId: fresh, providerId: fresh, modelId: fresh });
    expect(await registerAgentWithComponents(env, updated, { expectedRevision: 1 })).toMatchObject({ profile: updated, revision: 2 });
    expect(await discoverAgents(env, slug)).toEqual([]);
  });

  it.each([undefined, 1])("leaves no components when a competing write wins (expected revision: %s)", async (expectedRevision) => {
    const { slug, profile } = await seedRegistry();
    const options = expectedRevision === undefined ? {} : { expectedRevision };
    if (expectedRevision !== undefined) await registerAgentWithComponents(env, profile("writer"));
    const before = await counts();
    const winner = profile("writer", { displayName: "Winner" });
    const fresh = uniqueSlug("loser");
    const loser = profile("writer", { runtimeId: fresh, workerId: fresh, providerId: fresh, modelId: fresh });
    let raced = false;
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true;
              await registerAgentWithComponents(env, winner, options);
            }
            return target.batch(statements);
          };
        }
        return property === "prepare" ? target.prepare.bind(target) : Reflect.get(target, property, target);
      },
    });

    await expect(registerAgentWithComponents({ DB: db }, loser, options)).rejects.toEqual(withCode("conflict"));
    expect(raced).toBe(true);
    expect(await getAgentProfile(env, slug, "writer")).toMatchObject({ profile: winner, revision: (expectedRevision ?? 0) + 1 });
    expect(await counts()).toEqual(before);
  });
});

describe("Agent Router v3", () => {
  async function seedRouting() {
    const registry = await seedRegistry();
    const { slug, ids, profile } = registry;
    await registerAgentProfile(env, profile("alpha"));
    await registerAgentProfile(env, profile("beta", { providerId: ids.otherProvider, modelId: ids.otherModel }));

    const request: RoutingRequest = { projectId: slug, requiredCapabilities: ["build"], autonomyLevel: 2 };
    const policy: BudgetPolicy = { version: 3, projectId: slug, maxAutonomyLevel: 3, maxTokensPerRun: 10_000, maxCostUsdMicrosPerRun: 1_000_000, killSwitchEnabled: false };
    const context = (overrides: Partial<RoutingContext> = {}): RoutingContext => ({
      permissions: { projectId: slug, capabilities: ["build", "review"] },
      policy,
      remainingBudget: { tokens: 10_000, costUsdMicros: 1_000_000 },
      estimates: [
        { agentId: "alpha", tokens: 100, costUsdMicros: 100, latencyMs: 100 },
        { agentId: "beta", tokens: 100, costUsdMicros: 100, latencyMs: 100 },
      ],
      ...overrides,
    });
    return { ...registry, request, policy, context };
  }

  async function routeId(router: AgentRouter, request: RoutingRequest, context: RoutingContext): Promise<string | null> {
    const route = await router.route(env, request, context);
    await route?.finish("success");
    return route?.agent.profile.agentId ?? null;
  }

  // Discovery already returns agents in agent id order, so this cannot tell the router's own
  // tie-break apart from the registry order; it pins the observable result.
  it("picks the same agent for the same state, the lower agent id on a score tie", async () => {
    const { request, context } = await seedRouting();
    const router = new AgentRouter();

    const first = await routeId(router, request, context());
    const second = await routeId(router, request, context());

    expect([first, second]).toEqual(["alpha", "alpha"]);
  });

  it("follows the configured weights", async () => {
    const { request, context } = await seedRouting();
    const estimates = [
      { agentId: "alpha", tokens: 1, costUsdMicros: 900, latencyMs: 1 },
      { agentId: "beta", tokens: 1, costUsdMicros: 10, latencyMs: 5_000 },
    ];

    const byCost = await routeId(new AgentRouter({ weights: { trust: 0, cost: 1, latency: 0 } }), request, context({ estimates }));
    const byLatency = await routeId(new AgentRouter({ weights: { trust: 0, cost: 0, latency: 1 } }), request, context({ estimates }));

    expect(byCost).toBe("beta");
    expect(byLatency).toBe("alpha");
  });

  it("rejects weights that are all zero", () => {
    expect(() => new AgentRouter({ weights: { trust: 0, cost: 0, latency: 0 } })).toThrow(withCode("invalid_input"));
  });

  it("routes nothing when the kill switch is on or the autonomy level exceeds the policy", async () => {
    const { request, policy, context } = await seedRouting();
    const router = new AgentRouter();

    expect(await routeId(router, request, context({ policy: { ...policy, killSwitchEnabled: true } }))).toBeNull();
    expect(await routeId(router, { ...request, autonomyLevel: 4 }, context())).toBeNull();
  });

  it("drops agents whose estimate exceeds the remaining budget", async () => {
    const { request, context } = await seedRouting();
    const router = new AgentRouter();

    expect(await routeId(router, request, context({ remainingBudget: { tokens: 50, costUsdMicros: 1_000_000 } }))).toBeNull();
    expect(await routeId(router, request, context({ remainingBudget: { tokens: 10_000, costUsdMicros: 50 } }))).toBeNull();
  });

  it("caps estimates by the policy limits even when the remaining budget is larger", async () => {
    const { request, policy, context } = await seedRouting();
    const router = new AgentRouter();

    expect(await routeId(router, request, context({ policy: { ...policy, maxTokensPerRun: 50 } }))).toBeNull();
    expect(await routeId(router, request, context({ policy: { ...policy, maxCostUsdMicrosPerRun: 50 } }))).toBeNull();
  });

  it("refuses a policy that belongs to another project", async () => {
    const { request, policy, context } = await seedRouting();

    await expect(new AgentRouter().route(env, request, context({ policy: { ...policy, projectId: "other" } }))).rejects.toThrow(withCode("forbidden"));
  });

  it("skips an agent that has only part of the required capabilities", async () => {
    const { request, context, profile } = await seedRouting();
    await registerAgentProfile(env, profile("delta", { capabilities: ["build", "test"] }));
    const estimates = [
      { agentId: "alpha", tokens: 1, costUsdMicros: 1, latencyMs: 1 },
      { agentId: "delta", tokens: 1, costUsdMicros: 1, latencyMs: 1 },
    ];
    const permissions = { projectId: request.projectId, capabilities: ["build", "test"] };

    const route = await routeId(new AgentRouter(), { ...request, requiredCapabilities: ["build", "test"] }, context({ permissions, estimates }));

    expect(route).toBe("delta");
  });

  it("honours the requested minimum trust level", async () => {
    const { slug, request, context } = await seedRouting();
    const router = new AgentRouter();
    const lightOnly = { ...request, minTrustLevel: "light" as const };

    const beforePromotion = await routeId(router, lightOnly, context());
    await setAgentTrustLevel(env, { projectId: slug, agentId: "beta", trustLevel: "light" }, OPERATOR);
    const afterPromotion = await routeId(router, lightOnly, context());

    expect(beforePromotion).toBeNull();
    expect(afterPromotion).toBe("beta");
  });

  it("refuses a grant for another project or without the required capability", async () => {
    const { request, context, slug } = await seedRouting();
    const router = new AgentRouter();

    await expect(router.route(env, request, context({ permissions: { projectId: slug, capabilities: [] } }))).rejects.toThrow(withCode("forbidden"));
    await expect(router.route(env, request, context({ permissions: { projectId: "other", capabilities: ["build"] } }))).rejects.toThrow(withCode("forbidden"));
  });

  it("refuses duplicated estimates for one agent", async () => {
    const { request, context } = await seedRouting();
    const estimate = { agentId: "alpha", tokens: 1, costUsdMicros: 1, latencyMs: 1 };

    await expect(new AgentRouter().route(env, request, context({ estimates: [estimate, estimate] }))).rejects.toThrow(withCode("invalid_input"));
  });

  it("skips excluded agents and agents without an estimate", async () => {
    const { request, context } = await seedRouting();
    const router = new AgentRouter();

    expect(await routeId(router, { ...request, excludeAgentIds: ["alpha"] }, context())).toBe("beta");
    expect(await routeId(router, request, context({ estimates: [{ agentId: "beta", tokens: 1, costUsdMicros: 1, latencyMs: 1 }] }))).toBe("beta");
  });

  it("routes a heavy capability only to an enabled heavy agent", async () => {
    const { slug, request, context, profile } = await seedRouting();
    await registerAgentProfile(env, profile("gamma", { capabilities: ["build", "review"], enabled: false }));
    const promoted = await setAgentTrustLevel(env, { projectId: slug, agentId: "gamma", trustLevel: "heavy" }, OPERATOR);
    const reviewRequest = { ...request, requiredCapabilities: ["review"] };
    const estimates = [{ agentId: "gamma", tokens: 1, costUsdMicros: 1, latencyMs: 1 }];
    const router = new AgentRouter();

    const whileDisabled = await routeId(router, reviewRequest, context({ estimates }));
    await registerAgentProfile(env, profile("gamma", { capabilities: ["build", "review"] }), { expectedRevision: promoted.revision });
    const whileEnabled = await routeId(router, reviewRequest, context({ estimates }));

    expect(whileDisabled).toBeNull();
    expect(whileEnabled).toBe("gamma");
  });

  describe("circuit breaker", () => {
    async function failTwice(router: AgentRouter, request: RoutingRequest, context: RoutingContext) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const route = await router.route(env, request, context);
        expect(route?.agent.profile.agentId).toBe("alpha");
        await route?.finish("provider_failure");
      }
    }

    it("opens after the failure threshold and falls back to another provider", async () => {
      const { request, context } = await seedRouting();
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000 }, () => 0);

      await failTwice(router, request, context());

      expect(await routeId(router, request, context())).toBe("beta");
    });

    it("lets a success reset the failure count while closed", async () => {
      const { request, context } = await seedRouting();
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000 }, () => 0);

      const failed = await router.route(env, request, context());
      await failed?.finish("provider_failure");
      await routeId(router, request, context());
      const failedAgain = await router.route(env, request, context());
      await failedAgain?.finish("provider_failure");

      expect(await routeId(router, request, context())).toBe("alpha");
    });

    it("sends a single probe after the cooldown and closes on its success", async () => {
      const { request, context } = await seedRouting();
      let now = 0;
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000, probeTimeoutMs: 500 }, () => now);
      await failTwice(router, request, context());

      now = 1_500;
      const probe = await router.route(env, request, context());
      const duringProbe = await routeId(router, request, context());
      await probe?.finish("success");
      const afterProbe = await routeId(router, request, context());

      expect(probe?.agent.profile.agentId).toBe("alpha");
      expect(duringProbe).toBe("beta");
      expect(afterProbe).toBe("alpha");
    });

    it("reopens for a full cooldown when the probe fails", async () => {
      const { request, context } = await seedRouting();
      let now = 0;
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000, probeTimeoutMs: 500 }, () => now);
      await failTwice(router, request, context());

      now = 1_500;
      await (await router.route(env, request, context()))?.finish("provider_failure");
      now = 2_000;
      const beforeCooldown = await routeId(router, request, context());
      now = 2_600;
      const afterCooldown = await routeId(router, request, context());

      expect(beforeCooldown).toBe("beta");
      expect(afterCooldown).toBe("alpha");
    });

    it("frees the provider right away when the probe is cancelled", async () => {
      const { request, context } = await seedRouting();
      let now = 0;
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000, probeTimeoutMs: 500 }, () => now);
      await failTwice(router, request, context());

      now = 1_500;
      await (await router.route(env, request, context()))?.finish("cancelled");
      now = 1_600;

      expect(await routeId(router, request, context())).toBe("alpha");
    });

    it("allows a new probe when the previous one times out without reporting", async () => {
      const { request, context } = await seedRouting();
      let now = 0;
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000, probeTimeoutMs: 500 }, () => now);
      await failTwice(router, request, context());

      now = 1_500;
      const silentProbe = await router.route(env, request, context());
      now = 2_100;
      const nextProbe = await router.route(env, request, context());
      await nextProbe?.finish("success");

      expect(silentProbe?.agent.profile.agentId).toBe("alpha");
      expect(nextProbe?.agent.profile.agentId).toBe("alpha");
    });

    it("keeps circuits separate per project for the same provider", async () => {
      const first = await seedRouting();
      const { slug: otherSlug } = await seedProject([]);
      await registerAgentProfile(env, { ...first.profile("alpha"), projectId: otherSlug });
      const otherRequest: RoutingRequest = { ...first.request, projectId: otherSlug };
      const otherContext = first.context({
        permissions: { projectId: otherSlug, capabilities: ["build"] },
        policy: { ...first.policy, projectId: otherSlug },
        estimates: [{ agentId: "alpha", tokens: 1, costUsdMicros: 1, latencyMs: 1 }],
      });
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000 }, () => 0);

      await failTwice(router, first.request, first.context());

      expect(await routeId(router, first.request, first.context())).toBe("beta");
      expect(await routeId(router, otherRequest, otherContext)).toBe("alpha");
    });

    it("counts a repeated finish of the same attempt once", async () => {
      const { request, context } = await seedRouting();
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000 }, () => 0);

      const route = await router.route(env, request, context());
      await route?.finish("provider_failure");
      await route?.finish("provider_failure");

      expect(await routeId(router, request, context())).toBe("alpha");
    });

    it("shares the circuit between router instances", async () => {
      const { request, context } = await seedRouting();
      const config = { failureThreshold: 2, cooldownMs: 1_000 };

      await failTwice(new AgentRouter(config, () => 0), request, context());

      expect(await routeId(new AgentRouter(config, () => 0), request, context())).toBe("beta");
    });

    it("grants a single probe when two routers race after the cooldown", async () => {
      const { request, context } = await seedRouting();
      let now = 0;
      const config = { failureThreshold: 2, cooldownMs: 1_000, probeTimeoutMs: 500 };
      const first = new AgentRouter(config, () => now);
      const second = new AgentRouter(config, () => now);
      await failTwice(first, request, context());

      now = 1_500;
      const routes = await Promise.all([first.route(env, request, context()), second.route(env, request, context())]);

      expect(routes.map((route) => route?.agent.profile.agentId).sort()).toEqual(["alpha", "beta"]);
    });

    it("ignores a late result from an attempt granted before the circuit opened", async () => {
      const { request, context } = await seedRouting();
      let now = 0;
      const router = new AgentRouter({ failureThreshold: 2, cooldownMs: 1_000, probeTimeoutMs: 500 }, () => now);
      const early = await router.route(env, request, context());
      await failTwice(router, request, context());

      now = 1_500;
      const probe = await router.route(env, request, context());
      await early?.finish("success");
      const whileProbing = await routeId(router, request, context());

      expect(early?.agent.profile.agentId).toBe("alpha");
      expect(probe?.agent.profile.agentId).toBe("alpha");
      // The early success must not close the circuit while the probe is still out.
      expect(whileProbing).toBe("beta");
    });

    it("leaves the time to the circuit object when no test clock is injected", async () => {
      const { request, context } = await seedRouting();
      const times: unknown[] = [];
      const recordingEnv = {
        DB: env.DB,
        PROVIDER_CIRCUIT_DO: circuitNamespace((id) => {
          const stub = env.PROVIDER_CIRCUIT_DO.get(id);
          return {
            acquire: (at: number | null, settings: CircuitSettings) => (times.push(at), stub.acquire(at, settings)),
            finish: (attempt: number, outcome: CircuitOutcome, at: number | null, settings: CircuitSettings) =>
              (times.push(at), stub.finish(attempt, outcome, at, settings)),
          };
        }),
      };

      const route = await new AgentRouter().route(recordingEnv, request, context());
      await route?.finish("success");

      expect(route?.agent.profile.agentId).toBe("alpha");
      expect(times).toEqual([null, null]);
    });

    it("starts the probe deadline on the circuit object's clock when it grants the probe", async () => {
      const stub = env.PROVIDER_CIRCUIT_DO.get(env.PROVIDER_CIRCUIT_DO.idFromName(uniqueSlug("circuit")));
      const settings = { failureThreshold: 1, cooldownMs: 1, probeTimeoutMs: 60_000 };
      const first = await stub.acquire(0, settings);
      await stub.finish(first ?? -1, "provider_failure", 0, settings);

      const probe = await stub.acquire(null, settings);
      const secondProbe = await stub.acquire(null, settings);

      expect(first).not.toBeNull();
      expect(probe).not.toBeNull();
      expect(secondProbe).toBeNull();
    });

    it("rejects instead of routing when the circuit state is unreachable", async () => {
      const { request, context } = await seedRouting();
      const down = new Error("circuit store down");
      const brokenEnv = {
        DB: env.DB,
        PROVIDER_CIRCUIT_DO: circuitNamespace(() => ({ acquire: () => Promise.reject(down) })),
      };

      await expect(new AgentRouter().route(brokenEnv, request, context())).rejects.toBe(down);
    });

    it("rejects finish when the outcome cannot be recorded", async () => {
      const { request, context } = await seedRouting();
      const down = new Error("circuit store down");
      let calls = 0;
      const flakyEnv = {
        DB: env.DB,
        PROVIDER_CIRCUIT_DO: circuitNamespace((id) =>
          calls++ === 0 ? env.PROVIDER_CIRCUIT_DO.get(id) : { finish: () => Promise.reject(down) }),
      };

      const route = await new AgentRouter().route(flakyEnv, request, context());

      expect(route?.agent.profile.agentId).toBe("alpha");
      await expect(route?.finish("success")).rejects.toBe(down);
    });
  });
});

/** Circuit namespace whose stubs come from `get`, to simulate an unreachable or failing store. */
function circuitNamespace(get: (id: DurableObjectId) => unknown): typeof env.PROVIDER_CIRCUIT_DO {
  return {
    idFromName: (name: string) => env.PROVIDER_CIRCUIT_DO.idFromName(name),
    get,
  } as unknown as typeof env.PROVIDER_CIRCUIT_DO;
}
