import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth";
import type { AppEnv } from "../src/env";
import { handleSuperAiRoute } from "../src/superai/routes";

function makeMockEnv(): AppEnv {
  const db = {
    prepare(sql: string) {
      return {
        bind(..._args: unknown[]) {
          return {
            async first() {
              if (sql.includes("UPDATE review_loops")) {
                return { id: 1, target_type: "skill", target_id: "10", round: 3, max_rounds: 3, status: "approved", author_agent: "hermes" };
              }
              if (sql.includes("INSERT INTO external_sources")) {
                return { id: 1, name: "Docs", url: "https://example.com", kind: "docs", enabled: 1 };
              }
              return null;
            },
            async all() {
              return { results: [] };
            },
          };
        },
        async all() {
          if (sql.includes("agent_budgets")) {
            return {
              results: [
                { agent_id: "hermes", daily_token_limit: 10000, tokens_used_today: 250, reset_at: 0, paused: 0 },
              ],
            };
          }
          if (sql.includes("learning_cycles")) {
            return {
              results: [
                { id: 1, started_at: 1000, finished_at: 1005, mode: "idle_learning", agent_id: "hermes", provider: "workers_ai", tokens_used: 120, result_summary: "ok" },
              ],
            };
          }
          return { results: [] };
        },
      };
    },
  } as unknown as D1Database;

  return {
    DB: db,
    VECTORIZE: {} as VectorizeIndex,
    AI: {} as Ai,
  } as unknown as AppEnv;
}

const OPERATOR: Principal = { kind: "bearer" };
const READ_ONLY: Principal = { kind: "read_only_bearer" };

describe("superai routes", () => {
  it("serves the authenticated HTML panel", async () => {
    const res = await handleSuperAiRoute(new Request("https://example.com/superai"), makeMockEnv(), OPERATOR);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Super AI Model");
  });

  it("returns agents status and budgets", async () => {
    const res = await handleSuperAiRoute(new Request("https://example.com/superai/api/agents/status"), makeMockEnv(), READ_ONLY);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { agents: Array<{ agentId: string }> } };
    expect(body.success).toBe(true);
    expect(body.data.agents[0]?.agentId).toBe("hermes");
  });

  it("rejects write routes for read_only_bearer", async () => {
    const res = await handleSuperAiRoute(
      new Request("https://example.com/superai/api/learning/review/1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approved" }),
      }),
      makeMockEnv(),
      READ_ONLY,
    );
    expect(res.status).toBe(403);
  });

  it("allows operator to approve escalated review loop", async () => {
    const res = await handleSuperAiRoute(
      new Request("https://example.com/superai/api/learning/review/1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approved" }),
      }),
      makeMockEnv(),
      OPERATOR,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { decidedBy: string; decision: string } };
    expect(body.success).toBe(true);
    expect(body.data.decidedBy).toBe("operator");
    expect(body.data.decision).toBe("approved");
  });
});
