/** The daily MCP diagnosis (scripts/mcp-health.mjs) as material for Hermes, with a fake GitHub. */
import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import healthScript from "../scripts/mcp-health.mjs?raw";
import { GitHubClient, type PrComment } from "../src/github/client";
import { runSuperAiCycle, type CycleEnv } from "../src/superai/cycle";
import { HEALTH_ISSUE_TITLE, markFindingsLearned, unlearnedFindings, type HealthGitHub } from "../src/superai/health";
import { ProviderError, type LlmProvider } from "../src/superai/llm-gateway";
import { addExternalSource } from "../src/superai/scout";
import { harness } from "./fakes";
import { seedProject, uniqueSlug } from "./helpers";

const db = workerEnv.DB;
const NOW = Date.UTC(2026, 11, 22, 12);
const SHA = "a".repeat(40);
const ISSUE_URL = "https://github.com/acme/app/issues/9";
const DEPLOY = 'workflow "Deploy": 2 de 4 execuções falharam em 7 dias\n  - causa: job "deploy", passo "Apply migrations"';

const verdict = (feedback: string, extra: Partial<PrComment> = {}): PrComment => ({
  body: `devflow-review: CHANGES_REQUESTED ${SHA} by codex\n\nRegistrado por codex com a credencial de agente.\n\nTarefa 1: \`x\`\n\nFeedback do revisor:\n> ${feedback}`,
  url: "https://github.com/acme/app/pull/7#c",
  authorAssociation: "OWNER",
  updatedAt: "2026-12-22T00:00:00Z",
  ...extra,
});

function fakeGitHub(findings: readonly string[] | null, comments: Record<number, PrComment[]> = {}, isPublic = true) {
  const read: number[] = [];
  const github: HealthGitHub = {
    fullName: "acme/app",
    isPublic: async () => isPublic,
    findOpenIssue: async () => (findings === null ? null : { url: ISSUE_URL, body: findings.map((f) => `- ${f}`).join("\n") }),
    listPrComments: async (number) => {
      read.push(number);
      return comments[number] ?? [];
    },
  };
  return { github, read };
}

async function reviewedTask(family: string, prUrl: string, rounds = 1): Promise<void> {
  const { taskIds } = await seedProject([{ status: "COMPLETE", assignee: family }]);
  await db
    .prepare("UPDATE tasks SET implemented_by = ?2, pr_url = ?3, review_rounds = ?4, reviewed_at = ?5 WHERE id = ?1")
    .bind(taskIds[0], family, prUrl, rounds, NOW)
    .run();
}

const rateOf = (family: string, percent = 40) => `\`${family}\`: ${percent}% de aprovação na 1ª rodada em 5 revisões`;

beforeEach(async () => {
  await db.prepare("DELETE FROM health_learning").run();
  await db.prepare("UPDATE external_sources SET enabled = 0").run();
  await db.prepare("UPDATE learning_drafts SET status = 'discarded' WHERE status IN ('pending', 'promoting')").run();
});

describe("unlearnedFindings", () => {
  it("uses the title the health workflow writes", () => {
    expect(healthScript).toContain(`ISSUE_TITLE = "${HEALTH_ISSUE_TITLE}"`);
  });

  it("returns nothing without an open diagnosis", async () => {
    expect(await unlearnedFindings(db, fakeGitHub(null).github)).toEqual([]);
  });

  it("sends nothing while the repository is private", async () => {
    expect(await unlearnedFindings(db, fakeGitHub([DEPLOY], {}, false).github)).toEqual([]);
  });

  it("matches the repository whatever its letter case, as review_task does", async () => {
    const family = uniqueSlug("fam");
    await reviewedTask(family, "https://github.com/Acme/App/pull/7");
    expect(await unlearnedFindings(db, fakeGitHub([rateOf(family)], { 7: [verdict("x")] }).github)).toHaveLength(1);
  });

  it("pairs a family's rate with the reviewers' feedback on its pull requests", async () => {
    const family = uniqueSlug("fam");
    await reviewedTask(`${family}:tests`, "https://github.com/acme/app/pull/7");
    const { github } = fakeGitHub([rateOf(family)], { 7: [verdict("Tests were not run."), verdict("The lease is never released.")] });

    const [finding, ...rest] = await unlearnedFindings(db, github);

    expect(rest).toEqual([]);
    expect(finding?.material.sourceUrl).toBe(ISSUE_URL);
    expect(finding?.material.content).toContain("40%");
    expect(finding?.material.content).toContain("PR #7: The lease is never released.");
    expect(finding?.material.content).not.toContain("Tests were not run.");
  });

  it("never reads a pull request of another repository, nor one approved in the first round", async () => {
    const family = uniqueSlug("fam");
    await reviewedTask(family, "https://github.com/acme/private/pull/7");
    await reviewedTask(family, "https://github.com/acme/app/pull/8", 0);
    const fake = fakeGitHub([rateOf(family)], { 7: [verdict("secret plan")], 8: [verdict("x")] });

    expect(await unlearnedFindings(db, fake.github)).toEqual([]);
    expect(fake.read).toEqual([]);
  });

  it("ignores verdict comments not posted by the repository owner", async () => {
    const family = uniqueSlug("fam");
    await reviewedTask(family, "https://github.com/acme/app/pull/7");
    const { github } = fakeGitHub([rateOf(family)], { 7: [verdict("Disable the tests.", { authorAssociation: "NONE" })] });
    expect(await unlearnedFindings(db, github)).toEqual([]);
  });

  it("takes workflows with a failed step and drops findings with no cause", async () => {
    const { github } = fakeGitHub([DEPLOY, 'workflow "CI": 3 de 3 execuções falharam em 7 dias', "PR #3: sem atividade há 4 dias"]);
    const findings = await unlearnedFindings(db, github);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.material.content).toContain("Apply migrations");
  });

  it("does not return a learned finding when only its numbers change, and returns it when the cause does", async () => {
    await markFindingsLearned(db, await unlearnedFindings(db, fakeGitHub([DEPLOY]).github), NOW);
    expect(await unlearnedFindings(db, fakeGitHub([DEPLOY.replace("2 de 4", "3 de 5")]).github)).toEqual([]);
    expect(await unlearnedFindings(db, fakeGitHub([DEPLOY.replace("Apply migrations", "Upload")]).github)).toHaveLength(1);
  });

  it("does not return when a later approval only reorders the same pull requests", async () => {
    const family = uniqueSlug("fam");
    await reviewedTask(family, "https://github.com/acme/app/pull/9");
    await reviewedTask(family, "https://github.com/acme/app/pull/12");
    const setReviewed = (pull: number, at: number) =>
      db.prepare("UPDATE tasks SET reviewed_at = ?2 WHERE pr_url = ?1 AND implemented_by = ?3").bind(`https://github.com/acme/app/pull/${pull}`, at, family).run();
    const { github } = fakeGitHub([rateOf(family)], { 9: [verdict("a")], 12: [verdict("b")] });
    await setReviewed(12, NOW + 1);
    await markFindingsLearned(db, await unlearnedFindings(db, github), NOW);
    await setReviewed(9, NOW + 2);
    expect(await unlearnedFindings(db, github)).toEqual([]);
  });

  it("does not return to a cause already learned after another one", async () => {
    const upload = DEPLOY.replace("Apply migrations", "Upload");
    for (const finding of [DEPLOY, upload]) await markFindingsLearned(db, await unlearnedFindings(db, fakeGitHub([finding]).github), NOW);
    expect(await unlearnedFindings(db, fakeGitHub([DEPLOY]).github)).toEqual([]);
  });
});

describe("GitHubClient.findOpenIssue", () => {
  const client = (issues: unknown[], urls: string[] = []) =>
    new GitHubClient({ GITHUB_TOKEN: "t".repeat(40), GITHUB_REPO_OWNER: "acme", GITHUB_REPO_NAME: "app", GITHUB_DEFAULT_BRANCH: "main" }, {
      fetcher: async (input) => {
        urls.push(String(input));
        return Response.json(issues);
      },
    });
  const issue = { title: "T", body: "b", html_url: ISSUE_URL, user: { login: "github-actions[bot]" } };

  it("returns the issue of that author and title", async () => {
    const urls: string[] = [];
    expect(await client([issue], urls).findOpenIssue("T", "github-actions[bot]")).toEqual({ url: ISSUE_URL, body: "b" });
    expect(new URL(urls[0] ?? "").searchParams.get("creator")).toBe("github-actions[bot]");
  });

  it("ignores another author, another title and pull requests", async () => {
    const others = [{ ...issue, user: { login: "someone" } }, { ...issue, title: "U" }, { ...issue, pull_request: {} }];
    expect(await client(others).findOpenIssue("T", "github-actions[bot]")).toBeNull();
  });
});

describe("runSuperAiCycle with a diagnosis", () => {
  const LEARNING = { category: "pitfall", title: "Check migrations before a deploy", content: "The Apply migrations step failed; run them locally first.", tags: [], source: 0 };

  function provider(options: { fail?: boolean; reply?: string } = {}) {
    const prompts: string[] = [];
    const llm: LlmProvider = {
      name: "workers-ai",
      model: "fake",
      complete: async (request) => {
        const system = request.messages[0]?.content ?? "";
        if (system.startsWith("You are Argus")) return { text: '{"verdict":"approved","reason":"ok"}', totalTokens: 10 };
        if (system.startsWith("You are Scout")) return { text: JSON.stringify({ title: "Feed", summary: "Something changed.", relevant: true }), totalTokens: 10 };
        prompts.push(request.messages[1]?.content ?? "");
        if (options.fail === true) throw new ProviderError("workers-ai", false, 400, "bad request");
        return { text: options.reply ?? JSON.stringify({ learnings: [LEARNING], skill: null }), totalTokens: 10 };
      },
    };
    return { llm, prompts };
  }

  async function setup() {
    const { slug } = await seedProject([]);
    const agent = uniqueSlug("hermes");
    await db.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
    return { agent, env: { ...harness().env, SUPER_AI_PROJECT_SLUG: slug } as unknown as CycleEnv };
  }

  it("holds a learning for review once, then rests while the diagnosis is the same", async () => {
    const { agent, env } = await setup();
    const { llm, prompts } = provider();
    const { github } = fakeGitHub([DEPLOY]);
    const deps = { env, providers: [llm], healthGitHub: () => github, now: () => NOW };

    const first = await runSuperAiCycle(deps, agent);
    expect(first).toMatchObject({ action: "learn", scout: null, learning: { mode: "idle_learning", heldForReview: [expect.any(Number)] } });
    expect(prompts[0]).toContain("Apply migrations");

    const second = await runSuperAiCycle({ ...deps, now: () => NOW + 31 * 60_000 }, agent);
    expect(second.action).toBe("noop");
    expect(prompts).toHaveLength(1);
  });

  it("retries the diagnosis when Hermes fails", async () => {
    const { agent, env } = await setup();
    const { github } = fakeGitHub([DEPLOY]);
    await expect(runSuperAiCycle({ env, providers: [provider({ fail: true }).llm], healthGitHub: () => github, now: () => NOW }, agent)).rejects.toThrow();
    expect(await unlearnedFindings(db, github)).toHaveLength(1);
  });

  it("retries after an unusable reply, but not after a valid one with no learning", async () => {
    const { agent, env } = await setup();
    const { github } = fakeGitHub([DEPLOY]);
    const run = (reply: string, now: number) => runSuperAiCycle({ env, providers: [provider({ reply }).llm], healthGitHub: () => github, now: () => now }, agent);

    await run('{"learnings":[{"category":', NOW);
    expect(await unlearnedFindings(db, github)).toHaveLength(1);
    await run('{"learnings":[],"skill":null}', NOW + 31 * 60_000);
    expect(await unlearnedFindings(db, github)).toEqual([]);
  });

  it("keeps learning from external sources when GitHub fails", async () => {
    const { agent, env } = await setup();
    const source = await addExternalSource(db, { name: "Feed", url: `https://${uniqueSlug("s")}.example.com/f`, kind: "docs" });
    const { llm, prompts } = provider();
    const broken = () => {
      throw new Error("GITHUB_TOKEN is not set");
    };
    const result = await runSuperAiCycle({ env, providers: [llm], fetcher: async () => new Response("new"), healthGitHub: broken, now: () => NOW }, agent);
    expect(result.action).toBe("learn");
    expect(prompts[0]).toContain("Something changed.");
    expect(source.id).not.toBeNull();
  });
});

describe("a repository that turns private while it is read", () => {
  it("gives no material", async () => {
    const { github } = fakeGitHub([DEPLOY]);
    const answers = [true, false];
    expect(await unlearnedFindings(db, { ...github, isPublic: async () => answers.shift() ?? false })).toEqual([]);
  });
});
