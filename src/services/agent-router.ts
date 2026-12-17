import { z } from "zod";
import { AgentProfileSchema, BudgetPolicySchema } from "../contracts/v3";
import {
  discoverAgents, HEAVY_CAPABILITIES, MAX_DISCOVERY_LIMIT, TRUST_LEVELS,
} from "./agent-registry";
import type { RegisteredAgentProfile } from "./agent-registry";
import { invalid, ServiceError } from "./errors";

const { projectId, agentId, capabilities } = AgentProfileSchema.shape;
const { maxAutonomyLevel, maxTokensPerRun, maxCostUsdMicrosPerRun } = BudgetPolicySchema.shape;

const RequestSchema = z.strictObject({
  projectId,
  requiredCapabilities: capabilities.min(1),
  autonomyLevel: maxAutonomyLevel,
  minTrustLevel: z.enum(TRUST_LEVELS).default("probation"),
  excludeAgentIds: z.array(agentId).max(MAX_DISCOVERY_LIMIT).default([]),
});

const BudgetSchema = z.strictObject({
  tokens: maxTokensPerRun,
  costUsdMicros: maxCostUsdMicrosPerRun,
});

const ContextSchema = z.strictObject({
  permissions: z.strictObject({ projectId, capabilities }),
  policy: BudgetPolicySchema,
  remainingBudget: BudgetSchema,
  estimates: z.array(BudgetSchema.extend({ agentId, latencyMs: z.int().nonnegative() })).max(MAX_DISCOVERY_LIMIT),
});

const weight = z.number().min(0).max(1_000_000);
const ConfigSchema = z.strictObject({
  weights: z.strictObject({ trust: weight, cost: weight, latency: weight })
    .refine(({ trust, cost, latency }) => trust + cost + latency > 0, "At least one routing weight must be positive")
    .default({ trust: 1, cost: 1, latency: 1 }),
  failureThreshold: z.int().min(1).max(100).default(3),
  cooldownMs: z.int().min(1).max(3_600_000).default(30_000),
  probeTimeoutMs: z.int().min(1).max(3_600_000).default(30_000),
});

export type RoutingRequest = z.input<typeof RequestSchema>;
/** Constructed on the server from authenticated grants, budget state and route estimates. */
export type RoutingContext = z.input<typeof ContextSchema>;
/** Weights combine trust rank, remaining cost headroom and inverse expected latency. */
export type AgentRouterConfig = z.input<typeof ConfigSchema>;

type Estimate = z.output<typeof ContextSchema>["estimates"][number];
type RouteOutcome = "success" | "provider_failure" | "cancelled";
type FinishAttempt = (outcome: RouteOutcome) => void;

export interface AgentRoute {
  readonly agent: RegisteredAgentProfile;
  readonly score: number;
  readonly estimate: Readonly<Estimate>;
  /** Call once per attempt. Quota errors count as provider failures; unrelated errors count as cancelled. */
  readonly finish: FinishAttempt;
}

type Circuit =
  | { state: "closed"; failures: number; inFlight: number }
  | { state: "open"; retryAt: number }
  | { state: "half-open"; expiresAt: number };

function parse<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const path = result.error.issues[0]?.path.join(".");
  throw invalid(path ? label + "." + path + " is invalid" : label + " is invalid");
}

function compareAgentIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Selects one route per attempt. Keep the instance alive across attempts to preserve provider
 * health. After reporting a failure, call route again with the updated budget and the attempted
 * agent IDs excluded. The router estimates eligibility; dispatch must enforce or reserve budget
 * against the authoritative state before spending.
 */
export class AgentRouter {
  private readonly config: z.output<typeof ConfigSchema>;
  private readonly circuits = new Map<string, Circuit>();

  constructor(config: AgentRouterConfig = {}, private readonly now: () => number = Date.now) {
    this.config = parse(ConfigSchema, config, "router config");
  }

  async route(
    env: Parameters<typeof discoverAgents>[0],
    request: RoutingRequest,
    context: RoutingContext,
  ): Promise<AgentRoute | null> {
    const input = parse(RequestSchema, request, "routing request");
    const { permissions, policy, remainingBudget, estimates } = parse(ContextSchema, context, "routing context");
    const required = [...new Set(input.requiredCapabilities)];
    if (
      permissions.projectId !== input.projectId ||
      policy.projectId !== input.projectId ||
      required.some((capability) => !permissions.capabilities.includes(capability))
    ) {
      throw new ServiceError("forbidden", "Routing grant and policy must authorize this project and its required capabilities");
    }
    if (policy.killSwitchEnabled || input.autonomyLevel > policy.maxAutonomyLevel) return null;

    const tokenLimit = Math.min(policy.maxTokensPerRun, remainingBudget.tokens);
    const costLimit = Math.min(policy.maxCostUsdMicrosPerRun, remainingBudget.costUsdMicros);
    const excluded = new Set(input.excludeAgentIds);
    if (new Set(estimates.map(({ agentId }) => agentId)).size !== estimates.length) {
      throw invalid("Routing estimates must contain distinct agent IDs");
    }
    const byAgent = new Map(estimates
      .filter((estimate) => !excluded.has(estimate.agentId) && estimate.tokens <= tokenLimit && estimate.costUsdMicros <= costLimit)
      .map((estimate) => [estimate.agentId, estimate]));
    if (tokenLimit === 0 || byAgent.size === 0) return null;

    const profiles = await discoverAgents(env, input.projectId, {
      capability: required.reduce((first, capability) => first < capability ? first : capability),
      minTrustLevel: required.some((capability) => HEAVY_CAPABILITIES.has(capability)) ? "heavy" : input.minTrustLevel,
      limit: MAX_DISCOVERY_LIMIT,
    });
    // Discovery has no cursor. Refuse a potentially partial ranking if an estimated agent might
    // be outside the window. When every estimate is present, all possible routes are accounted for.
    if (profiles.length === MAX_DISCOVERY_LIMIT) {
      const discovered = new Set(profiles.map(({ profile }) => profile.agentId));
      if ([...byAgent.keys()].some((agentId) => !discovered.has(agentId))) {
        throw new ServiceError("conflict", "Agent registry discovery limit reached before all estimated routes were found");
      }
    }
    const { trust, cost, latency } = this.config.weights;
    const totalWeight = trust + cost + latency;
    const ranked = profiles.flatMap((agent) => {
      const { profile } = agent;
      const estimate = byAgent.get(profile.agentId);
      if (!estimate || !required.every((capability) => profile.capabilities.includes(capability))) return [];

      const trustScore = TRUST_LEVELS.indexOf(agent.trustLevel) / (TRUST_LEVELS.length - 1);
      const costScore = costLimit === 0 ? 1 : 1 - estimate.costUsdMicros / costLimit;
      const latencyScore = 1_000 / (1_000 + estimate.latencyMs);
      const score = (trust / totalWeight) * trustScore + (cost / totalWeight) * costScore + (latency / totalWeight) * latencyScore;
      return [{ agent, estimate, score }];
    });
    ranked.sort((a, b) => b.score - a.score || compareAgentIds(a.agent.profile.agentId, b.agent.profile.agentId));

    for (const candidate of ranked) {
      const finish = this.acquire(input.projectId, candidate.agent.profile.providerId);
      if (finish) return { ...candidate, finish };
    }
    return null;
  }

  private acquire(project: string, provider: string): FinishAttempt | undefined {
    const key = project + "\u0000" + provider;
    const now = this.now();
    const current = this.circuits.get(key);
    if (current?.state === "open" && now < current.retryAt) return;
    if (current?.state === "half-open" && now < current.expiresAt) return;

    const circuit: Circuit = !current
      ? { state: "closed", failures: 0, inFlight: 0 }
      : current.state === "closed"
        ? current
        : { state: "half-open", expiresAt: now + this.config.probeTimeoutMs };
    if (circuit.state === "closed") circuit.inFlight++;
    this.circuits.set(key, circuit);

    let finished = false;
    return (outcome) => {
      if (finished) return;
      finished = true;
      if (this.circuits.get(key) !== circuit) return;

      if (circuit.state === "half-open") {
        const completedAt = this.now();
        if (outcome === "success" && completedAt < circuit.expiresAt) this.circuits.delete(key);
        // A cancelled probe says nothing about the provider: free the probe slot without a new cooldown.
        else if (outcome === "cancelled") this.circuits.set(key, { state: "open", retryAt: completedAt });
        else this.circuits.set(key, { state: "open", retryAt: completedAt + this.config.cooldownMs });
        return;
      }

      circuit.inFlight--;
      if (outcome === "success") circuit.failures = 0;
      if (outcome === "provider_failure") circuit.failures++;
      if (circuit.failures >= this.config.failureThreshold) {
        this.circuits.set(key, { state: "open", retryAt: this.now() + this.config.cooldownMs });
      } else if (circuit.failures === 0 && circuit.inFlight === 0) {
        this.circuits.delete(key);
      }
    };
  }
}
