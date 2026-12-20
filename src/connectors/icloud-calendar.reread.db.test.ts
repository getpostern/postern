// iCloud calendar RE-READ through the real runner — gated on DATABASE_URL. Two things the runner's
// cursor contract makes easy to get wrong (it saves a cursor only from a yielded record, and only
// when the whole run succeeds):
//   1. a re-read in a run that then fails on ANOTHER record must not repeat on every poll;
//   2. an event that changes into a body that cannot be read keeps every row it has in the store.
// The DAV server is faked and the clock is fixed. All values are invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { CAL_COLLECTION, FakeCalTransport, seriesIcs, type CalRound } from "./icloud-calendar.fixtures.js";
import type { DavObject } from "./dav-core.js";

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-00000000ca03";
const APP_PASSWORD = "dummy-apple-asp";
const APPLE_ID = "someone@example.com";
const DAY = 24 * 60 * 60 * 1000;
const TODAY = Date.parse("2026-12-19T12:00:00Z");

const URL = CAL_COLLECTION.url;
const obj = (name: string, body: string, etag = "e1"): DavObject => ({
  href: `${URL}${name}.ics`,
  etag,
  body,
});
const REVIEW = obj(
  "review",
  seriesIcs("REVIEW-RR", ["DTSTART:20200101T170000Z", "DTEND:20200101T180000Z", "RRULE:FREQ=WEEKLY"], {
    summary: "Review",
  }),
);
const STANDUP = obj(
  "standup",
  seriesIcs("STANDUP-RR", ["DTSTART:20210104T090000Z", "DURATION:PT15M", "RRULE:FREQ=WEEKLY;BYDAY=MO"], {
    summary: "Standup",
  }),
);
// A record the store refuses ('union:' is a reserved id namespace): it fails the whole run.
const POISON = obj("poison", seriesIcs("union:invented-poison", ["DTSTART:20270105T090000Z"]));
const TRUNCATED = obj("standup", STANDUP.body.slice(0, STANDUP.body.indexOf("END:VEVENT")), "e2");

describe.skipIf(!HAS_DB)("iCloud calendar: re-reads through the real runner (DB, DAV faked)", () => {
  let connectionId: string;
  let credentialId: string;
  let secretRef: string;
  let clockMs = TODAY;
  let transport: FakeCalTransport;
  const rounds: Array<Record<string, CalRound>> = [];

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    const { registerConnector } = await import("../sync/index.js");
    await pool.query(
      `insert into users (id, label) values ($1, 'icloud-cal-reread-db') on conflict (id) do nothing`,
      [TEST_USER],
    );
    secretRef = await seal({ userId: TEST_USER, provider: "apple", purpose: "access" }, APP_PASSWORD);
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
       values ($1, 'apple', 'static_token', $2, $3, 'active') returning id`,
      [TEST_USER, secretRef, APPLE_ID],
    );
    credentialId = cred.rows[0].id as string;
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'calendar', 'apple', 'active') returning id`,
      [TEST_USER, credentialId],
    );
    connectionId = conn.rows[0].id as string;
    transport = new FakeCalTransport([CAL_COLLECTION], rounds);
    registerConnector(new IcloudCalendarConnector(() => transport, { now: () => clockMs }));
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
    await pool.query(`delete from secrets where ref = $1`, [secretRef]);
    await pool.query(`delete from users where id = $1`, [TEST_USER]);
    await pool.end();
  });

  const cursor = async () => {
    const { pool } = await import("../db.js");
    const r = await pool.query(`select cursor from connectors where id = $1`, [connectionId]);
    return JSON.parse(r.rows[0].cursor as string).collections[URL];
  };
  const liveCount = async (uid: string) => {
    const { pool } = await import("../db.js");
    const r = await pool.query(
      `select count(*)::int n from calendar_events
        where connection_id = $1 and recurrence_master_id = $2 and deleted_at is null`,
      [connectionId, uid],
    );
    return r.rows[0].n as number;
  };
  const multigets = () => transport.takeCalls().filter((c) => c.op === "multiget").length;

  it("a re-read in a run that fails on another record is retried a day later, not on every poll", async () => {
    const { syncConnection } = await import("../sync/index.js");
    rounds.push({ [URL]: { changed: [REVIEW, STANDUP], nextToken: "t1", ctag: "a" } });
    const r0 = await syncConnection(connectionId, { sleep: async () => {} });
    expect(r0.ok).toBe(true);
    const due = Math.min(...(Object.values((await cursor()).rereadAt) as number[]));
    const savedBefore = JSON.stringify(await cursor());
    transport.takeCalls();

    // From the due date on, the server keeps reporting a record the store refuses, so every run fails
    // and no cursor is saved. The re-read must still happen only once a day.
    const polls = [0, 15 * 60 * 1000, 30 * 60 * 1000, DAY, DAY + 15 * 60 * 1000];
    const asked: number[] = [];
    for (const at of polls) {
      rounds.push({ [URL]: { changed: [POISON], present: [REVIEW, STANDUP], nextToken: "t2", ctag: "b" } });
      clockMs = due + at;
      const r = await syncConnection(connectionId, { sleep: async () => {} });
      expect(r.ok).toBe(false);
      asked.push(multigets());
    }
    expect(asked).toEqual([1, 0, 0, 1, 0]);
    expect(JSON.stringify(await cursor())).toBe(savedBefore); // nothing was saved by the failed runs

    // The bad record goes away: the next run succeeds and writes the occurrences that entered.
    rounds.push({
      [URL]: { deletions: [POISON.href], present: [REVIEW, STANDUP], nextToken: "t3", ctag: "c" },
    });
    clockMs = due + 3 * DAY;
    const before = await liveCount("REVIEW-RR");
    const ok = await syncConnection(connectionId, { sleep: async () => {} });
    expect(ok.ok).toBe(true);
    expect(multigets()).toBe(1);
    expect(await liveCount("REVIEW-RR")).toBeGreaterThan(before);
  });

  it("an event that changes into a body that cannot be read keeps every row it has", async () => {
    const { syncConnection } = await import("../sync/index.js");
    const before = await liveCount("STANDUP-RR");
    expect(before).toBeGreaterThan(60);
    rounds.push({ [URL]: { changed: [TRUNCATED], nextToken: "t4", ctag: "d" } });
    clockMs += 60 * 1000;
    const r = await syncConnection(connectionId, { sleep: async () => {} });
    expect(r.ok).toBe(true);
    expect(r.deleted).toBe(0);
    expect(await liveCount("STANDUP-RR")).toBe(before);

    // Deleted on the server later: the rows it tracked are still found and marked deleted. What stays
    // live is history only — occurrences that left the back of the window and so left tracking.
    rounds.push({ [URL]: { deletions: [TRUNCATED.href], nextToken: "t5", ctag: "e" } });
    clockMs += 60 * 1000;
    const r2 = await syncConnection(connectionId, { sleep: async () => {} });
    expect(r2.ok).toBe(true);
    expect(r2.deleted).toBeGreaterThan(60);
    const { pool } = await import("../db.js");
    const left = await pool.query(
      `select starts_at from calendar_events
        where connection_id = $1 and recurrence_master_id = 'STANDUP-RR' and deleted_at is null`,
      [connectionId],
    );
    for (const row of left.rows) expect((row.starts_at as Date).getTime()).toBeLessThan(clockMs - 90 * DAY);
  });
});
