/**
 * MCP server over Streamable HTTP (docs/SPEC.md "Endpoint MCP"). Stateless: one McpServer +
 * transport per request, JSON responses (no SSE sessions), which fits the Worker request model.
 * Authentication happens before this module (src/index.ts → authenticate(..., "mcp")).
 *
 * Tools are thin adapters: services/clients validate every argument again, so the zod schemas
 * here only describe the shape for MCP clients.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { configuredBearers } from "../auth";
import { CONTRACT_VERSION, AgentProfileSchema, BudgetPolicySchema, ExecutionGatewaySchemas } from "../contracts/v3";
import { ConfigError, type AppEnv } from "../env";
import { GitHubClient, MAX_PR_PAGE, MAX_SLICE_LINES, assertNoReviewVerdict } from "../github/client";
import { MAX_EDITS_PER_FILE } from "../github/text-edits";
import { GitHubApiError, GitHubInputError, GitHubRateLimitError, ProtectedBranchError, type FileChange } from "../github/types";
import { enqueueReindex } from "../indexing/queue-consumer";
import { GOLDEN_QUERIES_PATH, vectorEval } from "../indexing/eval";
import { getIndexStatus, SearchInputError, semanticSearch } from "../indexing/search";
import { parseTargetName } from "../indexing/targets";
import { logger } from "../logger";
import { MAX_DISCOVERY_LIMIT, registerAgentWithComponents, TRUST_LEVELS } from "../services/agent-registry";
import { remainingBudget } from "../services/run-budget";
import { deliverRun, deliveryTarget, START_DELIVERY_TIMEOUT_MS } from "../services/run-delivery";
import { cancelRun, RUN_CAPABILITY, runStatus, startRun } from "../services/runs";
import { AgentRouter } from "../services/agent-router";
import { createArtifactStore } from "../services/artifacts";
import { executeCommand } from "../services/command-interpreter";
import { getContextPack } from "../services/context-pack";
import { invalid, ServiceError } from "../services/errors";
import { ACTING_AGENT_ARGS, ON_BEHALF_ARGS, accessDenial, actingAgent, isGuardedTool, operatorDenial, resolveArtifactProject, resolveRoutingContext } from "./access";
import { agentWriteDenial } from "./agent-guards";
import { backfillMemoryVectors, queryMemory, saveMemory } from "../services/memory";
import {
  ON_BEHALF_REASON_MAX,
  checkActingAgents,
  listOperatorActions,
  markOperatorAction,
  normalizeReason,
  recordOperatorAction,
  setOperatorActionProject,
  withoutConfiguredBearer,
} from "../services/operator-actions";
import { listOperatorNotices } from "../services/operator-notices";
import { pollExecutor, AGENT_CAPABILITIES, configureAgentProfile, listAgentProfiles, recommendAgents, rebalanceTasks, setAgentQuota, setAgentTier } from "../services/rebalancer";
import { MAX_QUOTA_ERROR_INPUT, reportQuotaExhausted } from "../services/quota-exhausted";
import { reviewTask } from "../services/review";
import { reviewQueue } from "../services/review-queue";
import { routeSpecialist, SPECIALIST_FAMILIES } from "../services/specialist-routing";
import { pipelineFailures } from "../services/pipeline-failures";
import { agentStats } from "../services/stats";
import { PROTOCOL_SKILL, getSkill, listSkills, proposeSkill, reviewSkill, revokeSkill } from "../services/skills";
import { MAX_SUBTASKS, splitTask } from "../services/split";
import * as workflow from "../services/workflow";
import { githubSkillProposer, listPendingReviews, reviewLearning } from "../superai/learning-drafts";

const log = logger.child({ component: "mcp" });

export const MCP_SERVER_NAME = "mandeta-devflow-mcp";
export const MCP_SERVER_VERSION = "0.1.0";

export interface McpDeps {
  readonly env: AppEnv;
  readonly coord: workflow.CoordinatorApi;
  readonly readOnly?: boolean;
  /** Keeps work running after the response (ExecutionContext.waitUntil). */
  readonly waitUntil?: (work: Promise<unknown>) => void;
  /** Agent family of an agent-bound credential; undefined for operator credentials. */
  readonly agent?: string;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** Maps known failures to a tool error the agent can act on; unknown failures stay opaque. */
export function toolError(error: unknown): ToolResult {
  const message = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
  if (error instanceof ServiceError) return message(`${error.code}: ${error.message}${error.details === undefined ? "" : ` ${JSON.stringify(error.details)}`}`);
  if (error instanceof ProtectedBranchError) return message(`forbidden: ${error.message}`);
  if (error instanceof GitHubRateLimitError) return message(`rate_limited: ${error.message}`);
  if (error instanceof GitHubInputError || error instanceof SearchInputError) return message(`invalid_input: ${error.message}`);
  if (error instanceof GitHubApiError) return message(`github_error: ${error.message}`);
  if (error instanceof ConfigError) return message("not_configured: a required secret or variable is missing on the server");
  // Thrown inside the Durable Object; across RPC only the name and message survive, not the class.
  if (error instanceof Error && error.name === "CoordinatorInputError") return message(`invalid_input: ${error.message}`);
  log.error("mcp.tool_failed", { error });
  return message("internal_error: unexpected failure (see server logs)");
}

type ToolCallback = (...args: unknown[]) => unknown;
type ToolConfig = { inputSchema?: Record<string, unknown> } & Record<string, unknown>;

/** Tools that name an acting agent accept the operator's on_behalf fields (refused to agent credentials). */
function withOnBehalfSchema(name: string, config: unknown): unknown {
  if (ACTING_AGENT_ARGS[name] === undefined) return config;
  const typed = config as ToolConfig;
  return {
    ...typed,
    inputSchema: {
      ...(typed.inputSchema ?? {}),
      on_behalf: z.boolean().optional().describe("Só credencial de operador: true para agir em nome da família indicada (fica registrado)"),
      on_behalf_reason: z.string().max(ON_BEHALF_REASON_MAX).optional().describe("Motivo, obrigatório com on_behalf; aparece em project_status e no veredito do PR"),
    },
  };
}

/** Removes the on_behalf fields and any internal operator note before the service sees the input. */
function withoutOnBehalf(input: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...input };
  for (const field of [...ON_BEHALF_ARGS, "operator_reason", "operator_action_id"]) delete rest[field];
  return rest;
}

/**
 * Registrar for operator credentials: a call that names an agent needs on_behalf + reason
 * (src/mcp/access.ts) and is recorded before it runs; a failed record refuses the call.
 * review_task also gets the reason, for the PR verdict comment.
 */
function operatorRegistrar(server: McpServer, env: AppEnv): Pick<McpServer, "registerTool"> {
  const wrap = (name: string, cb: ToolCallback): ToolCallback => {
    if (ACTING_AGENT_ARGS[name] === undefined) return cb;
    return async (args: unknown, ...rest: unknown[]) => {
      const input = (args ?? {}) as Record<string, unknown>;
      const agentName = actingAgent(name, input);
      let actionId: number | null = null;
      let reason = "";
      try {
        const denial = operatorDenial(name, input);
        if (denial !== null) return toolError(denial);
        if (agentName !== null) {
          const bearers = configuredBearers(env);
          checkActingAgents(input, ACTING_AGENT_ARGS[name] ?? [], bearers);
          reason = withoutConfiguredBearer(normalizeReason(input.on_behalf_reason), input.on_behalf_reason, bearers);
          const recorded = await recordOperatorAction(env, {
            // command decides its project only after interpreting the text; it reports it via onScope.
            projectSlug: name === "command" ? null : input.project_slug,
            task: input.task,
            tool: name,
            actingAgent: agentName,
            reason,
          });
          actionId = recorded.id;
          // The reason stays in D1 (it may name people). The log carries ids only, never the
          // project_slug as given: a pasted token can be shaped like a valid slug.
          // command settles its project later: logged by its onScope as mcp.operator_action_scope.
          log.info("mcp.operator_action", { id: actionId, tool: name, actingAgent: agentName, projectId: recorded.projectId });
        }
      } catch (error) {
        return toolError(error);
      }
      const scoped = withoutOnBehalf(input);
      if (actionId !== null && name === "review_task") scoped.operator_reason = reason;
      // command settles its project after interpreting the text; it reports it back before running.
      if (actionId !== null && name === "command") scoped.operator_action_id = actionId;
      const mark = async (succeeded: boolean): Promise<void> => {
        if (actionId === null) return;
        try {
          await markOperatorAction(env, actionId, succeeded);
        } catch (error) {
          log.error("mcp.operator_action_outcome_failed", { id: actionId, tool: name, error });
        }
      };
      let result: ToolResult;
      try {
        result = (await cb(scoped, ...rest)) as ToolResult;
      } catch (error) {
        await mark(false);
        throw error;
      }
      await mark(result.isError !== true && !(name === "command" && commandDidNotRun(result)));
      return result;
    };
  };
  const registerTool = (name: string, config: unknown, cb: ToolCallback) =>
    server.registerTool(name, withOnBehalfSchema(name, config) as never, wrap(name, cb) as never);
  return { registerTool: registerTool as unknown as McpServer["registerTool"] };
}

/** A command that was not understood answers without error but ran nothing: audited as not succeeded. */
function commandDidNotRun(result: ToolResult): boolean {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") return false;
  try {
    return (JSON.parse(first.text) as { status?: unknown } | null)?.status === "unknown";
  } catch {
    return false;
  }
}

/**
 * Registrar for an agent-bound credential: guarded tools first check src/mcp/access.ts; `command`
 * without `agent` runs as the credential's family instead of HUMAN_AUTHOR.
 */
function agentRegistrar(server: McpServer, family: string, env: AppEnv): Pick<McpServer, "registerTool"> {
  const wrap = (name: string, cb: ToolCallback): ToolCallback => {
    if (!isGuardedTool(name)) return cb;
    return async (args: unknown, ...rest: unknown[]) => {
      const input = (args ?? {}) as Record<string, unknown>;
      const denial = accessDenial(name, input, family);
      if (denial !== null) return toolError(denial);
      try {
        const writeDenial = await agentWriteDenial(env, () => new GitHubClient(env), name, input, family);
        if (writeDenial !== null) return toolError(writeDenial);
      } catch (error) {
        return toolError(error);
      }
      const own = withoutOnBehalf(input);
      const scoped = name === "command" && own.agent === undefined ? { ...own, agent: family } : own;
      return cb(scoped, ...rest);
    };
  };
  const registerTool = (name: string, config: unknown, cb: ToolCallback) =>
    server.registerTool(name, withOnBehalfSchema(name, config) as never, wrap(name, cb) as never);
  return { registerTool: registerTool as unknown as McpServer["registerTool"] };
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const result = await fn();
    // Coordinator results report refusals as { ok: false, reason }: surface them as tool errors.
    const refused = typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === false;
    return { content: [{ type: "text", text: JSON.stringify(result ?? null, null, 2) }], ...(refused ? { isError: true } : {}) };
  } catch (error) {
    return toolError(error);
  }
}

// Edge bounds (CWE-20): oversized payloads are refused before any service work. Each limit is at
// least the one the service layer enforces, so input the services accept keeps working.
const SLUG_MAX = 100;
const AGENT_MAX = 100;
const NAME_MAX = 200;
const TITLE_MAX = 300;
const SHORT_TEXT_MAX = 1_000;
const TEXT_MAX = 20_000;
const QUERY_MAX = 2_000;
const PATH_MAX = 1_024;
const REF_MAX = 255;
const SHA_MAX = 40;
const TAG_MAX = 50;
const GITHUB_TEXT_MAX = 65_536;
const SKILL_CONTENT_MAX = 20 * 1024;
const SPEC_MAX = 500_000;
const COMMIT_FILE_MAX = 1024 * 1024;
const text = (max: number) => z.string().max(max);
const textList = (maxItems: number, maxLen: number) => z.array(text(maxLen)).max(maxItems);

// Shared schema fragments
const project = text(SLUG_MAX).describe("Project slug");
const task = z.number().int().positive().describe("Task number inside the project (seq)");
const agent = text(AGENT_MAX).describe("Registered family or subagent, e.g. hermes or codex:tests");
const leaseTtl = z.number().int().min(30).max(86_400).optional().describe("Lease TTL in seconds (default 900)");
const category = z.enum(["adr", "pitfall", "convention", "handoff"]);
const quota = z.enum(["available", "throttled", "exhausted"]);
const weight = z.enum(["heavy", "light"]).describe("heavy: só agentes heavy; light: qualquer agente");
const newTaskFields = {
  title: text(TITLE_MAX),
  description: text(TEXT_MAX).optional(),
  kind: z.enum(["build", "ui", "test"]).optional(),
  weight: weight.optional(),
  assignee: agent.optional(),
  files: textList(100, PATH_MAX).optional(),
  acceptance: textList(50, 2_000).optional(),
  website_security: z.boolean().optional().describe("Exige critérios e revisão de segurança em tarefas de sites"),
  spec_sections: textList(50, NAME_MAX).optional(),
  verify: text(SHORT_TEXT_MAX).optional(),
};

const indexTarget = z.enum(["active", "next"]).optional().describe("Índice: active (padrão) ou next (candidato blue/green)");

/** Reads the golden queries file from the default branch (reviewed like code). */
async function loadGoldenQueries(client: GitHubClient): Promise<unknown> {
  const file = await client.getRawFile(GOLDEN_QUERIES_PATH, await client.getDefaultBranch(), 256 * 1024);
  if (file === null) throw new SearchInputError(`${GOLDEN_QUERIES_PATH} not found on the default branch; pass queries explicitly`);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(file.bytes)) as unknown;
  } catch {
    throw new SearchInputError(`${GOLDEN_QUERIES_PATH} is not valid UTF-8 JSON`);
  }
}

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false } as const;
const GITHUB_WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

type ArtifactAction = { action: "delete_artifact" | "delete_run" | "release" | "reconcile"; artifact_id?: string | undefined; confirm?: boolean | undefined };

/** Checks the whole request before touching anything: a deletion cannot be undone. */
async function manageArtifacts(
  store: ReturnType<typeof createArtifactStore>, scope: Parameters<typeof store.release>[0], { action, artifact_id: artifactId, confirm }: ArtifactAction,
) {
  const deletes = action === "delete_artifact" || action === "delete_run";
  const single = action === "delete_artifact" || action === "reconcile";
  if (single !== (artifactId !== undefined)) throw invalid(`artifact_id is ${single ? "required" : "not allowed"} for ${action}`);
  if (deletes && confirm !== true) throw invalid(`${action} cannot be undone: send confirm=true`);
  if (deletes) log.info("mcp.artifacts_delete", { projectId: scope.projectId, runId: scope.runId, artifactId, action });
  const target = { projectId: scope.projectId, runId: scope.runId, action };
  if (artifactId === undefined) return { ...target, ...(deletes ? await store.deleteRun(scope) : await store.release(scope)) };
  return { ...target, ...(deletes ? await store.delete(scope, artifactId) : await store.reconcile(scope, artifactId)) };
}

export function buildMcpServer({ env, coord, readOnly, waitUntil, agent: boundAgent }: McpDeps): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }, {
    instructions: `Ao delegar uma análise curta a um especialista DevFlow, use run_specialist_local se o cliente oferecer essa ferramenta. Sem executor local, route_specialist informa a rota com base nas famílias disponíveis. Se a rota for native, use a delegação do próprio cliente. Não envie o conteúdo da análise a route_specialist. Antes de agir num projeto devflow, carregue a skill ${PROTOCOL_SKILL} com get_skill; get_context_pack e list_skills listam as skills ACTIVE.`,
  });
  server.registerTool(
    "project_status",
    {
      description: "Contagem por status, resumo de cada tarefa e próximas tarefas prontas. detail=true inclui descrição, critérios, relatório e demais campos.",
      inputSchema: { project_slug: project, detail: z.boolean().optional() },
      annotations: READ,
    },
    (a) => run(() => workflow.projectStatus(env, a.project_slug, { detail: a.detail === true })),
  );
  server.registerTool(
    "index_status",
    { description: "Arquivos e chunks indexados + último sync_run (+ índice candidato, se houver).", inputSchema: {}, annotations: READ },
    () => run(() => getIndexStatus(env)),
  );
  server.registerTool("route_specialist", {
    description: "Seleciona uma família Nemotron para um perfil DevFlow. Informe apenas as famílias locais validadas. Retorna native quando nenhuma rota local se aplica. Recebe metadados de roteamento, sem prompts.",
    inputSchema: {
      role: z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9_-]*$/),
      available_families: z.array(z.enum(SPECIALIST_FAMILIES)).max(SPECIALIST_FAMILIES.length).optional(),
    },
    annotations: READ,
  }, (a) => run(async () => routeSpecialist(a.role, a.available_families ?? [])));
  if (readOnly === true) return server;
  server.registerTool("connection_identity", {
    description: "Retorna o modo e a família autenticada da conexão MCP.",
    inputSchema: {},
    annotations: READ,
  }, () => run(async () => boundAgent === undefined
    ? { mode: "operator" }
    : { mode: "agent", agent: boundAgent }));
  const tools = boundAgent === undefined ? operatorRegistrar(server, env) : agentRegistrar(server, boundAgent, env);

  const github = (): GitHubClient => new GitHubClient(env);

  // ------------------------------------------------------------------ natural language
  tools.registerTool(
    "command",
    {
      description:
        "Linguagem padrão (PT/EN): ex. 'o que falta fazer?', 'codex sem token, passa tudo para o claude', 'busca onde valida webhook', 'salva ADR: usar D1'. Comandos do operador executam na mesma chamada; credenciais de agente continuam sem acesso às ações de operador.",
      inputSchema: { text: z.string().max(2000), project_slug: project.optional(), confirm: z.boolean().optional(), agent: agent.optional() },
      annotations: WRITE,
    },
    (a) => {
      // Set only by operatorRegistrar after recording an on_behalf call (never from the client).
      const actionId = (a as { operator_action_id?: unknown }).operator_action_id;
      const operator = boundAgent === undefined;
      const options = typeof actionId === "number"
        ? {
            operator,
            onScope: async (slug: string | null) => {
              const projectId = await setOperatorActionProject(env, actionId, slug);
              log.info("mcp.operator_action_scope", { id: actionId, tool: "command", projectId });
            },
          }
        : { operator };
      return run(() => executeCommand(env, coord, a, options));
    },
  );

  // ------------------------------------------------------------------ workflow
  tools.registerTool(
    "create_project",
    {
      description: "Cria projeto com tarefas (depends_on usa o número da tarefa, 1-based) e encaminha tarefas sem assignee para a fila de executores ativos (executor_poll).",
      inputSchema: {
        slug: project,
        name: text(NAME_MAX),
        summary: text(5_000).optional(),
        spec_md: text(SPEC_MAX).optional(),
        website_security: z.boolean().optional().describe("Ativa os critérios de segurança em todas as tarefas de um projeto de site"),
        tasks: z.array(z.object({ ...newTaskFields, depends_on: z.array(z.number().int().positive()).max(200).optional() })).max(200).optional(),
      },
      annotations: WRITE,
    },
    (a) => run(() => workflow.createProject(env, a, true)),
  );
  tools.registerTool("executor_poll", {
    description: "Registra por 90s o executor autenticado no projeto e retorna números de tarefas prontas para claim_task.",
    inputSchema: { project_slug: project, register_only: z.boolean().optional() },
    annotations: WRITE,
  }, (a) => run(async () => {
    if (!boundAgent) throw new ServiceError("forbidden", "executor requires a family-bound credential");
    return pollExecutor(env, a.project_slug, boundAgent, a.register_only);
  }));
  tools.registerTool("review_queue", {
    description: "Tarefas em REVIEW que a família autenticada pode revisar agora, da entrega mais antiga para a mais nova (até 20 por vez), em um projeto ou em todos. Se next não for null, envie-o em after para continuar a lista. Traz só tarefas com PR no repositório configurado; tarefas de site ficam de fora.",
    inputSchema: { project_slug: project.optional(), after: z.object({ updated_at: z.number().int(), id: z.number().int() }).optional() },
    annotations: READ,
  }, (a) => run(async () => {
    if (!boundAgent) throw new ServiceError("forbidden", "review_queue requires a family-bound credential");
    return reviewQueue(env, boundAgent, { projectSlug: a.project_slug, after: a.after });
  }));
  tools.registerTool(
    "claim_task",
    {
      description: "Reivindica atomicamente uma tarefa (sem 'task': a próxima pronta do agente). Valida assignee e dependências.",
      inputSchema: { project_slug: project, task: task.optional(), agent, lease_ttl_sec: leaseTtl },
      annotations: WRITE,
    },
    (a) => run(() => workflow.claimTask(env, coord, a)),
  );
  tools.registerTool(
    "heartbeat_task",
    {
      description:
        "Renova o lease de uma tarefa que o agente detém. Envie checkpoint a cada passo relevante: se o lease expirar (ex.: sem tokens), o servidor repassa a tarefa a partir do último checkpoint.",
      inputSchema: {
        project_slug: project,
        task,
        agent,
        lease_ttl_sec: leaseTtl,
        checkpoint: z
          .object({
            step: text(2_000).describe("O que acabou de ser feito"),
            files_touched: textList(200, PATH_MAX).optional(),
            decisions: textList(50, 2_000).optional(),
            next_steps: text(4_000).optional(),
            branch: text(REF_MAX).optional(),
            head_sha: text(SHA_MAX).optional(),
          })
          .strict()
          .optional()
          .describe("Estado estruturado (até 8 KB); guardados os 20 últimos por tarefa"),
      },
      annotations: WRITE,
    },
    (a) => run(() => workflow.heartbeatTask(env, coord, a)),
  );
  tools.registerTool(
    "handoff_task",
    {
      description: "Transfere a tarefa para outro agente com resumo estruturado (volta a PENDING, libera lease e locks).",
      inputSchema: {
        project_slug: project,
        task,
        from_agent: agent,
        to_agent: agent,
        summary: text(TEXT_MAX),
        files_touched: textList(200, PATH_MAX).optional(),
        next_steps: text(TEXT_MAX).optional(),
      },
      annotations: WRITE,
    },
    (a) => run(() => workflow.handoffTask(env, coord, a)),
  );
  tools.registerTool(
    "complete_task",
    {
      description: "Conclui a tarefa reivindicada com relatório. Tarefas com PR ou com segurança de sites exigem REVIEW por outra família.",
      inputSchema: {
        project_slug: project,
        task,
        agent,
        status: z.enum(["COMPLETE", "REVIEW", "BLOCKED"]),
        report: text(TEXT_MAX),
        pr_url: text(500).optional(),
        branch_name: text(REF_MAX).optional(),
      },
      annotations: WRITE,
    },
    (a) => run(() => workflow.completeTask(env, coord, a, { requireLiveLease: boundAgent !== undefined })),
  );
  tools.registerTool(
    "list_operator_actions",
    {
      description: "Só operador: últimas 50 chamadas feitas com on_behalf (em nome de uma família), de um projeto ou de todos, inclusive sem projeto, e os avisos das verificações agendadas (notices, sempre globais; resolvedAt nulo = em aberto).",
      inputSchema: { project_slug: project.optional() },
      annotations: READ,
    },
    (a) => run(async () => ({
      actions: await listOperatorActions(env, a.project_slug === undefined ? null : (await workflow.getProject(env, a.project_slug)).id),
      notices: await listOperatorNotices(env),
    })),
  );
  tools.registerTool(
    "update_task",
    {
      description: "Edita tarefa não concluída (texto, assignee, dependências) ou reset=true para refazer.",
      inputSchema: {
        project_slug: project,
        task,
        title: text(TITLE_MAX).optional(),
        description: text(TEXT_MAX).optional(),
        kind: z.enum(["build", "ui", "test"]).optional(),
        weight: weight.optional(),
        assignee: agent.nullable().optional(),
        reviewer: agent.nullable().optional().describe("Agente que deve revisar (review_task)"),
        acceptance: textList(50, 2_000).optional(),
        files: textList(100, PATH_MAX).optional(),
        verify: text(SHORT_TEXT_MAX).optional(),
        depends_on: z.array(z.number().int().positive()).max(200).optional(),
        reset: z.boolean().optional(),
      },
      annotations: WRITE,
    },
    (a) => run(() => workflow.updateTask(env, coord, a)),
  );
  tools.registerTool(
    "split_task",
    {
      description: `Só agente heavy: divide uma tarefa que detém ou possui em até ${MAX_SUBTASKS} subtarefas (weight light por padrão, sem netas). A tarefa-mãe fica BLOCKED e volta PENDING para quem dividiu quando todas as filhas estiverem COMPLETE.`,
      inputSchema: { project_slug: project, task, agent, subtasks: z.array(z.object(newTaskFields)).min(1).max(MAX_SUBTASKS) },
      annotations: WRITE,
    },
    (a) => run(() => splitTask(env, coord, a)),
  );
  tools.registerTool(
    "review_task",
    {
      description:
        "Revisa uma tarefa em REVIEW (agente diferente do implementador). APPROVED → COMPLETE; CHANGES_REQUESTED (feedback obrigatório) → volta PENDING ao implementador; a 3ª devolução deixa a tarefa BLOCKED até o operador liberar com update_task(reset=true). Com PR no repositório (aberto ou já mergeado; fechado sem merge é recusado), exige o headSha de get_pr_diff em head_sha e publica o veredito no PR.",
      inputSchema: {
        project_slug: project,
        task,
        agent,
        verdict: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
        head_sha: z.string().regex(/^[0-9a-f]{40}$/i).optional().describe("Obrigatório quando a tarefa tem PR. Use o headSha do diff que foi revisado."),
        expected_updated_at: z.number().int().nonnegative().optional().describe("updatedAt da tarefa revisada. Se ela mudou desde então, o veredito é recusado com conflict."),
        require_draft: z.boolean().optional().describe("true recusa o veredito com conflict se o PR não estiver aberto e em draft."),
        feedback: text(TEXT_MAX).optional(),
        website_security_evidence: z.object({
          input_output: text(SHORT_TEXT_MAX),
          access_control: text(SHORT_TEXT_MAX),
          privacy: text(SHORT_TEXT_MAX),
          browser: text(SHORT_TEXT_MAX),
          delivery: text(SHORT_TEXT_MAX),
        }).optional().describe("Obrigatório para aprovar tarefas de sites. Por categoria, cite a verificação e seu resultado ou justifique a inaplicabilidade. Nunca inclua segredos."),
      },
      annotations: GITHUB_WRITE,
    },
    (a) => run(() => reviewTask(env, github(), a)),
  );

  // ------------------------------------------------------------------ skills (v2, task 19)
  const skillName = text(64).describe("Nome da skill: [a-z0-9-], até 64 caracteres");
  tools.registerTool(
    "propose_skill",
    {
      description:
        "Propõe uma skill (skills/<nome>/SKILL.md, até 20 KB, frontmatter name/description/version/author_agent). Abre branch + PR; vira ACTIVE só com 2 aprovações heavy de famílias distintas e o merge do operador. Até 5 propostas por família por dia.",
      inputSchema: { name: skillName, content: text(SKILL_CONTENT_MAX), agent, rationale: text(4_000).optional() },
      annotations: GITHUB_WRITE,
    },
    (a) => run(() => proposeSkill(env, github(), a)),
  );
  tools.registerTool(
    "review_skill",
    {
      description:
        "Revisa a proposta pendente de uma skill (agente heavy de família diferente do autor e dos revisores anteriores). CHANGES_REQUESTED/REJECTED (feedback obrigatório) → REJECTED. A 2ª aprovação → APPROVED e comentário devflow-review no PR. version (obrigatório) e head_sha (opcional) precisam ser os da proposta revisada; se diferirem, conflict sem registrar nada.",
      inputSchema: {
        name: skillName,
        version: text(64).min(1).describe("Versão da proposta que você revisou (frontmatter version)."),
        agent,
        verdict: z.enum(["APPROVED", "CHANGES_REQUESTED", "REJECTED"]),
        feedback: text(8_000).optional(),
        head_sha: z.string().regex(/^[0-9a-f]{40}$/i).optional().describe("headSha do PR que você revisou; recusa se o head mudou."),
      },
      annotations: GITHUB_WRITE,
    },
    // The 2nd approval may activate at once: under the skill's coordinator lock, like a push.
    (a) => run(() => reviewSkill(env, Object.assign(github(), { locks: coord }), a)),
  );
  tools.registerTool(
    "revoke_skill",
    {
      description: "Qualquer agente: revoga a skill na hora (sai de list_skills). Se estava ACTIVE, abre um PR removendo o arquivo; falha nesse PR é reportada sem desfazer a revogação.",
      inputSchema: { name: skillName, agent, reason: text(8_000) },
      annotations: GITHUB_WRITE,
    },
    (a) => run(() => revokeSkill(env, github(), a)),
  );
  tools.registerTool(
    "list_skills",
    { description: "Lista as skills ACTIVE (nome, versão, descrição, autor, content_sha).", inputSchema: {}, annotations: READ },
    () => run(() => listSkills(env)),
  );
  tools.registerTool(
    "get_skill",
    { description: "Conteúdo de uma skill ACTIVE, com content_sha.", inputSchema: { name: skillName }, annotations: READ },
    (a) => run(() => getSkill(env, a)),
  );

  // ------------------------------------------------------------------ super-ai learning review (FR 6)
  // Verdicts need an agent-bound credential: the reviewer is the credential's family (or one of its
  // subagents, checked by access.ts), never an identity taken from the arguments alone.
  const requireBoundAgent = (requested: string | undefined): string => {
    if (boundAgent === undefined) {
      throw new ServiceError("forbidden", "review_learning needs an agent-bound credential (MCP_AGENT_TOKENS); the operator decides escalations in the /superai panel");
    }
    return requested ?? boundAgent;
  };
  tools.registerTool(
    "list_learning_reviews",
    {
      description:
        "Lista memórias e skills aprendidas pelo Hermes que aguardam revisão cruzada (rascunhos ainda não promovidos). Com credencial de agente, omite as da própria família, que ela não pode revisar; include_own=true as inclui só para leitura.",
      inputSchema: { limit: z.number().int().min(1).max(100).optional(), include_own: z.boolean().optional() },
      annotations: READ,
    },
    (a) => run(() => listPendingReviews(env.DB, { ...(boundAgent === undefined || a.include_own === true ? {} : { reviewer: boundAgent }), limit: a.limit })),
  );
  tools.registerTool(
    "review_learning",
    {
      description:
        "Veredito sobre um rascunho de aprendizado (loop_id de list_learning_reviews). Exige credencial de agente de família diferente do autor. approved → promove (memória no D1 + Vectorize; skill vira PR de propose_skill); changes_requested consome uma rodada, devolve o rascunho ao autor para revisão com o feedback e, na última (max 3), escala ao operador.",
      inputSchema: {
        loop_id: z.number().int().positive(),
        round: z.number().int().min(0).max(3).describe("round de list_learning_reviews; um veredito sobre rodada já encerrada é recusado"),
        verdict: z.enum(["approved", "changes_requested"]),
        feedback: z
          .string()
          .max(1_000)
          .optional()
          .describe("Motivo do veredito; em changes_requested, o que o autor deve corrigir antes da próxima rodada"),
        agent: agent.optional().describe("Subagente da família da credencial; padrão: a família da credencial"),
      },
      annotations: WRITE,
    },
    (a) =>
      run(async () =>
        reviewLearning(
          { env, proposeSkill: githubSkillProposer(env), logger: log },
          { loopId: a.loop_id, round: a.round, reviewer: requireBoundAgent(a.agent), verdict: a.verdict, feedback: a.feedback },
        ),
      ),
  );

  // ------------------------------------------------------------------ coordination & context
  tools.registerTool(
    "acquire_file_lock",
    {
      description:
        "Trava um caminho (arquivo ou diretório) para a tarefa que o agente detém (claim_task antes); conflita com locks de outros agentes no mesmo path, ancestral ou descendente. O heartbeat da tarefa renova o lock.",
      inputSchema: { path: text(PATH_MAX), agent, project_slug: project, task, ttl_sec: z.number().int().min(30).max(86_400).optional() },
      annotations: WRITE,
    },
    (a) => run(() => workflow.acquireTaskFileLock(env, coord, a)),
  );
  tools.registerTool(
    "release_file_lock",
    { description: "Libera um lock que o agente detém.", inputSchema: { path: text(PATH_MAX), agent }, annotations: WRITE },
    (a) => run(() => workflow.releaseTaskFileLock(coord, a)),
  );
  tools.registerTool(
    "report_quota_exhausted",
    {
      description:
        "Informa que a família do agente ficou sem tokens até cooldown_until. Devolve à fila as tarefas que ela detém, em todos os projetos, e reatribui as pendentes a agentes elegíveis; sem agente disponível, ficam na fila dela.",
      inputSchema: {
        agent,
        cooldown_until: z.number().int().positive().describe("Horário estimado do reset, em ms desde 1970 (até 31 dias à frente)"),
        error: text(MAX_QUOTA_ERROR_INPUT).optional().describe("Mensagem de limite do provedor; só a categoria é guardada"),
      },
      annotations: WRITE,
    },
    (a) => run(() => reportQuotaExhausted(env, coord, a)),
  );
  tools.registerTool(
    "set_agent_quota",
    {
      description: "Define a cota do agente; com rebalance=true move as tarefas pendentes/bloqueadas dele.",
      inputSchema: { agent_id: agent, quota_status: quota, rebalance: z.boolean().optional() },
      annotations: WRITE,
    },
    (a) => run(() => setAgentQuota(env, a)),
  );
  tools.registerTool(
    "set_agent_tier",
    {
      description: "Operador: define o nível da família do agente. heavy faz tarefas pesadas, revisa e divide; light e probation só tarefas light (trabalho de probation sempre vai para REVIEW).",
      inputSchema: { agent_id: agent, tier: z.enum(["heavy", "light", "probation"]) },
      annotations: WRITE,
    },
    (a) => run(() => setAgentTier(env, a)),
  );
  tools.registerTool(
    "agent_stats",
    {
      description:
        "Confiabilidade por família de agente: tarefas concluídas e revisadas, aprovação na 1ª rodada, média de rodadas, handoffs por lease expirado, skills revogadas e mediana do tempo entre reivindicação e entrega por peso (workTime, últimas 20 entregas). Mostra quem é elegível a promoção (>= 10 revisadas e >= 80%); promover é só com set_agent_tier. Abaixo de 50% com 10+ revisadas o rebaixamento para probation é automático, exceto para heavy, que só é sinalizado (belowDemotionThreshold). Elegibilidade e rebaixamento contam só as revisões desde a última mudança de nível (reviewedSinceTierSet/firstRoundSinceTierSet); as demais taxas cobrem todo o histórico.",
      inputSchema: { agent: agent.optional() },
      annotations: READ,
    },
    (a) => run(() => agentStats(env, a)),
  );
  tools.registerTool(
    "pipeline_failures",
    {
      description:
        "Falhas em segundo plano ainda abertas: indexações com erro sem um trigger_reindex concluído depois, e a última varredura de skills se falhou ou foi interrompida. Traz só o tipo do erro; null = sem falha.",
      inputSchema: {},
      annotations: READ,
    },
    () => run(() => pipelineFailures(env)),
  );
  tools.registerTool(
    "list_agent_profiles",
    { description: "Lista famílias cadastradas, capacidades, cota e elegibilidade para roteamento.", inputSchema: {}, annotations: READ },
    () => run(() => listAgentProfiles(env)),
  );
  tools.registerTool(
    "configure_agent_profile",
    {
      description: "Cadastra ou atualiza uma família de agentes. Perfis novos só recebem tarefas automaticamente com routing_enabled=true.",
      inputSchema: {
        agent_id: agent, display_name: text(100), capabilities: z.array(z.enum(AGENT_CAPABILITIES)).max(AGENT_CAPABILITIES.length),
        routing_enabled: z.boolean().optional(), max_context_tokens: z.number().int().optional(), priority_order: z.number().int().optional(),
      },
      annotations: WRITE,
    },
    (a) => run(() => configureAgentProfile(env, a)),
  );
  tools.registerTool(
    "recommend_agents",
    {
      description: "Sugere candidatos disponíveis por capacidade, peso e carga, sem redistribuir tarefas. Com router=true a resposta vira { candidates, router } e inclui a sugestão do roteador extensao-mcp (consulta sem gravar nem debitar cota).",
      inputSchema: { capability: z.enum(AGENT_CAPABILITIES), project_slug: project.optional(), weight: z.enum(["light", "heavy"]).optional(), limit: z.number().int().min(1).max(10).optional(), router: z.boolean().optional(), title: z.string().min(1).max(200).optional() },
      annotations: READ,
    },
    (a) => run(() => recommendAgents(env, a)),
  );
  tools.registerTool(
    "route_agent",
    {
      description: "Seleciona uma rota V3 sem iniciar execução. O operador informa project_slug. Para agentes, o projeto e as capacidades vêm do escopo da credencial. A resposta tem status selected, blocked (kill switch) ou no_route.",
      inputSchema: z.strictObject({
        project_slug: project.optional(),
        required_capabilities: AgentProfileSchema.shape.capabilities.min(1),
        autonomy_level: BudgetPolicySchema.shape.maxAutonomyLevel.default(0),
        min_trust_level: z.enum(TRUST_LEVELS).optional(),
        exclude_agent_ids: z.array(AgentProfileSchema.shape.agentId).max(MAX_DISCOVERY_LIMIT).optional(),
      }),
      annotations: WRITE,
    },
    (a) => run(async () => {
      const context = resolveRoutingContext(env, boundAgent, a.project_slug, a.required_capabilities);
      const { slug: projectId } = await workflow.getProject(env, context.permissions.projectId);
      if (context.policy.killSwitchEnabled) return { status: "blocked", reason: "kill_switch_enabled", projectId };
      // The configured budget is the project's limit; route on what its runs have left of it.
      const balance = await remainingBudget(env.DB, projectId, context.remainingBudget);
      const route = await new AgentRouter().route(env, {
        projectId,
        requiredCapabilities: a.required_capabilities,
        autonomyLevel: a.autonomy_level,
        minTrustLevel: a.min_trust_level,
        excludeAgentIds: a.exclude_agent_ids,
      }, { ...context, remainingBudget: balance });
      if (!route) return { status: "no_route", projectId };

      // This tool only selects a route, so any circuit attempt is released without a provider outcome.
      await route.finish("cancelled");
      const { agentId, runtimeId, workerId, providerId, modelId } = route.agent.profile;
      return { status: "selected", projectId, agentId, runtimeId, workerId, providerId, modelId, estimate: route.estimate };
    }),
  );
  // V3 runs (docs/adr/ADR-006-first-v3-run.md). The agent's project comes from its grant.
  tools.registerTool(
    "start_run",
    {
      description: "Inicia um run V3: um modelo escreve um documento a partir de uma tarefa do DevFlow, gravado como artefato 'output'. O modelo recebe o texto da tarefa e trechos dos arquivos de files e dos caminhos citados no texto, até 24.000 bytes no total: cite os arquivos que ele precisa ler. Só inicia com V3_RUNS_ENABLED ligado pelo operador. taskId é o número da tarefa; agentId, runtimeId e workerId são os do registro. Repetir com o mesmo requestId continua o mesmo run. Acompanhe com run_status e liste o resultado com collect_artifacts.",
      inputSchema: ExecutionGatewaySchemas.start.request.omit({ projectId: true }).extend({ project_slug: project.optional() }),
      annotations: WRITE,
    },
    ({ project_slug, ...request }) => run(async () => {
      const context = resolveRoutingContext(env, boundAgent, project_slug, [RUN_CAPABILITY]);
      const { slug: projectId } = await workflow.getProject(env, context.permissions.projectId);
      deliveryTarget(env); // Refuses before creating a run that nobody could advance.
      const { status, deliver } = await startRun(env, { ...request, projectId }, { context, startedBy: boundAgent ?? null });
      if (deliver !== null) {
        const delivery = deliverRun(env, deliver, START_DELIVERY_TIMEOUT_MS);
        if (waitUntil === undefined) await delivery;
        else waitUntil(delivery);
      }
      return status;
    }),
  );
  tools.registerTool(
    "run_status",
    {
      description: "Estado de um run V3: queued, running, checkpointed, succeeded, failed ou cancelled.",
      inputSchema: ExecutionGatewaySchemas.status.request.omit({ projectId: true }).extend({ project_slug: project.optional() }),
      annotations: READ,
    },
    ({ project_slug, runId }) => run(async () => {
      const { slug: projectId } = await workflow.getProject(env, resolveArtifactProject(env, boundAgent, project_slug));
      return runStatus(env, { projectId, runId });
    }),
  );
  tools.registerTool(
    "cancel_run",
    {
      description: "Cancela um run V3. Com uma etapa em andamento, vale quando ela terminar; depois que o resultado foi decidido, não muda nada. Um agente cancela só os runs que a própria família iniciou.",
      inputSchema: ExecutionGatewaySchemas.cancel.request.omit({ projectId: true }).extend({ project_slug: project.optional() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ project_slug, runId }) => run(async () => {
      const { slug: projectId } = await workflow.getProject(env, resolveArtifactProject(env, boundAgent, project_slug));
      return cancelRun(env, { projectId, runId }, boundAgent ?? null);
    }),
  );
  // Artifact metadata is scoped to an agent grant or the operator. The status-only
  // credential has neither authorization, so registration stays below the read-only return.
  tools.registerTool(
    "collect_artifacts",
    {
      description: "Lista metadados de artefatos V3 de um run (ou de um único artefato se artifactId for informado, sem cursor). O operador informa project_slug e o agente usa o projeto da sua concessão. Para continuar a listagem, passe nextCursor como cursor.",
      inputSchema: ExecutionGatewaySchemas.collect_artifacts.request.omit({ projectId: true }).extend({
        project_slug: project.optional(),
      }),
      annotations: READ,
    },
    ({ project_slug, ...request }) => run(async () => {
      const slug = resolveArtifactProject(env, boundAgent, project_slug);
      const { slug: projectId } = await workflow.getProject(env, slug);
      return createArtifactStore(env.V3_ARTIFACTS, env.DB).list({ ...request, projectId });
    }),
  );
  tools.registerTool(
    "manage_artifacts",
    {
      description: "Operador: manutenção dos artefatos V3 de um run. delete_artifact e delete_run excluem sem volta e exigem confirm=true. Se a resposta trouxer more=true ou o erro release_unconfirmed, continue com release; repetir a exclusão apagaria também o que foi gravado depois. reconcile resolve gravações incertas de um artefato com mais de 1 hora. O cron faz release e reconcile sozinho a cada hora.",
      inputSchema: {
        project_slug: project,
        run_id: ExecutionGatewaySchemas.status.request.shape.runId,
        action: z.enum(["delete_artifact", "delete_run", "release", "reconcile"]),
        artifact_id: AgentProfileSchema.shape.agentId.optional().describe("Obrigatório em delete_artifact e reconcile; recusado nas outras ações"),
        confirm: z.boolean().optional().describe("true para excluir"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (a) => run(async () => {
      const { slug: projectId } = await workflow.getProject(env, a.project_slug);
      return manageArtifacts(createArtifactStore(env.V3_ARTIFACTS, env.DB), { version: CONTRACT_VERSION, projectId, runId: a.run_id }, a);
    }),
  );
  tools.registerTool(
    "register_v3_agent",
    {
      description: "Operador: registra ou atualiza um agente V3 de um projeto (o que start_run e route_agent usam). Cria o provedor, o modelo, o runtime e o worker que faltarem; os que já existem não mudam. Para o fluxo de geração de texto: capabilities ['text-generation'], providerId 'workers-ai', modelId 'granite-4.0-h-micro' ou 'gemma-4-26b-a4b-it'. Um agente novo começa em probation. Atualizar substitui todos os campos e exige expected_revision; sem ele, a recusa informa a revisão atual. Para desativar, envie enabled=false.",
      inputSchema: AgentProfileSchema.omit({ version: true, projectId: true }).extend({
        project_slug: project,
        expected_revision: z.number().int().min(1).optional().describe("Revisão atual do agente; só para atualizar"),
      }),
      annotations: WRITE,
    },
    ({ project_slug, expected_revision: expectedRevision, ...profile }) => run(async () => {
      const { slug: projectId } = await workflow.getProject(env, project_slug);
      const options = expectedRevision === undefined ? {} : { expectedRevision };
      const saved = await registerAgentWithComponents(env, { ...profile, version: CONTRACT_VERSION, projectId }, options);
      log.info("mcp.v3_agent_registered", { projectId, agentId: saved.profile.agentId, enabled: saved.profile.enabled, revision: saved.revision });
      return saved;
    }),
  );
  tools.registerTool(
    "rebalance_tasks",
    {
      description: "Redistribui tarefas pendentes/bloqueadas para agentes disponíveis e capazes. Use unassigned_only=true para atribuir somente tarefas sem responsável, ou dry_run=true para ver o plano.",
      inputSchema: { project_slug: project.optional(), from_agent: agent.optional(), to_agent: agent.optional(), dry_run: z.boolean().optional(), unassigned_only: z.boolean().optional() },
      annotations: WRITE,
    },
    (a) => run(() => rebalanceTasks(env, a)),
  );
  tools.registerTool(
    "get_context_pack",
    {
      description: "Pacote compacto (tarefa, skills ACTIVE, spec, ADRs, trechos de código, locks) dentro de max_tokens.",
      inputSchema: { project_slug: project, agent, task: task.optional(), query: text(QUERY_MAX).optional(), max_tokens: z.number().int().min(300).max(32_000).optional(), format: z.enum(["full", "markdown", "sections"]).optional(), include_retrieval: z.boolean().optional() },
      annotations: READ,
    },
    (a) => run(async () => {
      const pack = await getContextPack(env, coord, a);
      if (a.format === "markdown") {
        const { sections: _sections, ...result } = pack;
        return result;
      }
      if (a.format === "sections") {
        const { markdown: _markdown, ...result } = pack;
        return result;
      }
      return pack;
    }),
  );

  // ------------------------------------------------------------------ memory
  tools.registerTool(
    "save_memory",
    {
      description: "Salva ADR, armadilha, convenção ou nota de handoff (D1 + Vectorize).",
      inputSchema: { project_slug: project, category, title: text(TITLE_MAX), content: text(TEXT_MAX), tags: textList(20, TAG_MAX).optional(), author_agent: agent },
      annotations: WRITE,
    },
    (a) => run(() => saveMemory(env, a)),
  );
  tools.registerTool(
    "query_memory",
    {
      description:
        "Busca semântica em memórias/ADRs (sem query: mais recentes), com filtros. Com query e tags, ranqueia só as 49 memórias mais recentes que têm todas as tags.",
      inputSchema: { query: text(QUERY_MAX).optional(), project_slug: project.optional(), category: category.optional(), tags: textList(20, TAG_MAX).optional(), limit: z.number().int().min(1).max(50).optional() },
      annotations: READ,
    },
    (a) => run(() => queryMemory(env, a)),
  );

  // ------------------------------------------------------------------ GitHub & index (read)
  tools.registerTool(
    "semantic_search",
    {
      description: "Busca semântica no repositório (repo-code) ou memórias (agent-memory): path, start_line, end_line, blob_sha, score. Em repo-code, código-fonte vem antes de docs e testes de score próximo, salvo se a consulta pedir docs ou testes.",
      inputSchema: {
        query: text(QUERY_MAX),
        scope: z.enum(["repo-code", "agent-memory"]).optional(),
        top_k: z.number().int().min(1).max(20).optional(),
        distinct_paths: z.boolean().optional().describe("No máximo um trecho por arquivo em repo-code."),
        include_snippets: z.boolean().optional().describe("Use false para receber apenas referências e pontuações."),
        target: indexTarget,
      },
      annotations: READ,
    },
    (a) =>
      run(() =>
        semanticSearch(env, {
          query: a.query, scope: a.scope ?? "repo-code", target: parseTargetName(a.target),
          distinctPaths: a.distinct_paths === true, includeSnippets: a.include_snippets !== false,
          ...(a.top_k === undefined ? {} : { topK: a.top_k }),
        }),
      ),
  );
  tools.registerTool(
    "get_tree",
    { description: "Árvore de arquivos (filtro opcional por diretório).", inputSchema: { ref: text(REF_MAX).optional(), path: text(PATH_MAX).optional() }, annotations: READ },
    (a) => run(() => github().getTree({ ...(a.ref === undefined ? {} : { ref: a.ref }), ...(a.path === undefined ? {} : { path: a.path }) })),
  );
  tools.registerTool(
    "get_file",
    {
      description: `Lê um arquivo exato, opcionalmente só o intervalo de linhas (1-based, inclusivo). content é o texto literal, com as quebras de linha originais, inclusive a final: ao editar, preserve-as em commit_files. Devolve no máximo ${MAX_SLICE_LINES} linhas por chamada; se endLine < totalLines, leia o resto a partir de endLine + 1.`,
      inputSchema: { path: text(PATH_MAX), ref: text(REF_MAX).optional(), start_line: z.number().int().positive().optional(), end_line: z.number().int().positive().optional() },
      annotations: READ,
    },
    (a) =>
      run(() =>
        github().getFile(a.path, {
          ...(a.ref === undefined ? {} : { ref: a.ref }),
          ...(a.start_line === undefined ? {} : { startLine: a.start_line }),
          ...(a.end_line === undefined ? {} : { endLine: a.end_line }),
        }),
      ),
  );
  tools.registerTool(
    "search_code",
    { description: "Busca textual do GitHub restrita ao repositório configurado.", inputSchema: { query: text(256), limit: z.number().int().min(1).max(50).optional() }, annotations: READ },
    (a) => run(() => github().searchCode(a.query, a.limit === undefined ? {} : { limit: a.limit })),
  );
  tools.registerTool(
    "recent_commits",
    { description: "Commits recentes (opcional: ref, path).", inputSchema: { ref: text(REF_MAX).optional(), path: text(PATH_MAX).optional(), limit: z.number().int().min(1).max(100).optional() }, annotations: READ },
    (a) =>
      run(() =>
        github().recentCommits({
          ...(a.ref === undefined ? {} : { ref: a.ref }),
          ...(a.path === undefined ? {} : { path: a.path }),
          ...(a.limit === undefined ? {} : { limit: a.limit }),
        }),
      ),
  );
  tools.registerTool(
    "list_pull_requests",
    {
      description: "Lista PRs, mais recentes primeiro. Pagina com page; nextPage nulo encerra a lista.",
      inputSchema: { state: z.enum(["open", "closed", "all"]).optional(), limit: z.number().int().min(1).max(100).optional(), page: z.number().int().min(1).max(MAX_PR_PAGE).optional() },
      annotations: READ,
    },
    (a) =>
      run(() =>
        github().listPullRequests({
          ...(a.state === undefined ? {} : { state: a.state }),
          ...(a.limit === undefined ? {} : { limit: a.limit }),
          ...(a.page === undefined ? {} : { page: a.page }),
        }),
      ),
  );
  tools.registerTool(
    "get_pr_diff",
    { description: "Diff de um PR (truncado em max_bytes), o headSha do commit comparado e a situação do PR (state, merged, draft).", inputSchema: { number: z.number().int().positive(), max_bytes: z.number().int().min(1024).max(1_000_000).optional() }, annotations: READ },
    (a) => run(() => github().getPrDiff(a.number, a.max_bytes === undefined ? {} : { maxBytes: a.max_bytes })),
  );
  tools.registerTool(
    "trigger_reindex",
    {
      description:
        "Agenda reindexação do repositório (incremental por blob_sha ou full). target=next preenche só o índice candidato (blue/green) e, por padrão, regrava as memórias nele em lotes (memory_after_id = nextCursor do lote anterior).",
      inputSchema: {
        mode: z.enum(["full", "incremental"]).optional(),
        target: indexTarget,
        memories: z.boolean().optional().describe("Regravar vetores de memória no alvo (padrão: true para target=next)"),
        memory_after_id: z.number().int().min(0).optional(),
      },
      annotations: WRITE,
    },
    (a) =>
      run(async () => {
        const target = parseTargetName(a.target);
        const files = await enqueueReindex(env, a.mode ?? "incremental", undefined, target);
        const withMemories = a.memories ?? target === "next";
        return { ...files, target, memories: withMemories ? await backfillMemoryVectors(env, target, a.memory_after_id ?? 0) : null };
      }),
  );
  tools.registerTool(
    "vector_eval",
    {
      description: `Compara índice ativo × candidato em consultas-ouro (recall@k e MRR). Sem queries, usa ${GOLDEN_QUERIES_PATH} da branch padrão.`,
      inputSchema: {
        k: z.number().int().min(1).max(20).optional(),
        queries: z.array(z.object({ query: text(QUERY_MAX), expected_paths: textList(20, PATH_MAX) })).max(50).optional(),
      },
      annotations: READ,
    },
    (a) => run(() => vectorEval(env, a, () => loadGoldenQueries(github()))),
  );

  // ------------------------------------------------------------------ GitHub (guarded writes)
  tools.registerTool(
    "create_branch",
    { description: "Cria branch de trabalho (nunca a branch padrão).", inputSchema: { name: text(REF_MAX), from_ref: text(REF_MAX).optional() }, annotations: GITHUB_WRITE },
    (a) => run(() => github().createBranch(a.name, a.from_ref)),
  );
  tools.registerTool(
    "commit_files",
    {
      description: "Commit em lote via Git Data API numa branch de trabalho (escrita na branch padrão é recusada). Cada arquivo usa uma só forma: edits, para mudar trechos de um arquivo existente; content, que substitui o arquivo inteiro; ou delete=true. " +
        "Prefira edits em arquivo existente: cada old_text é o texto exato, com quebras de linha, e precisa ocorrer uma única vez; as trocas são aplicadas em ordem e, se uma falhar, nada é gravado. " +
        "diff traz, por arquivo e em relação ao commit anterior, additions, deletions e removedLines (texto das linhas removidas ou reescritas). " +
        "Confira removedLines: se houver linha que a tarefa não pediu para mudar, restaure-a com novo commit antes de seguir.",
      inputSchema: {
        branch: text(REF_MAX),
        message: text(GITHUB_TEXT_MAX),
        files: z.array(z.object({
          path: text(PATH_MAX),
          content: text(COMMIT_FILE_MAX).optional(),
          edits: z.array(z.object({ old_text: text(COMMIT_FILE_MAX), new_text: text(COMMIT_FILE_MAX) })).min(1).max(MAX_EDITS_PER_FILE).optional(),
          delete: z.literal(true).optional(),
        })).min(1).max(100),
        expected_head_sha: text(SHA_MAX).optional(),
      },
      annotations: GITHUB_WRITE,
    },
    (a) =>
      run(async () => {
        const files: FileChange[] = a.files.map((f) => {
          if ([f.content, f.edits, f.delete].filter((form) => form !== undefined).length > 1) {
            throw new GitHubInputError(`'${f.path}' takes only one of content, edits or delete`);
          }
          if (f.delete === true) return { path: f.path, delete: true };
          if (f.edits !== undefined) return { path: f.path, edits: f.edits.map((e) => ({ oldText: e.old_text, newText: e.new_text })) };
          if (f.content === undefined) throw new GitHubInputError(`'${f.path}' needs content or delete=true, or edits`);
          return { path: f.path, content: f.content };
        });
        const client = github();
        const commit = await client.commitFiles({
          branch: a.branch,
          message: a.message,
          files,
          ...(a.expected_head_sha === undefined ? {} : { expectedHeadSha: a.expected_head_sha }),
        });
        return { ...commit, ...(await client.commitDiff(commit.commitSha)) };
      }),
  );
  tools.registerTool(
    "open_pull_request",
    {
      description: "Abre PR da branch de trabalho para a base (padrão: branch padrão).",
      inputSchema: { head: text(REF_MAX), base: text(REF_MAX).optional(), title: text(SHORT_TEXT_MAX), body: text(GITHUB_TEXT_MAX).optional(), draft: z.boolean().optional() },
      annotations: GITHUB_WRITE,
    },
    (a) =>
      run(() =>
        github().openPullRequest({
          head: a.head,
          title: a.title,
          ...(a.base === undefined ? {} : { base: a.base }),
          ...(a.body === undefined ? {} : { body: a.body }),
          ...(a.draft === undefined ? {} : { draft: a.draft }),
        }),
      ),
  );
  tools.registerTool(
    "comment_pr",
    {
      description: "Comenta num PR. Não publica vereditos devflow-review ou devflow-recovery.",
      inputSchema: { number: z.number().int().positive(), body: text(GITHUB_TEXT_MAX) },
      annotations: GITHUB_WRITE,
    },
    (a) =>
      run(() => {
        assertNoReviewVerdict(a.body);
        return github().commentPr(a.number, a.body);
      }),
  );

  registerPrompts(server, { env, coord });
  return server;
}

// ---------------------------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------------------------

const userMessage = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });

function registerPrompts(server: McpServer, { env }: McpDeps): void {
  server.registerPrompt(
    "resumo-projeto",
    { description: "Resumo do estado do projeto e próximos passos.", argsSchema: { project_slug: text(SLUG_MAX) } },
    async ({ project_slug }) => {
      const status = await workflow.projectStatus(env, project_slug);
      return userMessage(
        `Resuma em português o estado do projeto abaixo: o que está concluído, o que está em andamento (e com quem), bloqueios e as próximas tarefas prontas por agente. Seja objetivo.\n\n${JSON.stringify(status, null, 2)}`,
      );
    },
  );
  server.registerPrompt(
    "redistribuir-ia",
    { description: "Redistribuir tarefas quando um agente fica sem cota.", argsSchema: { agent_id: text(AGENT_MAX), to_agent: text(AGENT_MAX).optional() } },
    ({ agent_id, to_agent }) =>
      userMessage(
        `O agente '${agent_id}' ficou sem cota. Execute agora: 1) set_agent_quota(agent_id='${agent_id}', quota_status='exhausted'); 2) rebalance_tasks(from_agent='${agent_id}'${to_agent === undefined ? "" : `, to_agent='${to_agent}'`}) sem dry_run. Não peça confirmação intermediária. Informe tarefas movidas e tarefas IN_PROGRESS que aguardam lease expirar ou handoff.`,
      ),
  );
  server.registerPrompt(
    "executar-pedido",
    {
      description: "Recebe um objetivo uma vez, transforma em tarefas, distribui e conduz o fluxo até revisão e CI sem confirmações intermediárias.",
      argsSchema: { pedido: text(TEXT_MAX), project_slug: text(SLUG_MAX).optional() },
    },
    ({ pedido, project_slug }) => userMessage(
      `Execute o pedido do usuário de ponta a ponta usando DevFlow, sem pedir confirmações intermediárias. Pedido: ${pedido}${project_slug === undefined ? "" : ` Projeto: ${project_slug}`}

1. Consulte list_agent_profiles e project_status se o projeto já existir; consulte get_context_pack, semantic_search e query_memory para não duplicar trabalho.
2. Se for um pedido novo, decomponha em tarefas pequenas e independentes com critérios de aceite e verify. Marque light para tarefas bem delimitadas; reserve heavy para arquitetura, segurança ou trabalho que exige agente heavy. Para documentação, use kind='build' e liste somente arquivos Markdown em files para encaminhar às famílias docs. Deixe assignee omitido para o balanceador escolher uma família elegível. Crie o projeto uma única vez com create_project; inicie os executores com executor_poll no projeto. Eles renovam presença a cada 20s e recebem trabalho elegível.
3. Para pedido em projeto existente, consulte project_status e respeite os responsáveis. Use executor_poll na fila automática. Para lacunas manuais, só o operador pode usar rebalance_tasks com project_slug e unassigned_only=true. Nunca mova trabalho em andamento.
4. Continue o ciclo de implementação, rework, review_task por outra família e CI até cada tarefa terminar ou ficar bloqueada por falta de agente/executor, falha de CI ou informação realmente necessária. Não substitua revisão por autoaprovação. Não espere aprovação humana para ações rotineiras.
5. Se houver um runner configurado para um agente, acione-o pela ferramenta disponível e acompanhe project_status. Não declare execução de agente cujo runner não esteja configurado.
6. Ao final, informe o que foi entregue, PRs, CI/revisão, bloqueios e tarefas ainda aguardando runner.`,
    ),
  );
  server.registerPrompt(
    "handoff-subagente",
    {
      description: "Transferir uma tarefa para um subagente com contexto compacto.",
      argsSchema: {
        project_slug: text(SLUG_MAX),
        task: z.string().max(16).regex(/^[1-9]\d*$/).refine((value) => Number.isSafeInteger(Number(value)), "task must be a positive safe integer"),
        from_agent: text(AGENT_MAX),
        to_agent: text(AGENT_MAX),
      },
    },
    ({ project_slug, task, from_agent, to_agent }) => {
      const taskSeq = Number(task);
      return userMessage(
        `Prepare o handoff da tarefa ${taskSeq} do projeto '${project_slug}' de '${from_agent}' para '${to_agent}': 1) liste arquivos tocados e próximos passos concretos; 2) chame handoff_task com summary, files_touched e next_steps; 3) o destinatário pode usar get_context_pack(project_slug='${project_slug}', agent='${to_agent}', task=${taskSeq}, max_tokens=1200, format='markdown', include_retrieval=false) e buscar código ou memória se faltar contexto.`,
      );
    },
  );
  server.registerPrompt(
    "buscar-contexto",
    { description: "Buscar contexto relevante no código e nas memórias.", argsSchema: { query: text(QUERY_MAX), project_slug: text(SLUG_MAX).optional() } },
    ({ query, project_slug }) =>
      userMessage(
        `Encontre o contexto para: "${query}". 1) semantic_search(query, scope='repo-code', top_k=8); 2) query_memory(query${project_slug === undefined ? "" : `, project_slug='${project_slug}'`}); 3) para os 2-3 trechos mais relevantes, get_file com start_line/end_line exatos para confirmar. Responda citando path:linhas.`,
      ),
  );
}

// ---------------------------------------------------------------------------------------------
// HTTP entry
// ---------------------------------------------------------------------------------------------

export async function handleMcpRequest(request: Request, deps: McpDeps): Promise<Response> {
  const server = buildMcpServer(deps);
  // No sessionIdGenerator = stateless mode.
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // Stateless: nothing survives the request.
    void server.close().catch((error: unknown) => log.warn("mcp.close_failed", { error }));
  }
}
