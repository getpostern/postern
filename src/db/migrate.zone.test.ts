// The migrator's sessions run on UTC, as every session of the gateway does (src/db/migrate.ts; review point 7):
// a person's own Postgres may run on another zone, and a migration or the restore check must give the same values
// as on the bundled one. The driver is faked: each session's first statement is recorded, no DB.
//
// MUTATION: remove the `set time zone 'UTC'` of runMigrations, or of migrationStatus → red.

import { describe, it, expect, vi, beforeEach } from "vitest";

const sessions: string[][] = [];

vi.mock("pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pg")>();
  class FakeClient {
    readonly log: string[] = [];
    constructor() {
      sessions.push(this.log);
    }
    on() {
      return this;
    }
    async connect() {}
    async query(text: string | { text: string }) {
      this.log.push(typeof text === "string" ? text : text.text);
      // Enough for the ledger to be read; anything that needs more fails, after the first statements.
      return { rows: [], rowCount: 0 };
    }
    async end() {}
  }
  return { ...actual, default: { ...actual.default, Client: FakeClient } };
});

beforeEach(() => {
  sessions.length = 0;
});

describe("the migrator's sessions are on UTC before their first statement", () => {
  it("runMigrations", async () => {
    const { runMigrations } = await import("./migrate.js");
    await runMigrations().catch(() => {}); // the fake answers nothing real: only the order of statements counts
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) expect(s[0]).toBe("set time zone 'UTC'");
  });

  it("migrationStatus", async () => {
    const { migrationStatus } = await import("./migrate.js");
    await migrationStatus().catch(() => {});
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) expect(s[0]).toBe("set time zone 'UTC'");
  });
});
