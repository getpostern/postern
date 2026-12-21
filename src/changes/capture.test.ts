// The change-capture generator, DB-free: what it generates from the REGISTRY, and what it refuses.
// (The behaviour of the generated triggers is proved against Postgres in capture.db.test.ts.)

import { describe, it, expect } from "vitest";
import { REGISTRY, type SectorSchema } from "../core/schema.js";
import { CHANGE_BOUNDS, statedChangeBounds } from "./bounds.js";
import { captureHelpers, captureTables, compareColumns } from "./capture.js";

describe("change capture generator", () => {
  it("generates one trigger function per REGISTRY table, and only those", () => {
    const tables = captureTables();
    expect(tables.map((t) => t.key).sort()).toEqual(Object.keys(REGISTRY).sort());
    for (const t of tables) expect(t.fn.name).toBe(`postern_capture_${t.table}`);
  });

  it("stages exactly the serveDeduped (finance) tables, and logs every other one", () => {
    for (const t of captureTables()) {
      const staged = REGISTRY[t.key].serveDeduped === true;
      expect(t.staged).toBe(staged);
      expect(t.fn.body.includes("INSERT INTO change_log_stage")).toBe(staged);
      expect(t.fn.body.includes("INSERT INTO change_log (")).toBe(!staged);
    }
  });

  it("never compares raw, the row identity, or an engine marker; compares every other field", () => {
    for (const [key, s] of Object.entries(REGISTRY)) {
      const cols = compareColumns(key, s);
      const all = [...cols.real, ...cols.dates, ...cols.jsonb];
      expect(all).not.toContain("raw");
      expect(all).not.toContain("id");
      expect(all).not.toContain("source_object_id");
      for (const m of s.changes?.engineMarkers ?? []) expect(all).not.toContain(m);
      for (const f of Object.keys(s.fields)) {
        if (["id", "source_object_id", ...(s.changes?.engineMarkers ?? [])].includes(f)) continue;
        expect(all, `${key}.${f}`).toContain(f);
      }
    }
  });

  it("dating-only fields are compared only inside the 'something real changed' branch", () => {
    const home = captureTables().find((t) => t.key === "home")!;
    const body = home.fn.body;
    const guard = body.indexOf("IF d <> '{}'::jsonb THEN");
    expect(guard).toBeGreaterThan(0);
    expect(body.indexOf('OLD."state_timestamp"')).toBeGreaterThan(guard);
    expect(body.indexOf('OLD."state"')).toBeLessThan(guard);
  });

  it("bakes the stated bounds into the SQL, from the one constants module", () => {
    const workout = captureTables().find((t) => t.key === "health.workout")!;
    expect(workout.fn.body).toContain(`interval '${CHANGE_BOUNDS.historyGraceDays} days'`);
    expect(captureHelpers().find((h) => h.name === "postern_change_value")!.body).toContain(
      `> ${CHANGE_BOUNDS.maxValueBytes} THEN`,
    );
    expect(statedChangeBounds()).toEqual({
      maxAgeDays: CHANGE_BOUNDS.maxAgeDays,
      maxEntriesPerSector: CHANGE_BOUNDS.maxEntriesPerSector,
      historyGraceDays: CHANGE_BOUNDS.historyGraceDays,
      maxValueBytes: CHANGE_BOUNDS.maxValueBytes,
    });
  });

  it("is deterministic: the same REGISTRY gives byte-identical bodies (a no-op start depends on it)", () => {
    expect(captureTables()).toEqual(captureTables());
    expect(captureHelpers()).toEqual(captureHelpers());
  });

  it("refuses a REGISTRY rule naming a column that is not a field, or a non-timestamp history time", () => {
    const base: SectorSchema = { object: "thing", table: "things", fields: { id: "uuid", name: "text", at: "timestamptz" } };
    expect(() => compareColumns("x", { ...base, changes: { datesOnly: ["nope"] } })).toThrow(/not a field/);
    expect(() => compareColumns("x", { ...base, changes: { historyTime: "name" } })).toThrow(/timestamptz/);
    expect(compareColumns("x", { ...base, changes: { historyTime: "at" } }).historyTime).toBe("at");
  });
});

describe("REGISTRY change rules", () => {
  it("every name in a `changes` rule is a field of its object", () => {
    for (const [key, s] of Object.entries(REGISTRY)) {
      const names = [...(s.changes?.datesOnly ?? []), ...(s.changes?.engineMarkers ?? [])];
      if (s.changes?.historyTime) names.push(s.changes.historyTime);
      for (const n of names) expect(Object.keys(s.fields), `${key}: ${n}`).toContain(n);
    }
  });

  it("the finance engine's marker is declared on every deduplicated object", () => {
    for (const [key, s] of Object.entries(REGISTRY)) {
      if (!s.serveDeduped) continue;
      expect(s.changes?.engineMarkers, key).toContain("dedup_status");
    }
  });
});
