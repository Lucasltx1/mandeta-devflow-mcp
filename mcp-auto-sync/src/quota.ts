/** Decides whether a CLI failed because its quota ran out, and when that quota resets. */
import type { CliResult } from "./clis.ts";

/** What a finished CLI left behind. */
export type CliOutput = Pick<CliResult, "code" | "stdout" | "stderr">;

export interface QuotaFailure {
  readonly kind: "usage" | "rate";
  readonly cooldownUntil: number;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** The server refuses anything beyond 31 days, the longest monthly quota; a few minutes less absorb clock differences. */
const MAX_COOLDOWN_MS = 31 * DAY - 5 * MINUTE;
/** Providers print the reset rounded to the minute. */
export const RESET_MARGIN_MS = MINUTE;
export const USAGE_FALLBACK_MS = 60 * MINUTE;
export const RATE_FALLBACK_MS = 15 * MINUTE;
/** A clock time this recent is a reset that has just happened, not the same time tomorrow. */
const JUST_PASSED_MS = 10 * MINUTE;
const STDERR_TAIL = 4_000;

const USAGE = /usage limit|hit your .{0,20}limit|quota|premium requests? (?:limit|exhausted)|credit balance/i;
const RATE = /rate.?limit|too many requests|\b429\b/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const UNIT_MS: Readonly<Record<string, number>> = { d: DAY, h: 60 * MINUTE, m: MINUTE, s: 1_000 };

function parseJson(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? value as Record<string, unknown> : null;
  } catch {
    return null; // not a JSON line: CLIs mix plain text with events
  }
}

function codexErrors(stdout: string): string[] {
  return stdout.split("\n").flatMap(line => {
    const event = parseJson(line);
    if (event?.type !== "error" && event?.type !== "turn.failed") return [];
    const message = event.message ?? (event.error as { message?: unknown } | undefined)?.message;
    return typeof message === "string" ? [message] : [];
  });
}

/** Only what the CLI itself reports as an error: the agent's own text may discuss quotas. */
function failureText(family: string, result: CliOutput): string | null {
  if (family === "claude") {
    const final = parseJson(result.stdout.trim().split("\n").at(-1) ?? "");
    if (final?.is_error === true) return String(final.result ?? "");
    if (final !== null) return null;
  }
  if (result.code === 0) return null;
  if (family === "codex") {
    return [...codexErrors(result.stdout), ...result.stderr.split("\n").filter(line => /^\s*ERROR:/.test(line))].join("\n");
  }
  return result.stderr.slice(-STDERR_TAIL);
}

/** Wall clock of `ms` in `zone` (the machine's own zone when undefined). */
function wallClock(ms: number, zone: string | undefined): [number, number, number, number, number] {
  if (zone === undefined) {
    const d = new Date(ms);
    return [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()];
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
  }).formatToParts(ms);
  const read = (type: string) => Number(parts.find(part => part.type === type)?.value);
  return [read("year"), read("month") - 1, read("day"), read("hour"), read("minute")];
}

function fromWallClock(year: number, month: number, day: number, hour: number, minute: number, zone: string | undefined): number {
  if (zone === undefined) return new Date(year, month, day, hour, minute).getTime();
  const target = Date.UTC(year, month, day, hour, minute);
  let ms = target;
  for (let i = 0; i < 2; i += 1) ms += target - Date.UTC(...wallClock(ms, zone)); // twice: the offset may change near DST
  return ms;
}

function clockReset(text: string, now: number): number | null {
  const match = /(?:\bat|\bresets?)\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([\w/+-]+)\))?/i.exec(text);
  if (match === null) return null;
  const [, monthName, dayText, yearText, hourText, minuteText = "0", meridiem, zone] = match;
  const hour12 = Number(hourText), minute = Number(minuteText);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
  const hour = hour12 % 12 + (meridiem!.toLowerCase() === "pm" ? 12 : 0);
  const [year, month, day] = wallClock(now, zone);
  if (monthName === undefined) {
    const today = fromWallClock(year, month, day, hour, minute, zone);
    return today >= now - JUST_PASSED_MS ? today : fromWallClock(year, month, day + 1, hour, minute, zone);
  }
  const resetMonth = MONTHS.indexOf(monthName.toLowerCase());
  if (resetMonth < 0) return null;
  const resetYear = yearText === undefined ? year + (resetMonth < month ? 1 : 0) : Number(yearText);
  return fromWallClock(resetYear, resetMonth, Number(dayText), hour, minute, zone);
}

function relativeReset(text: string, now: number): number | null {
  const match = /\b(?:in|after)\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (match === null) return null;
  const parts = [...match[1]!.matchAll(/(\d+)\s*([dhms])/gi)];
  return now + parts.reduce((total, [, amount, unit]) => total + Number(amount) * UNIT_MS[unit!.toLowerCase()]!, 0);
}

function resetTime(text: string, now: number): number | null {
  const epoch = /\|(\d{10})\b/.exec(text);
  if (epoch !== null) return Number(epoch[1]) * 1_000;
  if (/monthly/i.test(text) && !/\b(?:resets?|again)\b/i.test(text)) {
    const today = new Date(now);
    return Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1);
  }
  const iso = /\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)/.exec(text);
  if (iso !== null) return Date.parse(iso[0]);
  try {
    return relativeReset(text, now) ?? clockReset(text, now);
  } catch {
    return null; // unknown time zone name: use the fallback wait
  }
}

export function detectQuota(family: string, result: CliOutput, now: number): QuotaFailure | null {
  const text = failureText(family, result);
  if (text === null) return null;
  const kind = USAGE.test(text) ? "usage" : RATE.test(text) ? "rate" : null;
  if (kind === null) return null;
  const reset = resetTime(text, now);
  if (reset === null || !Number.isFinite(reset)) {
    return { kind, cooldownUntil: now + (kind === "usage" ? USAGE_FALLBACK_MS : RATE_FALLBACK_MS) };
  }
  return { kind, cooldownUntil: Math.min(Math.max(reset, now) + RESET_MARGIN_MS, now + MAX_COOLDOWN_MS) };
}
