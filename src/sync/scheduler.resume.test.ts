// After a wake, every overdue connection is polled as at a start: within the start's jitter, and not in the
// first instant (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 8; src/sync/resume.ts).
// Fully mocked like scheduler.test.ts (why: see its header), with fake timers and a fake wall clock, and a
// resume watch whose sampler runs on them.
//
//   * Linux: a timer does not count the sleep, so a 6-hour connection's timer would fire hours after the wake.
//   * macOS: a timer that was due fires at the moment of the wake, before the network is back.
//
// (The fair attempt after a wake, and the hold it serves, are tested together in src/wake/wake-fair.test.ts.)
// MUTATIONS: drop the scheduler's onResume re-install → the Linux case goes red; drop the look at the start of a
// tick (`if (resume.check()) return;`, both places) → the macOS case goes red (it polls in the first instant).

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { ResumeWatch } from "./resume.js";

const HOUR = 3_600_000;
const NOW = new Date("2026-01-01T00:00:00Z").getTime();
let rows: Array<{
  id: string;
  provider: string;
  status: string;
  last_synced_at: Date | null;
  sync_interval_sec: null;
}> = [];
let syncs: string[] = [];

let startScheduler: (opts?: { resume?: ResumeWatch }) => Promise<() => void>;
let createResumeWatch: typeof import("./resume.js").createResumeWatch;

beforeAll(async () => {
  vi.doMock("../db.js", () => ({ pool: { query: async () => ({ rows }) } }));
  vi.doMock("../changes/clock.js", () => ({ markChangeClock: async () => true }));
  vi.doMock("../changes/prune.js", () => ({ pruneChangeLog: async () => undefined }));
  vi.doMock("./runner.js", () => ({
    syncConnection: async (id: string) => {
      syncs.push(id);
      return { ok: true };
    },
  }));
  vi.doMock("./registry.js", () => ({
    // A six-hour cadence, as the real Plaid, SimpleFIN and Whoop connectors declare.
    getConnector: () => ({
      policy: {
        mode: "poll",
        defaultIntervalSec: 21_600,
        minIntervalSec: 900,
        freshnessToleranceSec: 21_600,
      },
    }),
  }));
  ({ startScheduler } = await import("./scheduler.js"));
  ({ createResumeWatch } = await import("./resume.js"));
});

afterAll(() => {
  for (const m of ["../db.js", "../changes/clock.js", "../changes/prune.js", "./runner.js", "./registry.js"])
    vi.doUnmock(m);
});

beforeEach(() => {
  rows = [];
  syncs = [];
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(Math, "random").mockReturnValue(0.5); // the jitter: 15 s
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("a machine that slept for eight hours", () => {
  it("Linux: the timers fire late by the sleep, and the wake brings every overdue poll within the jitter", async () => {
    rows = [
      {
        id: "c6h",
        provider: "p",
        status: "active",
        last_synced_at: new Date(NOW - HOUR),
        sync_interval_sec: null,
      },
    ];
    const watch = createResumeWatch();
    const stop = await startScheduler({ resume: watch });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncs).toEqual([]); // guard: fresh, its timer is about five hours away

    vi.setSystemTime(Date.now() + 8 * HOUR); // asleep: the wall clock moved, the timers did not
    await vi.advanceTimersByTimeAsync(5_000 + 30_000); // the sampler's next tick, then the jitter
    expect(syncs).toEqual(["c6h"]);
    stop();
    watch.stop();
  });

  it("macOS: a timer that was due fires at the wake, and its poll waits for the jitter", async () => {
    // Its first tick is due 17 s from now: 2 s plus the 15 s jitter, after the sampler's tick at 15 s.
    rows = [
      {
        id: "c-due",
        provider: "p",
        status: "active",
        last_synced_at: new Date(NOW - 6 * HOUR + 2_000),
        sync_interval_sec: null,
      },
    ];
    const watch = createResumeWatch();
    const stop = await startScheduler({ resume: watch });
    await vi.advanceTimersByTimeAsync(16_000); // the sampler has ticked at 5, 10 and 15 s
    expect(syncs).toEqual([]);

    vi.setSystemTime(Date.now() + 8 * HOUR); // asleep
    await vi.advanceTimersByTimeAsync(1_000); // the wake: the due timer fires first, before the sampler
    expect(syncs).toEqual([]); // not in the first instant
    await vi.advanceTimersByTimeAsync(16_000); // within the jitter
    expect(syncs).toEqual(["c-due"]);
    stop();
    watch.stop();
  });
});
