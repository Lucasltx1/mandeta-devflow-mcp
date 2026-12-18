import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { COMMAND_MODEL, HUMAN_AUTHOR, executeCommand, interpretByAi, interpretByRules, validateIntent, type CommandEnv } from "../src/services/command-interpreter";
import { WORKERS_AI_MODEL } from "../src/superai/llm-gateway";
import { estimateTokens, getContextPack } from "../src/services/context-pack";
import { ServiceError } from "../src/services/errors";
import { queryMemory, saveMemory } from "../src/services/memory";
import { getAgentProfile, rebalanceTask, rebalanceTasks, setAgentQuota } from "../src/services/rebalancer";
import * as wf from "../src/services/workflow";
import { harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const TASKS = [
  { title: "Bootstrap", kind: "build", assignee: "claude", files: ["package.json"] },
  { title: "API", kind: "build", assignee: "claude", depends_on: [1], spec_sections: ["Endpoints"], files: ["src/api.ts"] },
  { title: "UI shell", kind: "ui", assignee: "codex", depends_on: [1] },
  { title: "Tests", kind: "test", assignee: "codex", depends_on: [2] },
  { title: "Docs", kind: "build", assignee: "codex" },
];
const SPEC = "# Spec\n## Objetivo\nfazer X\n## Endpoints\n- GET /api/x retorna Y\n## Riscos\nnenhum\n";

async function seed(e: CommandEnv): Promise<{ slug: string; projectId: number }> {
  const slug = uniqueSlug("svc");
  const { project } = await wf.createProject(e, { slug, name: "Svc", summary: "projeto de teste", spec_md: SPEC, tasks: TASKS });
  return { slug, projectId: project.id };
}

const withCode = (code: ServiceError["code"]) => expect.objectContaining({ name: "ServiceError", code });

// Agent profiles are global: restore every quota so tests (and other files) stay independent.
afterEach(async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
});

// ---------------------------------------------------------------------------------------------
// Workflow rules the rebalancer and context pack build on
// ---------------------------------------------------------------------------------------------

describe("workflow service", () => {
  it("enforces assignee and dependencies on claim, and unlocks dependents on completion", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    await expect(wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "codex" })).rejects.toEqual(withCode("forbidden"));
    await expect(wf.claimTask(h.env, h.coord, { project_slug: slug, task: 2, agent: "claude" })).rejects.toEqual(withCode("conflict"));

    const claimed = await wf.claimTask(h.env, h.coord, { project_slug: slug, agent: "claude", lease_ttl_sec: 60 });
    expect(claimed.task).toMatchObject({ seq: 1, status: "IN_PROGRESS", claimedBy: "claude" });
    await expect(wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude:sub" })).rejects.toEqual(withCode("conflict"));

    await h.coord.acquireFileLock({ path: "package.json", agent: "claude", taskId: claimed.task.id });
    const done = await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "COMPLETE", report: "ok" });
    expect(done).toMatchObject({ status: "COMPLETE", claimedBy: null });
    expect(await h.coord.listFileLocks()).toEqual([]);
    expect((await wf.projectStatus(h.env, slug)).next.map((t) => t.seq)).toEqual([2, 3, 5]);
  });

  it("handoff records history and returns the task to PENDING for the new agent", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await expect(
      wf.handoffTask(h.env, h.coord, { project_slug: slug, task: 1, from_agent: "codex", to_agent: "antigravity", summary: "x" }),
    ).rejects.toEqual(withCode("forbidden"));
    const handoff = await wf.handoffTask(h.env, h.coord, {
      project_slug: slug,
      task: 1,
      from_agent: "claude",
      to_agent: "codex",
      summary: "metade feita",
      files_touched: ["package.json"],
      next_steps: "terminar",
    });
    expect(handoff.task).toMatchObject({ status: "PENDING", assignee: "codex", claimedBy: null });
    const stale = await h.coord.claimTask({ taskId: handoff.task.id, agent: "claude", expectedAssignee: "claude" });
    expect(stale).toMatchObject({ ok: false, reason: "not_claimable" });
    const next = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "codex" });
    expect(next.task.claimedBy).toBe("codex");
    const [record] = await wf.listHandoffs(h.env, { taskId: handoff.task.id });
    expect(record).toMatchObject({ summary: "metade feita", filesTouched: ["package.json"] });
  });
  it("rejects a handoff whose lease has already expired without recording a transfer", async () => {
    const h = harness();
    const { slug, projectId } = await seed(h.env);
    const { task } = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await h.env.DB.prepare("UPDATE tasks SET lease_expires_at = ?1 WHERE id = ?2").bind(Date.now() - 1, task.id).run();

    await expect(wf.handoffTask(h.env, h.coord, {
      project_slug: slug, task: 1, from_agent: "claude", to_agent: "codex", summary: "expired",
    })).rejects.toEqual(withCode("conflict"));
    expect(await wf.getTask(h.env, projectId, 1)).toMatchObject({ assignee: "claude", claimedBy: "claude" });
    expect(await wf.listHandoffs(h.env, { taskId: task.id })).toEqual([]);
    await h.env.DB.prepare("UPDATE tasks SET lease_expires_at = ?1 WHERE id = ?2").bind(task.leaseExpiresAt, task.id).run();
    await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "COMPLETE", report: "fixture cleanup" });
  });

});

// ---------------------------------------------------------------------------------------------
// rebalance_tasks / set_agent_quota
// ---------------------------------------------------------------------------------------------

describe("rebalancer", () => {
  it("exhausting an agent moves its open tasks by capability and leaves claimed ones", async () => {
    const h = harness();
    const { slug, projectId } = await seed(h.env);
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 5, agent: "codex" });

    const result = await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted", rebalance: true });
    expect(result.profile.quotaStatus).toBe("exhausted");
    const mine = (result.rebalance?.moved ?? []).filter((m) => m.projectId === projectId);
    const to = Object.fromEntries(mine.map((m) => [m.seq, m.to]));
    expect(to[4]).toBe("claude"); // 'test' capability: only claude among available agents
    expect(["claude", "antigravity"]).toContain(to[3]); // 'ui'
    expect(to[5]).toBeUndefined(); // IN_PROGRESS stays with its holder
    expect((await wf.getTask(h.env, projectId, 5)).assignee).toBe("codex");
    expect((await wf.getTask(h.env, projectId, 4)).assignee).toBe("claude");
    for (const m of mine) expect((await wf.listHandoffs(h.env, { taskId: m.taskId }))[0]).toMatchObject({ fromAgent: "codex", toAgent: m.to });
  });

  it("rejects an available quota with rebalancing before persisting it", async () => {
    const h = harness();
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });
    await expect(setAgentQuota(h.env, { agent_id: "codex", quota_status: "available", rebalance: true })).rejects.toEqual(withCode("invalid_input"));
    const saved = await h.env.DB.prepare("SELECT quota_status FROM agent_profiles WHERE agent_id = 'codex'").first();
    expect(saved?.quota_status).toBe("exhausted");
  });

  it("dry_run plans without writing; manual moves refuse unavailable targets", async () => {
    const h = harness();
    const { slug, projectId } = await seed(h.env);
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "exhausted" });

    const dry = await rebalanceTasks(h.env, { project_slug: slug, dry_run: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.moved.map((m) => m.seq).sort()).toEqual([3, 4, 5]);
    expect((await wf.getTask(h.env, projectId, 3)).assignee).toBe("codex");

    const t3 = await wf.getTask(h.env, projectId, 3);
    await expect(rebalanceTask(h.env, { task_id: t3.id, to_agent: "codex" })).rejects.toEqual(withCode("conflict"));
    // antigravity is light: it cannot receive a heavy task, only a light one.
    await expect(rebalanceTask(h.env, { task_id: t3.id, to_agent: "antigravity" })).rejects.toEqual(withCode("conflict"));
    await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 3, weight: "light" });
    expect(await rebalanceTask(h.env, { task_id: t3.id, to_agent: "antigravity" })).toMatchObject({ seq: 3, to: "antigravity" });
    await expect(setAgentQuota(h.env, { agent_id: "codex", quota_status: "full" })).rejects.toEqual(withCode("invalid_input"));
  });
});

// ---------------------------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------------------------

describe("memory", () => {
  it("saves to D1 + Vectorize and rolls the row back when vectorization fails", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    const memory = await saveMemory(h.env, {
      project_slug: slug,
      category: "adr",
      title: "Usar D1",
      content: "Estado relacional fica no D1",
      tags: ["DB", "d1"],
      author_agent: "claude",
    });
    expect(memory).toMatchObject({ vectorId: `m:${memory.id}`, tags: ["db", "d1"] });
    expect(h.vectors.get(`m:${memory.id}`)?.metadata).toMatchObject({ scope: "agent-memory", category: "adr" });

    const broken = harness({ vectorizeDown: true });
    const title = uniqueSlug("rollback");
    await expect(
      saveMemory(broken.env, { project_slug: slug, category: "adr", title, content: "y", author_agent: "claude" }),
    ).rejects.toThrow(/vectorize down/);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM memories WHERE title = ?1").bind(title).first<{ n: number }>())?.n).toBe(0);
  });

  it("ranks by relevance and filters by category and tags", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    const save = (category: string, title: string, content: string, tags: string[] = []) =>
      saveMemory(h.env, { project_slug: slug, category, title, content, tags, author_agent: "claude" });
    await save("adr", "Fila para indexacao", "indexacao assincrona via queues em lotes");
    await save("pitfall", "Webhook sem assinatura", "sempre validar assinatura hmac do webhook github", ["security"]);
    await save("adr", "Auth por access", "login unico com cloudflare access e cookie", ["security"]);

    const ranked = await queryMemory(h.env, { query: "validar assinatura webhook", project_slug: slug });
    expect(ranked[0]?.title).toBe("Webhook sem assinatura");
    expect((await queryMemory(h.env, { query: "webhook", project_slug: slug, category: "adr" })).every((m) => m.category === "adr")).toBe(true);
    expect(await queryMemory(h.env, { project_slug: slug, tags: ["security"] })).toHaveLength(2);
    expect((await queryMemory(h.env, { project_slug: slug, limit: 1 }))[0]?.title).toBe("Auth por access");
  });

  it("filters tags in SQL, so an old tagged memory is found behind any number of newer ones", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    const project = await env.DB.prepare("SELECT id FROM projects WHERE slug = ?1").bind(slug).first<{ id: number }>();
    const row = (title: string, tags: string[], createdAt: number) =>
      env.DB.prepare("INSERT INTO memories (project_id, category, title, content, tags_json, author_agent, created_at) VALUES (?1, 'adr', ?2, 'c', ?3, 'claude', ?4)")
        .bind(project!.id, title, JSON.stringify(tags), createdAt);
    await env.DB.batch([
      row("old both", ["security", "d1"], 1),
      row("old one tag", ["security"], 2),
      ...Array.from({ length: 250 }, (_, i) => row(`newer ${i}`, ["noise"], 1000 + i)),
    ]);

    expect((await queryMemory(h.env, { project_slug: slug, tags: ["security"] })).map((m) => m.title)).toEqual(["old one tag", "old both"]);
    expect((await queryMemory(h.env, { project_slug: slug, tags: ["D1", "security"] })).map((m) => m.title)).toEqual(["old both"]);
    expect(await queryMemory(h.env, { project_slug: slug, tags: ["security", "missing"] })).toEqual([]);
  });

  it("with query and tags, ranks only memories that carry the tags (never loses them behind untagged hits)", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    const save = (title: string, content: string, tags: string[] = []) =>
      saveMemory(h.env, { project_slug: slug, category: "adr", title, content, tags, author_agent: "claude" });
    for (let i = 0; i < 22; i++) await save(`fila ${i}`, "fila de indexacao em lotes via queues");
    await save("tagged far", "cookie de sessao do access", ["auth"]);
    await save("tagged near", "fila de login via access", ["auth"]);

    const found = await queryMemory(h.env, { query: "fila de indexacao em lotes", project_slug: slug, tags: ["auth"] });
    expect(found.map((m) => m.title)).toEqual(["tagged near", "tagged far"]);
    expect(found[0]?.score).toBeGreaterThan(found[1]?.score ?? 0);
    expect(await queryMemory(h.env, { query: "fila", project_slug: slug, tags: ["missing"] })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// get_context_pack
// ---------------------------------------------------------------------------------------------

describe("get_context_pack", () => {
  it.each([300, 800, 4000])("never exceeds max_tokens=%i and always leads with the task", async (maxTokens) => {
    const h = harness();
    const { slug } = await seed(h.env);
    await saveMemory(h.env, { project_slug: slug, category: "adr", title: "API REST", content: "x".repeat(5000), author_agent: "claude" });
    await h.coord.acquireFileLock({ path: "src/api.ts", agent: "codex" });
    const pack = await getContextPack(h.env, h.coord, { project_slug: slug, agent: "claude", task: 2, max_tokens: maxTokens });
    expect(pack.tokensUsed).toBeLessThanOrEqual(maxTokens);
    expect(estimateTokens(pack.markdown)).toBeLessThanOrEqual(maxTokens);
    expect(pack.sections[0]?.kind).toBe("task");
  });

  it("includes only the task's spec sections and active locks on its files", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    await h.coord.acquireFileLock({ path: "src/api.ts", agent: "codex" });
    const pack = await getContextPack(h.env, h.coord, { project_slug: slug, agent: "claude", task: 2, max_tokens: 4000 });
    expect(pack.markdown).toMatch(/GET \/api\/x/);
    expect(pack.markdown).not.toMatch(/## Riscos/);
    expect(pack.markdown).toMatch(/src\/api\.ts \(codex/);
  });

  it("rejects a budget below the minimum and degrades when retrieval is down", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    await expect(getContextPack(h.env, h.coord, { project_slug: slug, agent: "claude", max_tokens: 10 })).rejects.toEqual(withCode("invalid_input"));
    const down = harness({ vectorizeDown: true });
    const pack = await getContextPack(down.env, down.coord, { project_slug: slug, agent: "claude", task: 1 });
    expect(pack.markdown).toMatch(/unavailable/);
  });
});

// ---------------------------------------------------------------------------------------------
// Natural-language command layer
// ---------------------------------------------------------------------------------------------

describe("command interpreter", () => {
  it("falls back to the Workers AI catalog model shared with the super-ai gateway", async () => {
    // llama-3.1-8b-instruct left the catalog and made this fallback fail on every call.
    expect(COMMAND_MODEL).toBe(WORKERS_AI_MODEL);
    expect(COMMAND_MODEL).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    const models: string[] = [];
    const ai = { run: async (model: string) => { models.push(model); return { response: '{"action":"unknown"}' }; } } as unknown as Ai;
    expect(await interpretByAi({ AI: ai }, "faça um bolo")).toEqual({ action: "unknown" });
    expect(models).toEqual([COMMAND_MODEL]);
  });

  it("reads the intent from the OpenAI-shaped reply of current models", async () => {
    const ai = {
      run: async () => ({
        choices: [{ message: { content: '{"action":"reindex","mode":"full"}' } }],
        response: { action: "reindex", mode: "full" },
      }),
    } as unknown as Ai;
    expect(await interpretByAi({ AI: ai }, "refaz o índice inteiro por favor")).toEqual({ action: "reindex", mode: "full" });
  });

  it.each<[string, unknown]>([
    ["o que falta fazer?", { action: "project_status" }],
    ["What's left?", { action: "project_status" }],
    ["status detalhado", { action: "project_status", detail: true }],
    ["project status with details", { action: "project_status", detail: true }],
    ["codex sem token, passa tudo para o claude", { action: "reassign_agent", from: "codex", to: "claude", quota: "exhausted" }],
    ["move codex tasks to antigravity", { action: "reassign_agent", from: "codex", to: "antigravity", quota: null }],
    ["codex está sem cota", { action: "set_quota", agent: "codex", quota: "exhausted" }],
    ["claude voltou", { action: "set_quota", agent: "claude", quota: "available" }],
    ["redistribuir tarefas pendentes", { action: "rebalance" }],
    ["busca onde valida webhook", { action: "semantic_search", query: "onde valida webhook" }],
    ["Reindexar repositório", { action: "reindex", mode: "incremental" }],
    ["reindex everything from zero", { action: "reindex", mode: "full" }],
    ["quais ADRs sobre autenticação?", { action: "query_memory", query: "autenticação?", category: "adr" }],
    ["contexto para claude tarefa 3", { action: "context_pack", agent: "claude", task: 3 }],
    // An explicit search verb wins over the reindex and agent rules; memory searches stay memory.
    ["busque por reindex", { action: "semantic_search", query: "reindex" }],
    ["search for reindex full", { action: "semantic_search", query: "reindex full" }],
    ["procure onde o codex passa para o claude", { action: "semantic_search", query: "onde o codex passa para o claude" }],
    ["busca memórias sobre reindex", { action: "query_memory", query: "reindex", category: null }],
    ["busque ADRs sobre reindexar", { action: "query_memory", query: "reindexar", category: "adr" }],
    ["Onde fica o código de reindex?", { action: "semantic_search", query: "Onde fica o código de reindex?" }],
    ["where is the reindex full handler", { action: "semantic_search", query: "where is the reindex full handler" }],
    ["Onde estão os ADRs sobre reindex?", { action: "query_memory", query: "reindex?", category: "adr" }],
    ["where are the pitfalls about reindex full", { action: "query_memory", query: "reindex full", category: "pitfall" }],
  ])("deterministic rules: %j", (text, intent) => {
    expect(interpretByRules(text)).toEqual(intent);
  });

  it("parses 'salva ADR' and returns null for unrelated text", () => {
    expect(interpretByRules("Salva ADR: usar D1. Motivo: relacional e barato")).toMatchObject({ action: "save_memory", category: "adr", title: "usar D1." });
    expect(interpretByRules("faça um bolo")).toBeNull();
  });

  it("validates AI output: off-schema or injected intents become unknown", () => {
    expect(validateIntent({ action: "commit_files", branch: "main" })).toEqual({ action: "unknown" });
    expect(validateIntent({ action: "set_quota", agent: "root", quota: "exhausted" })).toEqual({ action: "unknown" });
    expect(validateIntent({ action: "reassign_agent", from: "codex", to: "codex", quota: null })).toEqual({ action: "unknown" });
    expect(validateIntent({ action: "reindex", mode: "full" })).toEqual({ action: "reindex", mode: "full" });
  });

  it("sensitive commands execute immediately for operator credentials", async () => {
    const h = harness();
    const { slug, projectId } = await seed(h.env);
    const text = "codex sem token, passa tudo para o claude";
    const applied = await executeCommand(h.env, h.coord, { text, project_slug: slug });
    expect(applied.status).toBe("done");
    expect((await wf.getTask(h.env, projectId, 4)).assignee).toBe("claude");
    expect((await getAgentProfile(h.env, "codex"))?.quotaStatus).toBe("exhausted");
  });

  it("reports the scope it will run with to onScope before running, and stops if onScope fails", async () => {
    const h = harness();
    const { slug } = await seed(h.env);
    const scopes: (string | null)[] = [];
    const onScope = async (scope: string | null): Promise<void> => {
      scopes.push(scope);
    };
    await executeCommand(h.env, h.coord, { text: "salva pitfall: escopo explicito", project_slug: `  ${slug}  `, agent: "claude" }, { onScope });
    await executeCommand(h.env, h.coord, { text: "codex sem token, passa tudo para o claude" }, { onScope });
    await executeCommand(h.env, h.coord, { text: "reindexar repositório", project_slug: slug }, { onScope }).catch(() => undefined);
    await executeCommand(h.env, h.coord, { text: "o que falta fazer?", project_slug: slug }, { onScope });
    // Global actions are never attributed to a project, even when one is named.
    expect(scopes).toEqual([slug, null, null, slug]);
    await setAgentQuota(h.env, { agent_id: "codex", quota_status: "available" });

    const failing = async (): Promise<void> => {
      throw new Error("audit down");
    };
    await expect(executeCommand(h.env, h.coord, { text: "salva pitfall: nao deve gravar", project_slug: slug, agent: "claude" }, { onScope: failing })).rejects.toThrow("audit down");
    const found = await queryMemory(h.env, { project_slug: slug, query: "nao deve gravar" });
    expect(JSON.stringify(found)).not.toContain("nao deve gravar");
  });

  it("falls back to the AI interpreter, executes reads directly and reports unknown", async () => {
    const h = harness({ llm: 'Sure! {"action":"rebalance"}' });
    const { slug } = await seed(h.env);
    const ai = await executeCommand(h.env, h.coord, { text: "faça o balanceamento", project_slug: slug });
    expect(ai).toMatchObject({ source: "ai", status: "done" });
    expect(await executeCommand(h.env, h.coord, { text: "o que falta?", project_slug: slug })).toMatchObject({ status: "done", source: "rules" });
    const saved = await executeCommand(h.env, h.coord, { text: "salva pitfall: nao commitar .env", project_slug: slug, agent: "claude" });
    expect(saved).toMatchObject({ status: "done", result: { category: "pitfall", authorAgent: "claude" } });
    // Without `agent` (or with an empty one) the author is the human marker, never a family id like "user".
    const human = await executeCommand(h.env, h.coord, { text: "salva pitfall: rodar tsc antes do PR", project_slug: slug });
    expect(human).toMatchObject({ status: "done", result: { authorAgent: HUMAN_AUTHOR } });
    const empty = await executeCommand(h.env, h.coord, { text: "salva pitfall: nao usar force push", project_slug: slug, agent: "" });
    expect(empty).toMatchObject({ status: "done", result: { authorAgent: HUMAN_AUTHOR } });

    const plain = harness();
    expect(await executeCommand(plain.env, plain.coord, { text: "faça um bolo", project_slug: slug })).toMatchObject({ status: "unknown" });
    await expect(executeCommand(h.env, h.coord, { text: "" })).rejects.toEqual(withCode("invalid_input"));
  });
});
