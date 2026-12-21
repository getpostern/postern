// Google calendars by app password in the record of changes, composed: the REAL runner and capture
// trigger, the REAL Google composite (gmail-account.ts) with the calendar connector over the REAL Google
// transport, against the fake Google server (dav-core.google.fixtures.ts). `npm run test:db` only. Every
// name, address and event is invented.
//
// One Google account lists several calendars, and one event in two of them keeps one row, showing one
// copy (icloud-calendar.ts, ONE ID, MANY COPIES). When the shown copy goes, the other takes over as a
// change, never as a removal and an appearance; a weekly re-read in the same run stays quiet.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { GmailAccountConnector, GOOGLE_NAMES, type GmailMailPart } from "./gmail-account.js";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { IcloudContactsConnector } from "./icloud-contacts.js";
import { googleDavTransportFactory } from "./dav-core.js";
import { fakeGoogle, GOOGLE_ADDRESS, GOOGLE_APP_PASSWORD, CAL_MAIN, CAL_TEAM, type FakeGoogle } from "./dav-core.google.fixtures.js";
import type { SyncContext } from "./types.js";

// tsdav binds the global fetch at import: trap it before any import runs.
const trap = vi.hoisted(() => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("test: a request bypassed the fake server");
  }) as typeof fetch;
  return { real };
});

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-0000000d4e81";
const DAY = 86_400_000;
const TODAY = Date.parse("2026-12-19T12:00:00Z");
const BEFORE = "20260101T000000Z";
const DURING = "20261101T000000Z";

const mail: GmailMailPart = {
  provider: "gmail",
  sector: "mail",
  objectType: "message",
  policy: { mode: "poll", defaultIntervalSec: 600, minIntervalSec: 300, freshnessToleranceSec: 600, supportsIncremental: true },
  actions: [],
  async *sync(_ctx: SyncContext) {},
  normalize: () => ({}),
  strongKeys: () => ({}),
  async execute() {
    throw new Error("test: no actions");
  },
  async checkSignIn() {
    return "ok" as const;
  },
};

/** A Google-shaped event body: Google's own PRODID, and a DTSTAMP of the moment it was served. */
const gcal = (uid: string, lines: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    ...lines,
    "DTSTAMP:20261219T120000Z",
    `UID:${uid}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n") + "\r\n";

describe.skipIf(!HAS_DB)("Google calendars by app password: a takeover of the shown copy is a change (DB, fake Google)", () => {
  let pool: typeof import("../db.js").pool;
  let secretRef = "";
  let credentialId = "";
  let connectionId = "";
  let clock = TODAY;
  let server: FakeGoogle;

  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    const { seal } = await import("../secrets/index.js");
    const { registerConnector } = await import("../sync/index.js");
    await pool.query(`insert into users (id, label) values ($1, 'google-cal-changes') on conflict (id) do nothing`, [TEST_USER]);
    secretRef = await seal({ userId: TEST_USER, provider: "gmail", purpose: "access" }, GOOGLE_APP_PASSWORD);
    credentialId = (
      await pool.query(
        `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
         values ($1, 'gmail', 'static_token', $2, $3, 'active') returning id`,
        [TEST_USER, secretRef, GOOGLE_ADDRESS],
      )
    ).rows[0].id as string;
    connectionId = (
      await pool.query(
        `insert into connectors (user_id, credential_id, sector, provider, status, created_at)
         values ($1, $2, 'calendar', 'gmail', 'active', $3) returning id`,
        [TEST_USER, credentialId, new Date(TODAY - 400 * DAY)],
      )
    ).rows[0].id as string;
    server = fakeGoogle();
    globalThis.fetch = server.fetch;
    registerConnector(
      new GmailAccountConnector({
        mail,
        calendar: new IcloudCalendarConnector(googleDavTransportFactory, { names: GOOGLE_NAMES, now: () => clock }),
        contacts: new IcloudContactsConnector(googleDavTransportFactory, { names: GOOGLE_NAMES, now: () => clock }),
      }),
    );
  });

  afterAll(async () => {
    globalThis.fetch = trap.real;
    if (!HAS_DB) return;
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
    await pool.query(`delete from secrets where ref = $1`, [secretRef]);
    await pool.query(`delete from users where id = $1`, [TEST_USER]);
    await pool.end();
  });

  const entries = async () =>
    (
      await pool.query(`select kind, source_object_id as soid, fields from change_log where connection_id = $1 order by txid, seq`, [
        connectionId,
      ])
    ).rows as Array<{ kind: string; soid: string; fields: Record<string, unknown> | null }>;

  async function sync(): Promise<Array<{ kind: string; soid: string; fields: Record<string, unknown> | null }>> {
    const { syncConnection } = await import("../sync/index.js");
    const before = (await entries()).length;
    const r = await syncConnection(connectionId, { attempts: 1 });
    expect(r.ok, r.error).toBe(true);
    return (await entries()).slice(before);
  }

  const live = async (prefix: string) =>
    (
      await pool.query(
        `select source_object_id, location from calendar_events
          where connection_id = $1 and deleted_at is null and starts_with(source_object_id, $2) order by 1`,
        [connectionId, prefix],
      )
    ).rows as Array<{ source_object_id: string; location: string | null }>;

  // Mutations: the composite does not declare its calendar part's claims (the re-read's claims fail the
  // run); the takeover is written as a removal and an appearance.
  it("the shown copy is deleted in a run with a weekly re-read: one `changed`, and the next dates are quiet", async () => {
    const shared = (room: string) =>
      gcal("SHARED", ["DTSTART:20261229T150000Z", "DTEND:20261229T160000Z", "SUMMARY:Offsite plan", `LOCATION:${room}`, `LAST-MODIFIED:${BEFORE}`]);
    server.put(CAL_MAIN, "shared.ics", shared("Room 1"));
    server.put(CAL_TEAM, "shared.ics", shared("Room 2"));
    server.put(CAL_MAIN, "weekly.ics", gcal("WEEKLY", ["DTSTART:20260105T090000Z", "DTEND:20260105T093000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Sync", `LAST-MODIFIED:${DURING}`]));

    expect(await sync()).toEqual([]); // the first load
    const loaded = await pool.query(
      `update change_log_load set watching_since = '2026-06-01T00:00:00Z' where connection_id = $1 and loaded returning 1`,
      [connectionId],
    );
    expect(loaded.rowCount).toBe(1);
    // The calendar whose address sorts first is shown: the account's own.
    expect((await live("SHARED")).map((r) => r.location)).toEqual(["Room 1"]);

    const cursor = JSON.parse((await pool.query(`select cursor from connectors where id = $1`, [connectionId])).rows[0].cursor as string);
    const due = Object.values(cursor.collections as Record<string, { rereadAt: Record<string, number> }>)
      .flatMap((c) => Object.entries(c.rereadAt))
      .filter(([key]) => key.endsWith("weekly.ics"))
      .map(([, at]) => at);
    expect(due.length).toBe(1);
    const weeklyBefore = (await live("WEEKLY::")).length;

    server.remove(CAL_MAIN, "shared.ics");
    clock = due[0] + DAY;
    const log = await sync();
    expect((await live("WEEKLY::")).length).toBeGreaterThan(weeklyBefore);
    expect(await live("SHARED")).toEqual([{ source_object_id: "SHARED", location: "Room 2" }]);
    expect(log.map((e) => `${e.kind} ${e.soid}`)).toEqual(["changed SHARED"]);
    expect(log[0].fields?.location).toEqual(["Room 1", "Room 2"]);
  });
});
