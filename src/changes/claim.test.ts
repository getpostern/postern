// Claims (src/changes/claim.ts): the pure checks. The database side is src/changes/claim.db.test.ts.
// All data is invented.

import { describe, it, expect } from "vitest";
import { REGISTRY } from "../core/schema.js";
import type { SyncPolicy } from "../connectors/types.js";
import { claimMatchSql, claimRefusal, declaresAppeared, registryEntryOf } from "./claim.js";

const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 3600, freshnessToleranceSec: 3600, supportsIncremental: true };
const everything: SyncPolicy = {
  ...POLL,
  claims: {
    calendar_event: { appeared: "an invented window move" },
    home_entity: { appeared: "an invented re-read", removed: "an invented re-id" },
  },
};

describe("claimRefusal", () => {
  // Mutation: the Home Assistant refusal removed.
  it("refuses every claim from Home Assistant, even a declared one", () => {
    const ha = { provider: "home_assistant", policy: everything };
    expect(claimRefusal(ha, REGISTRY.home, "appeared")).toMatch(/refused for 'home_assistant'/);
    expect(claimRefusal(ha, REGISTRY.home, "removed", true)).toMatch(/refused for 'home_assistant'/);
    expect(claimRefusal(ha, REGISTRY.calendar, "appeared")).toMatch(/refused for 'home_assistant'/);
    expect(declaresAppeared(ha, REGISTRY.calendar)).toBe(false);
  });

  it("accepts a declared claim from another provider; refuses one not declared", () => {
    const w = { provider: "invented_calendar", policy: everything };
    expect(claimRefusal(w, REGISTRY.calendar, "appeared")).toBeNull();
    expect(claimRefusal(w, REGISTRY.calendar, "removed")).toMatch(/not declared/);
    expect(declaresAppeared(w, REGISTRY.calendar)).toBe(true);
    expect(declaresAppeared({ provider: "invented_calendar", policy: POLL }, REGISTRY.calendar)).toBe(false);
    expect(declaresAppeared(undefined, REGISTRY.calendar)).toBe(false);
  });

  it("finds a REGISTRY entry by its table, and only a REGISTRY table", () => {
    expect(registryEntryOf("calendar_events")?.object).toBe("calendar_event");
    expect(registryEntryOf("connectors")).toBeUndefined();
  });

  it("the trigger's side refuses a table name outside the strict pattern", () => {
    expect(() => claimMatchSql("contacts'; drop table x; --")).toThrow(/refusing table name/);
    expect(claimMatchSql("contacts").head).toContain("' contacts '");
  });
});
