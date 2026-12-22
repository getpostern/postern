// When a source goes quiet, Part 1 (docs/specs/when-a-source-goes-quiet.md): the health words are right.
// Pure, DB-free, on a driven clock. The database half (what the runner writes, and what describe_context
// and the Console's list serve from it) is src/sync/health-words.db.test.ts.

import { describe, it, expect } from "vitest";
import {
  deriveFreshness,
  financeHealth,
  pollAlarmGraceMs,
  retryAlarmAtMs,
  POLL_ALARM_MESSAGE,
  type FreshnessState,
} from "./freshness.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const hoursAgo = (h: number) => minsAgo(h * 60);

type Input = Parameters<typeof deriveFreshness>[0];
/** A poll row of a 15-minute connector, with any field overridden. */
const row = (over: Partial<Input> = {}): Input => ({
  status: "active",
  mode: "poll",
  pushKind: null,
  lastSyncedAt: null,
  nextSyncAt: null,
  intervalSec: 900,
  cachedCount: null,
  streamState: null,
  streamError: null,
  streamChangedAt: null,
  lastError: null,
  lastErrorAt: null,
  failingSince: null,
  refusedAt: null,
  ...over,
});
const at = (over: Partial<Input>) => deriveFreshness(row(over), NOW);

/** A row the runner left 'syncing' after a passing failure (markSyncing). */
const retrying = (over: Partial<Input> = {}) =>
  row({ status: "syncing", lastError: "google: request failed", lastErrorAt: minsAgo(2), ...over });

describe("evidence (confirmed before the change)", () => {
  it("evidence 3: a connection whose every run fails in passing for a week is not calm, and says why", () => {
    const f = at({
      status: "syncing",
      lastSyncedAt: hoursAgo(24 * 7),
      lastError: "google: request failed",
      lastErrorAt: minsAgo(5),
      failingSince: hoursAgo(24 * 7 - 1),
    });
    expect(f.error?.message).toBe("google: request failed");
    expect(f.state).not.toBe("syncing");
  });

  it("evidence 4: a refused sign-in and a failure Postern cannot classify are told apart", () => {
    const base = { status: "error", lastSyncedAt: hoursAgo(1), lastError: "gmail: sync failed", lastErrorAt: minsAgo(5) };
    expect(at({ ...base, refusedAt: minsAgo(5) })).not.toEqual(at({ ...base, refusedAt: null }));
  });
});

describe("a connection that is retrying after a failed run says so", () => {
  // MUTATION: the syncing branch returns the bare word again (no error) → red.
  it("the last attempt failed, the recorded sentence, since when, and that Postern tries again", () => {
    const f = deriveFreshness(retrying({ lastSyncedAt: minsAgo(40), failingSince: minsAgo(25) }), NOW);
    expect(f.state).toBe("syncing"); // calm: inside the bound
    expect(f.alarm).toBe(false);
    expect(f.error).toEqual({ message: "google: request failed", since: minsAgo(25), retrying: true, needs_person: false });
    expect(f.last_heard_at).toBe(minsAgo(40));
  });

  // MUTATION: an unfinished run (no start) is read as a failed one (retrying, or loud by the bound) → red.
  it("an unfinished run is not a failed run: calm for as long as it lasts, its reason said, no attempt failed", () => {
    // The runner's write for an unfinished run stamps last_synced_at (what it read is stored), leaves
    // 'syncing' with the reason, and leaves no start of a run of failures.
    for (const days of [0, 1, 7, 30]) {
      const f = at({
        status: "syncing",
        lastSyncedAt: minsAgo(1),
        lastError: "a calendar answered a full read with no events",
        lastErrorAt: minsAgo(1),
        failingSince: null,
        intervalSec: 300,
      });
      const later = deriveFreshness(
        row({ status: "syncing", lastSyncedAt: hoursAgo(24 * days), lastError: "x: part not read", lastErrorAt: hoursAgo(24 * days), intervalSec: 300 }),
        NOW,
      );
      expect(f.state).toBe("syncing");
      expect(f.alarm).toBe(false);
      expect(f.error).toEqual({ message: "a calendar answered a full read with no events", since: minsAgo(1), retrying: false, needs_person: false });
      expect(later.state, `${days} days`).toBe("syncing");
      expect(later.alarm).toBe(false);
      expect(later.error?.retrying).toBe(false);
    }
  });

  it("a first load, and a row with no failure, stay calm as today", () => {
    // First load landing: never heard, rows arriving. No failure → no complaint.
    expect(at({ cachedCount: 40 })).toMatchObject({ state: "syncing", error: null, alarm: false });
    expect(at({ cachedCount: 0 })).toMatchObject({ state: "never_synced", error: null, alarm: false });
    // A healthy row, and one inside the near threshold.
    expect(at({ lastSyncedAt: minsAgo(3) })).toMatchObject({ state: "ok", error: null, alarm: false });
    // A 'syncing' row with no recorded reason (no writer leaves one today) keeps the old calm word.
    expect(at({ status: "syncing", lastSyncedAt: minsAgo(3) })).toMatchObject({ state: "syncing", error: null, alarm: false });
  });

  // MUTATION: since read from last_error_at (the latest failure) → red.
  it("since is the start of the present run of failures, not the last failure in it", () => {
    const f = deriveFreshness(retrying({ lastSyncedAt: hoursAgo(1), lastErrorAt: minsAgo(1), failingSince: minsAgo(50) }), NOW);
    expect(f.error?.since).toBe(minsAgo(50));
    const e = at({ status: "error", lastError: "gmail: sync failed", lastErrorAt: minsAgo(1), failingSince: minsAgo(50) });
    expect(e.error?.since).toBe(minsAgo(50));
    // An 'error' row from before migration 0026 with no start: its latest failure is the best known.
    expect(at({ status: "error", lastError: "gmail: sync failed", lastErrorAt: minsAgo(7) }).error?.since).toBe(minsAgo(7));
  });
});

describe("retrying is not calm for ever", () => {
  const MIN = 60_000;
  /** Microsoft's shape: 300 s, the shortest cadence any connector declares. Far grace = 300 s + 2 h = 125 min. */
  const ms = (over: Partial<Input>) => deriveFreshness(retrying({ intervalSec: 300, ...over }), NOW);

  // MUTATION: drop the bound (a retrying row is 'syncing' for ever) → red. MUTATION: the near grace
  // (pollStaleGraceMs) as the bound → the 124-minute cell goes loud → red.
  it("past the far threshold, counted from the first failure, it is as loud as an overdue connection", () => {
    expect(pollAlarmGraceMs(300)).toBe(125 * MIN);
    const calm = ms({ lastSyncedAt: minsAgo(130), failingSince: minsAgo(124) });
    expect(calm).toMatchObject({ state: "syncing", alarm: false });
    const loud = ms({ lastSyncedAt: minsAgo(130), failingSince: minsAgo(126) });
    expect(loud).toMatchObject({ state: "stale", alarm: true });
    expect(loud.error).toEqual({ message: "google: request failed", since: minsAgo(126), retrying: true, needs_person: false });
    // An overdue row (the scheduler never ran) past the same threshold: the same word, as loud.
    const overdue = at({ intervalSec: 300, lastSyncedAt: minsAgo(126) });
    expect(overdue).toMatchObject({ state: loud.state, alarm: loud.alarm });
    expect(overdue.error?.message).toBe(POLL_ALARM_MESSAGE);
    expect(overdue.error).toMatchObject({ retrying: false, needs_person: false }); // no attempt failed
  });

  it("the bound scales as the far threshold does: a floor for short cadences, a factor for long ones", () => {
    const plaid = (h: number) => deriveFreshness(retrying({ intervalSec: 21600, lastSyncedAt: hoursAgo(h + 6), failingSince: hoursAgo(h) }), NOW);
    expect(plaid(23.9).state).toBe("syncing"); // 4 × 6 h = 24 h
    expect(plaid(24.1).state).toBe("stale");
    const mail = (m: number) => deriveFreshness(retrying({ intervalSec: 600, lastSyncedAt: minsAgo(m + 10), failingSince: minsAgo(m) }), NOW);
    expect(mail(129).state).toBe("syncing"); // 600 s + 2 h = 130 min
    expect(mail(131).state).toBe("stale");
  });

  // MUTATION: the bound is counted from last_synced_at → the first cell goes loud → red.
  it("the clock is the start of the run of failures, which a later failure never moves", () => {
    // The last good run was long ago (a resume, say); the failures began half an hour ago: calm.
    expect(ms({ lastSyncedAt: hoursAgo(30), failingSince: minsAgo(30) }).state).toBe("syncing");
    // A first load that never completed counts from its first failure too.
    expect(ms({ lastSyncedAt: null, failingSince: minsAgo(30) }).state).toBe("syncing");
    expect(ms({ lastSyncedAt: null, failingSince: minsAgo(130) }).state).toBe("stale");
    // The latest failure is not the clock: a failure a minute ago does not make the row calm again.
    expect(ms({ lastErrorAt: minsAgo(1), failingSince: minsAgo(130) }).state).toBe("stale");
  });

  // MUTATION: deriveFreshness stops using retryAlarmAtMs (any other instant) → red.
  it("the bound is the exported instant, and once crossed it stays crossed", () => {
    const start = "2026-12-21T09:00:00.000Z";
    const atMs = retryAlarmAtMs(start, 300);
    expect(atMs).toBe(new Date(start).getTime() + 125 * MIN);
    const read = (t: number) => deriveFreshness(retrying({ intervalSec: 300, failingSince: start }), new Date(t)).state;
    expect(read(atMs)).toBe("syncing");
    expect(read(atMs + 1)).toBe("stale");
    for (const later of [1, MIN, 60 * MIN, 24 * 60 * MIN, 30 * 24 * 60 * MIN]) expect(read(atMs + later)).toBe("stale");
    // No cadence: the floor alone.
    expect(retryAlarmAtMs(start, null)).toBe(new Date(start).getTime() + 120 * MIN);
  });

  it("a loud retrying row keeps its next expectation, as the overdue one does", () => {
    const NEXT = "2026-12-21T09:05:00Z";
    expect(ms({ lastSyncedAt: hoursAgo(3), failingSince: hoursAgo(2.9), nextSyncAt: NEXT }).next_expected_at).toBe(NEXT);
  });
});

describe("calm and loud are data", () => {
  // MUTATION: `alarm` true for a syncing row with a complaint, or false for the far threshold → red.
  it("alarm is true exactly for error, unreachable, and a stale row with a complaint", () => {
    const cases: Array<[Partial<Input>, FreshnessState, boolean]> = [
      [{ lastSyncedAt: minsAgo(1) }, "ok", false],
      [{ lastSyncedAt: minsAgo(25), intervalSec: 600 }, "stale", false], // the near threshold: late, calm
      [{ lastSyncedAt: hoursAgo(3), intervalSec: 600 }, "stale", true], // the far threshold
      [{ mode: "push", pushKind: "webhook", lastSyncedAt: hoursAgo(72) }, "stale", false], // advisory
      [{ mode: "push", pushKind: "stream", lastSyncedAt: hoursAgo(1) }, "stale", true], // silent stream
      [{ mode: "push", pushKind: "stream", streamState: "retrying", streamError: "closed" }, "unreachable", true],
      [{ status: "syncing", lastError: "x: failed", failingSince: minsAgo(5) }, "syncing", false],
      [{ status: "syncing", lastError: "x: part not read", failingSince: null }, "syncing", false],
      [{ status: "syncing", lastError: "x: failed", failingSince: hoursAgo(5) }, "stale", true],
      [{ status: "error", lastError: "x: failed" }, "error", true],
      [{ status: "error", lastError: "x: refused", refusedAt: minsAgo(1) }, "error", true],
      [{ status: "paused", lastError: "x: failed" }, "paused", false],
      [{ status: "revoked" }, "disconnected", false],
      [{ cachedCount: 0 }, "never_synced", false],
    ];
    for (const [over, state, alarm] of cases) {
      const f = at(over);
      expect(f.state, JSON.stringify(over)).toBe(state);
      expect(f.alarm, JSON.stringify(over)).toBe(alarm);
    }
  });
});

describe("a refused sign-in is told apart from a failure Postern tries again", () => {
  const failed = { status: "error", lastSyncedAt: hoursAgo(1), lastError: "gmail: sync failed", lastErrorAt: minsAgo(5), failingSince: minsAgo(5) };

  // MUTATION: needs_person ignores refused_at → red.
  it("only a refusal asks for the person; a failure Postern cannot classify stays a failure, and is tried again", () => {
    const refused = at({ ...failed, lastError: "gmail: sign-in refused", refusedAt: minsAgo(5) });
    expect(refused.state).toBe("error");
    expect(refused.error).toEqual({ message: "gmail: sign-in refused", since: minsAgo(5), retrying: false, needs_person: true });
    const unknown = at(failed);
    expect(unknown.state).toBe("error"); // ADR 0034 D3: loud, never a silent "Syncing…"
    expect(unknown.error).toEqual({ message: "gmail: sync failed", since: minsAgo(5), retrying: true, needs_person: false });
  });

  it("a held refusal stays the same refusal after its daily attempt re-stamps it", () => {
    const f = at({ ...failed, lastError: "gmail: sign-in refused", refusedAt: minsAgo(1), failingSince: hoursAgo(49) });
    expect(f.error).toMatchObject({ since: hoursAgo(49), needs_person: true, retrying: false });
  });

  // MUTATION: `retries` ignores the mode → a push stream's terminal stop reads "Postern tries again" → red.
  it("a connection Postern does not poll, once failed, is the person's to bring back", () => {
    const stream = at({ ...failed, mode: "push", pushKind: "stream", streamState: "down", lastError: "auth invalid: token revoked mid-run" });
    expect(stream.state).toBe("error");
    expect(stream.error).toMatchObject({ retrying: false, needs_person: true });
    expect(at({ ...failed, mode: null }).error).toMatchObject({ retrying: false, needs_person: true });
  });

  it("no complaint is ever both retrying and in need of the person, and the person's own acts are no complaint", () => {
    const seen = new Set<FreshnessState>();
    for (const status of ["active", "syncing", "error", "paused", "revoked"]) {
      for (const mode of ["poll", "push", null] as const) {
        for (const refusedAt of [null, minsAgo(3)]) {
          for (const lastSyncedAt of [null, minsAgo(5), hoursAgo(30)]) {
            for (const streamState of [null, "connected", "retrying", "down"]) {
              const f = at({
                status,
                mode,
                pushKind: mode === "push" ? "stream" : null,
                streamState,
                lastSyncedAt,
                refusedAt,
                lastError: status === "syncing" || status === "error" ? "x: failed" : null,
                failingSince: minsAgo(4),
                cachedCount: 1,
              });
              seen.add(f.state);
              if (f.error) expect(f.error.retrying && f.error.needs_person, JSON.stringify(f)).toBe(false);
              if (status === "paused" || status === "revoked") expect(f.error).toBeNull();
            }
          }
        }
      }
    }
    // The grid reaches every state word but never_synced (it always has cached rows), so it is not vacuous.
    expect(seen).toEqual(new Set(["ok", "syncing", "stale", "unreachable", "error", "paused", "disconnected"]));
  });
});

// The banks view's consent cell (src/rest/finance-routes.ts) is derived here too: it must not ask for the
// person over a failure that is not a refusal.
describe("financeHealth — only a refusal asks the person to reconnect", () => {
  // MUTATION: financeHealth ignores `refused` (every 'error' reads error) → red.
  it("an errored connection that the source did not refuse reads as one Postern tries again", () => {
    expect(financeHealth({ provider: "plaid", status: "error", itemStatus: "transient", refused: false })).toBe("ok");
    expect(financeHealth({ provider: "plaid", status: "error", itemStatus: null, refused: false })).toBe("unknown");
    expect(financeHealth({ provider: "simplefin", status: "error", itemStatus: null, refused: false })).toBe("ok");
  });

  it("a refused one still says so, and the Item's own word still wins", () => {
    expect(financeHealth({ provider: "plaid", status: "error", itemStatus: "transient", refused: true })).toBe("error");
    expect(financeHealth({ provider: "simplefin", status: "error", itemStatus: null, refused: true })).toBe("error");
    expect(financeHealth({ provider: "plaid", status: "error", itemStatus: "action_required", refused: false })).toBe("action_required");
    expect(financeHealth({ provider: "plaid", status: "error", itemStatus: "dead", refused: false })).toBe("error");
    expect(financeHealth({ provider: "plaid", status: "revoked", itemStatus: null, refused: false })).toBe("error");
  });
});
