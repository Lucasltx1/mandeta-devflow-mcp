import { z } from "zod";

export const CONTRACT_VERSION = 3 as const;

const version = z.literal(CONTRACT_VERSION);
const identifier = z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/);
const count = z.int().nonnegative();
const autonomyLevel = z.literal([0, 1, 2, 3, 4, 5, 6]);

/** Logical agent in one project. Adapter, model, provider and worker IDs are registry references. */
export const AgentProfileSchema = z.strictObject({
  version,
  projectId: identifier,
  agentId: identifier,
  displayName: z.string().min(1).max(128),
  capabilities: z.array(identifier).max(64),
  runtimeId: identifier,
  modelId: identifier,
  providerId: identifier,
  workerId: identifier,
  enabled: z.boolean(),
});

export type AgentProfile = z.infer<typeof AgentProfileSchema>;

/** Project policy. Costs are integer millionths of a US dollar. Zero means no allowance. */
export const BudgetPolicySchema = z.strictObject({
  version,
  projectId: identifier,
  maxAutonomyLevel: autonomyLevel,
  maxTokensPerRun: count,
  maxCostUsdMicrosPerRun: count,
  killSwitchEnabled: z.boolean().describe(
    "When true, the project's Agent Router returns no route for any request, including retries and fallbacks. " +
    "It covers the whole project, only an operator may change it, and it does not cancel runs that already started. See docs/adr/ADR-004-kill-switch.md.",
  ),
});

export type BudgetPolicy = z.infer<typeof BudgetPolicySchema>;

const runScope = z.strictObject({
  version,
  projectId: identifier,
  runId: identifier,
});

// Callers reuse requestId when retrying the same operation with the same payload.
const runRequest = runScope.extend({ requestId: identifier });
const runStatus = runScope.extend({
  state: z.enum(["queued", "running", "checkpointed", "succeeded", "failed", "cancelled"]),
});

const artifact = z.strictObject({
  // An opaque registry reference. Resolve it within the authorized project and run.
  artifactId: identifier,
  mediaType: z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/),
  sizeBytes: count,
});

export const ExecutionGatewaySchemas = {
  start: {
    request: runRequest.extend({
      taskId: identifier,
      agentId: identifier,
      runtimeId: identifier,
      workerId: identifier,
    }),
    response: runStatus,
  },
  status: {
    request: runRequest,
    response: runStatus,
  },
  heartbeat: {
    request: runRequest,
    response: runScope.extend({ leaseExpiresAt: z.iso.datetime() }),
  },
  checkpoint: {
    request: runRequest,
    response: runScope.extend({ checkpointId: identifier }),
  },
  cancel: {
    request: runRequest,
    response: runStatus,
  },
  resume: {
    request: runRequest.extend({ checkpointId: identifier }),
    response: runStatus,
  },
  collect_artifacts: {
    request: runRequest.extend({ cursor: identifier.optional() }),
    response: runScope.extend({
      artifacts: z.array(artifact).max(100),
      nextCursor: identifier.optional(),
    }),
  },
} as const;

type ExecutionSchemas = typeof ExecutionGatewaySchemas;

export type ExecutionOperation = keyof ExecutionSchemas;
export type ExecutionRequest<Operation extends ExecutionOperation> =
  z.infer<ExecutionSchemas[Operation]["request"]>;
export type ExecutionResponse<Operation extends ExecutionOperation> =
  z.infer<ExecutionSchemas[Operation]["response"]>;

export type ExecutionGateway = {
  [Operation in ExecutionOperation]: (
    request: ExecutionRequest<Operation>,
  ) => Promise<ExecutionResponse<Operation>>;
};

const modelRequestScope = runScope.extend({ requestId: identifier });
const modelMessage = z.strictObject({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string().max(64_000),
});

export const ModelGatewaySchemas = {
  generate: {
    request: modelRequestScope.extend({
      modelId: identifier,
      providerId: identifier,
      messages: z.array(modelMessage).min(1).max(128),
      maxOutputTokens: z.int().positive(),
    }),
    response: modelRequestScope.extend({
      modelId: identifier,
      providerId: identifier,
      text: z.string().max(256_000),
      usage: z.strictObject({
        inputTokens: count,
        outputTokens: count,
        costUsdMicros: count,
      }),
    }),
  },
} as const;

export type ModelRequest = z.infer<typeof ModelGatewaySchemas.generate.request>;
export type ModelResponse = z.infer<typeof ModelGatewaySchemas.generate.response>;

export interface ModelGateway {
  generate(request: ModelRequest): Promise<ModelResponse>;
}
