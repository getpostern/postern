// What a health wake-up says (ADR 0047): its arguments, its closed shape, and its id. Pure; the pin against a real
// read is in src/core/health.db.test.ts.

import { describe, it, expect } from "vitest";
import { HEALTH_EVENT_NAME, HEALTH_PAYLOAD_SCHEMA, healthEventIdOf, healthOccurrence, parseHealthArguments } from "./health-event.js";
import { schemaErrors } from "../test-support/schema-check.js";
import type { HealthRead } from "../core/health.js";

const read = (over: Partial<HealthRead> = {}): HealthRead => ({
  entries: [
    { connection_id: "11111111-1111-4111-8111-111111111111", sector: "mail", word: "stopped", at: "2026-12-21T10:00:00.000Z" },
    { connection_id: "22222222-2222-4222-8222-222222222222", sector: "home", word: "needs_person", at: "2026-12-21T09:00:00.000Z" },
  ],
  baseline: [],
  cursor: "c".repeat(76),
  reset: false,
  ...over,
});

describe("the arguments of connections.health", () => {
  it("defaults: every granted sector, an interval of 60 s", () => {
    expect(parseHealthArguments(undefined)).toEqual({ intervalSeconds: 60 });
    expect(parseHealthArguments(null)).toEqual({ intervalSeconds: 60 });
  });

  it("sectors, sorted and once each; the interval within its bounds", () => {
    expect(parseHealthArguments({ sectors: ["mail", "finance", "mail"], intervalSeconds: 10 })).toEqual({ sectors: ["finance", "mail"], intervalSeconds: 10 });
  });

  it("refuses what changes.matched takes and this event does not, and every bad shape", () => {
    for (const bad of [
      { kinds: ["appeared"] },
      { object: "mail" },
      { where: {} },
      { sectors: [] },
      { sectors: "mail" },
      { sectors: [1] },
      { sectors: Array.from({ length: 17 }, (_x, i) => `s${i}`) },
      { sectors: ["x".repeat(65)] },
      { intervalSeconds: 9 },
      { intervalSeconds: 86_401 },
      { intervalSeconds: 1.5 },
      [],
      "mail",
    ]) {
      expect(() => parseHealthArguments(bad)).toThrow();
    }
  });
});

describe("one health wake-up", () => {
  it("carries the read's entries and baseline, in the published closed shape, and its earliest time", () => {
    const r = read({ baseline: ["home"] });
    const o = healthOccurrence({ intervalSeconds: 60 }, r)!;
    expect(o.name).toBe(HEALTH_EVENT_NAME);
    expect(o.data).toEqual({ connections: r.entries, baseline: ["home"] });
    expect(o.timestamp).toBe("2026-12-21T09:00:00.000Z");
    expect(schemaErrors(HEALTH_PAYLOAD_SCHEMA, o.data)).toEqual([]);
  });

  // Mutation: the payload copies whatever an entry holds → a field added to an entry leaks into every body.
  it("names nothing but the four facts of each entry, whatever else an entry were to hold", () => {
    const leaky = read();
    (leaky.entries[0] as unknown as Record<string, unknown>).label = "Example Bank";
    const o = healthOccurrence({ intervalSeconds: 60 }, leaky)!;
    expect(JSON.stringify(o)).not.toContain("Example Bank");
    expect(schemaErrors(HEALTH_PAYLOAD_SCHEMA, o.data)).toEqual([]);
  });

  it("a read that lists no connection gives no wake-up", () => {
    expect(healthOccurrence({ intervalSeconds: 60 }, read({ entries: [], baseline: ["mail"] }))).toBeNull();
  });

  // Mutation: the id leaves out an entry's word, or its time, or the baseline; or carries the position.
  it("its id is the same for the same entries and differs when any of them, or the baseline, differs", () => {
    const args = { intervalSeconds: 60 };
    const id = healthEventIdOf(args, read());
    expect(id).toMatch(/^hl_[A-Za-z0-9_-]{22}$/);
    expect(healthEventIdOf(args, read({ cursor: "d".repeat(76) }))).toBe(id); // the position is not in it
    expect(healthEventIdOf(args, read({ entries: [...read().entries].reverse() }))).toBe(id);
    const changed = read();
    changed.entries[0] = { ...changed.entries[0], word: "delivering" };
    expect(healthEventIdOf(args, changed)).not.toBe(id);
    const later = read();
    later.entries[0] = { ...later.entries[0], at: "2026-12-21T10:00:01.000Z" };
    expect(healthEventIdOf(args, later)).not.toBe(id);
    expect(healthEventIdOf(args, read({ baseline: ["mail"] }))).not.toBe(id);
    expect(healthEventIdOf({ sectors: ["mail"], intervalSeconds: 60 }, read())).not.toBe(id);
  });
});
