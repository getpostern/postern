// The worst case of calls to a receiver that stays down, from the queue's own schedule (DB-free): every
// round's five attempts at their delays, each round given up, the next one after its back-off, until a day of
// failing suspends the request. No tick or claim delay is counted: this is the most the schedule allows.

import { describe, it, expect } from "vitest";
import { MAX_ATTEMPTS, RETRY_DELAYS_MS, ROUND_BACKOFF_MS, roundBackoffMs, SUSPEND_AFTER_MS } from "./queue.js";
import { REQUESTS_PER_KEY, VERIFICATIONS } from "./requests.js";

describe("a receiver that stays down gets few calls", () => {
  it("the back-off doubles from 5 minutes to an hour; a request makes at most 125 calls in its day before it is suspended", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => roundBackoffMs(n) / 60_000)).toEqual([5, 10, 20, 40, 60, 60, 60]);
    expect(ROUND_BACKOFF_MS.most).toBe(3_600_000);
    const roundMs = RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    let t = 0;
    let calls = 0;
    for (let failed = 1; ; failed++) {
      calls += MAX_ATTEMPTS;
      const gaveUp = t + roundMs;
      if (gaveUp >= SUSPEND_AFTER_MS) break; // the give-up that finds a day of failing suspends it
      t = gaveUp + roundBackoffMs(failed);
    }
    expect(calls).toBe(125);
    expect(calls).toBeLessThan(150);
    // A key: all its requests at once, and its whole verification budget.
    expect(REQUESTS_PER_KEY * calls + VERIFICATIONS.perDay).toBe(2_300);
    expect(REQUESTS_PER_KEY * calls + VERIFICATIONS.perDay).toBeLessThan(2_500);
  });
});
