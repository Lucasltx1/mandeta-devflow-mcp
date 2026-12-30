/** V3 runs end to end inside the Worker (ADR-006), with real D1, R2 and circuit objects. */
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONTRACT_VERSION } from "../src/contracts/v3";
import type { AppEnv } from "../src/env";
import worker from "../src/index";
import { resolveRoutingContext } from "../src/mcp/access";
import {
  registerAgentProfile, registerAgentWithComponents, registerModel, registerProvider, registerRuntime, registerWorker,
} from "../src/services/agent-registry";
import { V3_MAINTENANCE_CRON } from "../src/services/artifact-maintenance";
import { createArtifactStore } from "../src/services/artifacts";
import { remainingBudget } from "../src/services/run-budget";
import { ADMISSION_TIMEOUT_MS, deliverRun, IDLE_MS, sweepRuns, type DeliveryFetcher } from "../src/services/run-delivery";
import workerClient from "../orchestrator/app/worker_client.py?raw";
import { MODEL_TIMEOUT_MS, PROBE_TIMEOUT_MS, resumeRun, runCheckpoint, STEP_LEASE_MS } from "../src/services/run-steps";
import {
  cancelRun, findRun, generationLimit, MAX_PROMPT_BYTES, RUN_CAPABILITY, RUN_DEADLINE_MS, RUN_MODELS, runReservation, runStatus, startRun, type RunRow,
} from "../src/services/runs";
import { harness } from "./fakes";
import { seedProject, testSecrets, uniqueSlug } from "./helpers";

const MODEL = "granite-4.0-h-micro";
const GEMMA = "gemma-4-26b-a4b-it";
const GENERATION_LIMIT = generationLimit(MODEL);
const RUN_RESERVATION = runReservation(MODEL);
const CLAUDE = "test-runs-claude-bearer-00000000000000001";
const CODEX = "test-runs-codex-bearer-000000000000000002";
const READER = "test-runs-reader-bearer-00000000000000003";
const ORCHESTRATOR = "test-runs-orchestrator-inbound-0000000004";
const OUTBOUND = "test-runs-orchestrator-outbound-000000005";
const LIMIT = { tokens: 200_000, costUsdMicros: 5_000 };
const USAGE = { prompt_tokens: 100, completion_tokens: 50 };
const REAL_SPEND = { tokens: 150, costUsdMicros: 8 };

type Ai = (model: string, input: { messages: { role: string; content: string }[]; max_tokens: number }) => Promise<unknown>;
const answer: Ai = async () => ({ response: "# Result", usage: USAGE });

let project: string;
let infra: string;
let base: AppEnv;

function envWith(ai: Ai = answer, overrides: Record<string, unknown> = {}): AppEnv {
  return { ...base, AI: { run: ai }, ...overrides } as unknown as AppEnv;
}

function context(killSwitchEnabled = false, limit = LIMIT) {
  return {
    permissions: { projectId: project, capabilities: ["text-generation"] },
    policy: {
      version: CONTRACT_VERSION, projectId: project, maxAutonomyLevel: 0 as const,
      maxTokensPerRun: RUN_RESERVATION.tokens, maxCostUsdMicrosPerRun: RUN_RESERVATION.costUsdMicros, killSwitchEnabled,
    },
    remainingBudget: limit,
    estimates: [{ agentId: "writer", ...GENERATION_LIMIT, latencyMs: 1_000 }],
  };
}

const input = (runId = "run-1", overrides: Record<string, string> = {}) => ({
  version: CONTRACT_VERSION, projectId: project, runId, requestId: `${runId}-request`,
  taskId: "1", agentId: "writer", runtimeId: infra, workerId: infra, ...overrides,
});
const start = (e: AppEnv, runId = "run-1", now = Date.now()) => startRun(e, input(runId), { context: context(), startedBy: "claude" }, now);
const key = (runId = "run-1") => ({ projectId: project, runId });
const row = async (runId = "run-1"): Promise<RunRow> => {
  const run = await findRun(env.DB, key(runId));
  if (run === null) throw new Error("run missing");
  return run;
};
const artifacts = async (runId = "run-1") =>
  (await createArtifactStore(env.V3_ARTIFACTS, env.DB).list({ version: CONTRACT_VERSION, ...key(runId), requestId: "list" })).artifacts;
const spent = async () => {
  const left = await remainingBudget(env.DB, project, LIMIT);
  return { tokens: LIMIT.tokens - left.tokens, costUsdMicros: LIMIT.costUsdMicros - left.costUsdMicros };
};
/** What the orchestrator does: ask for the checkpoint and resume it, until the run ends. */
async function drive(e: AppEnv, runId = "run-1", clock = Date.now): Promise<string> {
  for (let i = 0; i < 12; i += 1) {
    const { checkpointId } = await runCheckpoint(e, key(runId));
    const { state } = await resumeRun(e, key(runId), checkpointId, clock);
    if (["succeeded", "failed", "cancelled"].includes(state)) return state;
  }
  throw new Error("the run did not end");
}

beforeEach(async () => {
  await env.DB.batch(["v3_runs", "v3_budget_runs"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  base = {
    ...harness().env, MCP_AGENT_TOKENS: JSON.stringify({ claude: CLAUDE, codex: CODEX }), MCP_READ_ONLY_TOKEN: READER,
    V3_ORCHESTRATOR_TOKEN: ORCHESTRATOR, ORCHESTRATOR_AUTH_TOKEN: OUTBOUND, ORCHESTRATOR_URL: "https://orchestrator.test", V3_RUNS_ENABLED: "true",
  } as AppEnv;
  project = (await seedProject([{ title: "Write the guide" }])).slug;
  await env.DB.prepare(`UPDATE tasks SET description = 'Explain the flow', acceptance_json = '["Has a title"]'
    WHERE project_id = (SELECT id FROM projects WHERE slug = ?1)`).bind(project).run();
  infra = uniqueSlug("infra");
  await registerProvider(base, { providerId: "workers-ai", displayName: "Workers AI" });
  await Promise.all([
    registerModel(base, { providerId: "workers-ai", modelId: MODEL, displayName: "Granite" }),
    registerRuntime(base, { runtimeId: infra, displayName: "Runtime" }),
  ]);
  await registerWorker(base, { runtimeId: infra, workerId: infra, displayName: "Worker" });
  await registerAgentProfile(base, {
    version: CONTRACT_VERSION, projectId: project, agentId: "writer", displayName: "Writer", capabilities: ["text-generation"],
    runtimeId: infra, workerId: infra, providerId: "workers-ai", modelId: MODEL, enabled: true,
  });
});

describe("a V3 run", () => {
  it("ends in succeeded, with one artifact and the budget settled by the real usage", async () => {
    const ai = vi.fn(answer);
    const e = envWith(ai);
    expect((await start(e)).status.state).toBe("queued");
    expect(await spent()).toEqual(RUN_RESERVATION);

    expect(await drive(e)).toBe("succeeded");
    expect(ai).toHaveBeenCalledTimes(1);
    const [model, request] = ai.mock.calls[0] ?? [];
    expect(model).toBe("@cf/ibm-granite/granite-4.0-h-micro");
    expect(request?.messages.at(-1)?.content).toBe("# Write the guide\n\nExplain the flow\n\n## Acceptance criteria\n- Has a title");
    expect(await artifacts()).toEqual([{ artifactId: "output", mediaType: "text/markdown", sizeBytes: 8 }]);
    expect(await spent()).toEqual(REAL_SPEND);
    expect(await row()).toMatchObject({ outcome: "succeeded", prompt_json: null, output_text: null, step_token: null, generations: 1, writes: 1 });
    expect(await runStatus(e, key())).toEqual({ version: CONTRACT_VERSION, ...key(), state: "succeeded" });
  });

  it.each([[MODEL, 638], [GEMMA, 3_018]])("reserves exactly the worst case of a generation of %s, by the prices in use", (modelId, costUsdMicros) => {
    const price = RUN_MODELS[modelId]?.price;
    const inputTokens = MAX_PROMPT_BYTES + 32;
    const limit = generationLimit(modelId);
    expect(limit).toEqual({ tokens: inputTokens + 2_048, costUsdMicros });
    expect(limit.costUsdMicros).toBe(Math.ceil(
      (inputTokens * (price?.inputUsdMicrosPerMillionTokens ?? 0) + 2_048 * (price?.outputUsdMicrosPerMillionTokens ?? 0)) / 1_000_000,
    ));
    expect(runReservation(modelId)).toEqual({ tokens: limit.tokens * 2, costUsdMicros: limit.costUsdMicros * 2 });
  });

  it("has no limit for a model it does not serve", () => {
    expect(() => generationLimit("other")).toThrow("other");
    expect(() => generationLimit("constructor")).toThrow("constructor");
  });

  it("returns the same run for a repeated request, without generating again", async () => {
    const ai = vi.fn(answer);
    const e = envWith(ai);
    const both = await Promise.all([start(e), start(e)]);
    expect(both.map((result) => result.status.runId)).toEqual(["run-1", "run-1"]);
    await drive(e);
    const again = await start(envWith(ai, { V3_RUNS_ENABLED: undefined }));
    expect(again).toMatchObject({ status: { state: "succeeded" }, deliver: null });
    expect(ai).toHaveBeenCalledTimes(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM v3_runs").first<{ n: number }>())?.n).toBe(1);

    for (const other of [input("run-1", { requestId: "other" }), input("run-2", { requestId: "run-1-request" }), input("run-1", { taskId: "2" })]) {
      await expect(startRun(e, other, { context: context(), startedBy: "claude" })).rejects.toMatchObject({ details: { reason: "request_mismatch" } });
    }
  });

  it("runs a step once when two orchestrators resume it together", async () => {
    const ai = vi.fn(answer);
    const e = envWith(ai);
    await start(e);
    await Promise.all([resumeRun(e, key(), "admitted"), resumeRun(e, key(), "admitted")]);
    expect(ai).toHaveBeenCalledTimes(1);
    await Promise.all([resumeRun(e, key(), "generated"), resumeRun(e, key(), "generated")]);
    expect((await row()).writes).toBe(1);
    expect(await resumeRun(e, key(), "admitted")).toMatchObject({ state: "checkpointed" });
    expect(ai).toHaveBeenCalledTimes(1);
  });
});

describe("starting a run", () => {
  const refusals: [string, () => Promise<unknown>, object][] = [
    ["is off by default", () => start(envWith(answer, { V3_RUNS_ENABLED: undefined })), { details: { reason: "runs_disabled" } }],
    ["needs exactly \"true\"", () => start(envWith(answer, { V3_RUNS_ENABLED: "1" })), { details: { reason: "runs_disabled" } }],
    ["respects the kill switch", () => startRun(envWith(), input(), { context: context(true), startedBy: null }), { details: { reason: "kill_switch_enabled" } }],
    ["refuses another project", () => startRun(envWith(), { ...input(), projectId: "other" }, { context: context(), startedBy: null }), { code: "forbidden" }],
    ["refuses an unknown task", () => startRun(envWith(), input("run-1", { taskId: "99" }), { context: context(), startedBy: null }), { code: "not_found" }],
    ["refuses a task ID that is not a number", () => startRun(envWith(), input("run-1", { taskId: "one" }), { context: context(), startedBy: null }), { code: "invalid_input" }],
    ["refuses an unknown agent", () => startRun(envWith(), input("run-1", { agentId: "ghost" }), { context: context(), startedBy: null }), { code: "not_found" }],
    ["refuses a worker that is not the agent's", () => startRun(envWith(), input("run-1", { workerId: "other" }), { context: context(), startedBy: null }), { code: "invalid_input" }],
    ["refuses a run ID above 64 characters", () => startRun(envWith(), input("r".repeat(65)), { context: context(), startedBy: null }), { code: "invalid_input" }],
    ["refuses an agent without an estimate", () => startRun(envWith(), input(), { context: { ...context(), estimates: [] }, startedBy: null }), { details: { reason: "no_route" } }],
  ];
  it.each(refusals)("%s and creates nothing", async (_name, attempt, error) => {
    await expect(attempt()).rejects.toMatchObject(error);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM v3_runs").first<{ n: number }>())?.n).toBe(0);
    expect(await spent()).toEqual({ tokens: 0, costUsdMicros: 0 });
  });

  it("refuses a prompt above the limit instead of cutting it", async () => {
    await env.DB.prepare("UPDATE tasks SET description = ?1 WHERE project_id = (SELECT id FROM projects WHERE slug = ?2)").bind("é".repeat(MAX_PROMPT_BYTES / 2), project).run();
    await expect(start(envWith())).rejects.toThrow(/limit is 24000/);
  });

  it("allows one active run per project and ten a day", async () => {
    const e = envWith();
    await start(e, "run-0");
    await expect(start(e, "run-x")).rejects.toMatchObject({ details: { reason: "run_active" } });
    await cancelRun(e, key("run-0"), null);
    for (let i = 1; i < 10; i += 1) {
      await start(e, `run-${i}`);
      await cancelRun(e, key(`run-${i}`), null);
    }
    await expect(start(e, "run-10")).rejects.toMatchObject({ details: { reason: "daily_limit" } });
    expect(await spent()).toEqual({ tokens: 0, costUsdMicros: 0 });
    expect((await start(e, "run-10", Date.now() + 86_400_000)).status.state).toBe("queued");
  });

  it("fails the run when the project budget does not cover it", async () => {
    // Enough for the route's estimate, not for both generations.
    const tight = context(false, GENERATION_LIMIT);
    const { status, deliver } = await startRun(envWith(), input(), { context: tight, startedBy: null });
    expect(status.state).toBe("failed");
    expect(deliver).toBeNull();
    expect((await row()).failure_code).toBe("budget_exceeded");
    expect(await spent()).toEqual({ tokens: 0, costUsdMicros: 0 });
  });

  it("continues an admission that was cut short, before or after the reservation", async () => {
    const e = envWith();
    await start(e);
    await env.DB.prepare("UPDATE v3_runs SET checkpoint = NULL, deadline_at = NULL").run();
    expect((await start(e)).status.state).toBe("queued");
    await env.DB.batch([env.DB.prepare("UPDATE v3_runs SET checkpoint = NULL, deadline_at = NULL"), env.DB.prepare("DELETE FROM v3_budget_runs")]);
    expect((await start(e)).status.state).toBe("queued");
    expect(await drive(e)).toBe("succeeded");
    expect(await spent()).toEqual(REAL_SPEND);
  });
});

describe("the files of the task", () => {
  const content = "Use `start_run`.\n";
  /** GitHub with docs/GUIDE.md only. */
  function github(status = 200) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
      const { hostname, pathname } = new URL(request instanceof Request ? request.url : String(request));
      if (hostname !== "api.github.com") throw new Error(`unexpected request to ${hostname}`);
      const json = (body: unknown) => new Response(JSON.stringify(status === 200 ? body : { message: "down" }), { status });
      if (pathname.endsWith("/git/trees/main")) return json({ truncated: false, tree: [{ path: "docs", type: "tree", mode: "040000", sha: "d1" }] });
      if (pathname.endsWith("/git/trees/d1")) return json({ truncated: false, tree: [{ path: "GUIDE.md", type: "blob", mode: "100644", sha: "b1", size: content.length }] });
      if (pathname.endsWith("/git/blobs/b1")) return json({ content: btoa(content), encoding: "base64" });
      throw new Error(`unexpected request to ${pathname}`);
    });
  }
  const point = (owner: string) => env.DB.batch([
    env.DB.prepare("UPDATE projects SET repo_owner = ?1, repo_name = 'app' WHERE slug = ?2").bind(owner, project),
    env.DB.prepare(`UPDATE tasks SET files_json = '["docs/NEW.md"]', description = 'Check docs/GUIDE.md'
      WHERE project_id = (SELECT id FROM projects WHERE slug = ?1)`).bind(project),
  ]);

  it("reach the model with the task, and a later change does not", async () => {
    await point("acme");
    const ai = vi.fn(answer);
    const fetched = github();
    try {
      await start(envWith(ai));
      const calls = fetched.mock.calls.length;
      expect(await drive(envWith(ai))).toBe("succeeded");
      expect(fetched).toHaveBeenCalledTimes(calls);
    } finally {
      fetched.mockRestore();
    }
    const [system, user] = ai.mock.calls[0]?.[1].messages ?? [];
    expect(system?.content).toContain("Never invent a command");
    expect(user?.content).toMatch(/^# Write the guide\n\nCheck docs\/GUIDE\.md\n\n## Acceptance criteria\n- Has a title\n\n## Files of the repository\n\n/);
    expect(user?.content).toContain('path="docs/NEW.md" note="does not exist yet" />');
    expect(user?.content).toContain(`path="docs/GUIDE.md">\n${content}</file-`);
  });

  it("stop the start when GitHub is down, and nothing is created or charged", async () => {
    await point("acme");
    const fetched = github(503);
    try {
      await expect(start(envWith())).rejects.toMatchObject({ status: 503 });
    } finally {
      fetched.mockRestore();
    }
    expect(await findRun(env.DB, key())).toBeNull();
    expect(await spent()).toEqual({ tokens: 0, costUsdMicros: 0 });
  });

  it("are not read for a project of another repository", async () => {
    await point("someone-else");
    const fetched = github();
    try {
      await start(envWith());
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
    expect((await row()).prompt_json).toContain("not available");
  });

  it("never take the prompt above the limit", async () => {
    await point("acme");
    await env.DB.prepare("UPDATE tasks SET description = ?1 WHERE project_id = (SELECT id FROM projects WHERE slug = ?2)")
      .bind(`docs/GUIDE.md ${"x".repeat(MAX_PROMPT_BYTES - 900)}`, project).run();
    const fetched = github();
    try {
      await start(envWith());
    } finally {
      fetched.mockRestore();
    }
    const messages = JSON.parse((await row()).prompt_json ?? "[]") as { content: string }[];
    expect(messages.reduce((total, message) => total + new TextEncoder().encode(message.content).byteLength, 0)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
  });
});

describe("a start that is repeated after the project was blocked", () => {
  it.each<[string, boolean, Record<string, unknown>]>([
    ["kill_switch_enabled", true, {}],
    ["runs_disabled", false, { V3_RUNS_ENABLED: undefined }],
  ])("ends the run that was not admitted yet: %s", async (reason, killSwitch, overrides) => {
    await start(envWith());
    await env.DB.prepare("UPDATE v3_runs SET checkpoint = NULL, deadline_at = NULL").run();
    const { status } = await startRun(envWith(answer, overrides), input(), { context: context(killSwitch), startedBy: "claude" });
    expect(status.state).toBe("failed");
    expect((await row()).failure_code).toBe(reason);
    expect(await spent()).toEqual({ tokens: 0, costUsdMicros: 0 });
  });
});

describe("the model of the run", () => {
  const useModel = async (modelId: string) => {
    await registerModel(base, { providerId: "workers-ai", modelId, displayName: modelId });
    await env.DB.prepare("UPDATE v3_agent_profiles SET model_id = ?1 WHERE project_slug = ?2").bind(modelId, project).run();
  };
  const gemmaContext = () => {
    const { policy, ...rest } = context(false, { tokens: 200_000, costUsdMicros: 50_000 });
    return {
      ...rest, policy: { ...policy, maxCostUsdMicrosPerRun: runReservation(GEMMA).costUsdMicros },
      estimates: [{ agentId: "writer", ...generationLimit(GEMMA), latencyMs: 1_000 }],
    };
  };
  const budgetRow = () => env.DB.prepare("SELECT reserved_cost_usd_micros AS reserved, spent_cost_usd_micros AS spent FROM v3_budget_runs").first();
  /** The counters of the run are taken back; what the project spent is in its budget. */
  const expectNothingCharged = async (modelId: string) => {
    expect(await row()).toMatchObject({ model_id: modelId, generations: 0, spent_tokens: 0, spent_cost_usd_micros: 0 });
    const reservation = runReservation(modelId);
    expect(await env.DB.prepare("SELECT * FROM v3_budget_runs").first()).toMatchObject({
      outcome: null, reserved_tokens: reservation.tokens, reserved_cost_usd_micros: reservation.costUsdMicros, spent_tokens: 0, spent_cost_usd_micros: 0,
    });
  };

  it("sets what is reserved, what a lost attempt costs and what the answer costs", async () => {
    await useModel(GEMMA);
    let calls = 0;
    const ai = vi.fn<Ai>(async () => {
      calls += 1;
      if (calls === 1) throw new Error("capacity");
      return { response: "# Result", usage: USAGE };
    });
    const e = envWith(ai);
    await startRun(e, input(), { context: gemmaContext(), startedBy: "claude" });
    expect(await budgetRow()).toEqual({ reserved: 6_036, spent: 0 });
    expect(await drive(e)).toBe("succeeded");
    expect(ai.mock.calls.map(([model]) => model)).toEqual(Array(2).fill("@cf/google/gemma-4-26b-a4b-it"));
    // 100 input and 50 output tokens cost 25; the lost attempt costs the worst case.
    expect(await budgetRow()).toMatchObject({ spent: 3_018 + 25 });
  });

  it("gives the charge back when the attempt called nothing", async () => {
    await useModel(GEMMA);
    const e = envWith();
    await startRun(e, input(), { context: gemmaContext(), startedBy: "claude" });
    await env.DB.prepare("UPDATE v3_agent_profiles SET enabled = 0 WHERE project_slug = ?1").bind(project).run();
    await resumeRun(e, key(), "admitted");
    await expectNothingCharged(GEMMA);
  });

  it.each([[MODEL, GEMMA], [GEMMA, MODEL]])("calls nothing and charges nothing when the agent, still enabled, moves from %s to %s", async (from, to) => {
    await useModel(from);
    const ai = vi.fn(answer);
    const e = envWith(ai);
    await startRun(e, input(), { context: gemmaContext(), startedBy: "claude" });
    await useModel(to);
    await resumeRun(e, key(), "admitted");
    expect(ai).not.toHaveBeenCalled();
    await expectNothingCharged(from);

    // The run goes on once the agent has its model back.
    await useModel(from);
    expect(await drive(e)).toBe("succeeded");
    expect(ai.mock.calls.map(([model]) => model)).toEqual([RUN_MODELS[from]?.upstreamModel]);
  });

  it("turns off the reasoning of Gemma, and leaves the request of Granite as it was", async () => {
    const requests: unknown[] = [];
    const e = envWith(async (_model, request) => { requests.push(request); return { response: "# Result", usage: USAGE }; });
    await start(e, "run-1");
    await drive(e, "run-1");
    await useModel(GEMMA);
    await startRun(e, input("run-2"), { context: gemmaContext(), startedBy: "claude" });
    await drive(e, "run-2");
    expect(requests).toEqual([
      { messages: expect.any(Array), max_tokens: 2_048 },
      { messages: expect.any(Array), max_tokens: 2_048, chat_template_kwargs: { enable_thinking: false } },
    ]);
  });

  it("is refused when the project's policy covers only a cheaper one", async () => {
    await useModel(GEMMA);
    await expect(start(envWith())).rejects.toMatchObject({ details: { reason: "policy_below_reservation" } });
    expect(await findRun(env.DB, key())).toBeNull();
  });

  it("is refused when this flow does not serve it", async () => {
    await useModel("other");
    await expect(start(envWith())).rejects.toMatchObject({ details: { reason: "model_not_served" } });
  });
});

describe("failures", () => {
  it("generates again after a provider failure, and charges the worst case of the lost attempt", async () => {
    let calls = 0;
    const e = envWith(async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error("capacity");
      return answer(...args);
    });
    await start(e);
    expect(await drive(e)).toBe("succeeded");
    expect(await spent()).toEqual({
      tokens: GENERATION_LIMIT.tokens + REAL_SPEND.tokens, costUsdMicros: GENERATION_LIMIT.costUsdMicros + REAL_SPEND.costUsdMicros,
    });
  });

  it.each<[string, Ai]>([
    ["the provider fails", async () => { throw new Error("capacity"); }],
    ["the model answers nothing", async () => ({ response: "  ", usage: USAGE })],
  ])("fails after two generations when %s", async (_name, ai) => {
    const calls = vi.fn(ai);
    const e = envWith(calls);
    await start(e);
    expect(await drive(e)).toBe("failed");
    expect(calls).toHaveBeenCalledTimes(2);
    expect((await row()).failure_code).toBe("generation_failed");
    expect(await spent()).toEqual(RUN_RESERVATION);
    expect(await artifacts()).toEqual([]);
  });

  const cut: Ai = async (_model, { max_tokens }) => ({ response: "# Half a docu", usage: { prompt_tokens: 100, completion_tokens: max_tokens } });

  const cutWithoutText: Ai = async (_model, { max_tokens }) =>
    ({ choices: [{ message: { content: null }, finish_reason: "length" }], usage: { prompt_tokens: 100, completion_tokens: max_tokens } });

  it.each([["with", cut], ["without", cutWithoutText]])("fails at once when the answer is cut at the output limit, %s text, charging the reported usage", async (_name, model) => {
    const ai = vi.fn(model);
    const e = envWith(ai);
    await start(e);
    expect(await drive(e)).toBe("failed");
    expect(ai).toHaveBeenCalledTimes(1);
    expect(await row()).toMatchObject({ failure_code: "output_truncated", generations: 1, writes: 0, output_text: null });
    expect(await artifacts()).toEqual([]);
    const price = RUN_MODELS[MODEL]!.price;
    expect(await spent()).toEqual({
      tokens: 100 + 2_048,
      costUsdMicros: Math.ceil((100 * price.inputUsdMicrosPerMillionTokens + 2_048 * price.outputUsdMicrosPerMillionTokens) / 1_000_000),
    });
  });

  it("ends cancelled, not failed, when a cancellation came while a cut answer was generated", async () => {
    const e: AppEnv = envWith(async (...args) => {
      await cancelRun(e, key(), null);
      return cut(...args);
    });
    await start(e);
    expect(await drive(e)).toBe("cancelled");
    expect((await row()).failure_code).toBeNull();
  });

  it("logs why each generation failed, without the provider's message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const e = envWith(async () => { throw new Error("private detail"); });
      await start(e);
      await drive(e);
      const lines = warn.mock.calls.map(([line]) => String(line));
      const reasons = lines.filter((line) => line.includes("model_gateway.provider_failed")).map((line) => JSON.parse(line) as object);
      expect(reasons).toMatchObject([1, 2].map((n) => ({ requestId: `run-1:generation-${n}`, reason: "workers-ai call failed" })));
      expect(lines.join()).not.toContain("private detail");
    } finally {
      warn.mockRestore();
    }
  });

  it("gives up on the model before its probe, the orchestrator's request and the step lease end", () => {
    const seconds = /^RESUME_TIMEOUT_SECONDS = (\d+)$/m.exec(workerClient)?.[1];
    const marginMs = 10_000;
    for (const limit of [PROBE_TIMEOUT_MS, Number(seconds) * 1_000]) {
      expect(limit).toBeGreaterThanOrEqual(MODEL_TIMEOUT_MS + marginMs);
      expect(limit).toBeLessThan(STEP_LEASE_MS);
    }
  });

  it("charges the worst case when the Worker dies while generating, and refuses the late text", async () => {
    let release: (value: unknown) => void = () => undefined;
    const e = envWith(() => new Promise((resolve) => { release = resolve; }));
    await start(e);
    let now = Date.now();
    const slow = resumeRun(e, key(), "admitted", () => now);
    await vi.waitFor(async () => expect((await row()).step_token).not.toBeNull());
    await vi.waitFor(async () => {
      const budget = await env.DB.prepare("SELECT spent_tokens AS n FROM v3_budget_runs").first<{ n: number }>();
      expect(budget?.n).toBe(GENERATION_LIMIT.tokens);
    });
    expect(await runStatus(e, key(), now)).toMatchObject({ state: "running" });

    now += STEP_LEASE_MS;
    expect(await runStatus(e, key(), now)).toMatchObject({ state: "checkpointed" });
    const retry = envWith();
    expect(await resumeRun(retry, key(), "admitted", () => now)).toMatchObject({ state: "checkpointed" });
    release({ response: "late", usage: USAGE });
    await slow;
    expect((await row()).output_text).toBe("# Result");
    expect(await drive(retry)).toBe("succeeded");
    expect(await spent()).toMatchObject({ tokens: GENERATION_LIMIT.tokens + REAL_SPEND.tokens });
  });

  it("calls nothing and keeps the attempt when the agent cannot run now", async () => {
    const ai = vi.fn(answer);
    const e = envWith(ai);
    await start(e);
    const enable = (value: number) => env.DB.prepare("UPDATE v3_agent_profiles SET enabled = ?1 WHERE project_slug = ?2").bind(value, project).run();
    await enable(0);
    await resumeRun(e, key(), "admitted");
    expect(await row()).toMatchObject({ checkpoint: "admitted", generations: 0, spent_tokens: 0, step_token: null });
    expect(ai).not.toHaveBeenCalled();
    await enable(1);
    expect(await drive(e)).toBe("succeeded");
  });

  it("stores the text again without generating when R2 fails, and lists one artifact", async () => {
    let failures = 2;
    const ai = vi.fn(answer);
    const bucket = new Proxy(env.V3_ARTIFACTS, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (property === "put" && failures > 0) return async () => { failures -= 1; throw new Error("R2 down"); };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const e = envWith(ai, { V3_ARTIFACTS: bucket });
    await start(e);
    expect(await drive(e)).toBe("succeeded");
    expect(ai).toHaveBeenCalledTimes(1);
    expect(await artifacts()).toHaveLength(1);
  });

  it("fails after three writes that R2 refuses, charging the real usage", async () => {
    const down = { head: env.V3_ARTIFACTS.head.bind(env.V3_ARTIFACTS), get: env.V3_ARTIFACTS.get.bind(env.V3_ARTIFACTS), put: async () => { throw new Error("R2 down"); } };
    const e = envWith(answer, { V3_ARTIFACTS: down });
    await start(e);
    expect(await drive(e)).toBe("failed");
    expect(await row()).toMatchObject({ failure_code: "artifact_write_failed", writes: 3 });
    expect(await spent()).toEqual(REAL_SPEND);
    expect(await artifacts()).toEqual([]);
  });

  it("stores again when the Worker died after the write", async () => {
    const e = envWith();
    await start(e);
    await resumeRun(e, key(), "admitted");
    await resumeRun(e, key(), "generated");
    await env.DB.prepare("UPDATE v3_runs SET checkpoint = 'generated', outcome = NULL").run();
    expect(await drive(e)).toBe("succeeded");
    expect(await artifacts()).toHaveLength(1);
  });

  it("stays in closing while the budget cannot be settled, and ends later", async () => {
    const e = envWith();
    await start(e);
    await resumeRun(e, key(), "admitted");
    await resumeRun(e, key(), "generated");
    const broken = { ...e, DB: new Proxy(env.DB, {
      get(target, property) {
        if (property === "batch") return async () => { throw new Error("D1 down"); };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) };
    await expect(resumeRun(broken, key(), "closing")).rejects.toThrow("D1 down");
    expect(await row()).toMatchObject({ checkpoint: "closing", finished_at: null });
    await sweepRuns(e, { now: () => Date.now() + RUN_DEADLINE_MS + IDLE_MS });
    expect(await row()).toMatchObject({ outcome: "succeeded", failure_code: null });
    expect(await spent()).toEqual(REAL_SPEND);
  });
});

describe("cancelling", () => {
  it.each(["admitted", "generated"])("ends an idle run at %s and frees what was not used", async (checkpoint) => {
    const e = envWith();
    await start(e);
    if (checkpoint === "generated") await resumeRun(e, key(), "admitted");
    expect(await cancelRun(e, key(), "claude")).toMatchObject({ state: "cancelled" });
    expect(await cancelRun(e, key(), "claude")).toMatchObject({ state: "cancelled" });
    expect(await spent()).toEqual(checkpoint === "generated" ? REAL_SPEND : { tokens: 0, costUsdMicros: 0 });
    expect(await artifacts()).toEqual([]);
  });

  it("applies when the generation in progress ends, keeping its real usage", async () => {
    let e = envWith();
    e = envWith(async (...args) => {
      expect(await cancelRun(e, key(), null)).toMatchObject({ state: "running" });
      return answer(...args);
    });
    await start(e);
    await resumeRun(e, key(), "admitted");
    expect(await row()).toMatchObject({ checkpoint: "closing", outcome: "cancelled", output_text: null });
    expect(await drive(e)).toBe("cancelled");
    expect(await spent()).toEqual(REAL_SPEND);
  });

  it("is too late during the write and after the result", async () => {
    const e = envWith();
    await start(e);
    await resumeRun(e, key(), "admitted");
    const bucket = { head: env.V3_ARTIFACTS.head.bind(env.V3_ARTIFACTS), get: env.V3_ARTIFACTS.get.bind(env.V3_ARTIFACTS),
      put: async (...args: Parameters<R2Bucket["put"]>) => { await cancelRun(e, key(), null); return env.V3_ARTIFACTS.put(...args); } };
    await resumeRun(envWith(answer, { V3_ARTIFACTS: bucket }), key(), "generated");
    expect(await cancelRun(e, key(), null)).toMatchObject({ state: "checkpointed" });
    expect(await drive(e)).toBe("succeeded");
  });

  it("removes an artifact that a cut short write left behind", async () => {
    const e = envWith();
    await start(e);
    await resumeRun(e, key(), "admitted");
    await resumeRun(e, key(), "generated");
    await env.DB.prepare("UPDATE v3_runs SET checkpoint = 'generated', outcome = NULL").run();
    expect(await artifacts()).toHaveLength(1);
    expect(await cancelRun(e, key(), null)).toMatchObject({ state: "cancelled" });
    expect(await artifacts()).toEqual([]);
  });

  it("is refused to another family", async () => {
    const e = envWith();
    await start(e);
    await expect(cancelRun(e, key(), "codex")).rejects.toMatchObject({ code: "forbidden" });
    expect((await row()).cancel_requested).toBe(0);
  });
});

describe("a write that lost its step before reserving the version", () => {
  /** Runs `then` right before (or after) the first statement that contains `sql`. */
  function interrupt(sql: string, when: "before" | "after", then: () => Promise<void>): D1Database {
    let pending = true;
    return new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (text: string) => {
            const statement = target.prepare(text);
            if (!pending || !text.includes(sql)) return statement;
            return { bind: (...values: unknown[]) => ({
              first: async () => {
                pending = false;
                if (when === "before") await then();
                const result = await statement.bind(...values).first();
                if (when === "after") await then();
                return result;
              },
            }) };
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  const RESERVE = "INSERT INTO v3_artifact_usage";
  const versions = async () =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM v3_artifact_usage WHERE run_key = ?1").bind(`v3/${project}/run-1/`).first<{ n: number }>())?.n;
  let now: number;
  const clock = () => now;
  beforeEach(async () => {
    now = Date.now();
    await start(envWith(), "run-1", now);
    await resumeRun(envWith(), key(), "admitted", clock);
  });

  it("publishes nothing after the run was cancelled", async () => {
    const db = interrupt(RESERVE, "before", async () => {
      now += STEP_LEASE_MS + 1;
      expect(await cancelRun(envWith(), key(), null, now)).toMatchObject({ state: "cancelled" });
    });
    expect(await resumeRun(envWith(answer, { DB: db }), key(), "generated", clock)).toMatchObject({ state: "cancelled" });
    expect(await artifacts()).toEqual([]);
    expect(await versions()).toBe(0);
  });

  it("leaves the version of the attempt that took the step over", async () => {
    let kept: unknown;
    const stored = () => env.DB.prepare("SELECT object_key FROM v3_artifact_usage WHERE run_key = ?1").bind(`v3/${project}/run-1/`).first("object_key");
    const db = interrupt(RESERVE, "before", async () => {
      now += STEP_LEASE_MS + 1;
      expect(await drive(envWith(), "run-1", clock)).toBe("succeeded");
      kept = await stored();
    });
    expect(await resumeRun(envWith(answer, { DB: db }), key(), "generated", clock)).toMatchObject({ state: "succeeded" });
    expect(await artifacts()).toHaveLength(1);
    expect(await stored()).toBe(kept);
  });

  it("reserves nothing once its time is over, and the next attempt stores the text", async () => {
    const db = interrupt("writes = writes + 1", "after", async () => { now += STEP_LEASE_MS; });
    expect(await resumeRun(envWith(answer, { DB: db }), key(), "generated", clock)).toMatchObject({ state: "checkpointed" });
    expect(await row()).toMatchObject({ checkpoint: "generated", step_token: null, writes: 1 });
    expect(await versions()).toBe(0);
    expect(await drive(envWith(), "run-1", clock)).toBe("succeeded");
    expect(await artifacts()).toHaveLength(1);
  });

  it("still removes a version reserved in time when the run is cancelled before it is published", async () => {
    const db = interrupt(RESERVE, "after", async () => {
      now += STEP_LEASE_MS + 1;
      expect(await cancelRun(envWith(), key(), null, now)).toMatchObject({ state: "cancelled" });
    });
    expect(await resumeRun(envWith(answer, { DB: db }), key(), "generated", clock)).toMatchObject({ state: "cancelled" });
    expect(await artifacts()).toEqual([]);
  });
});

describe("delivery and sweep", () => {
  const accepted = () => new Response(JSON.stringify({ version: CONTRACT_VERSION, ...key(), state: "queued" }), { status: 202 });

  it("sends the contract request with the outbound token, and follows no redirect", async () => {
    const e = envWith();
    await start(e);
    const fetcher = vi.fn<DeliveryFetcher>(async () => accepted());
    expect(await deliverRun(e, await row(), 1_000, fetcher)).toBe(true);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe("https://orchestrator.test/v3/runs/start");
    expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: { authorization: `Bearer ${OUTBOUND}` } });
    expect(JSON.parse(String(init?.body))).toEqual(input());
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["another status", () => new Response("{}", { status: 200 })],
    ["a page instead of JSON", () => new Response("<html>starting</html>", { status: 202 })],
    ["another run", () => new Response(JSON.stringify({ version: 3, projectId: project, runId: "other", state: "queued" }), { status: 202 })],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.test" } })],
    ["no connection", () => Promise.reject(new Error("refused"))],
  ])("does not count %s as delivered", async (_name, respond) => {
    const e = envWith();
    await start(e);
    expect(await deliverRun(e, await row(), 1_000, async () => respond())).toBe(false);
    expect((await row()).finished_at).toBeNull();
  });

  it("delivers an idle run again, but not a recent or a running one", async () => {
    const e = envWith();
    await start(e);
    const fetcher = vi.fn<DeliveryFetcher>(async () => accepted());
    expect(await sweepRuns(e, { fetcher })).toBe(0);
    const later = Date.now() + IDLE_MS + 1_000;
    await env.DB.prepare("UPDATE v3_runs SET step_token = 't', step_expires_at = ?1").bind(later + 1).run();
    expect(await sweepRuns(e, { fetcher, now: () => later })).toBe(0);
    expect(await sweepRuns(e, { fetcher, now: () => later + 1 })).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("ends runs past the deadline or stuck in admission, without the orchestrator", async () => {
    const e = envWith();
    const fetcher = vi.fn<DeliveryFetcher>(async () => accepted());
    await start(e);
    await sweepRuns(e, { fetcher, now: () => Date.now() + RUN_DEADLINE_MS + 1 });
    expect(await row()).toMatchObject({ outcome: "failed", failure_code: "deadline_exceeded" });

    await start(e, "run-2");
    await env.DB.prepare("UPDATE v3_runs SET checkpoint = NULL, deadline_at = NULL WHERE run_id = 'run-2'").run();
    await sweepRuns(e, { fetcher, now: () => Date.now() + ADMISSION_TIMEOUT_MS + 1 });
    expect(await row("run-2")).toMatchObject({ outcome: "failed", failure_code: "admission_interrupted" });
    expect(await spent()).toEqual({ tokens: 0, costUsdMicros: 0 });
    expect(fetcher).not.toHaveBeenCalled();
    // The reservation of an ended run is closed, so a late start cannot leave one behind.
    expect((await start(e, "run-2")).status.state).toBe("failed");
  });

  it("cancels a run stuck in admission when that was requested", async () => {
    const e = envWith();
    await start(e);
    await env.DB.prepare("UPDATE v3_runs SET checkpoint = NULL, deadline_at = NULL, cancel_requested = 1").run();
    await sweepRuns(e, { now: () => Date.now() + ADMISSION_TIMEOUT_MS + 1 });
    expect((await row()).outcome).toBe("cancelled");
  });

  it("moves a run that always fails to the end of the queue", async () => {
    const e = envWith();
    await start(e);
    await env.DB.prepare("UPDATE v3_runs SET checkpoint = 'closing', outcome = 'failed', spent_tokens = 5").run();
    // Closed with another usage: the settlement is refused every time.
    await env.DB.prepare("UPDATE v3_budget_runs SET outcome = 'settled', closed_at = 1, spent_tokens = 9").run();
    const now = Date.now() + IDLE_MS + 1;
    expect(await sweepRuns(e, { now: () => now })).toBe(1);
    expect(await row()).toMatchObject({ finished_at: null, updated_at: now });
    expect(await sweepRuns(e, { now: () => now })).toBe(0);
  });

  it("runs from the maintenance Cron Trigger", async () => {
    const e = envWith();
    await start(e, "run-1", Date.now() - RUN_DEADLINE_MS - 1);
    for (const [minute, finished] of [["17", false], ["37", true]] as const) {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController({ cron: V3_MAINTENANCE_CRON, scheduledTime: new Date(`2026-12-22T10:${minute}:00Z`) }), e as never, ctx);
      await waitOnExecutionContext(ctx);
      expect((await row()).finished_at !== null).toBe(finished);
    }
  });

  it("stays within D1 Free's 50 queries when it ends three runs that had stored something", async () => {
    for (let i = 0; i < 3; i += 1) {
      const slug = (await seedProject([])).slug;
      await env.DB.prepare(`INSERT INTO v3_runs (project_id, run_id, request_id, task_id, agent_id, runtime_id, worker_id, provider_id, model_id, policy_json,
        checkpoint, writes, created_at, updated_at, deadline_at) VALUES (?1, 'r', 'q', '1', 'a', 'a', 'a', 'a', 'a', '{}', 'generated', 1, 1, 1, 1)`).bind(slug).run();
      await env.DB.prepare(`INSERT INTO v3_budget_runs (project_id, run_id, reserved_tokens, reserved_cost_usd_micros, created_at, expires_at)
        VALUES (?1, 'r', 10, 10, 1, ?2)`).bind(slug, Date.now() * 2).run();
      await createArtifactStore(env.V3_ARTIFACTS, env.DB).put({ version: CONTRACT_VERSION, projectId: slug, runId: "r" }, "output", "text/markdown", new Uint8Array(4));
    }
    let queries = 0;
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => { queries += 1; return target.prepare(sql); };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await sweepRuns(envWith(answer, { DB: db }))).toBe(3);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM v3_runs WHERE finished_at IS NULL").first<{ n: number }>())?.n).toBe(0);
    expect(queries).toBeLessThanOrEqual(50);
  });
});

describe("the V3_ROUTING_CONFIG of production", () => {
  const PROJECT = "mandeta-devflow-v3-quality";
  const OPERATION = "mandeta-devflow-v3-operation";
  // The tests load the variables of wrangler.jsonc.
  const deployed = () => ({ ...base, V3_ROUTING_CONFIG: (env as unknown as { V3_ROUTING_CONFIG: unknown }).V3_ROUTING_CONFIG }) as AppEnv;

  it.each([[OPERATION, 5], [PROJECT, 2]])("covers in %s %i runs of writer and five of writer-gemma at their worst case", (slug, runs) => {
    const routing = resolveRoutingContext(deployed(), undefined, slug, [RUN_CAPABILITY]);
    const gemma = runReservation(GEMMA);
    expect(routing.policy).toMatchObject({ maxTokensPerRun: gemma.tokens, maxCostUsdMicrosPerRun: gemma.costUsdMicros });
    expect(routing.remainingBudget).toEqual({
      tokens: RUN_RESERVATION.tokens * runs + gemma.tokens * 5, costUsdMicros: RUN_RESERVATION.costUsdMicros * runs + gemma.costUsdMicros * 5,
    });
    expect(routing.estimates).toEqual([
      expect.objectContaining({ agentId: "writer", ...GENERATION_LIMIT }),
      expect.objectContaining({ agentId: "writer-gemma", ...generationLimit(GEMMA) }),
    ]);
  });

  it("grants only text generation, only to claude and only in that project", () => {
    const refused = expect.objectContaining({ code: "forbidden" });
    expect(() => resolveRoutingContext(deployed(), "codex", undefined, [RUN_CAPABILITY])).toThrow(refused);
    expect(resolveRoutingContext(deployed(), "claude", undefined, [RUN_CAPABILITY]).policy.projectId).toBe(PROJECT);
    expect(() => resolveRoutingContext(deployed(), "claude", OPERATION, [RUN_CAPABILITY])).toThrow(refused);
    expect(() => resolveRoutingContext(deployed(), "claude", undefined, ["review"])).toThrow(refused);
  });

  it("lets a run of each registered writer end in succeeded", async () => {
    project = (await seedProject([{ title: "Write the guide" }], { slug: PROJECT })).slug;
    const routing = resolveRoutingContext(deployed(), "claude", undefined, [RUN_CAPABILITY]);
    // With the V3_RUNS_ENABLED of production, not the one of these tests.
    const e = envWith(answer, { V3_RUNS_ENABLED: (env as AppEnv).V3_RUNS_ENABLED });
    for (const [agentId, modelId] of [["writer", MODEL], ["writer-gemma", GEMMA]] as const) {
      await registerAgentWithComponents(env, {
        version: CONTRACT_VERSION, projectId: project, agentId, displayName: "Writer", capabilities: [RUN_CAPABILITY],
        runtimeId: infra, workerId: infra, providerId: "workers-ai", modelId, enabled: true,
      });
      await startRun(e, input(agentId, { agentId }), { context: routing, startedBy: "claude" });
      expect(await drive(envWith(), agentId)).toBe("succeeded");
      expect(await row(agentId)).toMatchObject({ agent_id: agentId, model_id: modelId });
    }
  });
});

describe("credentials", () => {
  async function send(e: AppEnv, path: string, bearer: string | null, body: unknown, method = "POST"): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request(`https://devflow.test${path}`, {
      method,
      headers: {
        ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }), "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18",
      },
      ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    }) as Parameters<typeof worker.fetch>[0], e, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  async function tool(e: AppEnv, bearer: string, name: string, args: Record<string, unknown>): Promise<string> {
    const response = await send(e, "/mcp", bearer, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const reply = await response.json<{ result?: { content: { text: string }[] }; error?: { message: string } }>();
    return reply.result?.content[0]?.text ?? reply.error?.message ?? "";
  }
  const scope = (runId = "run-1") => ({ version: CONTRACT_VERSION, ...key(runId), requestId: "o-1" });
  function mcpEnv(overrides: Record<string, unknown> = {}): AppEnv {
    const { policy, remainingBudget: limit, estimates } = context();
    const { version: _version, projectId: _projectId, ...settings } = policy;
    return envWith(answer, {
      V3_ROUTING_CONFIG: JSON.stringify({
        agentGrants: { claude: { projectId: project, capabilities: ["text-generation"] } },
        projects: { [project]: { capabilities: ["text-generation"], policy: settings, remainingBudget: limit, estimates } },
      }),
      ...overrides,
    });
  }
  const args = () => {
    const { projectId: _projectId, ...rest } = input();
    return rest;
  };

  it("runs from start_run to collect_artifacts over the real routes", async () => {
    const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ version: 3, ...key(), state: "queued" }), { status: 202 }));
    try {
      const e = mcpEnv();
      expect(JSON.parse(await tool(e, CLAUDE, "start_run", args()))).toMatchObject({ projectId: project, state: "queued" });
      expect(outbound).toHaveBeenCalledTimes(1);
      for (const expected of ["checkpointed", "checkpointed", "succeeded"]) {
        const checkpoint = await (await send(e, "/v3/orchestrator/checkpoint", ORCHESTRATOR, scope())).json<{ checkpointId: string }>();
        const resumed = await send(e, "/v3/orchestrator/resume", ORCHESTRATOR, { ...scope(), checkpointId: checkpoint.checkpointId });
        expect(await resumed.json()).toEqual({ version: CONTRACT_VERSION, ...key(), state: expected });
      }
      const read = { version: CONTRACT_VERSION, runId: "run-1", requestId: "c-1" };
      expect(JSON.parse(await tool(e, CLAUDE, "run_status", read))).toMatchObject({ state: "succeeded" });
      expect(JSON.parse(await tool(e, CLAUDE, "collect_artifacts", read))).toMatchObject({ artifacts: [{ artifactId: "output" }] });
    } finally {
      outbound.mockRestore();
    }
  });

  it("starts a run with an agent registered through register_v3_agent", async () => {
    const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    try {
      await env.DB.prepare("DELETE FROM v3_agent_profiles WHERE project_slug = ?1").bind(project).run();
      const e = mcpEnv();
      expect(await tool(e, CLAUDE, "start_run", args())).toMatch(/^(conflict|not_found):/);
      const agent = {
        project_slug: project, agentId: "writer", displayName: "Writer", capabilities: ["text-generation"],
        runtimeId: infra, workerId: infra, providerId: "workers-ai", modelId: MODEL, enabled: true,
      };
      expect(await tool(e, READER, "register_v3_agent", agent)).toMatch(/not found/);
      expect(await tool(e, testSecrets.MCP_AUTH_TOKEN, "register_v3_agent", { ...agent, project_slug: "missing-project", runtimeId: "orphan-rt", workerId: "orphan-w" })).toMatch(/^not_found:/);
      expect(await env.DB.prepare("SELECT 1 FROM v3_runtimes WHERE runtime_id = 'orphan-rt'").first()).toBeNull();
      expect(JSON.parse(await tool(e, testSecrets.MCP_AUTH_TOKEN, "register_v3_agent", agent))).toMatchObject({ revision: 1, trustLevel: "probation" });
      expect(await tool(e, testSecrets.MCP_AUTH_TOKEN, "register_v3_agent", agent)).toMatch(/^conflict:.*expectedRevision 1/);
      expect(JSON.parse(await tool(e, CLAUDE, "start_run", args()))).toMatchObject({ runId: "run-1", state: "queued" });
      const disabled = { ...agent, enabled: false, expected_revision: 1 };
      expect(JSON.parse(await tool(e, testSecrets.MCP_AUTH_TOKEN, "register_v3_agent", disabled))).toMatchObject({ profile: { enabled: false }, revision: 2 });
    } finally {
      outbound.mockRestore();
    }
  });

  it("limits agents to their grant and hides the tools from the read-only credential", async () => {
    const e = mcpEnv();
    await startRun(e, input(), { context: context(), startedBy: null });
    const read = { version: CONTRACT_VERSION, runId: "run-1", requestId: "c-1" };
    for (const [name, extra] of [["start_run", args()], ["run_status", read], ["cancel_run", read]] as const) {
      expect(await tool(e, CODEX, name, { ...extra, project_slug: project })).toMatch(/^forbidden:/);
      expect(await tool(e, CLAUDE, name, { ...extra, project_slug: "another" })).toMatch(/^forbidden:/);
      expect(await tool(e, READER, name, extra)).toMatch(/not found/i);
    }
    expect(await tool(e, CLAUDE, "cancel_run", read)).toMatch(/^forbidden:/);
    expect(JSON.parse(await tool(e, testSecrets.MCP_AUTH_TOKEN, "cancel_run", { ...read, project_slug: project }))).toMatchObject({ state: "cancelled" });
  });

  it("creates nothing while the orchestrator is not configured", async () => {
    for (const missing of [{ ORCHESTRATOR_AUTH_TOKEN: undefined }, { ORCHESTRATOR_AUTH_TOKEN: testSecrets.MCP_AUTH_TOKEN }, { ORCHESTRATOR_AUTH_TOKEN: CLAUDE }, { ORCHESTRATOR_URL: "http://orchestrator.test" }]) {
      expect(await tool(mcpEnv(missing), CLAUDE, "start_run", args())).toMatch(/^not_configured:/);
    }
    expect(await findRun(env.DB, key())).toBeNull();
  });

  it("accepts only the orchestrator token on its routes, and that token nowhere else", async () => {
    const e = mcpEnv();
    await start(e);
    for (const bearer of [null, testSecrets.MCP_AUTH_TOKEN, CLAUDE, READER, OUTBOUND]) {
      expect((await send(e, "/v3/orchestrator/checkpoint", bearer, scope())).status).toBe(401);
    }
    expect((await send(e, "/mcp", ORCHESTRATOR, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    expect((await send(e, "/superai/status", ORCHESTRATOR, {})).status).toBe(401);
  });

  it.each([undefined, "short", CLAUDE, OUTBOUND, testSecrets.MCP_AUTH_TOKEN, testSecrets.GITHUB_WEBHOOK_SECRET])("closes the routes when the token is missing, short or reused", async (token) => {
    const e = mcpEnv({ V3_ORCHESTRATOR_TOKEN: token });
    const response = await send(e, "/v3/orchestrator/checkpoint", token ?? ORCHESTRATOR, scope());
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "auth_not_configured" });
  });

  it.each([testSecrets.MCP_AUTH_TOKEN, READER, CLAUDE])("closes its routes and /mcp while the token repeats an MCP bearer (%#)", async (reused) => {
    const e = mcpEnv({ V3_ORCHESTRATOR_TOKEN: reused });
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    for (const [path, bearer, body] of [["/mcp", reused, list], ["/mcp", CODEX, list], ["/v3/orchestrator/checkpoint", reused, scope()]] as const) {
      const response = await send(e, path, bearer, body);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: "auth_not_configured" });
    }
  });

  it.each([undefined, ""])("keeps /mcp open while the orchestrator token is %j", async (value) => {
    const e = mcpEnv({ V3_ORCHESTRATOR_TOKEN: value });
    expect((await send(e, "/mcp", CLAUDE, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
  });

  it("answers the same 404 for a finished and an unknown run, and validates the request", async () => {
    const e = mcpEnv();
    await start(e);
    await cancelRun(e, key(), null);
    const answers = await Promise.all(["run-1", "unknown"].flatMap((runId) => [
      send(e, "/v3/orchestrator/checkpoint", ORCHESTRATOR, scope(runId)),
      send(e, "/v3/orchestrator/resume", ORCHESTRATOR, { ...scope(runId), checkpointId: "admitted" }),
    ]));
    for (const response of answers) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ success: false, data: null, error: "not_found" });
    }
    expect((await send(e, "/v3/orchestrator/resume", ORCHESTRATOR, scope())).status).toBe(400);
    expect((await send(e, "/v3/orchestrator/checkpoint", ORCHESTRATOR, "{")).status).toBe(400);
    expect((await send(e, "/v3/orchestrator/checkpoint", ORCHESTRATOR, "x".repeat(70_000))).status).toBe(413);
    expect((await send(e, "/v3/orchestrator/start", ORCHESTRATOR, scope())).status).toBe(404);
    expect((await send(e, "/v3/orchestrator/checkpoint", ORCHESTRATOR, null, "GET")).status).toBe(405);
  });
});
