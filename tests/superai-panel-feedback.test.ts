/** /superai panel: drafts with their review feedback (real D1). */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth";
import type { AppEnv } from "../src/env";
import { holdForReview, listDraftHistory, reviewLearning } from "../src/superai/learning-drafts";
import { PANEL_HTML, PANEL_JS, handleSuperAiRoute } from "../src/superai/routes";
import { harness } from "./fakes";
import { seedProject, uniqueSlug } from "./helpers";

const db = env.DB;
const READ_ONLY: Principal = { kind: "read_only_bearer" };

async function family(prefix: string): Promise<string> {
  const agent = uniqueSlug(prefix);
  await db.prepare("INSERT INTO agent_profiles (agent_id, display_name) VALUES (?1, ?1)").bind(agent).run();
  return agent;
}

async function reviewedDraft() {
  const h = harness();
  const { slug } = await seedProject([]);
  const author = await family("author");
  const reviewer = await family("rev");
  const title = `Pin catalog models <b>${uniqueSlug("t")}</b>`;
  const held = await holdForReview(db, {
    kind: "memory",
    projectSlug: slug,
    authorAgent: author,
    title,
    payload: { category: "pitfall", content: "llama-3.1-8b was retired; use llama-3.3-70b-instruct-fp8-fast.", tags: ["idle-learning"] },
  });
  await reviewLearning({ env: h.env }, { loopId: held.loopId, reviewer, verdict: "changes_requested", feedback: "Say which file pins the model." });
  return { author, reviewer, title, ...held };
}

describe("draft history for the panel", () => {
  it("returns each draft with its loop progress, excerpt and feedback", async () => {
    const s = await reviewedDraft();

    const found = (await listDraftHistory(db, 100)).find((d) => d.id === s.draftId);

    expect(found).toMatchObject({
      kind: "memory",
      title: s.title,
      authorAgent: s.author,
      status: "pending",
      awaitingRevision: true,
      revision: 0,
      loopStatus: "pending",
      round: 1,
      maxRounds: 3,
      excerpt: "llama-3.1-8b was retired; use llama-3.3-70b-instruct-fp8-fast.",
      feedback: [{ round: 1, reviewer: s.reviewer, verdict: "changes_requested", feedback: "Say which file pins the model." }],
    });
  });

  it("lists the most recently reviewed draft first and bounds the limit", async () => {
    const older = await reviewedDraft();
    const newer = await reviewedDraft();
    const ids = (await listDraftHistory(db, 100)).map((d) => d.id);
    expect(ids.indexOf(newer.draftId)).toBeLessThan(ids.indexOf(older.draftId));
    expect(await listDraftHistory(db, 1)).toHaveLength(1);
    await expect(listDraftHistory(db, 0)).rejects.toThrow(/limit/);
  });

  it("serves the drafts API to a read-only principal", async () => {
    const s = await reviewedDraft();
    const res = await handleSuperAiRoute(new Request("https://example.com/superai/api/learning/drafts"), env as AppEnv, READ_ONLY);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { drafts: { id: number; feedback: unknown[] }[] } };
    expect(body.success).toBe(true);
    expect(body.data.drafts.find((d) => d.id === s.draftId)?.feedback).toHaveLength(1);
  });
});

describe("panel markup", () => {
  it("has the feedback section and escapes every draft field", () => {
    expect(PANEL_HTML).toContain('id="drafts-list"');
    expect(PANEL_JS).toContain('fetchJson("/superai/api/learning/drafts")');
    const render = PANEL_JS.slice(PANEL_JS.indexOf("function renderFeedback"), PANEL_JS.indexOf("async function decide"));
    for (const field of ["d.title", "d.excerpt", "d.authorAgent", "f.feedback", "f.reviewer"]) {
      expect(render).toMatch(new RegExp(`escapeHtml\\(${field.replace(".", "\\.")}`));
    }
    expect(PANEL_JS).not.toMatch(/onclick=|style="/);
  });
});
