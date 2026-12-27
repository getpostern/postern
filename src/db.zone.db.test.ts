// Every session of the gateway runs on UTC, also on a person's own Postgres in another zone
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 9, acceptance 10).
//
// The database's own zone is simulated per session: PGOPTIONS starts each new session of the pool on a zone
// east or west of UTC, as a server whose `timezone` is that zone would. The process-wide pool of src/db.ts is
// loaded fresh for each zone, so its own `connect` handler is what is tested.
//
// MUTATION: remove `verify: verifyOnUtc` from the pool in src/db.ts → red (the session keeps its zone: `to_jsonb` of
// a time is written in its offset, and a day across the change of daylight saving is 23 hours in Los Angeles).

import { describe, it, expect, vi, afterEach } from "vitest";
import pg from "pg";

const HAS_DB = !!process.env.DATABASE_URL;
const before = process.env.PGOPTIONS;

afterEach(() => {
  if (before === undefined) delete process.env.PGOPTIONS;
  else process.env.PGOPTIONS = before;
  vi.resetModules();
});

describe.skipIf(!HAS_DB)(
  "every session of the gateway's pool is on UTC, whatever the database's zone",
  () => {
    for (const zone of ["Asia/Kolkata", "America/Los_Angeles"]) {
      it(`a database whose sessions start on ${zone}`, async () => {
        process.env.PGOPTIONS = `-c TimeZone=${zone}`;

        // Guard: a session that nobody puts on UTC is really on that zone (so this test can fail).
        const plain = new pg.Client({ connectionString: process.env.DATABASE_URL });
        await plain.connect();
        try {
          expect(
            (await plain.query<{ z: string }>("select current_setting('TimeZone') as z")).rows[0].z,
          ).toBe(zone);
        } finally {
          await plain.end();
        }

        vi.resetModules();
        const { pool } = await import("./db.js");
        try {
          const r = await pool.query<{ z: string; j: string; plus: Date }>(
            `select current_setting('TimeZone') as z,
                  to_jsonb('2026-03-10T00:00:00Z'::timestamptz)::text as j,
                  '2026-03-07T12:00:00Z'::timestamptz + interval '1 day' as plus`,
          );
          expect(r.rows[0].z).toBe("UTC");
          // What the record of changes stores for a time (src/changes/capture.ts, to_jsonb in the trigger).
          expect(r.rows[0].j).toBe('"2026-03-10T00:00:00+00:00"');
          // A day is 24 hours, also across the change of daylight saving on 8 March 2026.
          expect(r.rows[0].plus.toISOString()).toBe("2026-03-08T12:00:00.000Z");

          // The Home Assistant writer opens its own session with the pool's options (not from the pool):
          // its settings put it on UTC too. MUTATION: drop the TimeZone from WRITER_SESSION_SETTINGS → red.
          const { WRITER_SESSION_SETTINGS } = await import("./connectors/homeassistant.js");
          const writer = new pg.Client((pool as unknown as { options: pg.ClientConfig }).options);
          await writer.connect();
          try {
            await writer.query(WRITER_SESSION_SETTINGS);
            const w = await writer.query<{ z: string }>("select current_setting('TimeZone') as z");
            expect(w.rows[0].z).toBe("UTC");
          } finally {
            await writer.end();
          }
        } finally {
          await pool.end();
        }
      });
    }
  },
);
