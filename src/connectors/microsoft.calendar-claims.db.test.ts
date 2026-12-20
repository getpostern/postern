// Microsoft calendar: the window moves forward, and the record of changes stays true (the claim,
// src/changes/claim.ts). Gated on DATABASE_URL (the ADR-0015 guard forces a *_test database). Graph is
// mocked; the writes go through the real runner and the real capture trigger. All data is invented.
//
// The pair the plan asks for, in ONE run: the events the moved window brings into view are not news,
// and an event the source changed, or made, in the same run is.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { MicrosoftConnector } from "./microsoft.js";
import { calPageWithDelta } from "./microsoft.fixtures.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-0000000007c1";
const DAY = 86_400_000;
const GRAPH = "https://graph.microsoft.com/v1.0";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/** A Graph calendarView event (zone-less UTC dateTime, as Graph sends it without a Prefer header). */
function event(id: string, subject: string, startInMs: number, modifiedAgoMs: number): Record<string, unknown> {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString().replace("Z", "0000");
  return {
    id,
    type: "singleInstance",
    subject,
    start: { dateTime: at(startInMs), timeZone: "UTC" },
    end: { dateTime: at(startInMs + 3_600_000), timeZone: "UTC" },
    isAllDay: false,
    isCancelled: false,
    lastModifiedDateTime: new Date(Date.now() - modifiedAgoMs).toISOString(),
  };
}

describe.skipIf(!HAS_DB)("Microsoft calendar: a window move is quiet, a real change in the same run is recorded", () => {
  let pool: typeof import("../db.js").pool;
  let connectionId: string;
  let credentialId: string;
  let secretRef: string;

  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    const { seal } = await import("../secrets/index.js");
    await pool.query(`insert into users (id, label) values ($1, 'microsoft-calendar-claims-test') on conflict (id) do nothing`, [USER]);
    secretRef = await seal({ userId: USER, provider: "microsoft", purpose: "access" }, "dummy-graph-access-token");
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, status, expires_at)
       values ($1, 'microsoft', 'first_party', $2, 'active', $3) returning id`,
      [USER, secretRef, new Date(Date.now() + 3_600_000)],
    );
    credentialId = cred.rows[0].id as string;
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'calendar', 'microsoft', 'active') returning id`,
      [USER, credentialId],
    );
    connectionId = conn.rows[0].id as string;
    // The load fact: this connection's first load is OVER, so its writes are news unless claimed.
    await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [connectionId]);
  });

  afterAll(async () => {
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
    await pool.query(`delete from secrets where ref = $1`, [secretRef]);
    await pool.end();
  });

  // Mutations: Microsoft never claims (the pair's first half goes red); it claims without the modified
  // check (the new far event goes quiet); the trigger reads the claim for `changed` too.
  it("re-anchor: the window's new events are quiet; a moved event and a new far event are recorded", async () => {
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    registerConnector(new MicrosoftConnector());
    const planning = (subject: string, modifiedAgoMs: number) => event("ev-planning", subject, 10 * DAY, modifiedAgoMs);

    // Run 1, on a far window (no re-anchor): the planning meeting is stored. A real appearance.
    const far = { ws: new Date(Date.now() - 300 * DAY).toISOString(), we: new Date(Date.now() + 300 * DAY).toISOString() };
    await pool.query(`update connectors set cursor = $2 where id = $1`, [
      connectionId,
      JSON.stringify({ ...far, link: `${GRAPH}/me/calendarView/delta?$deltatoken=CAL_R1` }),
    ]);
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.includes("$deltatoken=CAL_R1")) return new Response(JSON.stringify(calPageWithDelta([planning("Planning", 40 * DAY)], "CAL_R2")));
      throw new Error(`unexpected url: ${url}`);
    }) as unknown as typeof globalThis.fetch;
    const r1 = await syncConnection(connectionId, { attempts: 1 });
    expect(r1.ok, r1.error).toBe(true);

    // Now the stored window ends 100 days ahead: the next run re-anchors to now ± 365 days.
    const oldEnd = new Date(Date.now() + 100 * DAY).toISOString();
    await pool.query(`update connectors set cursor = $2 where id = $1`, [
      connectionId,
      JSON.stringify({ ws: new Date(Date.now() - 500 * DAY).toISOString(), we: oldEnd, link: `${GRAPH}/me/calendarView/delta?$deltatoken=CAL_OLD` }),
    ]);
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.includes("/me/calendarView/delta") && url.includes("startDateTime=")) {
        return new Response(
          JSON.stringify(
            calPageWithDelta(
              [
                event("ev-quarterly", "Quarterly review", 200 * DAY, 30 * DAY), // the window brought it: quiet
                event("ev-offsite", "Team offsite", 250 * DAY, 5 * 60_000), // made at the source 5 min ago
                planning("Planning (room 4B)", 10 * 60_000), // changed at the source 10 min ago
              ],
              "CAL_NEW",
            ),
          ),
        );
      }
      throw new Error(`unexpected url: ${url}`);
    }) as unknown as typeof globalThis.fetch;
    const r2 = await syncConnection(connectionId, { attempts: 1 });
    expect(r2.ok, r2.error).toBe(true);

    const log = await pool.query(
      `select kind, source_object_id as soid, fields from change_log where connection_id = $1 order by txid, seq`,
      [connectionId],
    );
    expect(log.rows.map((e) => `${e.kind} ${e.soid}`)).toEqual([
      "appeared ev-planning", // run 1
      "appeared ev-offsite", // run 2: a real new event, though it is past the old end
      "changed ev-planning", // run 2: a real change, in the same run as the window move
    ]);
    expect(Object.keys(log.rows[2].fields)).toContain("summary");

    // The quiet one is stored all the same: the cache stays faithful.
    const rows = await pool.query(
      `select source_object_id, summary, deleted_at from calendar_events where connection_id = $1 order by source_object_id`,
      [connectionId],
    );
    expect(rows.rows.map((x) => [x.source_object_id, x.summary, x.deleted_at])).toEqual([
      ["ev-offsite", "Team offsite", null],
      ["ev-planning", "Planning (room 4B)", null],
      ["ev-quarterly", "Quarterly review", null],
    ]);
    // The chain completed, so the cursor no longer carries the old end.
    const cur = await pool.query(`select cursor from connectors where id = $1`, [connectionId]);
    const c = JSON.parse(cur.rows[0].cursor) as { link: string; prior?: string };
    expect(c.link).toContain("$deltatoken=CAL_NEW");
    expect(c.prior).toBeUndefined();
  });
});
