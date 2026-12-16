import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "../src/auth";
import type { AppEnv } from "../src/env";
import { handleSuperAiRoute, PANEL_JS } from "../src/superai/routes";

const OPERATOR: Principal = { kind: "bearer" };
const READ_ONLY: Principal = { kind: "read_only_bearer" };
const HERMES: Principal = { kind: "agent_bearer", agent: "hermes" };

async function seedEscalatedLoop(db: D1Database, targetId: string): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO review_loops (target_type, target_id, round, max_rounds, status, author_agent, reviewers_json)
       VALUES ('skill', ?1, 3, 3, 'escalated', 'hermes', '["claude"]')
       RETURNING id`,
    )
    .bind(targetId)
    .first<{ id: number }>();
  if (row === null) throw new Error("failed to seed review_loops");
  return row.id;
}

describe("superai routes (real D1)", () => {
  beforeAll(async () => {
    await env.DB.prepare("DELETE FROM review_loops").run();
    await env.DB.prepare("DELETE FROM external_sources").run();
  });

  it("serves the authenticated HTML panel with CSP and nosniff", async () => {
    const res = await handleSuperAiRoute(new Request("https://example.com/superai"), env as AppEnv, OPERATOR);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(PANEL_JS).toContain("escapeHtml");
    // CSP forbids inline handlers and inline style attributes in generated markup.
    expect(PANEL_JS).not.toMatch(/onclick=|style="/);
  });

  it("refuses agent_bearer and read_only_bearer on operator review decision", async () => {
    const loopId = await seedEscalatedLoop(env.DB, "skill-auth-check");
    for (const principal of [READ_ONLY, HERMES]) {
      const res = await handleSuperAiRoute(
        new Request(`https://example.com/superai/api/learning/review/${loopId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        }),
        env as AppEnv,
        principal,
      );
      expect(res.status).toBe(403);
    }
  });

  it("persists operator decision and returns 404 on non-escalated loop", async () => {
    const loopId = await seedEscalatedLoop(env.DB, "skill-operator-ok");
    const res = await handleSuperAiRoute(
      new Request(`https://example.com/superai/api/learning/review/${loopId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approved" }),
      }),
      env as AppEnv,
      OPERATOR,
    );
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT status, reviewers_json FROM review_loops WHERE id = ?1")
      .bind(loopId)
      .first<{ status: string; reviewers_json: string }>();
    expect(row?.status).toBe("approved");
    expect(row?.reviewers_json).toContain("operator");

    // Second attempt on already-approved loop -> 404
    const res2 = await handleSuperAiRoute(
      new Request(`https://example.com/superai/api/learning/review/${loopId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "rejected" }),
      }),
      env as AppEnv,
      OPERATOR,
    );
    expect(res2.status).toBe(404);
  });

  it("validates external sources via Scout and returns 409 on duplicate", async () => {
    const bad = await handleSuperAiRoute(
      new Request("https://example.com/superai/api/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Local", url: "http://127.0.0.1/feed", kind: "rss" }),
      }),
      env as AppEnv,
      OPERATOR,
    );
    expect(bad.status).toBe(400);

    const ok = await handleSuperAiRoute(
      new Request("https://example.com/superai/api/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "CF Blog", url: "https://blog.cloudflare.com/rss/", kind: "rss" }),
      }),
      env as AppEnv,
      OPERATOR,
    );
    expect(ok.status).toBe(201);

    const dup = await handleSuperAiRoute(
      new Request("https://example.com/superai/api/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "CF Blog", url: "https://blog.cloudflare.com/rss/", kind: "rss" }),
      }),
      env as AppEnv,
      OPERATOR,
    );
    expect(dup.status).toBe(409);
  });

  it("returns 404 for unknown /superai paths", async () => {
    const res = await handleSuperAiRoute(new Request("https://example.com/superai/unknown"), env as AppEnv, OPERATOR);
    expect(res.status).toBe(404);
  });
});
