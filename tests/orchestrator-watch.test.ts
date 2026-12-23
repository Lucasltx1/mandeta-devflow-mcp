import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { listOperatorNotices } from "../src/services/operator-notices";
import { fetchOrchestratorStatus, orchestratorConfig, type StatusFetcher } from "../src/services/orchestrator-client";
import {
  MAX_ATTEMPTS, NOTICE_DATABASE, NOTICE_SWEEP, NOTICE_UNAVAILABLE, RETRY_PAUSE_MS, SWEEP_PAUSE_MS, WATCH_BUDGET_MS, watchOrchestrator, type WatchEnv,
} from "../src/services/orchestrator-watch";
import { configureAgentProfile } from "../src/services/rebalancer";
import { SUPER_AI_CRON } from "../src/superai/cycle";

const TOKEN = "t0ken-".repeat(8);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOON = 20_000 * DAY + DAY / 2;
const watchEnv: WatchEnv = { DB: env.DB, ORCHESTRATOR_URL: "https://orchestrator.example", ORCHESTRATOR_AUTH_TOKEN: TOKEN };

type Sweep = "succeeded" | "partial_failure" | "failed" | "skipped_locked" | null;
const status = (sweep: Sweep = "succeeded", bytes = 8_000_000, days: number | null = 7) => ({
  database_size_bytes: bytes,
  checkpoint_schema_size_bytes: 1000,
  retention: {
    days,
    last_sweep: sweep === null ? null : {
      status: sweep, started_at: "2026-12-22T14:00:00Z", finished_at: "2026-12-22T14:00:01Z", threads_pruned: 0, thread_failures: 0, error_code: null,
    },
  },
});
const json = (body: unknown, code = 200) => () => Response.json(body, { status: code });
const refuse = (): Response => { throw new TypeError(`connection failed with Bearer ${TOKEN}`); };

/** Answers in order; the last answer repeats. */
function service(...answers: (() => Response)[]) {
  return vi.fn<StatusFetcher>(async () => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer === undefined) throw new Error("no answer");
    return answer();
  });
}

const sleep = vi.fn(async (_ms: number) => undefined);
const check = (fetcher: StatusFetcher, day = 0, on = watchEnv) => watchOrchestrator(on, { fetcher, sleep, now: () => NOON + day * DAY });
const open = async () => (await listOperatorNotices(env)).filter((n) => n.resolvedAt === null).map((n) => n.kind).sort();

function captureLogs(): string[] {
  const lines: string[] = [];
  for (const level of ["debug", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((line) => { lines.push(String(line)); });
  return lines;
}

beforeEach(async () => {
  sleep.mockClear();
  await env.DB.batch([env.DB.prepare("DELETE FROM operator_notices"), env.DB.prepare("DELETE FROM job_leases")]);
});
afterEach(() => vi.restoreAllMocks());

describe("once a day", () => {
  it("skips the later ticks of the day and runs again the next day", async () => {
    const fetcher = service(json(status()));
    expect(await check(fetcher)).toBe("checked");
    expect(await watchOrchestrator(watchEnv, { fetcher, sleep, now: () => 20_001 * DAY - 1 })).toBe("already_checked");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await watchOrchestrator(watchEnv, { fetcher, sleep, now: () => 20_001 * DAY })).toBe("checked");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("runs once when several ticks overlap, even if the service is down", async () => {
    const fetcher = service(refuse);
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => check(fetcher)));
    expect(outcomes.sort()).toEqual([...Array<string>(4).fill("already_checked"), "unavailable"]);
    expect(fetcher).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });
});

describe("configuration", () => {
  it.each([{ ORCHESTRATOR_URL: undefined }, { ORCHESTRATOR_AUTH_TOKEN: undefined }, { ORCHESTRATOR_AUTH_TOKEN: "" }])("is off without %o, and says so in the log", async (missing) => {
    const lines = captureLogs();
    const fetcher = service(json(status()));
    expect(await check(fetcher, 0, { ...watchEnv, ...missing } as WatchEnv)).toBe("disabled");
    expect(fetcher).not.toHaveBeenCalled();
    expect(lines.join()).toContain("orchestrator.watch.disabled");
  });

  it.each(["http://orchestrator.example", "https://user:pw@orchestrator.example", "https://orchestrator.example/api", "https://orchestrator.example/?a=1", "nonsense"])("refuses the address %s", (url) => {
    expect(() => orchestratorConfig({ ...watchEnv, ORCHESTRATOR_URL: url })).toThrow(/https origin/);
  });

  it.each(["short", `${TOKEN}\n`, `${TOKEN} x`])("refuses a malformed token without repeating it", (token) => {
    expect(() => orchestratorConfig({ ...watchEnv, ORCHESTRATOR_AUTH_TOKEN: token })).toThrow(/^ORCHESTRATOR_AUTH_TOKEN must have at least 32 printable characters and no spaces$/);
  });

  it.each([["09:00", 9 * HOUR, 1], ["09:30", 9.5 * HOUR, 1], ["08:30", 8.5 * HOUR, 0], ["10:00", 10 * HOUR, 0]])("at %s UTC the scheduled handler of a Worker without the secret logs that it is off or does nothing", async (_time, offset, times) => {
    await configureAgentProfile(env, { agent_id: "hermes", display_name: "Hermes", capabilities: ["docs"] });
    const lines = captureLogs();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: SUPER_AI_CRON, scheduledTime: 20_000 * DAY + offset }), env as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(lines.filter((line) => line.includes("orchestrator.watch.disabled"))).toHaveLength(times);
  });
});

describe("request", () => {
  const config = { statusUrl: "https://orchestrator.example/status", token: TOKEN };

  it("sends the bearer to /status", async () => {
    const fetcher = service(json(status()));
    await check(fetcher);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe(config.statusUrl);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(new Request(config.statusUrl, init as RequestInit).redirect).toBe("error");
  });

  it("lets the runtime refuse a redirect, so the bearer stays on its host", async () => {
    const { REDIRECTOR } = env as unknown as { REDIRECTOR: Fetcher };
    const redirected = vi.fn<StatusFetcher>((url, init) => REDIRECTOR.fetch(url, init));
    expect((await REDIRECTOR.fetch(config.statusUrl, { redirect: "manual" })).status).toBe(302);
    expect(await fetchOrchestratorStatus(config, redirected)).toEqual({ ok: false, reason: "unreachable", httpStatus: null });
    expect(redirected).toHaveBeenCalledTimes(1);
  });

  it.each([
    [refuse, "unreachable", null],
    [() => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }), "http_error", 302],
    [json({ error: "unauthorized" }, 401), "unauthorized", 401],
    [json({ error: "database_unavailable" }, 503), "database_unavailable", 503],
    [json({ error: "status_busy" }, 503), "status_busy", 503],
    [() => new Response("<html>Service suspended</html>", { status: 503 }), "http_error", 503],
    [() => new Response("not json"), "invalid_response", 200],
    [json({ ...status(), database_size_bytes: "8" }), "invalid_response", 200],
  ])("classifies a failure (%#)", async (answer, reason, httpStatus) => {
    expect(await fetchOrchestratorStatus(config, service(answer))).toEqual({ ok: false, reason, httpStatus });
  });

  it("reports a timeout, also when only the body stalls", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    expect(await fetchOrchestratorStatus(config, service(refuse))).toEqual({ ok: false, reason: "timeout", httpStatus: null });
    expect(await fetchOrchestratorStatus(config, service(() => new Response("{")))).toEqual({ ok: false, reason: "timeout", httpStatus: 200 });
  });
});

describe("a service that is starting", () => {
  it("is asked again until it answers", async () => {
    const fetcher = service(refuse, json({ error: "database_unavailable" }, 503), json(status()));
    expect(await check(fetcher)).toBe("checked");
    expect(sleep.mock.calls).toEqual([[RETRY_PAUSE_MS], [RETRY_PAUSE_MS]]);
    expect(await open()).toEqual([]);
  });

  it("is asked again until its first sweep ends", async () => {
    expect(await check(service(json(status(null)), json(status(null)), json(status("failed"))))).toBe("checked");
    expect(await open()).toEqual([NOTICE_SWEEP]);
  });

  it.each<[string, () => Response, number]>([
    ["stops answering", refuse, 1 + MAX_ATTEMPTS],
    ["refuses the token", json({ error: "unauthorized" }, 401), 2],
  ])("is unavailable when it answers once and then %s, and the answer still counts for the database", async (_what, then, calls) => {
    await check(service(refuse), 0);
    const fetcher = service(json(status(null, 450_000_000)), then);
    expect(await check(fetcher, 1)).toBe("unavailable");
    expect(fetcher).toHaveBeenCalledTimes(calls);
    expect(await open()).toEqual([NOTICE_DATABASE, NOTICE_UNAVAILABLE]);
    const notices = await listOperatorNotices(env);
    expect(notices.find((n) => n.kind === NOTICE_UNAVAILABLE)).toMatchObject({ openedAt: NOON, updatedAt: NOON + DAY });
  });

  it("starts counting failures again after each answer", async () => {
    const failures = Array.from({ length: MAX_ATTEMPTS - 1 }, () => refuse);
    const fetcher = service(...failures, json(status(null)), ...failures, json(status()));
    expect(await check(fetcher)).toBe("checked");
    expect(fetcher).toHaveBeenCalledTimes(2 * MAX_ATTEMPTS);
    expect(await open()).toEqual([]);
  });

  /** A clock that only the pauses move, and a first sweep that ends with `result` at `endsAfter`. */
  function slowSweep(endsAfter: number, result: Sweep) {
    let elapsed = 0;
    const fetcher = vi.fn<StatusFetcher>(async () => Response.json(status(elapsed >= endsAfter ? result : null)));
    const deps = { fetcher, now: () => NOON + elapsed, sleep: async (ms: number) => { elapsed += ms; } };
    return { fetcher, run: () => watchOrchestrator(watchEnv, deps), elapsed: () => elapsed };
  }

  it.each<[number, Sweep, string[]]>([
    [120_000, "failed", [NOTICE_SWEEP]],
    [120_000, "succeeded", []],
    [WATCH_BUDGET_MS, "failed", [NOTICE_SWEEP]],
  ])("waits for a first sweep that takes %i ms and ends as %s", async (endsAfter, result, notices) => {
    const slow = slowSweep(endsAfter, result);
    expect(await slow.run()).toBe("checked");
    expect(slow.elapsed()).toBe(endsAfter);
    expect(await open()).toEqual(notices);
  });

  it("warns about a first sweep that never ends, within the time and requests of one invocation", async () => {
    const slow = slowSweep(Number.POSITIVE_INFINITY, "failed");
    expect(await slow.run()).toBe("checked");
    expect(slow.elapsed()).toBeLessThanOrEqual(WATCH_BUDGET_MS);
    expect(slow.fetcher).toHaveBeenCalledTimes(1 + WATCH_BUDGET_MS / SWEEP_PAUSE_MS);
    const notices = await listOperatorNotices(env);
    expect(notices).toMatchObject([{ kind: NOTICE_SWEEP, resolvedAt: null }]);
    expect(notices[0]?.message).toContain("não informou o resultado");
  });

  it("is not asked again about a sweep when retention is off, nor after refusing the token", async () => {
    const noRetention = service(json(status(null, 1, null)));
    await check(noRetention);
    expect(noRetention).toHaveBeenCalledTimes(1);
    const refused = service(json({ error: "unauthorized" }, 401));
    expect(await check(refused, 1)).toBe("unavailable");
    expect(refused).toHaveBeenCalledTimes(1);
  });
});

describe("notices", () => {
  it.each<[string, () => Response, () => Response]>([
    [NOTICE_UNAVAILABLE, refuse, json(status())],
    [NOTICE_SWEEP, json(status("failed")), json(status())],
    [NOTICE_SWEEP, json(status("partial_failure")), json(status())],
    [NOTICE_SWEEP, json(status("failed")), json(status(null, 1, null))],
    [NOTICE_DATABASE, json(status("succeeded", 400_000_001)), json(status("succeeded", 400_000_000))],
  ])("%s opens once, stays open and is resolved (%#)", async (kind, bad, good) => {
    await check(service(bad), 0);
    await check(service(bad), 1);
    expect(await listOperatorNotices(env)).toEqual([
      { kind, message: expect.stringContaining("infra/README.md"), openedAt: NOON, updatedAt: NOON + DAY, resolvedAt: null },
    ]);
    await check(service(good), 2);
    expect(await listOperatorNotices(env)).toMatchObject([{ kind, openedAt: NOON, resolvedAt: NOON + 2 * DAY }]);
    await check(service(good), 3);
    expect(await listOperatorNotices(env)).toMatchObject([{ kind, resolvedAt: NOON + 2 * DAY }]);
    await check(service(bad), 4);
    expect(await listOperatorNotices(env)).toMatchObject([{ kind, openedAt: NOON + 4 * DAY, resolvedAt: null }]);
  });

  it("opens one per condition", async () => {
    await check(service(json(status("failed", 450_000_000))));
    expect(await open()).toEqual([NOTICE_DATABASE, NOTICE_SWEEP]);
  });

  it("does not resolve what it could not see", async () => {
    await check(service(json(status("failed", 450_000_000))));
    await check(service(refuse), 1);
    expect(await open()).toEqual([NOTICE_DATABASE, NOTICE_SWEEP, NOTICE_UNAVAILABLE]);
    await check(service(json(status("skipped_locked"))), 2);
    expect(await open()).toEqual([NOTICE_SWEEP]);
  });

  it("points to Supabase when the service is down, and to the token when it was refused", async () => {
    await check(service(refuse));
    expect((await listOperatorNotices(env))[0]?.message).toContain("Supabase pode estar pausado");
    await check(service(json({}, 401)), 1);
    const [notice] = await listOperatorNotices(env);
    expect(notice?.message).toContain("ORCHESTRATOR_AUTH_TOKEN");
    expect(notice?.message).not.toContain("Supabase");
  });

  it("never carries the token or the text of the service", async () => {
    const lines = captureLogs();
    const answers = [refuse, () => new Response(`leak ${TOKEN}`, { status: 500 }), json({ error: `leak ${TOKEN}` }, 503), () => new Response(`leak ${TOKEN}`)];
    for (const [day, answer] of answers.entries()) {
      await check(service(answer), day);
      expect(JSON.stringify(await listOperatorNotices(env))).not.toMatch(/leak|t0ken/);
    }
    expect(lines.length).toBeGreaterThanOrEqual(answers.length);
    expect(lines.join("\n")).not.toMatch(/leak|t0ken/);
  });
});
