// The calm after the person's act, in the one derivation (ADR 0047 decision 3; design note 1.4; after the reviews):
// after a resume or a reconnect, a tuple that would be loud reads calm until a run ends after it, within a bound that
// depends on the kind of connection, and only when a run will follow. Pure, on a driven clock.

import { describe, it, expect } from "vitest";
import { STREAM_DWELL_MS, WEBHOOK_STALE_MS, calmAfterActMs, deriveFreshness, pollAlarmGraceMs, runsAfterAct } from "./freshness.js";

const NOW = new Date("2026-12-22T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const CADENCE = 600;
const FAR = pollAlarmGraceMs(CADENCE);
type Input = Parameters<typeof deriveFreshness>[0];
const tuple = (over: Partial<Input> = {}) =>
  deriveFreshness(
    {
      status: "active",
      mode: "poll",
      pushKind: null,
      lastSyncedAt: ago(30 * HOUR), // paused, or broken, for hours
      nextSyncAt: null,
      intervalSec: CADENCE,
      cachedCount: 0,
      streamState: null,
      streamError: null,
      streamChangedAt: null,
      lastError: null,
      lastErrorAt: null,
      failingSince: null,
      refusedAt: null,
      needsPerson: null,
      activatedAt: ago(MIN),
      ...over,
    },
    NOW,
  );
const calm = (over: Partial<Input> = {}) => {
  const t = tuple(over);
  return { state: t.state, alarm: t.alarm, error: t.error };
};

describe("the calm after the person's act", () => {
  // Mutation: the window left out of the derivation (only the word had it before the reviews).
  it("a resume after a long pause is calm, not 'overdue by several cadences'", () => {
    expect(calm({ activatedAt: null })).toMatchObject({ state: "stale", alarm: true });
    expect(calm()).toEqual({ state: "syncing", alarm: false, error: null });
  });

  // Mutation: a run that ends at the act's own moment does not end it; or a failed run does not.
  it("ends when a run ends after the act, or at its moment, success or failure: then the row decides", () => {
    expect(calm({ lastSyncedAt: ago(MIN) })).toEqual({ state: "ok", alarm: false, error: null });
    expect(calm({ status: "error", lastErrorAt: ago(MIN), lastError: "invented failure", failingSince: ago(MIN) })).toMatchObject({ state: "error", alarm: true });
    expect(calm({ status: "error", lastErrorAt: ago(30_000), lastError: "invented failure", failingSince: ago(30_000) })).toMatchObject({ state: "error" });
    // A run that ended before the act does not end it.
    expect(calm({ lastErrorAt: ago(2 * MIN), status: "error", lastError: "invented failure", failingSince: ago(2 * MIN) })).toEqual({ state: "syncing", alarm: false, error: null });
  });

  // Mutation: one bound for every kind of connection.
  it("lasts at most a bound that depends on the kind of connection", () => {
    expect(calmAfterActMs("poll", null, CADENCE)).toBe(FAR);
    expect(calmAfterActMs("push", "stream", null)).toBe(STREAM_DWELL_MS);
    expect(calmAfterActMs("push", "webhook", null)).toBe(WEBHOOK_STALE_MS);
    expect(calmAfterActMs(null, null, null)).toBe(pollAlarmGraceMs(0));
    // At its bound, each kind reads as its row says again.
    expect(calm({ activatedAt: ago(FAR - 1) }).state).toBe("syncing");
    expect(calm({ activatedAt: ago(FAR) })).toMatchObject({ state: "stale", alarm: true });
    const stream = { mode: "push" as const, pushKind: "stream" as const, intervalSec: null, streamState: "down", streamChangedAt: ago(30 * HOUR) };
    expect(calm({ ...stream, activatedAt: ago(STREAM_DWELL_MS - 1) }).state).toBe("syncing");
    expect(calm({ ...stream, activatedAt: ago(STREAM_DWELL_MS) })).toMatchObject({ state: "unreachable", alarm: true });
  });

  // Mutation: the window replaces a tuple that is calm anyway.
  it("changes nothing on a tuple that is calm anyway: a first load, a late tick, a webhook source's quiet", () => {
    expect(calm({ lastSyncedAt: null })).toEqual({ state: "never_synced", alarm: false, error: null });
    expect(calm({ lastSyncedAt: ago(30 * MIN) })).toEqual({ state: "stale", alarm: false, error: null });
    const webhook = { mode: "push" as const, pushKind: "webhook" as const, intervalSec: null, lastSyncedAt: ago(WEBHOOK_STALE_MS + HOUR) };
    expect(calm({ ...webhook })).toEqual({ state: "stale", alarm: false, error: null }); // not a fault, before or after
  });

  // F2. Mutation: the window covers a row that no run will follow.
  it("is only for an act after which a run will follow: never a refusal the act left held", () => {
    // A held reconnect leaves the row refused and unpolled: the person must still act.
    const held = calm({ status: "error", lastErrorAt: ago(10 * MIN), lastError: "invented refusal", failingSince: ago(10 * MIN), refusedAt: ago(10 * MIN), needsPerson: true });
    expect(held).toMatchObject({ state: "error", alarm: true, error: { needs_person: true } });
    // A push connection in error: nothing restarts it until its credential or address changes.
    expect(calm({ status: "error", mode: "push", pushKind: "stream", intervalSec: null, lastError: "auth failed: invalid token", streamState: "down" })).toMatchObject({ state: "error", error: { needs_person: true } });
    // A connection nothing polls.
    expect(calm({ mode: null, intervalSec: null, status: "error", lastError: "no connector registered" })).toMatchObject({ state: "error" });
    // The end of a hold (a re-approval, an app set again): the row stays 'error', with no refusal; the scheduler
    // polls it, so the window holds until that run.
    expect(calm({ status: "error", lastErrorAt: ago(5 * HOUR), lastError: "invented refusal", failingSince: ago(30 * HOUR), needsPerson: true })).toEqual({ state: "syncing", alarm: false, error: null });
    // A pause and a removal win outright.
    expect(calm({ status: "paused" }).state).toBe("paused");
    expect(calm({ status: "revoked" }).state).toBe("disconnected");
  });

  it("which rows a run will follow, row by row", () => {
    const r = (status: string, mode: "poll" | "push" | "on_demand" | null, refused = false) => runsAfterAct({ status, mode, refusedAt: refused ? ago(MIN) : null });
    expect([r("active", "poll"), r("syncing", "poll"), r("error", "poll"), r("error", "poll", true)]).toEqual([true, true, true, false]);
    expect([r("active", "push"), r("error", "push"), r("syncing", "push")]).toEqual([true, false, false]);
    expect([r("active", "on_demand"), r("active", null)]).toEqual([false, false]);
  });

  it("an act stamped ahead of the clock counts as an act now", () => {
    expect(calm({ activatedAt: new Date(NOW.getTime() + MIN).toISOString() }).state).toBe("syncing");
  });
});
