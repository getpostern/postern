// iCloud calendar UPGRADE REPAIR through the real runner — gated on DATABASE_URL. Stands up an install
// that ran a build from before the repeating-event fix (its rows and its old-shape cursor, written
// through the normal ingest path), then runs ONE ordinary sync of the fixed connector with nothing
// changed on the (faked) server, and checks the store: the wrong rows are marked deleted, the right
// rows are live, and a row that was already right is the same row (same id, same source_object_id,
// not rewritten).
// The clock is fixed, so nothing here depends on the day or the machine's time zone. All values are
// invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { RawRecord } from "./types.js";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import {
  CAL_COLLECTION,
  FakeCalTransport,
  legacyRows,
  seriesIcs,
  type CalRound,
} from "./icloud-calendar.fixtures.js";
import { davHrefKey, type DavObject } from "./dav-core.js";

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-00000000ca02";
const APP_PASSWORD = "dummy-apple-asp";
const APPLE_ID = "someone@example.com";
const DAY = 24 * 60 * 60 * 1000;
const TODAY = Date.parse("2026-12-19T12:00:00Z");
const OLD_RUN = TODAY - 2 * DAY; // when the old build last synced

const URL = CAL_COLLECTION.url;
const obj = (name: string, body: string): DavObject => ({ href: `${URL}${name}.ics`, etag: "e1", body });
const BDAY = obj(
  "bday",
  seriesIcs("BDAY-DB", ["DTSTART;VALUE=DATE:20150305", "RRULE:FREQ=YEARLY"], { summary: "Birthday" }),
);
const REVIEW = obj(
  "review",
  seriesIcs("REVIEW-DB", ["DTSTART:20200101T170000Z", "DTEND:20200101T180000Z", "RRULE:FREQ=WEEKLY"], {
    summary: "Review",
  }),
);
// Began inside the old build's window, so the old build stored the right rows for it.
const COURSE = obj(
  "course",
  seriesIcs(
    "COURSE-DB",
    ["DTSTART:20261104T170000Z", "DTEND:20261104T180000Z", "RRULE:FREQ=WEEKLY;COUNT=10"],
    {
      summary: "Course",
    },
  ),
);
const BODIES = [BDAY, REVIEW, COURSE];

const ROUNDS: Array<Record<string, CalRound>> = [
  // The first sync after the upgrade: nothing changed on the server since the old build's last run.
  { [URL]: { present: BODIES, nextToken: "tok-old", ctag: "ctag-old" } },
  // An hour later: still nothing changed.
  { [URL]: { nextToken: "tok-old", ctag: "ctag-old" } },
];

/** The rows + cursor the old build wrote, as RawRecords for the normal ingest path. */
function oldBuildRecords(): { records: RawRecord[]; soidsByHref: Record<string, string[]> } {
  const records: RawRecord[] = [];
  const soidsByHref: Record<string, string[]> = {};
  for (const o of BODIES) {
    const rows = legacyRows(o.body, OLD_RUN);
    soidsByHref[o.href] = rows.map((r) => r.soid);
    for (const r of rows) {
      records.push({
        object: "calendar_event",
        externalId: r.soid,
        raw: {
          source_object_id: r.soid,
          uid: r.uid,
          summary: r.summary,
          description: null,
          location: null,
          starts_at: r.startsAt,
          ends_at: r.endsAt,
          start_tz: null,
          all_day: false,
          status: null,
          organizer_email: null,
          owner_response: null,
          is_recurring: true,
          recurrence_master_id: r.uid,
          original_start: r.startsAt,
          original_start_tz: null,
          html_link: null,
          updated_at: null,
          attendees: [],
          ics: o.body,
        },
      });
    }
  }
  // The old cursor shape: no re-read time. The zone mark keeps this case to the repair alone: a real cursor of
  // that build has no mark either, and then each tracked event is also read once for the UTC rewrite, which
  // writes the right rows again with the same values (icloud-calendar.changes.db.test.ts, THE UTC REWRITE).
  records[records.length - 1].cursor = JSON.stringify({
    collections: { [URL]: { syncToken: "tok-old", ctag: "ctag-old", hrefSoids: soidsByHref, zone: "utc" } },
  });
  return { records, soidsByHref };
}

describe.skipIf(!HAS_DB)("iCloud calendar: an existing install repairs itself (DB, DAV faked)", () => {
  let connectionId: string;
  let credentialId: string;
  let secretRef: string;
  let clockMs = TODAY;
  const old = oldBuildRecords();

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    const { registerConnector } = await import("../sync/index.js");
    await pool.query(
      `insert into users (id, label) values ($1, 'icloud-cal-repair-db') on conflict (id) do nothing`,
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

    const transport = new FakeCalTransport([CAL_COLLECTION], ROUNDS);
    registerConnector(new IcloudCalendarConnector(() => transport, { now: () => clockMs }));
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
    await pool.query(`delete from secrets where ref = $1`, [secretRef]);
    await pool.query(`delete from users where id = $1`, [TEST_USER]);
    await pool.end();
  });

  const live = async () => {
    const { pool } = await import("../db.js");
    const res = await pool.query(
      `select id, source_object_id, starts_at, recurrence_master_id, ingested_at
         from calendar_events where connection_id = $1 and deleted_at is null`,
      [connectionId],
    );
    return res.rows as Array<{
      id: string;
      source_object_id: string;
      starts_at: Date;
      recurrence_master_id: string;
      ingested_at: Date;
    }>;
  };

  let courseIdsBefore: Map<string, string>;
  let courseWrittenBefore: Map<string, number>;

  it("before: the old build's rows are in the store, wrong dates included", async () => {
    const { ingestRecords } = await import("../sync/index.js");
    const res = await ingestRecords(connectionId, old.records);
    expect(res.ok).toBe(true);
    const rows = await live();
    expect(rows.length).toBe(old.records.length);
    // Sanity: the old build put the 2015 birthday somewhere other than 5 March.
    expect(old.soidsByHref[BDAY.href]).not.toContain("BDAY-DB::20270305");
    courseIdsBefore = new Map(
      rows.filter((r) => r.recurrence_master_id === "COURSE-DB").map((r) => [r.source_object_id, r.id]),
    );
    courseWrittenBefore = new Map(
      rows
        .filter((r) => r.recurrence_master_id === "COURSE-DB")
        .map((r) => [r.source_object_id, r.ingested_at.getTime()]),
    );
    expect(courseIdsBefore.size).toBeGreaterThan(0);
  });

  it("the first sync after the upgrade, with no change on the server, repairs the store", async () => {
    const { pool } = await import("../db.js");
    const { syncConnection } = await import("../sync/index.js");
    const wrong = [...old.soidsByHref[BDAY.href], ...old.soidsByHref[REVIEW.href]];

    const res = await syncConnection(connectionId);
    expect(res.ok).toBe(true);
    expect(res.deleted).toBe(wrong.length);

    // Every wrong row is marked deleted (kept, not removed — ADR 0004).
    const gone = await pool.query(
      `select source_object_id, deleted_at from calendar_events
        where connection_id = $1 and source_object_id = any($2)`,
      [connectionId, wrong],
    );
    expect(gone.rows.length).toBe(wrong.length);
    expect(gone.rows.every((r) => r.deleted_at != null)).toBe(true);

    // The right rows are live.
    const rows = await live();
    const byMaster = (m: string) => rows.filter((r) => r.recurrence_master_id === m);
    expect(byMaster("BDAY-DB").map((r) => r.source_object_id)).toEqual(["BDAY-DB::20270305"]);
    const review = byMaster("REVIEW-DB");
    expect(review.length).toBeGreaterThanOrEqual(70);
    for (const r of review) {
      expect(r.starts_at.getUTCDay()).toBe(3);
      expect(r.starts_at.toISOString().slice(11)).toBe("17:00:00.000Z");
    }

    // A row that was already right is the same row: same source_object_id, same id, still live, and
    // not written again (the repair writes only rows that are new or gone).
    const course = new Map(byMaster("COURSE-DB").map((r) => [r.source_object_id, r]));
    for (const [soid, id] of courseIdsBefore) {
      expect(course.get(soid)?.id).toBe(id);
      expect(course.get(soid)?.ingested_at.getTime()).toBe(courseWrittenBefore.get(soid));
    }

    // The saved cursor now carries a due date for each event that can still gain occurrences.
    const cur = await pool.query(`select cursor from connectors where id = $1`, [connectionId]);
    const parsed = JSON.parse(cur.rows[0].cursor as string);
    // (named by each href's key: one form of the href, whatever form the server wrote)
    expect(Object.keys(parsed.collections[URL].rereadAt).sort()).toEqual(
      [BDAY.href, REVIEW.href].map((h) => davHrefKey(h, URL)).sort(),
    );
  });

  it("an hour later, an unchanged calendar writes nothing", async () => {
    const { syncConnection } = await import("../sync/index.js");
    clockMs = TODAY + 60 * 60 * 1000;
    const before = (await live()).length;
    const res = await syncConnection(connectionId);
    expect(res.ok).toBe(true);
    expect(res.upserted).toBe(0);
    expect(res.deleted).toBe(0);
    expect((await live()).length).toBe(before);
  });
});
