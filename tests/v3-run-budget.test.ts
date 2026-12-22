import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  recordSpend, releaseBudget, remainingBudget, RESERVATION_TTL_MS, reserveBudget, settleBudget, type BudgetAmount,
} from "../src/services/run-budget";
import { uniqueSlug } from "./helpers";

const db = env.DB;
const NOW = 1_800_000_000_000;
const LIMIT = { tokens: 100, costUsdMicros: 50 };
const amount = (tokens: number, costUsdMicros = 0): BudgetAmount => ({ tokens, costUsdMicros });
const reason = (value: string) => ({ code: "conflict", details: { reason: value } });

describe("V3 run budget", () => {
  let projectId: string;
  const run = (runId = "run-1") => ({ projectId, runId });
  const balance = (now = NOW, limit = LIMIT) => remainingBudget(db, projectId, limit, now);
  const reserve = (runId: string, value: BudgetAmount, now = NOW) => reserveBudget(db, run(runId), value, LIMIT, now);

  beforeEach(() => {
    projectId = uniqueSlug("budget");
  });

  it("starts with the configured limit and charges reservations", async () => {
    expect(await balance()).toEqual(LIMIT);
    expect(await reserve("run-1", amount(60, 20))).toMatchObject({ status: "reserved", reserved: amount(60, 20), spent: amount(0) });
    expect(await balance()).toEqual(amount(40, 30));
  });

  it("never lets concurrent reservations exceed the limit", async () => {
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => reserve(`run-${i}`, amount(30, 1))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject(reason("budget_exceeded"));
    expect(await balance()).toEqual(amount(10, 47));
  });

  it("enforces tokens and cost separately, up to the exact limit", async () => {
    await expect(reserve("cost", amount(1, 51))).rejects.toMatchObject(reason("budget_exceeded"));
    await expect(reserve("tokens", amount(101, 0))).rejects.toMatchObject(reason("budget_exceeded"));
    await reserve("exact", LIMIT);
    expect(await balance()).toEqual(amount(0, 0));
  });

  it("does not charge twice when an operation is repeated", async () => {
    const same = await Promise.all([reserve("run-1", amount(60, 20)), reserve("run-1", amount(60, 20))]);
    expect(same[0]).toEqual(same[1]);
    expect(await balance()).toEqual(amount(40, 30));
    await expect(reserve("run-1", amount(61, 20))).rejects.toMatchObject(reason("reservation_mismatch"));

    for (let i = 0; i < 2; i += 1) await settleBudget(db, run(), amount(25, 10), NOW);
    expect(await balance()).toEqual(amount(75, 40));
    await expect(settleBudget(db, run(), amount(26, 10), NOW)).rejects.toMatchObject(reason("settlement_mismatch"));

    await reserve("run-2", amount(30));
    for (let i = 0; i < 2; i += 1) expect(await releaseBudget(db, run("run-2"), NOW)).toMatchObject({ status: "released" });
    expect(await balance()).toEqual(amount(75, 40));
  });

  it("does not let a release undo a settlement, or a closed run reserve again", async () => {
    await reserve("run-1", amount(60));
    await settleBudget(db, run(), amount(25), NOW);
    expect(await releaseBudget(db, run(), NOW)).toMatchObject({ status: "settled", spent: amount(25) });
    await expect(reserve("run-1", amount(60))).rejects.toMatchObject(reason("reservation_closed"));
    expect(await balance()).toEqual(amount(75, 50));
  });

  it("refuses a reservation that arrives after its run was released", async () => {
    await releaseBudget(db, run(), NOW);
    await expect(reserve("run-1", amount(10))).rejects.toMatchObject(reason("reservation_closed"));
    expect(await balance()).toEqual(LIMIT);
  });

  it("records usage above the reservation and blocks new ones once the limit is gone", async () => {
    await reserve("run-1", amount(60, 20));
    expect(await settleBudget(db, run(), amount(130, 20), NOW)).toMatchObject({ status: "settled", spent: amount(130, 20) });
    expect(await balance()).toEqual(amount(0, 0));
    await expect(reserve("run-2", amount(1))).rejects.toMatchObject(reason("budget_exceeded"));
    // The operator raises the limit: only what is above the real usage becomes available.
    expect(await balance(NOW, amount(200, 50))).toEqual(amount(70, 30));
  });

  it("offers nothing when either limit was exceeded, like a new reservation would find", async () => {
    await reserve("run-1", amount(10, 50));
    await settleBudget(db, run(), amount(10, 51), NOW);
    expect(await balance()).toEqual(amount(0, 0));
    await expect(reserve("run-2", amount(1, 0))).rejects.toMatchObject(reason("budget_exceeded"));
  });

  it("charges recorded spend while open, and keeps it when released", async () => {
    await reserve("run-1", amount(40, 10));
    await recordSpend(db, run(), amount(0), amount(20, 5), NOW);
    expect(await balance()).toEqual(amount(60, 40));
    await recordSpend(db, run(), amount(20, 5), amount(70, 5), NOW);
    expect(await balance()).toEqual(amount(30, 40));
    await recordSpend(db, run(), amount(70, 5), amount(15, 4), NOW);
    expect(await releaseBudget(db, run(), NOW)).toMatchObject({ status: "released", spent: amount(15, 4) });
    expect(await balance()).toEqual(amount(85, 46));
    await expect(recordSpend(db, run(), amount(15, 4), amount(1), NOW)).rejects.toMatchObject(reason("reservation_closed"));
  });

  it("refuses a late answer that would lower what a newer attempt recorded", async () => {
    await reserve("run-1", amount(80));
    await recordSpend(db, run(), amount(0), amount(40), NOW);
    await recordSpend(db, run(), amount(40), amount(80), NOW);
    await expect(recordSpend(db, run(), amount(40), amount(3), NOW)).rejects.toMatchObject(reason("spend_changed"));
    // Repeating a write that already landed is accepted.
    expect(await recordSpend(db, run(), amount(40), amount(80), NOW)).toMatchObject({ spent: amount(80) });
    expect(await releaseBudget(db, run(), NOW)).toMatchObject({ spent: amount(80) });
    expect(await balance()).toEqual(amount(20, 50));
  });

  it("frees an abandoned reservation after its expiry, except what may have been spent", async () => {
    await reserve("idle", amount(30));
    await reserve("spent", amount(50));
    await recordSpend(db, run("spent"), amount(0), amount(20), NOW);
    const expiry = NOW + RESERVATION_TTL_MS;
    expect(await balance(expiry - 1)).toEqual(amount(20, 50));
    expect(await balance(expiry)).toEqual(amount(80, 50));
    await expect(recordSpend(db, run("spent"), amount(20), amount(21), expiry)).rejects.toMatchObject(reason("reservation_closed"));
    await expect(reserve("idle", amount(30), expiry)).rejects.toMatchObject(reason("reservation_closed"));
  });

  it("still records real usage that arrives after the expiry or a release", async () => {
    await reserve("late", amount(30));
    await settleBudget(db, run("late"), amount(12), NOW + RESERVATION_TTL_MS);
    await reserve("released", amount(30));
    await releaseBudget(db, run("released"), NOW);
    await settleBudget(db, run("released"), amount(7), NOW);
    expect(await balance()).toEqual(amount(81, 50));
  });

  it("keeps projects apart, even with the same run ID", async () => {
    const other = { projectId: uniqueSlug("budget"), runId: "run-1" };
    await reserve("run-1", LIMIT);
    await reserveBudget(db, other, amount(40), LIMIT, NOW);
    await settleBudget(db, other, amount(5), NOW);
    expect(await balance()).toEqual(amount(0, 0));
    expect(await remainingBudget(db, other.projectId, LIMIT, NOW)).toEqual(amount(95, 50));
  });

  it("rejects bad input and unknown runs", async () => {
    for (const bad of [amount(0), amount(-1), amount(1.5), amount(1, -1), amount(Number.NaN)]) {
      await expect(reserve("run-1", bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(reserve("bad run", amount(1))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(settleBudget(db, run("missing"), amount(1), NOW)).rejects.toMatchObject({ code: "not_found" });
    await expect(recordSpend(db, run("missing"), amount(0), amount(1), NOW)).rejects.toMatchObject(reason("reservation_closed"));
    expect(await balance()).toEqual(LIMIT);
  });
});
