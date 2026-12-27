// A wake from sleep is not news, also when the network takes a moment to come back
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 8, acceptance 9; review B1).
//
// TOGETHER, AS IN THE GATEWAY: the real scheduler, the real health loop with the real health word and the one
// recording rule (`wordToRecord`, with the loop's own WakeMemory), and a runner whose network is down for the first
// N seconds after the wake: every attempt before that fails, as a sync with no network does, and stamps the row as
// the runner does. The database is in memory: the scheduler reads its rows, the runner writes them, and the health
// round reads them. Fake timers and a fake wall clock; the jitter at its two extremes (0 and the maximum).
//
//   * The network is back 12 s after the wake: nothing is recorded at all (no `stopped`, so no `delivering` after).
//   * The source is really down: `stopped` is recorded once, within WAKE_SETTLE_MS + JITTER_MS + two rounds of the
//     wake, and never taken back.
//   * A machine that wakes every few minutes and sleeps before a fair attempt cannot hide it: `stopped` comes at
//     the latest WAKE_HOLD_MAX_MS after the first wake, plus one round.
//
// MUTATIONS (each turns a case red): the hold of the code before this change (two minutes after a wake, for every
// connection, and no fair attempt); no fair attempt (`afterWake` does nothing); a failure inside the settling time
// counts as a hearing; a later wake moves a connection's anchor; no bound on the hold.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { HealthRow } from "./health-check.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-19T12:00:00Z");
const ID = "00000000-0000-4000-8000-00000000c0de";

interface Row {
  id: string;
  provider: string;
  status: string;
  last_synced_at: Date | null;
  last_error: string | null;
  last_error_at: Date | null;
  failing_since: Date | null;
  sync_interval_sec: number | null;
  refused_at: Date | null;
}
let row: Row;
/** Wall-clock ms from which the network answers again. */
let networkBackAt = Infinity;

let mod: {
  startScheduler: typeof import("../sync/scheduler.js").startScheduler;
  startHealthCheck: typeof import("./health-check.js").startHealthCheck;
  wordToRecord: typeof import("./health-check.js").wordToRecord;
  deriveHealthWord: typeof import("./health-check.js").deriveHealthWord;
  createResumeWatch: typeof import("../sync/resume.js").createResumeWatch;
  WAKE_SETTLE_MS: number;
  WAKE_HOLD_MAX_MS: number;
};

beforeAll(async () => {
  vi.doMock("../db.js", () => ({ pool: { query: async () => ({ rows: [row] }) } }));
  vi.doMock("../changes/clock.js", () => ({ markChangeClock: async () => true }));
  vi.doMock("../changes/prune.js", () => ({ pruneChangeLog: async () => undefined }));
  vi.doMock("../sync/runner.js", async (orig) => ({
    ...(await orig<typeof import("../sync/runner.js")>()),
    syncConnection: async (id: string) => {
      const now = new Date(Date.now());
      if (Date.now() < networkBackAt) {
        // What a sync with no network leaves (runner.ts, markError / markSyncing): the failure and its time.
        row = {
          ...row,
          status: "syncing",
          last_error: "invented: network down",
          last_error_at: now,
          failing_since: row.failing_since ?? now,
        };
        return { connectionId: id, provider: "p", ok: false, upserted: 0, deleted: 0 };
      }
      row = {
        ...row,
        status: "active",
        last_synced_at: now,
        last_error: null,
        last_error_at: null,
        failing_since: null,
      };
      return { connectionId: id, provider: "p", ok: true, upserted: 0, deleted: 0 };
    },
  }));
  vi.doMock("../sync/registry.js", async (orig) => ({
    ...(await orig<typeof import("../sync/registry.js")>()),
    // A 15-minute cadence, like the mail connectors.
    getConnector: () => ({ policy: { mode: "poll", defaultIntervalSec: 900, freshnessToleranceSec: 900 } }),
  }));
  const sched = await import("../sync/scheduler.js");
  const hc = await import("./health-check.js");
  const res = await import("../sync/resume.js");
  mod = {
    startScheduler: sched.startScheduler,
    startHealthCheck: hc.startHealthCheck,
    wordToRecord: hc.wordToRecord,
    deriveHealthWord: hc.deriveHealthWord,
    createResumeWatch: res.createResumeWatch,
    WAKE_SETTLE_MS: res.WAKE_SETTLE_MS,
    WAKE_HOLD_MAX_MS: res.WAKE_HOLD_MAX_MS,
  };
});

afterAll(() => {
  for (const m of [
    "../db.js",
    "../changes/clock.js",
    "../changes/prune.js",
    "../sync/runner.js",
    "../sync/registry.js",
  ])
    vi.doUnmock(m);
});

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  vi.setSystemTime(NOW);
  row = {
    id: ID,
    provider: "p",
    status: "active",
    last_synced_at: new Date(NOW - MIN),
    last_error: null,
    last_error_at: null,
    failing_since: null,
    sync_interval_sec: null,
    refused_at: null,
  };
  networkBackAt = -Infinity;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

const healthRow = (): HealthRow => ({
  id: row.id,
  user_id: "00000000-0000-4000-8000-0000000000aa",
  sector: "mail",
  provider: row.provider,
  status: row.status,
  last_synced_at: row.last_synced_at,
  last_error: row.last_error,
  last_error_at: row.last_error_at,
  failing_since: row.failing_since,
  sync_interval_sec: row.sync_interval_sec,
  stream_state: null,
  stream_error: null,
  stream_changed_at: null,
  unreadable_count: 0,
  refused_at: row.refused_at,
  needs_person: false,
  activated_at: new Date(NOW - 400 * 24 * HOUR),
  item_status: null,
});

/** Start the gateway's two loops; returns what the health check recorded, in order, and the stop. */
async function gateway() {
  const recorded: Array<{ at: number; word: string }> = [];
  let word: string | null = "delivering";
  const watch = mod.createResumeWatch();
  const stopScheduler = await mod.startScheduler({ resume: watch });
  const stopHealth = mod.startHealthCheck({
    resume: watch,
    check: async (o) => {
      const r = healthRow();
      const now = new Date(Date.now());
      const derived = o.derive(r, now);
      const held = o.wake ? o.wake.holds(r.id, r, now.getTime(), o.wallNow ?? Date.now()) : false;
      const next = mod.wordToRecord(word as never, derived, o.hold === true || held);
      if (next !== null) {
        word = next;
        recorded.push({ at: Date.now(), word: next });
      }
      return { ran: true, written: next === null ? 0 : 1, pruned: 0 };
    },
  });
  // Past the start hold, before any sleep.
  await vi.advanceTimersByTimeAsync(3 * MIN);
  expect(recorded).toEqual([]); // guard: a calm connection is calm
  return {
    recorded,
    async stop() {
      stopScheduler();
      await stopHealth();
      watch.stop();
    },
  };
}

/** The machine sleeps for `ms`: nothing runs, the wall clock moves. Returns the wall clock at the wake. */
function sleep(ms: number): number {
  vi.setSystemTime(Date.now() + ms);
  return Date.now();
}

for (const [label, jitter] of [
  ["the jitter at 0", 0],
  ["the jitter at its maximum", 0.9999],
] as const) {
  describe(`after an eight-hour sleep (${label})`, () => {
    it("a network that is back 12 s after the wake: nothing is recorded, nothing taken back", async () => {
      vi.spyOn(Math, "random").mockReturnValue(jitter);
      const g = await gateway();
      const woke = sleep(8 * HOUR);
      networkBackAt = woke + 12_000;
      await vi.advanceTimersByTimeAsync(30 * MIN);
      expect(g.recorded).toEqual([]);
      expect(row.last_synced_at!.getTime()).toBeGreaterThanOrEqual(networkBackAt); // guard: it was heard
      await g.stop();
    });

    it("a source that is really down: stopped, once, soon after the wake, and never taken back", async () => {
      vi.spyOn(Math, "random").mockReturnValue(jitter);
      const g = await gateway();
      const woke = sleep(8 * HOUR);
      networkBackAt = Infinity;
      await vi.advanceTimersByTimeAsync(30 * MIN);
      expect(g.recorded.map((r) => r.word)).toEqual(["stopped"]);
      // The fair attempt comes WAKE_SETTLE_MS plus the jitter after the wake; the next round records it.
      expect(g.recorded[0].at - woke).toBeLessThanOrEqual(mod.WAKE_SETTLE_MS + 30_000 + 2 * 30_000);
      await g.stop();
    });
  });
}

describe("a machine that keeps waking and sleeping before any fair attempt", () => {
  it("cannot hide an outage: stopped comes within WAKE_HOLD_MAX_MS of the first wake, plus one round", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const g = await gateway();
    networkBackAt = Infinity;
    const first = sleep(8 * HOUR);
    // Awake for a minute (less than WAKE_SETTLE_MS: no fair attempt), then asleep for three, again and again.
    for (let i = 0; i < 12 && g.recorded.length === 0; i++) {
      await vi.advanceTimersByTimeAsync(MIN);
      if (g.recorded.length === 0) sleep(3 * MIN);
    }
    expect(g.recorded.map((r) => r.word)).toEqual(["stopped"]);
    expect(g.recorded[0].at - first).toBeLessThanOrEqual(mod.WAKE_HOLD_MAX_MS + 3 * MIN + 30_000);
    await g.stop();
  });
});
