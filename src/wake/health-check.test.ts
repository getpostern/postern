// The check's loop, as decisions on a driven clock (no timers): the start hold and the prune's pace. The check itself
// runs against a real Postgres in src/core/health.db.test.ts.

import { describe, it, expect } from "vitest";
import { HEALTH_CHECK_MS, PRUNE_EVERY_MS, REMOVED_KEPT_DAYS, START_HOLD_MS, roundOf } from "./health-check.js";
import { CHANGE_BOUNDS } from "../changes/bounds.js";

describe("one round of the check's loop", () => {
  // Mutation: the hold measured from the last check, or never ending, or inclusive at its end.
  it("holds back clock-born words for START_HOLD_MS after the process starts, and only then", () => {
    expect(START_HOLD_MS).toBe(2 * 60_000);
    expect(roundOf(1_000, 1_000, -Infinity).hold).toBe(true);
    expect(roundOf(1_000 + START_HOLD_MS - 1, 1_000, -Infinity).hold).toBe(true);
    expect(roundOf(1_000 + START_HOLD_MS, 1_000, -Infinity).hold).toBe(false);
    expect(roundOf(10 * START_HOLD_MS, 1_000, -Infinity, 0).hold).toBe(false);
  });

  // Mutation: the prune at every round, or never.
  it("prunes at the first round and then at most every PRUNE_EVERY_MS", () => {
    expect(roundOf(5, 0, -Infinity).prune).toBe(true);
    expect(roundOf(5 + PRUNE_EVERY_MS - 1, 0, 5).prune).toBe(false);
    expect(roundOf(5 + PRUNE_EVERY_MS, 0, 5).prune).toBe(true);
  });

  it("checks well inside every clock threshold, and keeps a removal as long as the record keeps its entries", () => {
    expect(HEALTH_CHECK_MS).toBe(30_000);
    expect(REMOVED_KEPT_DAYS).toBe(CHANGE_BOUNDS.maxAgeDays);
  });
});
