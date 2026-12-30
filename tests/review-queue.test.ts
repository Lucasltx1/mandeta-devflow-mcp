import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ServiceError } from "../src/services/errors";
import { configureAgentProfile, setAgentQuota } from "../src/services/rebalancer";
import { reviewTask } from "../src/services/review";
import { MAX_QUEUED_REVIEWS, reviewQueue } from "../src/services/review-queue";
import * as wf from "../src/services/workflow";
import { harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const HEAD = "e".repeat(40);
const pr = (n: number) => `https://github.com/acme/app/pull/${n}`;
const pulls = { getPullRequestHead: async () => ({ headSha: HEAD, state: "open" }), commentPr: async () => ({ url: "https://github.com/c" }) };
const h = harness();

/** A project with one task in REVIEW, implemented by `implementer`. */
async function inReview(set: { implementer?: string; prUrl?: string | null; reviewer?: string; site?: boolean; updatedAt?: number } = {}): Promise<string> {
  const slug = uniqueSlug("queue");
  await wf.createProject(h.env, { slug, name: "Queue", tasks: [{ title: "T", assignee: "claude" }] });
  await env.DB.prepare(
    `UPDATE tasks SET status = 'REVIEW', implemented_by = ?2, pr_url = ?3, reviewer = ?4, website_security = ?5, updated_at = ?6
      WHERE project_id = (SELECT id FROM projects WHERE slug = ?1)`,
  ).bind(slug, set.implementer ?? "claude", set.prUrl === undefined ? pr(1) : set.prUrl, set.reviewer ?? null, set.site === true ? 1 : 0, set.updatedAt ?? 1_000).run();
  return slug;
}
const slugs = async (family: string, project?: string) => (await reviewQueue(h.env, family, { projectSlug: project })).reviews.map((r) => r.projectSlug);

beforeEach(async () => {
  await env.DB.prepare("UPDATE tasks SET status = 'COMPLETE' WHERE status = 'REVIEW'").run();
  for (const agent_id of ["claude", "codex", "antigravity"]) await setAgentQuota(env, { agent_id, quota_status: "available" });
});

describe("reviewQueue", () => {
  it("lists reviews of every project, oldest delivery first, or of one project", async () => {
    const newer = await inReview({ updatedAt: 2_000, prUrl: pr(8) });
    const older = await inReview({ updatedAt: 1_000, prUrl: pr(7) });
    expect(await reviewQueue(h.env, "codex")).toEqual({ reviews: [
      { projectSlug: older, task: 1, prNumber: 7, updatedAt: 1_000 }, { projectSlug: newer, task: 1, prNumber: 8, updatedAt: 2_000 },
    ], next: null });
    expect(await slugs("codex", newer)).toEqual([newer]);
  });

  it("never offers a family its own work, nor a review pinned to another family", async () => {
    await inReview({ implementer: "codex:tests" });
    await inReview({ reviewer: "claude", implementer: "antigravity" });
    const pinned = await inReview({ reviewer: "codex" });
    expect(await slugs("codex")).toEqual([pinned]);
  });

  it("leaves out tasks without a PR here, website tasks and tasks not in REVIEW", async () => {
    await inReview({ prUrl: null });
    await inReview({ prUrl: "https://github.com/other/app/pull/3" });
    await inReview({ site: true });
    const slug = uniqueSlug("queue");
    await wf.createProject(h.env, { slug, name: "Pending", tasks: [{ title: "T", assignee: "claude" }] });
    expect(await slugs("codex")).toEqual([]);
  });

  it("offers nothing to families that are not heavy, not registered, out of quota or disabled", async () => {
    const slug = await inReview();
    expect(await slugs("antigravity")).toEqual([]);
    expect(await slugs("unknown-family")).toEqual([]);
    await setAgentQuota(env, { agent_id: "codex", quota_status: "exhausted" });
    expect(await slugs("codex")).toEqual([]);
    await setAgentQuota(env, { agent_id: "codex", quota_status: "available" });
    const profile = { agent_id: "codex", display_name: "Codex", capabilities: ["build", "test"] };
    await configureAgentProfile(env, { ...profile, routing_enabled: false });
    expect(await slugs("codex")).toEqual([]);
    await configureAgentProfile(env, { ...profile, routing_enabled: true });
    expect(await slugs("codex")).toEqual([slug]);
  });

  it("offers only what review_task accepts, and drops it after the verdict", async () => {
    const slug = await inReview();
    for (const { projectSlug, task } of (await reviewQueue(h.env, "codex")).reviews) {
      await reviewTask(h.env, pulls, { project_slug: projectSlug, task, agent: "codex", verdict: "APPROVED", head_sha: HEAD });
    }
    expect((await wf.projectStatus(h.env, slug)).tasks[0]).toMatchObject({ status: "COMPLETE", reviewer: "codex" });
    expect(await slugs("codex")).toEqual([]);
  });

  it("reads past deliveries the family may not review", async () => {
    // Same time on purpose: the page boundary must hold on ties too.
    for (let i = 0; i < 4; i++) await inReview({ implementer: "codex", updatedAt: i < 2 ? 500 : 1_000 });
    const [first, second] = [await inReview(), await inReview()];
    for (const pageSize of [1, 2, 3]) {
      expect((await reviewQueue(h.env, "codex", { pageSize })).reviews.map((r) => r.projectSlug)).toEqual([first, second]);
    }
  });

  it("caps each answer and continues it without repeating or losing a delivery", async () => {
    const all: string[] = [];
    for (let i = 0; i <= MAX_QUEUED_REVIEWS; i++) all.push(await inReview());
    const first = await reviewQueue(h.env, "codex");
    expect(first.reviews.map((r) => r.projectSlug)).toEqual(all.slice(0, MAX_QUEUED_REVIEWS));
    const rest = await reviewQueue(h.env, "codex", { after: first.next ?? undefined });
    expect(rest).toEqual({ reviews: [expect.objectContaining({ projectSlug: all.at(-1) })], next: null });
  });

  it("refuses an unknown project", async () => {
    await expect(reviewQueue(h.env, "codex", { projectSlug: "no-such-project" })).rejects.toBeInstanceOf(ServiceError);
  });
});
