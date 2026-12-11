import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth";
import { enforceRateLimit, rateLimitKey } from "../src/rate-limit";

const allow: RateLimit = { limit: async () => ({ success: true }) };

describe("rateLimitKey", () => {
  it.each<[Principal, string]>([
    [{ kind: "bearer" }, "operator"],
    [{ kind: "read_only_bearer" }, "read_only"],
    [{ kind: "agent_bearer", agent: "codex" }, "agent:codex"],
    [{ kind: "access_service_token", clientId: "abc.access" }, "service:abc.access"],
    [{ kind: "access_user", email: "someone@example.com" }, "access_user"],
  ])("keys %o as %s, never with a personal address", (principal, key) => {
    expect(rateLimitKey(principal)).toBe(key);
    expect(rateLimitKey(principal)).not.toContain("@");
  });
});

describe("enforceRateLimit", () => {
  it("lets the request through while the budget lasts", async () => {
    expect(await enforceRateLimit(allow, { kind: "bearer" })).toBeNull();
  });

  it("returns a JSON 429 once the budget is spent", async () => {
    const res = await enforceRateLimit({ limit: async () => ({ success: false }) }, { kind: "agent_bearer", agent: "claude" });
    expect(res?.status).toBe(429);
    expect(res?.headers.get("Retry-After")).toBe("60");
    expect(await res?.json()).toEqual({ success: false, data: null, error: "rate_limited" });
  });

  it("lets the request through when the limiter itself fails (authentication already decided access)", async () => {
    const broken: RateLimit = {
      limit: async () => {
        throw new Error("limiter unavailable");
      },
    };
    expect(await enforceRateLimit(broken, { kind: "bearer" })).toBeNull();
  });
});
