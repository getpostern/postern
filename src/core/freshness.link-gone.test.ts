// A bank whose link is gone, in the one freshness derivation (docs/specs/after-an-erase-a-bank-is-told-truly.md,
// Acceptance 4). Pure and DB-free. An erase stamps ITEM_REMOVED only when Plaid confirmed the removal; from then
// on every reader (the Console, describe_context, the health check) gets the same tuple from deriveFreshness:
// the person must act, nothing retries it, and the link is gone, so nothing may offer to renew it.

import { describe, it, expect } from "vitest";
import { deriveFreshness, financeHealth, ITEM_REMOVED, LINK_GONE_MESSAGE } from "./freshness.js";
import { healthWordOfRow } from "./health-word.js";
import { tupleOfRow, connectionWordOf } from "./connection-word.js";

const NOW = new Date("2026-12-24T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

type Input = Parameters<typeof deriveFreshness>[0];
const input = (over: Partial<Input> = {}): Input => ({
  status: "active",
  mode: "poll",
  pushKind: null,
  lastSyncedAt: hoursAgo(1),
  nextSyncAt: null,
  intervalSec: 21600,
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

const GONE = { message: LINK_GONE_MESSAGE, since: null, retrying: false, needs_person: true, link_gone: true };

describe("deriveFreshness — a link that is gone", () => {
  // MUTATION: drop the ITEM_REMOVED branch in deriveFromRow → a healthy bank reads `ok` with no complaint → red.
  it("a removed Item on an active bank whose last sync was fine: error, loud, the person must act, link_gone", () => {
    const f = deriveFreshness(input({ itemStatus: ITEM_REMOVED }), NOW);
    expect(f.state).toBe("error");
    expect(f.alarm).toBe(true);
    expect(f.error).toEqual(GONE);
    expect(f.next_expected_at).toBeNull();
  });

  it("wins over a failed run's complaint and over a pause; a revoked connection still reads disconnected", () => {
    const failed = deriveFreshness(
      input({ status: "error", itemStatus: ITEM_REMOVED, lastError: "plaid transactions_sync failed: 400 ITEM_NOT_FOUND", lastErrorAt: hoursAgo(1) }),
      NOW,
    );
    expect(failed.error).toEqual(GONE);
    expect(deriveFreshness(input({ status: "paused", itemStatus: ITEM_REMOVED }), NOW).error).toEqual(GONE);
    expect(deriveFreshness(input({ status: "syncing", itemStatus: ITEM_REMOVED }), NOW).error).toEqual(GONE);
    const revoked = deriveFreshness(input({ status: "revoked", itemStatus: ITEM_REMOVED }), NOW);
    expect(revoked.state).toBe("disconnected");
    expect(revoked.error).toBeNull();
  });

  // MUTATION: drop the link_gone exemption from the calm window in deriveFreshness → the act calms it → red.
  it("is never calmed by the person's act: no run can clear it", () => {
    const f = deriveFreshness(input({ itemStatus: ITEM_REMOVED, activatedAt: hoursAgo(0.1), lastSyncedAt: hoursAgo(2) }), NOW);
    expect(f.state).toBe("error");
    expect(f.error?.link_gone).toBe(true);
  });

  it("every other Item standing leaves the tuple to the row, and never says link_gone", () => {
    for (const itemStatus of ["ok", "dead", "action_required", "transient", null, undefined]) {
      const f = deriveFreshness(input({ itemStatus }), NOW);
      expect(f.state).toBe("ok");
      expect(f.error).toBeNull();
    }
  });
});

describe("financeHealth and the one word — a removed Item asks for the person", () => {
  // MUTATION: drop `|| itemStatus === ITEM_REMOVED` in financeHealth → a removed bank reads `ok` → red.
  it("financeHealth reads a removed Item as error, for Plaid only", () => {
    expect(financeHealth({ provider: "plaid", status: "active", itemStatus: ITEM_REMOVED, alarm: false, needsPerson: false })).toBe("error");
    expect(financeHealth({ provider: "simplefin", status: "active", itemStatus: ITEM_REMOVED, alarm: false, needsPerson: false })).toBe("ok");
  });

  // MUTATION: health-word's `paused` ignores link_gone → a paused removed bank is told `paused` → red.
  it("a paused bank whose link is gone is told needs_person, as its tuple says, not paused", () => {
    const row = { provider: "plaid", status: "paused", mode: "poll" as const, pushKind: null, intervalSec: 21600, itemStatus: ITEM_REMOVED };
    const tuple = deriveFreshness(input({ status: "paused", itemStatus: ITEM_REMOVED }), NOW);
    expect(healthWordOfRow(row, tuple, NOW)).toBe("needs_person");
    const plainPause = deriveFreshness(input({ status: "paused" }), NOW);
    expect(healthWordOfRow({ ...row, itemStatus: "ok" }, plainPause, NOW)).toBe("paused");
  });

  // MUTATION: tupleOfRow stops passing item_status → describe_context and the health check lose it → red.
  it("the row adapter every reader uses carries the Item standing into the tuple and the word", () => {
    const row = {
      provider: "plaid", status: "active", last_synced_at: hoursAgo(1), last_error: null, last_error_at: null, failing_since: null,
      refused_at: null, sync_interval_sec: null, stream_state: null, stream_error: null, stream_changed_at: null, item_status: ITEM_REMOVED,
    };
    expect(tupleOfRow(row, NOW).error).toEqual(GONE);
    expect(connectionWordOf(row, NOW)).toBe("needs_person");
  });
});
