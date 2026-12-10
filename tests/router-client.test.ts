import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recommendAgents } from "../src/services/rebalancer";
import { ROUTER_TIMEOUT_MS, suggestFromRouter } from "../src/services/router-client";

const TOKEN = "router-admin-token-0123456789abcdef0123";
const QUERY = { title: "Add login", kind: "build", weight: "heavy" } as const;

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeRouter(respond: (call: Call) => Promise<Response> | Response): { router: Fetcher; calls: Call[] } {
  const calls: Call[] = [];
  const router = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { url: String(input), init };
      calls.push(call);
      return respond(call);
    },
  } as unknown as Fetcher;
  return { router, calls };
}

const routed = (reviewer: unknown = { id: "codex-1", family: "codex", score: 1, reason: "x" }) => Response.json({
  dry_run: true,
  implementer: { id: "claude-1", family: "claude", score: 2, reason: "y" },
  review: { status: reviewer ? "assigned" : "queued", reviewer },
});

function captureWarnings(): () => string[] {
  const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => spy.mock.calls.map((args) => String(args[0]));
}

afterEach(() => vi.restoreAllMocks());

describe("suggestFromRouter", () => {
  it("asks the router with dry_run, the bearer token and a timeout signal", async () => {
    const { router, calls } = fakeRouter(() => routed());
    const result = await suggestFromRouter({ ROUTER: router, ROUTER_ADMIN_TOKEN: TOKEN }, QUERY);

    expect(result).toEqual({
      status: "ok",
      implementer: { id: "claude-1", family: "claude" },
      reviewer: { id: "codex-1", family: "codex" },
    });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toBe("/route");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(new Headers(calls[0]!.init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ ...QUERY, dry_run: true });
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    expect(ROUTER_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });

  it("accepts a queued review (no reviewer of another family yet)", async () => {
    const { router } = fakeRouter(() => routed(null));
    expect(await suggestFromRouter({ ROUTER: router, ROUTER_ADMIN_TOKEN: TOKEN }, QUERY)).toEqual({
      status: "ok", implementer: { id: "claude-1", family: "claude" }, reviewer: null,
    });
  });

  it.each([
    ["no binding", { ROUTER_ADMIN_TOKEN: TOKEN }],
    ["no token", { ROUTER: fakeRouter(() => routed()).router }],
  ])("reports not_configured with %s and never calls out", async (_label, routerEnv) => {
    const warnings = captureWarnings();
    expect(await suggestFromRouter(routerEnv, QUERY)).toEqual({ status: "unavailable", reason: "not_configured" });
    expect(warnings().join("\n")).toContain("not_configured");
  });

  it.each([
    ["timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError")), "timeout"],
    ["network error", () => Promise.reject(new TypeError("connection refused")), "error"],
    ["server error", () => new Response("boom", { status: 500 }), "error"],
    ["unauthorized", () => new Response(null, { status: 401 }), "error"],
    ["no agent", () => Response.json({ error: "No agent available for this task" }, { status: 503 }), "no_agent"],
    ["non-JSON body", () => new Response("<html>", { status: 200 }), "invalid_response"],
    ["missing implementer", () => Response.json({ dry_run: true, review: { reviewer: null } }), "invalid_response"],
    ["malformed reviewer", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { reviewer: { id: 3 } } }), "invalid_response"],
    ["assigned without a reviewer", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { status: "assigned", reviewer: null } }), "invalid_response"],
    ["queued with a reviewer", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { status: "queued", reviewer: { id: "b", family: "codex" } } }), "invalid_response"],
    ["review without status", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { reviewer: { id: "b", family: "codex" } } }), "invalid_response"],
    ["unknown review status", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { status: "maybe", reviewer: null } }), "invalid_response"],
    ["blank implementer id", () => Response.json({ dry_run: true, implementer: { id: "  ", family: "claude" }, review: { status: "queued", reviewer: null } }), "invalid_response"],
    ["blank reviewer family", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { status: "assigned", reviewer: { id: "b", family: " " } } }), "invalid_response"],
    ["same agent as implementer and reviewer", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { status: "assigned", reviewer: { id: "a", family: "codex" } } }), "invalid_response"],
    ["201 even with dry_run", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { status: "queued", reviewer: null } }, { status: 201 }), "invalid_response"],
    ["same-family pair", () => Response.json({ dry_run: true, implementer: { id: "a", family: "claude" }, review: { status: "assigned", reviewer: { id: "b", family: "claude" } } }), "invalid_response"],
    ["same family after normalization", () => Response.json({ dry_run: true, implementer: { id: "a", family: "codex" }, review: { status: "assigned", reviewer: { id: "b", family: " CODEX " } } }), "invalid_response"],
    ["a recorded route (201, no dry_run)", () => Response.json({ task_id: "t", implementer: { id: "a", family: "claude" }, review: { status: "queued", reviewer: null } }, { status: 201 }), "invalid_response"],
    ["200 without dry_run", () => Response.json({ implementer: { id: "a", family: "claude" }, review: { status: "queued", reviewer: null } }), "invalid_response"],
  ] as const)("falls back on %s and logs the reason without the token", async (_label, respond, reason) => {
    const warnings = captureWarnings();
    const { router } = fakeRouter(respond);
    expect(await suggestFromRouter({ ROUTER: router, ROUTER_ADMIN_TOKEN: TOKEN }, QUERY)).toEqual({ status: "unavailable", reason });
    const logged = warnings().join("\n");
    expect(logged).toContain(reason);
    expect(logged).not.toContain(TOKEN);
  });
});

describe("suggestFromRouter logging", () => {
  it("does not log the error name the binding chose", async () => {
    const warnings = captureWarnings();
    class LeakyError extends Error {
      override readonly name = "binding-detail-should-not-be-logged";
    }
    const { router } = fakeRouter(() => Promise.reject(new LeakyError("boom")));
    expect(await suggestFromRouter({ ROUTER: router, ROUTER_ADMIN_TOKEN: TOKEN }, QUERY)).toEqual({ status: "unavailable", reason: "error" });
    expect(warnings().join(" ")).not.toContain("binding-detail-should-not-be-logged");
  });
});

describe("suggestFromRouter deadline", () => {
  it("gives up after the deadline even when the body never finishes", async () => {
    vi.useFakeTimers();
    try {
      const warnings = captureWarnings();
      const stalled = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode("{")) });
      const { router } = fakeRouter(() => new Response(stalled, { status: 200, headers: { "Content-Type": "application/json" } }));
      const pending = suggestFromRouter({ ROUTER: router, ROUTER_ADMIN_TOKEN: TOKEN }, QUERY);
      await vi.advanceTimersByTimeAsync(ROUTER_TIMEOUT_MS + 1);
      expect(await pending).toEqual({ status: "unavailable", reason: "timeout" });
      expect(warnings().join(" ")).toContain("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after the deadline when the binding ignores the abort signal", async () => {
    vi.useFakeTimers();
    try {
      captureWarnings();
      const { router, calls } = fakeRouter(() => new Promise<Response>(() => {}));
      const pending = suggestFromRouter({ ROUTER: router, ROUTER_ADMIN_TOKEN: TOKEN }, QUERY);
      await vi.advanceTimersByTimeAsync(ROUTER_TIMEOUT_MS + 1);
      expect(await pending).toEqual({ status: "unavailable", reason: "timeout" });
      expect(calls[0]!.init?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("recommend_agents with the router", () => {
  it("keeps the current answer when router is not asked, even with the binding", async () => {
    const { router, calls } = fakeRouter(() => routed());
    const result = await recommendAgents({ ...env, ROUTER: router, ROUTER_ADMIN_TOKEN: TOKEN }, { capability: "build", weight: "heavy" });
    expect(Array.isArray(result)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("adds the router suggestion next to the local ranking", async () => {
    const { router, calls } = fakeRouter(() => routed());
    const local = await recommendAgents(env, { capability: "build", weight: "heavy" });
    const result = await recommendAgents(
      { ...env, ROUTER: router, ROUTER_ADMIN_TOKEN: TOKEN },
      { capability: "build", weight: "heavy", router: true, title: "Add login" },
    );
    expect(result).toEqual({
      candidates: local,
      router: { status: "ok", implementer: { id: "claude-1", family: "claude" }, reviewer: { id: "codex-1", family: "codex" } },
    });
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ title: "Add login", kind: "build", weight: "heavy", dry_run: true });
  });

  it("returns the local ranking with the reason when the router is not configured", async () => {
    captureWarnings();
    const local = await recommendAgents(env, { capability: "review" });
    expect(await recommendAgents(env, { capability: "review", router: true })).toEqual({
      candidates: local, router: { status: "unavailable", reason: "not_configured" },
    });
  });

  it("rejects a non-boolean router flag and an empty title", async () => {
    await expect(recommendAgents(env, { capability: "build", router: "yes" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(recommendAgents(env, { capability: "build", router: true, title: "  " })).rejects.toMatchObject({ code: "invalid_input" });
  });
});
