import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { pipelineFailures } from "../src/services/pipeline-failures";

const now = Date.UTC(2026, 11, 24, 9, 17);
const HOUR = 3_600_000;
const QUOTA = "4006: you have used up your daily free allocation of 10,000 neurons, please upgrade";

const run = (trigger: "manual" | "webhook", status: string, error: string | null = null, sha = "a".repeat(40)) =>
  env.DB.prepare(`INSERT INTO sync_runs ("trigger", commit_sha, status, error_message, started_at, finished_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)`)
    .bind(trigger, sha, status, error, now - HOUR)
    .run();
const scan = (outcome: string | null, detail: string | null, startedAt = now - 6 * HOUR) =>
  env.DB.prepare("INSERT INTO skill_scans (agent_id, started_at, outcome, detail) VALUES ('hermes', ?1, ?2, ?3)").bind(startedAt, outcome, detail).run();

describe("pipeline failures", () => {
  beforeEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM sync_runs"), env.DB.prepare("DELETE FROM skill_scans")]);
  });

  it("reports nothing without failures", async () => {
    expect(await pipelineFailures(env, now)).toEqual({ indexing: null, skillScan: null });
    await run("webhook", "done");
    await run("webhook", "running");
    await scan("no_need", "no repeated problem without a skill");
    expect(await pipelineFailures(env, now)).toEqual({ indexing: null, skillScan: null });
  });

  it("keeps a failed index run until a manual reindex succeeds, whatever the later webhook runs do", async () => {
    await run("webhook", "error", "boom");
    await run("webhook", "error", QUOTA, "b".repeat(40));
    await run("webhook", "done");
    await run("manual", "running");
    expect((await pipelineFailures(env, now)).indexing).toEqual({
      failedRuns: 2,
      lastCommitSha: "b".repeat(40),
      lastFailedAt: now - HOUR,
      reason: "workers_ai_quota",
    });
    await run("manual", "done");
    expect((await pipelineFailures(env, now)).indexing).toBeNull();
    await run("webhook", "error", "secret-value in a server answer");
    const after = await pipelineFailures(env, now);
    expect(after.indexing).toMatchObject({ failedRuns: 1, reason: "other" });
    expect(JSON.stringify(after)).not.toContain("secret-value");
  });

  it("reports the latest skill scan when it failed or was interrupted", async () => {
    await scan("failed", "LlmUnavailableError");
    expect((await pipelineFailures(env, now)).skillScan).toEqual({ startedAt: now - 6 * HOUR, reason: "models_unavailable" });
    await scan(null, null, now - 60_000); // still running: the failure before it stands
    expect((await pipelineFailures(env, now)).skillScan?.reason).toBe("models_unavailable");
    expect((await pipelineFailures(env, now + 2 * HOUR)).skillScan).toEqual({ startedAt: now - 60_000, reason: "interrupted" });
    await scan("failed", "interrupted");
    expect((await pipelineFailures(env, now)).skillScan?.reason).toBe("interrupted");
    await scan("failed", "TypeError");
    expect((await pipelineFailures(env, now)).skillScan?.reason).toBe("other");
    await scan("unchanged", "same evidence as the last scan");
    expect((await pipelineFailures(env, now)).skillScan).toBeNull();
  });
});
