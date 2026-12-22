/** Task 20: reliability metrics per agent family and automatic demotion (docs/SPEC.md v2). */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { setAgentTier } from "../src/services/rebalancer";
import { reviewTask, type PullRequestPort } from "../src/services/review";
import { agentStats, enforceDemotion } from "../src/services/stats";
import { agentTier } from "../src/services/tiers";
import { seedProject, uniqueSlug } from "./helpers";

const noPulls: PullRequestPort = {
  getPullRequestHead: async () => {
    throw new Error("no PR expected");
  },
  commentPr: async () => {
    throw new Error("no PR expected");
  },
};

interface Row {
  readonly agent: string;
  readonly status: "PENDING" | "IN_PROGRESS" | "REVIEW" | "COMPLETE";
  readonly rounds?: number;
  readonly reviewed?: boolean;
  /** Only assigned, never implemented (implemented_by stays NULL). */
  readonly assignedOnly?: boolean;
}

/** Seeds one project with tasks in known review states; returns its slug and task ids. */
async function fixture(rows: readonly Row[]): Promise<{ slug: string; taskIds: number[] }> {
  const { slug, taskIds } = await seedProject(rows.map((r) => ({ status: r.status, assignee: r.agent })));
  for (const [i, r] of rows.entries()) {
    await env.DB.prepare("UPDATE tasks SET implemented_by = ?1, review_rounds = ?2, reviewed_at = ?3 WHERE id = ?4")
      .bind(r.assignedOnly === true ? null : r.agent, r.rounds ?? 0, r.reviewed === true ? Date.now() : null, taskIds[i])
      .run();
  }
  return { slug, taskIds };
}

/** n reviewed and COMPLETE tasks, the first `firstRound` approved at once and the rest after one round. */
const reviewedHistory = (agent: string, n: number, firstRound: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ agent, status: "COMPLETE", reviewed: true, rounds: i < firstRound ? 0 : 1 }));

const statsOf = async (agent: string) => {
  const [s] = await agentStats(env, { agent });
  if (s === undefined) throw new Error("no stats");
  return s;
};

describe("agent_stats", () => {
  it("matches a known fixture, folding sub-agents into the family", async () => {
    const fam = uniqueSlug("fam");
    const { taskIds } = await fixture([
      { agent: fam, status: "COMPLETE", reviewed: true },
      { agent: `${fam}:tests`, status: "COMPLETE", reviewed: true },
      { agent: `${fam}.ui:deep`, status: "COMPLETE", reviewed: true },
      { agent: fam, status: "COMPLETE", reviewed: true, rounds: 2 },
      { agent: fam, status: "REVIEW", reviewed: true, rounds: 1 },
      { agent: fam, status: "COMPLETE" }, // closed without a PR: counts as completed, not reviewed
      { agent: fam, status: "PENDING", assignedOnly: true },
      { agent: uniqueSlug("other"), status: "COMPLETE", reviewed: true },
    ]);
    const handoff = "INSERT INTO task_handoffs (task_id, from_agent, to_agent, summary, kind) VALUES (?1, ?2, 'x', 's', ?3)";
    await env.DB.batch([
      env.DB.prepare(handoff).bind(taskIds[0], fam, "lease_expired"),
      env.DB.prepare(handoff).bind(taskIds[1], `${fam}:tests`, "lease_expired"),
      env.DB.prepare(handoff).bind(taskIds[2], fam, "rebalance"),
    ]);
    const skill = `INSERT INTO skills (name, version, status, author_agent, description, content, content_sha, revoked_by)
                   VALUES (?1, '1.0.0', 'REVOKED', ?2, 'd', 'c', ?3, ?4)`;
    await env.DB.batch([
      env.DB.prepare(skill).bind(uniqueSlug("s"), fam, "a".repeat(64), "codex"),
      env.DB.prepare(skill).bind(uniqueSlug("s"), fam, "b".repeat(64), "system"), // superseded by a new version
    ]);

    expect(await statsOf(`${fam}:any`)).toEqual({
      agent: fam,
      tier: "probation",
      tasksCompleted: 5,
      tasksReviewed: 5,
      firstRoundApproved: 3,
      firstRoundApprovalRate: 0.6,
      avgReviewRounds: 0.6,
      leaseExpiredHandoffs: 2,
      skillsRevoked: 1,
      workTime: { light: { runs: 0, medianMs: null }, heavy: { runs: 0, medianMs: null } },
      reviewedSinceTierSet: 5,
      firstRoundSinceTierSet: 3,
      eligibleForPromotion: false,
      belowDemotionThreshold: false,
    });
    const all = await agentStats(env);
    expect(all.map((s) => s.agent)).toEqual(expect.arrayContaining([fam, "claude", "codex"]));
    expect(all.map((s) => s.agent)).toEqual([...all.map((s) => s.agent)].sort());
  });

  it("shows an agent without history with zero counts and null rates", async () => {
    const fam = uniqueSlug("new");
    expect(await statsOf(fam)).toEqual({
      agent: fam,
      tier: "probation",
      tasksCompleted: 0,
      tasksReviewed: 0,
      firstRoundApproved: 0,
      firstRoundApprovalRate: null,
      avgReviewRounds: null,
      leaseExpiredHandoffs: 0,
      skillsRevoked: 0,
      workTime: { light: { runs: 0, medianMs: null }, heavy: { runs: 0, medianMs: null } },
      reviewedSinceTierSet: 0,
      firstRoundSinceTierSet: 0,
      eligibleForPromotion: false,
      belowDemotionThreshold: false,
    });
    await expect(agentStats(env, { agent: "" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("flags promotion at >= 10 reviewed and >= 80%, never for heavy, and never promotes by itself", async () => {
    const at80 = uniqueSlug("p80");
    const nine = uniqueSlug("p9");
    await fixture([...reviewedHistory(at80, 10, 8), ...reviewedHistory(nine, 9, 9)]);
    expect(await statsOf(at80)).toMatchObject({ tier: "probation", firstRoundApprovalRate: 0.8, eligibleForPromotion: true });
    expect(await statsOf(nine)).toMatchObject({ firstRoundApprovalRate: 1, eligibleForPromotion: false });

    expect(await enforceDemotion(env, at80)).toBe(false);
    expect(await agentTier(env, at80)).toBe("probation");
    expect((await statsOf("claude")).eligibleForPromotion).toBe(false);
  });
});

describe("automatic demotion", () => {
  /** A family on `light` with 9 reviewed tasks (4 first-round) and one task waiting for review. */
  async function nearThreshold(): Promise<{ fam: string; slug: string }> {
    const fam = uniqueSlug("dem");
    await setAgentTier(env, { agent_id: fam, tier: "light" });
    const { slug } = await fixture([{ agent: fam, status: "REVIEW" }, ...reviewedHistory(fam, 9, 4)]);
    return { fam, slug };
  }

  it("needs 10 reviewed tasks: 4 of 9 is below 50% but does not demote", async () => {
    const { fam } = await nearThreshold();
    expect(await statsOf(fam)).toMatchObject({ tasksReviewed: 9, belowDemotionThreshold: false });
    expect(await enforceDemotion(env, fam)).toBe(false);
    expect(await agentTier(env, fam)).toBe("light");
  });

  it("keeps the tier at exactly 50% (5 of 10)", async () => {
    const { fam, slug } = await nearThreshold();
    await reviewTask(env, noPulls, { project_slug: slug, task: 1, agent: "codex", verdict: "APPROVED" });
    expect(await statsOf(fam)).toMatchObject({ tasksReviewed: 10, firstRoundApprovalRate: 0.5, belowDemotionThreshold: false });
    expect(await agentTier(env, fam)).toBe("light");
  });

  it("demotes to probation on the review that takes it below 50% (4 of 10)", async () => {
    const { fam, slug } = await nearThreshold();
    await reviewTask(env, noPulls, { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", feedback: "faltam testes" });
    expect(await statsOf(fam)).toMatchObject({ tier: "probation", tasksReviewed: 10, firstRoundApprovalRate: 0.4 });
    // Already on probation: nothing more to do. The reviewer's family is untouched.
    expect(await enforceDemotion(env, fam)).toBe(false);
    expect(await agentTier(env, "codex")).toBe("heavy");
  });

  it("a manual promotion after a demotion is not undone by the old history", async () => {
    const { fam, slug } = await nearThreshold();
    await reviewTask(env, noPulls, { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", feedback: "faltam testes" });
    expect(await agentTier(env, fam)).toBe("probation");

    await new Promise((r) => setTimeout(r, 5)); // the promotion happens strictly after those reviews
    await setAgentTier(env, { agent_id: fam, tier: "light" });
    expect(await statsOf(fam)).toMatchObject({ tier: "light", tasksReviewed: 10, reviewedSinceTierSet: 0, belowDemotionThreshold: false });
    await env.DB.prepare("UPDATE tasks SET status = 'REVIEW' WHERE id = (SELECT id FROM tasks WHERE project_id = (SELECT id FROM projects WHERE slug = ?1) AND seq_num = 1)")
      .bind(slug)
      .run();
    await reviewTask(env, noPulls, { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", feedback: "de novo" });
    expect(await agentTier(env, fam)).toBe("light");
    expect(await statsOf(fam)).toMatchObject({ reviewedSinceTierSet: 1, firstRoundSinceTierSet: 0 });
  });

  it("is idempotent and only lowers the tier", async () => {
    const fam = uniqueSlug("low");
    await setAgentTier(env, { agent_id: fam, tier: "light" });
    await fixture(reviewedHistory(fam, 10, 2));
    expect(await enforceDemotion(env, `${fam}:x`)).toBe(true);
    expect(await agentTier(env, fam)).toBe("probation");
    expect(await enforceDemotion(env, fam)).toBe(false);
  });

  /** A row as ensureAgentProfiles creates it: default tier, tier_set_at NULL. */
  const defaultRow = (fam: string) =>
    env.DB.prepare(
      "INSERT INTO agent_profiles (agent_id, display_name, capabilities_json, max_context_tokens, priority_order, tier) VALUES (?1, ?1, '[]', 100000, 99, 'light')",
    ).bind(fam).run();

  it("still demotes a default-tier family whose profile row only appears while stats are computed", async () => {
    const fam = uniqueSlug("fresh");
    await fixture(reviewedHistory(fam, 10, 2));
    await defaultRow(fam);
    let hidden = false;
    // As on a fresh DB: the profile is missing until agentStats runs ensureAgentProfiles.
    const fresh = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          const stmt = env.DB.prepare(sql);
          if (hidden || !/^SELECT tier, tier_set_at FROM agent_profiles/.test(sql)) return stmt;
          hidden = true;
          return { bind: () => ({ first: async () => null }) };
        },
        batch: (s: D1PreparedStatement[]) => env.DB.batch(s),
      } as unknown as D1Database,
    };
    expect(await enforceDemotion(fresh, fam)).toBe(true);
    expect(hidden).toBe(true);
    expect(await agentTier(env, fam)).toBe("probation");
  });

  it("a manual reaffirmation of the same tier (new window) after a missing-profile read cancels the demotion", async () => {
    const fam = uniqueSlug("reaff");
    await fixture(reviewedHistory(fam, 10, 2));
    await defaultRow(fam);
    let hidden = false;
    let reaffirmed = false;
    const racing = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          const stmt = env.DB.prepare(sql);
          if (!hidden && /^SELECT tier, tier_set_at FROM agent_profiles/.test(sql)) {
            hidden = true;
            return { bind: () => ({ first: async () => null }) };
          }
          // The operator restarts the window after the stats were computed, before the profile is read again.
          if (reaffirmed || !/^(SELECT tier, tier_set_at FROM agent_profiles|\s*UPDATE agent_profiles SET tier = 'probation')/.test(sql)) return stmt;
          return {
            bind: (...args: unknown[]) => ({
              first: async () => {
                reaffirmed = true;
                await new Promise((r) => setTimeout(r, 2));
                await setAgentTier(env, { agent_id: fam, tier: "light" });
                return stmt.bind(...args).first();
              },
            }),
          };
        },
        batch: (s: D1PreparedStatement[]) => env.DB.batch(s),
      } as unknown as D1Database,
    };
    expect(await enforceDemotion(racing, fam)).toBe(false);
    expect(reaffirmed).toBe(true);
    expect(await agentTier(env, fam)).toBe("light");
  });

  it("never overwrites a manual tier change that lands while the demotion is being decided", async () => {
    const fam = uniqueSlug("race");
    await setAgentTier(env, { agent_id: fam, tier: "light" });
    await fixture(reviewedHistory(fam, 10, 2));
    let promoted = false;
    // The operator promotes the family right before the demotion writes.
    const racing = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          const stmt = env.DB.prepare(sql);
          if (promoted || !/agent_profiles/.test(sql) || !/probation|tier\s*=\s*(\?|excluded)/i.test(sql) || /^\s*SELECT/i.test(sql)) return stmt;
          return {
            bind: (...args: unknown[]) => {
              const bound = stmt.bind(...args);
              const promote = async () => {
                promoted = true;
                await new Promise((r) => setTimeout(r, 5));
                await setAgentTier(env, { agent_id: fam, tier: "heavy" });
              };
              return {
                run: async () => (await promote(), bound.run()),
                first: async () => (await promote(), bound.first()),
                all: async () => (await promote(), bound.all()),
              };
            },
          };
        },
        batch: (s: D1PreparedStatement[]) => env.DB.batch(s),
      } as unknown as D1Database,
    };
    expect(await enforceDemotion(racing, fam)).toBe(false);
    expect(promoted).toBe(true);
    expect(await agentTier(env, fam)).toBe("heavy");
  });

  it("never demotes a heavy family by itself: it is only flagged", async () => {
    const fam = uniqueSlug("hvy");
    await setAgentTier(env, { agent_id: fam, tier: "heavy" });
    const { slug } = await fixture([{ agent: fam, status: "REVIEW" }, ...reviewedHistory(fam, 9, 4)]);
    await reviewTask(env, noPulls, { project_slug: slug, task: 1, agent: "codex", verdict: "CHANGES_REQUESTED", feedback: "faltam testes" });
    expect(await statsOf(fam)).toMatchObject({ tier: "heavy", reviewedSinceTierSet: 10, belowDemotionThreshold: true });
    expect(await enforceDemotion(env, fam)).toBe(false);
    expect(await agentTier(env, fam)).toBe("heavy");
  });
});

describe("agent_stats is a read", () => {
  it("does not lift an expired throttle or change any profile", async () => {
    const id = uniqueSlug("throttled");
    await env.DB.prepare("INSERT INTO agent_profiles (agent_id, display_name, quota_status, updated_at) VALUES (?1, ?1, 'throttled', 1)").bind(id).run();
    expect((await agentStats(env)).map((s) => s.agent)).toContain(id);
    expect(await env.DB.prepare("SELECT quota_status, updated_at FROM agent_profiles WHERE agent_id = ?1").bind(id).first()).toEqual({ quota_status: "throttled", updated_at: 1 });
  });
});
