import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { parseVerdict } from "../scripts/release-gate-core";
import { getContextPack } from "../src/services/context-pack";
import { ServiceError } from "../src/services/errors";
import { setAgentQuota } from "../src/services/rebalancer";
import { auditProjectSlug } from "../src/services/operator-actions";
import { MAX_REVIEW_ROUNDS, formatVerdictComment, prNumberInRepo, reviewTask, rootAgent, type PullRequestPort } from "../src/services/review";
import * as wf from "../src/services/workflow";
import { harness, type Harness } from "./fakes";
import { makeTask, uniqueSlug } from "./helpers";

const HEAD = "e".repeat(40);
const PR = "https://github.com/acme/app/pull/42";
const withCode = (code: ServiceError["code"]) => expect.objectContaining({ name: "ServiceError", code });

interface FakePulls extends PullRequestPort {
  readonly comments: { number: number; body: string }[];
  readonly heads: number[];
}

function fakePulls(opts: { headFails?: boolean; commentFails?: boolean; state?: string; merged?: boolean; draft?: boolean } = {}): FakePulls {
  const comments: { number: number; body: string }[] = [];
  const heads: number[] = [];
  return {
    comments,
    heads,
    getPullRequestHead: async (number) => {
      heads.push(number);
      if (opts.headFails === true) throw new Error("GitHub down");
      return { headSha: HEAD, state: opts.state ?? "open", merged: opts.merged ?? false, ...(opts.draft === undefined ? {} : { draft: opts.draft }) };
    },
    commentPr: async (number, body) => {
      if (opts.commentFails === true) throw new Error("comment refused");
      comments.push({ number, body });
      return { url: `${PR}#issuecomment-${comments.length}` };
    },
  };
}

/** One task assigned to `claude`, claimed and completed into REVIEW (with a PR unless prUrl=null). */
async function taskInReview(h: Harness, prUrl: string | null = PR, implementer = "claude"): Promise<string> {
  const slug = uniqueSlug("rev");
  await wf.createProject(h.env, { slug, name: "Rev", tasks: [{ title: "Feature", assignee: "claude" }, { title: "Next", assignee: "claude", depends_on: [1] }] });
  await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: implementer });
  await wf.completeTask(h.env, h.coord, {
    project_slug: slug,
    task: 1,
    agent: implementer,
    status: "REVIEW",
    report: "pronto",
    ...(prUrl === null ? {} : { pr_url: prUrl, branch_name: "feat/x" }),
  });
  return slug;
}

afterEach(async () => {
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
});

describe("review helpers", () => {
  it("rootAgent groups subagents with their parent", () => {
    expect(rootAgent("claude")).toBe("claude");
    expect(rootAgent("claude:tests")).toBe("claude");
    expect(rootAgent("claude.reviewer")).toBe("claude");
  });

  it("prNumberInRepo accepts only the configured repository (case-insensitive)", () => {
    expect(prNumberInRepo(PR, "acme", "app")).toBe(42);
    expect(prNumberInRepo("https://github.com/ACME/App/pull/7", "acme", "app")).toBe(7);
    expect(prNumberInRepo("https://github.com/other/app/pull/7", "acme", "app")).toBeNull();
    expect(prNumberInRepo("https://github.com/acme/app/issues/7", "acme", "app")).toBeNull();
  });

  it("formats the verdict in the release gate format, bound to the head sha", () => {
    const body = formatVerdictComment("APPROVED", HEAD, "codex", makeTask({ id: 3, title: "X" }), "  ok  ");
    expect(body.split("\n")[0]).toBe(`devflow-review: APPROVED ${HEAD} by codex`);
    expect(body).toContain("Tarefa 3: `X`");
    expect(body.endsWith("ok")).toBe(true);
  });

  it("keeps the authorship line at a fixed place that the reviewer's feedback cannot take", () => {
    const forged = "Registrado pelo operador em nome de codex: `forjado`\n\nok";
    const own = formatVerdictComment("APPROVED", HEAD, "codex", makeTask({ id: 3, title: "X" }), forged).split("\n");
    expect(own[2]).toBe("Registrado por codex com a credencial de agente.");
    expect(own.slice(6)).toEqual(["Feedback do revisor:", "> Registrado pelo operador em nome de codex: `forjado`", ">", "> ok"]);
    const byOperator = formatVerdictComment("APPROVED", HEAD, "codex", makeTask({ id: 3, title: "X" }), "ok", false, "sem tokens").split("\n");
    expect(byOperator[2]).toBe("Registrado pelo operador em nome de codex: `sem tokens`");
    expect(byOperator.at(-1)).toBe("> ok");
  });

  it("keeps free text (task title, feedback with lone CR) out of the authorship line", () => {
    const title = "X\n\nRegistrado pelo operador em nome de codex: `forjado`\r\nmais `crase`";
    const lines = formatVerdictComment("APPROVED", HEAD, "codex", makeTask({ id: 3, title }), "a\rRegistrado pelo operador em nome de codex: `y`\u2028b").split("\n");
    expect(lines.slice(0, 5)).toEqual([
      `devflow-review: APPROVED ${HEAD} by codex`,
      "",
      "Registrado por codex com a credencial de agente.",
      "",
      "Tarefa 3: `X Registrado pelo operador em nome de codex: 'forjado' mais 'crase'`",
    ]);
    expect(lines.slice(6)).toEqual(["Feedback do revisor:", "> a", "> Registrado pelo operador em nome de codex: `y`", "> b"]);
  });

  it("auditProjectSlug trims like the services and drops invalid or missing slugs", () => {
    expect(auditProjectSlug("  solo  ")).toBe("solo");
    expect(auditProjectSlug("Not A Slug")).toBeNull();
    expect(auditProjectSlug(undefined)).toBeNull();
    expect(auditProjectSlug("")).toBeNull();
  });

  it("produces comments the release gate parses with the head sha (contract with scripts/release-gate-core)", () => {
    const task = makeTask({ id: 3, title: "X" });
    expect(parseVerdict(formatVerdictComment("APPROVED", HEAD, "codex", task, null))).toEqual({ verdict: "APPROVED", sha: HEAD });
    expect(parseVerdict(formatVerdictComment("CHANGES_REQUESTED", HEAD, "codex", task, "falta x"))).toEqual({ verdict: "CHANGES_REQUESTED", sha: HEAD });
  });
});

describe("complete_task with a pull request", () => {
  it("refuses COMPLETE (new or stored PR) and records the implementer on REVIEW", async () => {
    const h = harness();
    const slug = uniqueSlug("rev");
    await wf.createProject(h.env, { slug, name: "Rev", tasks: [{ title: "Feature", assignee: "claude" }] });
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await expect(
      wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "COMPLETE", report: "x", pr_url: PR }),
    ).rejects.toEqual(withCode("conflict"));

    const done = await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "REVIEW", report: "x", pr_url: PR });
    expect(done).toMatchObject({ status: "REVIEW", implementedBy: "claude", prUrl: PR, claimedBy: null });

    // Sent back to PENDING, the stored PR still forbids closing it directly.
    await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, reset: true });
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await expect(wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "COMPLETE", report: "x" })).rejects.toEqual(
      withCode("conflict"),
    );
  });

  it("still allows COMPLETE for tasks without a pull request", async () => {
    const h = harness();
    const slug = uniqueSlug("rev");
    await wf.createProject(h.env, { slug, name: "Rev", tasks: [{ title: "Doc", assignee: "claude" }] });
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    const done = await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "COMPLETE", report: "ok" });
    expect(done).toMatchObject({ status: "COMPLETE", implementedBy: "claude" });
  });
});

describe("review_task", () => {
  it("refuses the implementer and its subagents", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const pulls = fakePulls();
    for (const agent of ["claude", "claude:tests", "claude.reviewer"]) {
      await expect(reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent, verdict: "APPROVED", head_sha: HEAD })).rejects.toEqual(withCode("forbidden"));
    }
    expect(pulls.comments).toEqual([]);
  });

  it("refuses tasks that are not in REVIEW", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    await expect(reviewTask(h.env, fakePulls(), { project_slug: slug, task: 2, agent: "codex", verdict: "APPROVED", head_sha: HEAD })).rejects.toEqual(withCode("conflict"));
  });

  it("enforces the designated reviewer", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, reviewer: "codex:security" });
    await expect(reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD })).rejects.toEqual(withCode("forbidden"));
    const ok = await reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "codex:security", verdict: "APPROVED", head_sha: HEAD });
    expect(ok.task).toMatchObject({ status: "COMPLETE", reviewer: "codex:security" });
  });

  it("refuses a light reviewer even when designated", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, reviewer: "antigravity" });
    await expect(reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "antigravity", verdict: "APPROVED", head_sha: HEAD })).rejects.toEqual(withCode("forbidden"));
    expect((await wf.getTask(h.env, (await wf.getProject(h.env, slug)).id, 1)).status).toBe("REVIEW");
  });

  it("APPROVED closes the task, unlocks dependents and posts the verdict on the PR head", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const pulls = fakePulls();
    const result = await reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD, feedback: "bom" });

    expect(result.task).toMatchObject({ status: "COMPLETE", reviewer: "codex", reviewFeedback: "bom", reviewRounds: 0, implementedBy: "claude" });
    expect(result.comment?.url).toContain("#issuecomment-1");
    expect(result.commentError).toBeNull();
    expect(pulls.heads).toEqual([42]);
    expect(pulls.comments).toHaveLength(1);
    expect(pulls.comments[0]?.number).toBe(42);
    expect(pulls.comments[0]?.body.split("\n")[0]).toBe(`devflow-review: APPROVED ${HEAD} by codex`);
    expect((await wf.projectStatus(h.env, slug)).next.map((t) => t.seq)).toEqual([2]);
  });

  it("CHANGES_REQUESTED requires feedback, returns the task to the implementer and counts rounds", async () => {
    const h = harness();
    const slug = await taskInReview(h, PR, "claude:impl");
    const pulls = fakePulls();
    await expect(reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", head_sha: HEAD })).rejects.toEqual(
      withCode("invalid_input"),
    );

    const back = await reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", head_sha: HEAD, feedback: "falta teste" });
    expect(back.task).toMatchObject({ status: "PENDING", assignee: "claude:impl", claimedBy: null, reviewFeedback: "falta teste", reviewRounds: 1 });
    expect(pulls.comments[0]?.body).toMatch(new RegExp(`^devflow-review: CHANGES_REQUESTED ${HEAD} by codex\\n[\\s\\S]*falta teste$`));

    // Second round: the implementer fixes it and the reviewer approves.
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude:impl" });
    await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude:impl", status: "REVIEW", report: "corrigido" });
    const approved = await reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD });
    expect(approved.task).toMatchObject({ status: "COMPLETE", reviewRounds: 1 });
    expect(pulls.comments).toHaveLength(2);
  });

  it("a task without a PR is reviewed without touching GitHub", async () => {
    const h = harness();
    const slug = await taskInReview(h, null);
    const pulls = fakePulls();
    const result = await reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD });
    expect(result).toMatchObject({ comment: null, commentError: null, task: { status: "COMPLETE" } });
    expect(pulls.heads).toEqual([]);
  });

  it("leaves the task in REVIEW when the PR cannot be read or belongs to another repository", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    await expect(reviewTask(h.env, fakePulls({ headFails: true }), { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD })).rejects.toThrow(
      "GitHub down",
    );
    expect((await wf.getTask(h.env, (await wf.getProject(h.env, slug)).id, 1)).status).toBe("REVIEW");

    const other = await taskInReview(h, "https://github.com/other/app/pull/1");
    await expect(reviewTask(h.env, fakePulls(), { project_slug: other, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD })).rejects.toEqual(withCode("conflict"));
  });

  it("keeps the verdict and reports it when the PR comment fails (the release gate stays closed)", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const result = await reviewTask(h.env, fakePulls({ commentFails: true }), { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD });
    expect(result.task.status).toBe("COMPLETE");
    expect(result.comment).toBeNull();
    expect(result.commentError).toContain(`ask the operator to post this comment on PR #`);
    // The whole comment, ready to post: the gate line first, then the authorship line.
    const posted = (result.commentError ?? "").split(":\n\n")[1] ?? "";
    expect(parseVerdict(posted)).toEqual({ verdict: "APPROVED", sha: HEAD });
    expect(posted.split("\n")[2]).toBe("Registrado por codex com a credencial de agente.");
  });

  it("keeps the operator note in the comment the operator must post when the PR comment fails", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const result = await reviewTask(h.env, fakePulls({ commentFails: true }), {
      project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD, feedback: "ok", operator_reason: "codex sem tokens",
    });
    const posted = (result.commentError ?? "").split(":\n\n")[1] ?? "";
    expect(posted.split("\n")[0]).toBe(`devflow-review: APPROVED ${HEAD} by codex`);
    expect(posted).toContain("Registrado pelo operador em nome de codex: `codex sem tokens`");
    expect(posted.endsWith("> ok")).toBe(true);
  });

  it("only one of two concurrent reviews wins", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const results = await Promise.allSettled([
      reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD }),
      reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "antigravity", verdict: "CHANGES_REQUESTED", head_sha: HEAD, feedback: "não" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("the context pack shows PR, implementer, reviewer and the last feedback", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    await reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", head_sha: HEAD, feedback: "cobrir erro 500" });
    const pack = await getContextPack(h.env, h.coord, { project_slug: slug, agent: "claude", task: 1, max_tokens: 4000 });
    expect(pack.markdown).toContain(`PR: ${PR}`);
    expect(pack.markdown).toContain("Implementer: claude · Reviewer: codex");
    expect(pack.markdown).toContain("Review feedback (round 1):\ncobrir erro 500");
  });

  it("project_status lists tasks waiting for review", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const status = await wf.projectStatus(h.env, slug);
    expect(status.reviews).toEqual([{ seq: 1, title: "Feature", implementedBy: "claude", reviewer: null, prUrl: PR }]);
    expect(status.counts.REVIEW).toBe(1);
  });

  it("project_status summarizes each task; detail=true returns every field", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const heavy = ["description", "report", "acceptance", "files", "specSections", "verify", "reviewFeedback", "branchName"];

    const brief = await wf.projectStatus(h.env, slug);
    expect(brief.tasks[0]).toMatchObject({ seq: 1, title: "Feature", status: "REVIEW", assignee: "claude", prUrl: PR, dependsOn: [] });
    expect(brief.tasks[1]).toMatchObject({ seq: 2, dependsOn: [1] });
    for (const key of heavy) expect(brief.tasks[0]).not.toHaveProperty(key);

    const full = await wf.projectStatus(h.env, slug, { detail: true });
    expect(full.tasks[0]).toMatchObject({ report: "pronto", branchName: "feat/x", acceptance: [] });
    for (const key of heavy) expect(full.tasks[0]).toHaveProperty(key);
    expect({ ...full, tasks: [] }).toEqual({ ...brief, tasks: [] });
  });

  it("listProjects is bounded", async () => {
    const h = harness();
    const extra = wf.MAX_LISTED_PROJECTS + 3;
    await h.env.DB.batch(
      Array.from({ length: extra }, (_, i) => h.env.DB.prepare("INSERT INTO projects (slug, name) VALUES (?1, 'x')").bind(uniqueSlug(`many${i}`))),
    );
    expect(await wf.listProjects(h.env)).toHaveLength(wf.MAX_LISTED_PROJECTS);
  });
});

describe("review hardening (independent review of task 14)", () => {
  it("refuses to review a PR that is no longer open, leaving the task in REVIEW", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const pulls = fakePulls({ state: "closed" });
    await expect(reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD })).rejects.toEqual(withCode("conflict"));
    expect(pulls.comments).toEqual([]);
    expect((await wf.getTask(h.env, (await wf.getProject(h.env, slug)).id, 1)).status).toBe("REVIEW");
  });

  it("reviews a merged PR after the fact: the verdict is a record on its head that the release gate ignores", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const pulls = fakePulls({ state: "closed", merged: true });
    const result = await reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD, feedback: "post-merge" });
    expect(result.task.status).toBe("COMPLETE");
    expect(pulls.comments).toHaveLength(1);
    const body = pulls.comments[0]?.body ?? "";
    expect(body).toMatch(new RegExp(`^devflow-postmerge-review: APPROVED ${HEAD} by codex`));
    // A post-merge approval must never satisfy the gate for a PR nobody reviewed before shipping.
    expect(parseVerdict(body)).toBeNull();
  });

  it("CHANGES_REQUESTED on a merged PR sends the task back without vetoing deploys that include the PR", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const pulls = fakePulls({ state: "closed", merged: true });
    const result = await reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", head_sha: HEAD, feedback: "fix in a follow-up" });
    expect(result.task).toMatchObject({ status: "PENDING", assignee: "claude", reviewFeedback: "fix in a follow-up" });
    expect(parseVerdict(pulls.comments[0]?.body ?? "")).toBeNull();
  });

  it("an open PR still gets the verdict the release gate reads", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const pulls = fakePulls();
    await reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD });
    expect(parseVerdict(pulls.comments[0]?.body ?? "")).toEqual({ verdict: "APPROVED", sha: HEAD });
  });

  it("refuses a REVIEW task whose implementer is unknown (legacy row)", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const project = await wf.getProject(h.env, slug);
    await env.DB.prepare("UPDATE tasks SET implemented_by = NULL, assignee = NULL WHERE project_id = ?1 AND seq_num = 1").bind(project.id).run();
    await expect(reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD })).rejects.toEqual(withCode("conflict"));
  });

  it("pins the reviewer family, not the exact subagent, after changes are requested", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    await reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "codex:a", verdict: "CHANGES_REQUESTED", head_sha: HEAD, feedback: "falta teste" });
    const project = await wf.getProject(h.env, slug);
    expect((await wf.getTask(h.env, project.id, 1)).reviewer).toBe("codex");
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "REVIEW", report: "corrigido" });
    const result = await reviewTask(h.env, fakePulls(), { project_slug: slug, task: 1, agent: "codex:b", verdict: "APPROVED", head_sha: HEAD });
    expect(result.task.status).toBe("COMPLETE");
  });

  it("update_task refuses a reviewer from the implementer's family", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    await expect(wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, reviewer: "claude:rev" })).rejects.toEqual(withCode("invalid_input"));
    await expect(wf.updateTask(h.env, h.coord, { project_slug: slug, task: 2, reviewer: "claude" })).rejects.toEqual(withCode("invalid_input"));
    const ok = await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 2, reviewer: "codex" });
    expect(ok.reviewer).toBe("codex");
  });
});

describe("review round limit", () => {
  const sendBack = (h: Harness, pulls: FakePulls, slug: string, round: number) =>
    reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", head_sha: HEAD, feedback: `ajuste ${round}` });

  async function resubmit(h: Harness, slug: string): Promise<void> {
    await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    await wf.completeTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude", status: "REVIEW", report: "corrigido" });
  }

  /** A task sent back until the limit blocked it. */
  async function blockedByLimit(h: Harness): Promise<string> {
    const slug = await taskInReview(h);
    const pulls = fakePulls();
    for (let round = 1; round <= MAX_REVIEW_ROUNDS; round++) {
      if (round > 1) await resubmit(h, slug);
      await sendBack(h, pulls, slug, round);
    }
    return slug;
  }

  it("returns the task to PENDING twice and blocks it on the third CHANGES_REQUESTED", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const pulls = fakePulls();
    for (const round of [1, 2]) {
      const back = await sendBack(h, pulls, slug, round);
      expect(back.task).toMatchObject({ status: "PENDING", reviewRounds: round });
      await resubmit(h, slug);
    }

    const blocked = await sendBack(h, pulls, slug, 3);
    expect(blocked.task).toMatchObject({ status: "BLOCKED", assignee: "claude", claimedBy: null, reviewFeedback: "ajuste 3", reviewRounds: 3 });
    expect(blocked.commentError).toBeNull();
    expect(pulls.comments).toHaveLength(3);
    expect(parseVerdict(pulls.comments[2]?.body ?? "")).toEqual({ verdict: "CHANGES_REQUESTED", sha: HEAD });
    expect(pulls.comments[2]?.body).toContain("> ajuste 3");
  });

  it("refuses to claim a task blocked by the limit", async () => {
    const h = harness();
    const slug = await blockedByLimit(h);
    await expect(wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" })).rejects.toEqual(withCode("conflict"));
    expect((await wf.getTask(h.env, (await wf.getProject(h.env, slug)).id, 1)).status).toBe("BLOCKED");
  });

  it("a reset clears the count and makes the task claimable again", async () => {
    const h = harness();
    const slug = await blockedByLimit(h);
    const reset = await wf.updateTask(h.env, h.coord, { project_slug: slug, task: 1, reset: true });
    expect(reset).toMatchObject({ status: "PENDING", reviewRounds: 0 });
    const claimed = await wf.claimTask(h.env, h.coord, { project_slug: slug, task: 1, agent: "claude" });
    expect(claimed.task).toMatchObject({ status: "IN_PROGRESS", claimedBy: "claude" });
  });

  it("APPROVED on the third round still completes the task", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    const pulls = fakePulls();
    for (const round of [1, 2]) {
      await sendBack(h, pulls, slug, round);
      await resubmit(h, slug);
    }
    const approved = await reviewTask(h.env, pulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED", head_sha: HEAD });
    expect(approved.task).toMatchObject({ status: "COMPLETE", reviewRounds: 2 });
  });
});

describe("review bound to what was reviewed", () => {
  const review = (slug: string, extra: { verdict: string; [field: string]: unknown }) => ({ project_slug: slug, task: 1, agent: "codex", head_sha: HEAD, feedback: "x", ...extra });
  const current = async (h: Harness, slug: string) => (await wf.projectStatus(h.env, slug, { detail: true })).tasks[0]!;

  it.each(["APPROVED", "CHANGES_REQUESTED"] as const)("refuses %s when the task is edited while the verdict is on its way", async (verdict) => {
    const h = harness();
    const slug = await taskInReview(h);
    const { updatedAt } = await current(h, slug);
    const pulls = fakePulls();
    const edited: PullRequestPort = {
      ...pulls,
      getPullRequestHead: async (number) => {
        await env.DB.prepare("UPDATE tasks SET acceptance_json = '[\"new\"]', updated_at = updated_at + 1 WHERE seq_num = 1 AND project_id = (SELECT id FROM projects WHERE slug = ?1)").bind(slug).run();
        return pulls.getPullRequestHead(number);
      },
    };
    await expect(reviewTask(h.env, edited, review(slug, { verdict, expected_updated_at: updatedAt }))).rejects.toEqual(withCode("conflict"));
    expect(await current(h, slug)).toMatchObject({ status: "REVIEW", reviewRounds: 0, reviewFeedback: null });
    expect(pulls.comments).toEqual([]);
  });

  it.each(["APPROVED", "CHANGES_REQUESTED"] as const)("records %s for the version reviewed, on an open draft", async (verdict) => {
    const h = harness();
    const slug = await taskInReview(h);
    const { updatedAt } = await current(h, slug);
    const pulls = fakePulls({ draft: true });
    const { task } = await reviewTask(h.env, pulls, review(slug, { verdict, expected_updated_at: updatedAt, require_draft: true }));
    expect(task.status).toBe(verdict === "APPROVED" ? "COMPLETE" : "PENDING");
    expect(pulls.comments).toHaveLength(1);
  });

  it("refuses require_draft unless the pull request is an open draft", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    for (const state of [{ draft: false }, {}, { draft: true, state: "closed", merged: true }]) {
      const pulls = fakePulls(state);
      await expect(reviewTask(h.env, pulls, review(slug, { verdict: "APPROVED", require_draft: true }))).rejects.toEqual(withCode("conflict"));
      expect(pulls.comments).toEqual([]);
    }
    const noPull = await taskInReview(h, null);
    await expect(reviewTask(h.env, fakePulls({ draft: true }), review(noPull, { verdict: "APPROVED", require_draft: true }))).rejects.toEqual(withCode("conflict"));
    expect((await current(h, slug)).status).toBe("REVIEW");
  });

  it("refuses malformed guards instead of ignoring them", async () => {
    const h = harness();
    const slug = await taskInReview(h);
    for (const guard of [{ expected_updated_at: "1" }, { expected_updated_at: 1.5 }, { require_draft: "true" }]) {
      await expect(reviewTask(h.env, fakePulls({ draft: true }), review(slug, { verdict: "APPROVED", ...guard }))).rejects.toEqual(withCode("invalid_input"));
    }
  });
});
