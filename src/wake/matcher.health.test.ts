// Which failures end a saved health request, and how often a fault is logged — DB-free (src/wake/matcher.ts).

import { describe, it, expect, vi, afterEach } from "vitest";
import { AccessDenied } from "../auth/index.js";
import { QueryValidationError } from "../core/query.js";
import { __resetHealthFaultsForTests, faultedHealth, healthEndOf, HEALTH_FAULT_LOG_MS } from "./matcher.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetHealthFaultsForTests();
});

describe("a health request ends only on a refusal of itself", () => {
  // MUTATION: end a request on a database error of class 22 or 42 → red.
  it("its key without its sectors ends it as sector; a refusal of its stored arguments as invalid; any database error ends nothing", () => {
    expect(healthEndOf(new AccessDenied("mail"))).toBe("sector");
    expect(healthEndOf(new QueryValidationError("sectors takes names"))).toBe("invalid");
    for (const code of ["42703", "42P01", "22P02", "40001", "57P01"]) expect(healthEndOf(Object.assign(new Error("pg"), { code }))).toBeNull();
    expect(healthEndOf(new Error("connection terminated"))).toBeNull();
  });

  // MUTATION: log a lasting fault at every tick → red.
  it("a lasting fault is logged once per ten minutes, never at every tick, and never with row text", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    for (let i = 0; i < 120; i++) {
      faultedHealth("a health request's look");
      vi.advanceTimersByTime(5_000); // a tick
    }
    expect(write.mock.calls.length).toBe(Math.ceil((120 * 5_000) / HEALTH_FAULT_LOG_MS));
    expect(String(write.mock.calls[0][0])).toBe("[pci-gateway] wake-ups: the tick skipped a health request's look this time; it is looked at again at the next tick\n");
  });
});
