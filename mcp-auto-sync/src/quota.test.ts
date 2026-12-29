import assert from "node:assert/strict";
import { test } from "node:test";
import { detectQuota, RATE_FALLBACK_MS, RESET_MARGIN_MS, USAGE_FALLBACK_MS } from "./quota.ts";

/** MAX_COOLDOWN_MS in src/services/quota-exhausted.ts. */
const SERVER_LIMIT_MS = 31 * 24 * 60 * 60 * 1000;
// Local wall clock, because the CLIs print the reset in the machine's own time zone.
const NOW = new Date(2026, 11, 28, 13, 0, 0).getTime();
const at = (day: number, hour: number, minute = 0, month = 11, year = 2026) => new Date(year, month, day, hour, minute).getTime() + RESET_MARGIN_MS;
const codex = (message: string, code = 1) => detectQuota("codex", { code, stdout: JSON.stringify({ type: "turn.failed", error: { message } }), stderr: "" }, NOW);
const claude = (result: string, isError = true, code = 1) =>
  detectQuota("claude", { code, stdout: JSON.stringify({ type: "result", is_error: isError, result }), stderr: "" }, NOW);

test("reads the reset from the message Codex really printed", () => {
  const stderr = "ERROR: You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 1:22 PM.";
  assert.deepEqual(detectQuota("codex", { code: 1, stdout: "", stderr }, NOW), { kind: "usage", cooldownUntil: at(28, 13, 22) });
});

test("reads each reset format", () => {
  const cases: [string, number][] = [
    ["You've hit your usage limit. Try again at 9:00 AM.", at(29, 9)], // already past today
    ["You've hit your usage limit. Try again at Jan 3rd, 2027 3:45 PM.", at(3, 15, 45, 0, 2027)],
    ["You've hit your usage limit. Try again in 2 days 3 hours 5 minutes.", NOW + (51 * 60 + 5) * 60_000 + RESET_MARGIN_MS],
    ["Rate limit reached. Please try again in 20s.", NOW + 20_000 + RESET_MARGIN_MS],
    ["quota exceeded, resets 2026-12-28T20:00:00Z", Date.UTC(2026, 11, 28, 20) + RESET_MARGIN_MS],
  ];
  for (const [message, expected] of cases) assert.equal(codex(message)?.cooldownUntil, expected, message);
});

test("reads the Claude formats, including the time zone", () => {
  const epoch = Math.floor(NOW / 1000) + 7200;
  assert.equal(claude(`Claude AI usage limit reached|${epoch}`)?.cooldownUntil, epoch * 1000 + RESET_MARGIN_MS);
  const now = Date.UTC(2026, 11, 28, 12);
  const read = (text: string) => detectQuota("claude", { code: 1, stdout: JSON.stringify({ is_error: true, result: text }), stderr: "" }, now)?.cooldownUntil;
  assert.equal(read("You've hit your session limit · resets 3pm (America/Sao_Paulo)"), Date.UTC(2026, 11, 28, 18) + RESET_MARGIN_MS);
  assert.equal(read("You've hit your weekly limit · resets Jan 2, 3pm (UTC)"), Date.UTC(2027, 0, 2, 15) + RESET_MARGIN_MS);
});

test("a reset time that has just passed means now, not tomorrow", () => {
  assert.equal(codex("You've hit your usage limit. Try again at 12:58 PM.")?.cooldownUntil, NOW + RESET_MARGIN_MS);
});

test("falls back when the reset is missing or invalid, and stays inside the server limit", () => {
  assert.deepEqual(codex("You've hit your usage limit."), { kind: "usage", cooldownUntil: NOW + USAGE_FALLBACK_MS });
  assert.deepEqual(codex("429 Too Many Requests"), { kind: "rate", cooldownUntil: NOW + RATE_FALLBACK_MS });
  assert.equal(codex("You've hit your usage limit. Try again at 99:99 PM.")?.cooldownUntil, NOW + USAGE_FALLBACK_MS);
  assert.ok((codex("You've hit your usage limit. Try again in 90 days.")?.cooldownUntil ?? Infinity) < NOW + SERVER_LIMIT_MS);
});

test("a monthly quota without a date resets with the calendar month", () => {
  // Printed by Copilot CLI 1.0.126.
  const stderr = "You have exceeded your monthly quota (Request ID: F48A:10F013)";
  assert.deepEqual(detectQuota("copilot", { code: 1, stdout: "", stderr }, NOW), { kind: "usage", cooldownUntil: Date.UTC(2027, 0, 1) + RESET_MARGIN_MS });
});

test("keeps a monthly reset 31 days away, inside what the server accepts", () => {
  const read = (now: number) => detectQuota("copilot", { code: 1, stdout: "", stderr: "You have exceeded your monthly quota" }, now)!.cooldownUntil;
  const reset = Date.UTC(2027, 0, 1);
  assert.equal(read(Date.UTC(2026, 11, 1, 1)), reset + RESET_MARGIN_MS); // 30 days and 23 hours before
  // In the month's first minutes the server limit cuts the wait short, by minutes and not by a day.
  const firstInstant = Date.UTC(2026, 11, 1);
  assert.ok(read(firstInstant) < firstInstant + SERVER_LIMIT_MS);
  assert.ok(read(firstInstant) >= reset - 5 * 60_000);
});

test("does not mistake the agent's own text for a quota failure", () => {
  assert.equal(claude("Implemented the usage limit reached handling and the 429 rate limit test.", false, 0), null);
  assert.equal(codex("You've hit your usage limit.", 0), null); // the CLI recovered and finished
  const chatter = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "The usage limit reached path is covered" } });
  assert.equal(detectQuota("codex", { code: 1, stdout: chatter, stderr: "ERROR: stream disconnected" }, NOW), null);
});

test("other failures are not quota failures", () => {
  assert.equal(codex("The model is not supported when using Codex with a ChatGPT account."), null);
  assert.equal(detectQuota("copilot", { code: 1, stdout: "", stderr: "Error: not authenticated" }, NOW), null);
  assert.equal(detectQuota("copilot", { code: 1, stdout: "", stderr: "Error: quota exceeded" }, NOW)?.kind, "usage");
});
