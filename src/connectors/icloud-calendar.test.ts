// Unit tests for the iCloud CalDAV calendar connector — pure expansion + fake-transport sync. No DB,
// no network (the DavTransport is faked). Nothing here reads the machine's clock or time zone for an
// expected value: windows and sync clocks are fixed instants, and an all-day date is compared with the
// same process-local midnight the connector itself produces.

import { describe, it, expect, vi, afterEach } from "vitest";
import type { RawRecord, SyncContext } from "./types.js";
import { IcloudCalendarConnector, expandCalendarObject, type CalendarEventRow } from "./icloud-calendar.js";
import {
  CAL_COLLECTION,
  makeFakeCalFactory,
  recurringIcs,
  singleEventIcs,
  allDayIcs,
  seriesIcs,
  legacyRows,
  ics,
} from "./icloud-calendar.fixtures.js";
import type { DavObject } from "./dav-core.js";

const DAY = 24 * 60 * 60 * 1000;

function ctx(cursor?: string): SyncContext {
  return {
    userId: "u1",
    connectionId: "c1",
    secretRef: "ref",
    secret: "app-specific-password",
    username: "me@icloud.com",
    sector: "calendar",
    cursor,
  };
}

async function drain(it: AsyncIterable<RawRecord>): Promise<RawRecord[]> {
  const out: RawRecord[] = [];
  for await (const r of it) out.push(r);
  return out;
}

describe("expandCalendarObject", () => {
  const winStart = new Date("2026-01-01T00:00:00Z");
  const winEnd = new Date("2026-12-31T00:00:00Z");

  it("expands a single non-recurring event with a VTIMEZONE-resolved UTC start", () => {
    const body = singleEventIcs("EVT-1", new Date("2026-03-10T13:30:00Z")); // 13:30Z ~ 09:30 EDT wall
    const { records, soids } = expandCalendarObject(body, winStart, winEnd, "me@icloud.com");
    expect(soids).toEqual(["EVT-1"]);
    const raw = records[0].raw as CalendarEventRow & { attendees: unknown[]; ics: string };
    expect(records[0].externalId).toBe("EVT-1");
    expect(raw.summary).toBe("Dentist");
    expect(raw.location).toBe("Downtown");
    expect(raw.is_recurring).toBe(false);
    expect(raw.recurrence_master_id).toBeNull();
    expect(raw.start_tz).toBe("America/New_York");
    expect(raw.status).toBe("confirmed");
    expect(raw.organizer_email).toBe("me@icloud.com");
    // The self-attendee PARTSTAT surfaces as owner_response.
    expect(raw.owner_response).toBe("accepted");
    // starts_at is a real UTC instant.
    expect(raw.starts_at).toMatch(/^2026-03-10T\d\d:\d\d:00\.000Z$/);
    // attendees ride in raw (never a normalize output).
    expect(Array.isArray(raw.attendees)).toBe(true);
    expect(raw.ics).toContain("BEGIN:VEVENT");
  });

  it("expands a recurring event into occurrences and applies the RECURRENCE-ID override", () => {
    const first = new Date("2026-06-01T13:00:00Z");
    const body = recurringIcs("REC-1", first, 5);
    const { records, soids } = expandCalendarObject(body, winStart, winEnd, "me@icloud.com");
    expect(records.length).toBe(5);
    // Every occurrence carries the master UID + is_recurring.
    for (const rec of records) {
      const raw = rec.raw as CalendarEventRow & { uid: string };
      expect(raw.is_recurring).toBe(true);
      expect(raw.recurrence_master_id).toBe("REC-1");
      expect(raw.original_start).not.toBeNull();
      expect(rec.externalId.startsWith("REC-1::")).toBe(true);
    }
    // The 3rd occurrence is the override: re-summarized + shifted +1h.
    const moved = records.find((r) => (r.raw as CalendarEventRow).summary === "Standup (moved)");
    expect(moved).toBeDefined();
    // soids are distinct per occurrence.
    expect(new Set(soids).size).toBe(5);
  });

  it("marks an all-day (VALUE=DATE) event", () => {
    const body = allDayIcs("AD-1", "20260704");
    const { records } = expandCalendarObject(body, winStart, winEnd);
    expect(records.length).toBe(1);
    expect((records[0].raw as CalendarEventRow).all_day).toBe(true);
  });

  it("returns nothing for a malformed body (defensive, never throws)", () => {
    const none = { records: [], soids: [], retained: [] };
    expect(expandCalendarObject("not an ical", winStart, winEnd)).toEqual(none);
    expect(expandCalendarObject("", winStart, winEnd)).toEqual(none);
  });

  it("drops occurrences outside the window", () => {
    const body = recurringIcs("REC-2", new Date("2026-06-01T13:00:00Z"), 5);
    const narrow = expandCalendarObject(
      body,
      new Date("2026-06-01T00:00:00Z"),
      new Date("2026-06-02T23:59:00Z"), // only the first 2 days
    );
    expect(narrow.records.length).toBe(2);
  });
});

describe("IcloudCalendarConnector.sync (fake transport)", () => {
  it("round 1 expands, round 2 tombstones every soid of a removed href, round 3 gate-skips", async () => {
    const href = `${CAL_COLLECTION.url}rec-1.ics`;
    const first = new Date(Date.now() + 1 * DAY); // in-window (now .. now+400d)
    const body = recurringIcs("REC-1", first, 5);
    const obj: DavObject = { href, etag: "e1", body };

    const { factory } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        // round 0: full sync — 5 occurrences of REC-1.
        { [CAL_COLLECTION.url]: { changed: [obj], nextToken: "tok-1", ctag: "ctag-1" } },
        // round 1: the href is removed (404-in-report) → all 5 soids tombstoned.
        { [CAL_COLLECTION.url]: { deletions: [href], nextToken: "tok-2", ctag: "ctag-2" } },
        // round 2: ctag unchanged since round 1 → gate skips, nothing yielded.
        { [CAL_COLLECTION.url]: { nextToken: "tok-2", ctag: "ctag-2" } },
      ],
    );
    const conn = new IcloudCalendarConnector(factory);

    const r1 = await drain(conn.sync(ctx()));
    const upserts1 = r1.filter((r) => !r.deleted);
    expect(upserts1.length).toBe(5);
    const cursor1 = r1[r1.length - 1].cursor;
    expect(cursor1).toBeDefined();

    const r2 = await drain(conn.sync(ctx(cursor1)));
    const dels2 = r2.filter((r) => r.deleted === true);
    expect(dels2.length).toBe(5); // every occurrence soid tombstoned
    expect(dels2.every((d) => typeof d.externalId === "string" && d.externalId.startsWith("REC-1"))).toBe(true);
    const cursor2 = r2[r2.length - 1].cursor;

    const r3 = await drain(conn.sync(ctx(cursor2)));
    expect(r3.length).toBe(0); // ctag-gate skip
  });

  it("yields deletions BEFORE upserts within a run (a moved/recreated UID ends live)", async () => {
    const href = `${CAL_COLLECTION.url}shrink.ics`;
    const start = new Date(Date.now() + 1 * DAY);
    // Round 0: recurring COUNT=5. Round 1: same href now COUNT=2 → 3 occurrence soids drop.
    const body5: DavObject = { href, etag: "e1", body: recurringIcs("SH-1", start, 5) };
    const body2: DavObject = { href, etag: "e2", body: recurringIcs("SH-1", start, 2) };
    const { factory } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        { [CAL_COLLECTION.url]: { changed: [body5], nextToken: "t1", ctag: "a" } },
        { [CAL_COLLECTION.url]: { changed: [body2], nextToken: "t2", ctag: "b" } },
      ],
    );
    const conn = new IcloudCalendarConnector(factory);
    const c1 = (await drain(conn.sync(ctx()))).slice(-1)[0].cursor;
    const r2 = await drain(conn.sync(ctx(c1)));
    const dels = r2.filter((r) => r.deleted);
    const ups = r2.filter((r) => !r.deleted);
    expect(dels.length).toBe(3); // 3 shrunk occurrences tombstoned
    expect(ups.length).toBe(2); // the 2 survivors re-upserted
    // ordering: all deletions precede all upserts.
    const firstUpsertIdx = r2.findIndex((r) => !r.deleted);
    const lastDelIdx = r2.map((r) => !!r.deleted).lastIndexOf(true);
    expect(lastDelIdx).toBeLessThan(firstUpsertIdx);
  });
});

describe("IcloudCalendarConnector.normalize / strongKeys / execute", () => {
  const conn = new IcloudCalendarConnector();

  it("normalize emits only REGISTRY calendar scalars (no attendees/ics/uid/id)", () => {
    const body = singleEventIcs("N-1", new Date("2026-05-05T15:00:00Z"));
    const { records } = expandCalendarObject(body, new Date("2026-01-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z"));
    const row = conn.normalize(records[0]);
    expect(Object.keys(row).sort()).toEqual(
      [
        "all_day",
        "description",
        "ends_at",
        "html_link",
        "is_recurring",
        "location",
        "organizer_email",
        "original_start",
        "original_start_tz",
        "owner_response",
        "recurrence_master_id",
        "source_object_id",
        "start_tz",
        "starts_at",
        "status",
        "summary",
        "updated_at",
      ].sort(),
    );
    expect(row.html_link).toBeNull();
  });

  it("strongKeys returns the ical UID", () => {
    const body = singleEventIcs("SK-1", new Date("2026-05-05T15:00:00Z"));
    const { records } = expandCalendarObject(body, new Date("2026-01-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z"));
    expect(conn.strongKeys(records[0])).toEqual({ ical_uid: "SK-1" });
  });

  it("execute() throws (read-only)", async () => {
    await expect(conn.execute()).rejects.toThrow(/read-only/);
  });
});

// ── Repeating events get the right dates, however long ago they started ─────────────────────────

type Row = CalendarEventRow & {
  uid: string;
  expansion?: { complete: false; reason: string; note: string };
};
const rowOf = (r: RawRecord) => r.raw as Row;
const startsOf = (recs: RawRecord[]) => recs.map((r) => rowOf(r).starts_at);

// "Today" for every fixed-date case: the day the plan's proof was run. The window is the connector's
// own shape: 90 days back, 400 forward.
const TODAY = Date.parse("2026-12-19T12:00:00Z");
const WIN_START = new Date(TODAY - 90 * DAY);
const WIN_END = new Date(TODAY + 400 * DAY);

/** Process-local midnight, the instant the connector gives an all-day date (machine-zone-proof). */
const localMidnight = (y: number, m: number, d: number) => new Date(y, m - 1, d).toISOString();

/** The New York wall clock of an instant ("Wed 09:00") — via ICU, independent of the machine zone. */
const nyWall = (iso: string | null) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso as string));

/** A weekly 09:00 New York series begun on Wednesday 9 January 2019 (long before every window). */
const nyWeekly = (extra: string[] = [], overrides: string[][] = []) =>
  seriesIcs(
    "WED-NY",
    [
      "DTSTART;TZID=America/New_York:20190109T090000",
      "DTEND;TZID=America/New_York:20190109T100000",
      "RRULE:FREQ=WEEKLY",
      ...extra,
    ],
    { summary: "Standup", overrides, withNy: true },
  );

describe("expandCalendarObject — a series that started before the window", () => {
  // The six invented events from the plan, each with the rows that are correct for a sync on
  // 19 December 2026.
  it("all-day yearly from 5 March 2015 → only 5 March 2027", () => {
    const { records } = expandCalendarObject(
      seriesIcs("BDAY-A", ["DTSTART;VALUE=DATE:20150305", "RRULE:FREQ=YEARLY"]),
      WIN_START,
      WIN_END,
    );
    expect(records.map((r) => r.externalId)).toEqual(["BDAY-A::20270305"]);
    expect(rowOf(records[0]).all_day).toBe(true);
    expect(rowOf(records[0]).starts_at).toBe(localMidnight(2027, 3, 5));
  });

  it("all-day yearly from 25 December 2015 → 25 December 2026 and 25 December 2027", () => {
    const { records } = expandCalendarObject(
      seriesIcs("BDAY-B", ["DTSTART;VALUE=DATE:20151225", "RRULE:FREQ=YEARLY"]),
      WIN_START,
      WIN_END,
    );
    expect(records.map((r) => r.externalId)).toEqual(["BDAY-B::20261225", "BDAY-B::20271225"]);
    expect(startsOf(records)).toEqual([localMidnight(2026, 12, 25), localMidnight(2027, 12, 25)]);
    expect(records.every((r) => rowOf(r).all_day)).toBe(true);
  });

  for (const [label, rule] of [
    ["FREQ=WEEKLY", "RRULE:FREQ=WEEKLY"],
    ["FREQ=WEEKLY;BYDAY=WE", "RRULE:FREQ=WEEKLY;BYDAY=WE"],
  ] as const) {
    it(`weekly from Wednesday 1 January 2020 17:00 UTC (${label}) → Wednesdays at 17:00 UTC`, () => {
      const { records } = expandCalendarObject(
        seriesIcs("WK", ["DTSTART:20200101T170000Z", "DTEND:20200101T180000Z", rule]),
        WIN_START,
        WIN_END,
      );
      // Every Wednesday from 23 Sep 2026 to 19 Jan 2028.
      expect(records.length).toBe(70);
      for (const r of records) {
        const d = new Date(rowOf(r).starts_at as string);
        expect(d.getUTCDay()).toBe(3);
        expect(d.toISOString().slice(11)).toBe("17:00:00.000Z");
      }
      expect(rowOf(records[0]).starts_at).toBe("2026-09-23T17:00:00.000Z");
      expect(rowOf(records[69]).starts_at).toBe("2028-01-19T17:00:00.000Z");
    });
  }

  it("monthly from 31 January 2019 09:00 UTC → only months that have a 31st, at 09:00", () => {
    const { records } = expandCalendarObject(
      seriesIcs("MON", ["DTSTART:20190131T090000Z", "DTEND:20190131T100000Z", "RRULE:FREQ=MONTHLY"]),
      WIN_START,
      WIN_END,
    );
    expect(startsOf(records)).toEqual([
      "2026-10-31T09:00:00.000Z",
      "2026-12-31T09:00:00.000Z",
      "2027-01-31T09:00:00.000Z",
      "2027-03-31T09:00:00.000Z",
      "2027-05-31T09:00:00.000Z",
      "2027-07-31T09:00:00.000Z",
      "2027-08-31T09:00:00.000Z",
      "2027-10-31T09:00:00.000Z",
      "2027-12-31T09:00:00.000Z",
    ]);
  });

  it("daily three times from 1 January 2018 (COUNT=3) → no rows", () => {
    const out = expandCalendarObject(
      seriesIcs("THREE", ["DTSTART:20180101T090000Z", "RRULE:FREQ=DAILY;COUNT=3"]),
      WIN_START,
      WIN_END,
    );
    expect(out.records).toEqual([]);
  });

  it("an occurrence id is its own recurrence-id, whatever window the read used", () => {
    const body = seriesIcs("DAILY", ["DTSTART:20150601T080000Z", "RRULE:FREQ=DAILY"]);
    const a = expandCalendarObject(body, WIN_START, WIN_END);
    const b = expandCalendarObject(body, new Date(WIN_START.getTime() + 10 * DAY), WIN_END);
    const idOf = (r: RawRecord) => {
      const iso = rowOf(r).original_start as string; // e.g. 2026-10-01T08:00:00.000Z
      return `DAILY::${iso.slice(0, 19).replace(/[-:]/g, "")}Z`;
    };
    for (const r of [...a.records, ...b.records]) expect(r.externalId).toBe(idOf(r));
    const inA = new Set(a.soids);
    expect(b.soids.length).toBeGreaterThan(0);
    expect(b.soids.every((s) => inA.has(s))).toBe(true);
  });
});

describe("expandCalendarObject — changes, exclusions, endings and daylight saving on an old series", () => {
  it("a moved and renamed occurrence shows its change, and the slot it replaced does not also appear", () => {
    const body = nyWeekly(
      [],
      [
        [
          "RECURRENCE-ID;TZID=America/New_York:20270113T090000",
          "SUMMARY:Standup (moved)",
          "DTSTART;TZID=America/New_York:20270113T110000",
          "DTEND;TZID=America/New_York:20270113T120000",
        ],
      ],
    );
    const { records } = expandCalendarObject(body, WIN_START, WIN_END);
    expect(records.length).toBe(70);
    const moved = records.filter((r) => r.externalId === "WED-NY::20270113T090000");
    expect(moved.length).toBe(1);
    expect(rowOf(moved[0]).summary).toBe("Standup (moved)");
    expect(rowOf(moved[0]).starts_at).toBe("2027-01-13T16:00:00.000Z"); // 11:00 EST
    expect(rowOf(moved[0]).original_start).toBe("2027-01-13T14:00:00.000Z"); // the 09:00 slot
    // Nothing else sits in the replaced slot, and every other row is the plain Wednesday 09:00.
    expect(startsOf(records)).not.toContain("2027-01-13T14:00:00.000Z");
    for (const r of records) {
      if (r.externalId === "WED-NY::20270113T090000") continue;
      expect(rowOf(r).summary).toBe("Standup");
      expect(nyWall(rowOf(r).starts_at)).toBe("Wed 09:00");
    }
  });

  it("an occurrence moved far past the window keeps its row at its new time, and the series is not cut off there", () => {
    const body = nyWeekly(
      [],
      [
        [
          "RECURRENCE-ID;TZID=America/New_York:20261007T090000",
          "DTSTART;TZID=America/New_York:20290110T090000",
          "DTEND;TZID=America/New_York:20290110T100000",
        ],
      ],
    );
    const { records } = expandCalendarObject(body, WIN_START, WIN_END);
    expect(records.length).toBe(70);
    const moved = records.find((r) => r.externalId === "WED-NY::20261007T090000") as RawRecord;
    expect(rowOf(moved).starts_at).toBe("2029-01-10T14:00:00.000Z");
    expect(rowOf(records[69]).starts_at).toBe("2028-01-19T14:00:00.000Z"); // the series runs on
  });

  it("an occurrence moved into the window from beyond its end appears", () => {
    const body = nyWeekly(
      [],
      [
        [
          "RECURRENCE-ID;TZID=America/New_York:20280322T090000",
          "SUMMARY:Standup (brought forward)",
          "DTSTART;TZID=America/New_York:20271215T150000",
          "DTEND;TZID=America/New_York:20271215T160000",
        ],
      ],
    );
    const { records } = expandCalendarObject(body, WIN_START, WIN_END);
    const pulled = records.filter((r) => r.externalId === "WED-NY::20280322T090000");
    expect(pulled.length).toBe(1);
    expect(rowOf(pulled[0]).starts_at).toBe("2027-12-15T20:00:00.000Z");
    expect(rowOf(pulled[0]).summary).toBe("Standup (brought forward)");
  });

  it("an invitation to one occurrence (no series in the resource) is kept whatever its date, like a one-off", () => {
    const body = ics([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:THEIR-SERIES",
      "RECURRENCE-ID:20260601T150000Z",
      "SUMMARY:Planning (one occurrence)",
      "DTSTART:20260601T150000Z",
      "DTEND:20260601T160000Z",
      "DTSTAMP:20260101T000000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    ]);
    // 1 June 2026 is behind this window; the row must not vanish (and so be deleted) for that.
    const { records } = expandCalendarObject(body, WIN_START, WIN_END);
    expect(records.map((r) => r.externalId)).toEqual(["THEIR-SERIES::20260601T150000Z"]);
    expect(rowOf(records[0]).starts_at).toBe("2026-06-01T15:00:00.000Z");
  });

  it("an excluded date stays excluded", () => {
    const { records } = expandCalendarObject(
      nyWeekly(["EXDATE;TZID=America/New_York:20270120T090000"]),
      WIN_START,
      WIN_END,
    );
    const ids = records.map((r) => r.externalId);
    expect(ids).not.toContain("WED-NY::20270120T090000");
    expect(startsOf(records)).not.toContain("2027-01-20T14:00:00.000Z");
    expect(ids).toContain("WED-NY::20270113T090000");
    expect(ids).toContain("WED-NY::20270127T090000");
    expect(records.length).toBe(69);
  });

  it("a series that has ended gives no rows after its end", () => {
    const body = seriesIcs("ENDS", [
      "DTSTART;TZID=America/New_York:20190109T090000",
      "RRULE:FREQ=WEEKLY;UNTIL=20270301T000000Z",
    ], { withNy: true });
    const { records } = expandCalendarObject(body, WIN_START, WIN_END);
    const starts = startsOf(records) as string[];
    expect(starts[0]).toBe("2026-09-23T13:00:00.000Z");
    expect(starts[starts.length - 1]).toBe("2027-02-24T14:00:00.000Z");
    expect(starts.every((s) => s < "2027-03-01T00:00:00.000Z")).toBe(true);
  });

  it("a weekly event at a fixed local time keeps that time across both daylight-saving changes", () => {
    const { records } = expandCalendarObject(nyWeekly(), WIN_START, WIN_END);
    expect(records.length).toBe(70);
    for (const r of records) {
      expect(nyWall(rowOf(r).starts_at)).toBe("Wed 09:00");
      expect(rowOf(r).start_tz).toBe("America/New_York");
    }
    const at = (id: string) => rowOf(records.find((r) => r.externalId === id) as RawRecord).starts_at;
    expect(at("WED-NY::20261028T090000")).toBe("2026-10-28T13:00:00.000Z"); // EDT
    expect(at("WED-NY::20261104T090000")).toBe("2026-11-04T14:00:00.000Z"); // EST after 1 Nov
    expect(at("WED-NY::20270310T090000")).toBe("2027-03-10T14:00:00.000Z"); // EST
    expect(at("WED-NY::20270317T090000")).toBe("2027-03-17T13:00:00.000Z"); // EDT after 14 Mar
  });

  it("a row that only fell behind the window is retained; one the series no longer has is not", () => {
    const body = nyWeekly(["EXDATE;TZID=America/New_York:20260826T090000"]);
    const prior = [
      "WED-NY::20260902T090000", // a real Wednesday, now behind the window
      "WED-NY::20260826T090000", // behind the window, but now excluded
      "WED-NY::20260920T120000", // never an occurrence (the kind of id an older build wrote)
      "OTHER-UID::20260902T090000", // not this event at all
    ];
    const out = expandCalendarObject(body, WIN_START, WIN_END, null, { prior });
    expect(out.retained).toEqual(["WED-NY::20260902T090000"]);
    expect(out.soids).not.toContain("WED-NY::20260902T090000");
  });
});

describe("expandCalendarObject — an untrusted rule costs bounded work and never looks like no event", () => {
  const ONE_EVENT_BUDGET_MS = 5_000; // generous for a slow CI box; measured ≈ 0.1–0.5 s

  const timed = (body: string) => {
    const t = performance.now();
    const out = expandCalendarObject(body, WIN_START, WIN_END);
    return { ...out, ms: performance.now() - t };
  };

  const expectMarker = (records: RawRecord[], uid: string, reason: string) => {
    expect(records.map((r) => r.externalId)).toEqual([uid]);
    const row = rowOf(records[0]);
    expect(row.is_recurring).toBe(true);
    expect(row.recurrence_master_id).toBe(uid);
    expect(row.expansion?.complete).toBe(false);
    expect(row.expansion?.reason).toBe(reason);
    return row;
  };

  it("every second since 1990: stopped by the step bound, one marker row for the series", () => {
    const out = timed(seriesIcs("EVERY-SEC", ["DTSTART:19900101T000000Z", "RRULE:FREQ=SECONDLY"]));
    expect(out.ms).toBeLessThan(ONE_EVENT_BUDGET_MS);
    const row = expectMarker(out.records, "EVERY-SEC", "too_many_steps");
    expect(row.starts_at).toBe("1990-01-01T00:00:00.000Z"); // the event's own first date
    expect(row.summary).toBe("Series");
  });

  it("a rule ical.js never finishes (daily, only on 30 February): stopped by the time bound", () => {
    const out = timed(
      seriesIcs("NEVER", ["DTSTART:19900101T000000Z", "RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30"]),
    );
    expect(out.ms).toBeLessThan(ONE_EVENT_BUDGET_MS);
    expectMarker(out.records, "NEVER", "too_slow");
  });

  it("a time-zone block with a runaway rule: bounded too, even for a one-off event", () => {
    const body = ics([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VTIMEZONE",
      "TZID:Invented/Runaway",
      "BEGIN:STANDARD",
      "DTSTART:19700101T000000",
      "RRULE:FREQ=SECONDLY",
      "TZOFFSETFROM:+0000",
      "TZOFFSETTO:+0100",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:RUNAWAY-TZ",
      "SUMMARY:Lunch",
      "DTSTART;TZID=Invented/Runaway:20270105T120000",
      "DTSTAMP:20260101T000000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    ]);
    const out = timed(body);
    expect(out.ms).toBeLessThan(ONE_EVENT_BUDGET_MS);
    expect(out.records.map((r) => r.externalId)).toEqual(["RUNAWAY-TZ"]);
    const row = rowOf(out.records[0]);
    expect(row.expansion?.reason).toBe("too_slow");
    expect(row.is_recurring).toBe(false);
    expect(row.summary).toBe("Lunch");
    expect(row.starts_at).toBeNull(); // its time cannot be worked out — never a guessed one
  });

  it("more rows than one event may store: one marker row, never a partial series", () => {
    const out = timed(seriesIcs("EVERY-MIN", ["DTSTART:20261201T000000Z", "RRULE:FREQ=MINUTELY"]));
    expect(out.ms).toBeLessThan(ONE_EVENT_BUDGET_MS);
    expectMarker(out.records, "EVERY-MIN", "too_many_rows");
  });

  it("a rule ical.js rejects is marked, not dropped", () => {
    const out = timed(seriesIcs("BAD-RULE", ["DTSTART:20261202T090000Z", "RRULE:FREQ=WEEKLY;BYMONTHDAY=3"]));
    expectMarker(out.records, "BAD-RULE", "unreadable");
  });

  it("a hostile event does not stop the other events in the same resource", () => {
    const body = ics([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:HOSTILE",
      "DTSTART:19900101T000000Z",
      "RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:FINE",
      "SUMMARY:Review",
      "DTSTART:20200101T170000Z",
      "RRULE:FREQ=WEEKLY",
      "END:VEVENT",
      "END:VCALENDAR",
    ]);
    const out = timed(body);
    expect(out.ms).toBeLessThan(ONE_EVENT_BUDGET_MS);
    const fine = out.records.filter((r) => rowOf(r).uid === "FINE");
    expect(fine.length).toBe(70);
    expect(rowOf(fine[0]).starts_at).toBe("2026-09-23T17:00:00.000Z");
    expect(out.records.filter((r) => rowOf(r).uid === "HOSTILE").map((r) => r.externalId)).toEqual(["HOSTILE"]);
  });
});

// ── The sync: repair on upgrade, a rolling horizon, and what a poll costs ──────────────────────────

describe("IcloudCalendarConnector.sync — repeating events over time (fake transport, fixed clock)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const URL = CAL_COLLECTION.url;
  const obj = (name: string, body: string, etag = "e1"): DavObject => ({ href: `${URL}${name}.ics`, etag, body });
  const clock = (start: number) => {
    let ms = start;
    return { now: () => ms, set: (v: number) => void (ms = v) };
  };
  const dels = (recs: RawRecord[]) => recs.filter((r) => r.deleted).map((r) => r.externalId);
  const ups = (recs: RawRecord[]) => recs.filter((r) => !r.deleted);
  const lastCursor = (recs: RawRecord[]) => recs[recs.length - 1]?.cursor;
  const ops = (calls: { op: string }[]) => calls.map((c) => c.op);

  const BDAY = obj("bday", seriesIcs("BDAY-1", ["DTSTART;VALUE=DATE:20150305", "RRULE:FREQ=YEARLY"], { summary: "Birthday" }));
  const REVIEW = obj(
    "review",
    seriesIcs("REVIEW-1", ["DTSTART:20200101T170000Z", "DTEND:20200101T180000Z", "RRULE:FREQ=WEEKLY"], {
      summary: "Review",
    }),
  );
  // Began inside the old build's window, so that build already stored the right rows for it.
  const COURSE = obj(
    "course",
    seriesIcs("COURSE-1", ["DTSTART:20261104T170000Z", "DTEND:20261104T180000Z", "RRULE:FREQ=WEEKLY;COUNT=10"], {
      summary: "Course",
    }),
  );

  it("an existing install repairs itself on the first sync after the upgrade, with no change on the server", async () => {
    // The old build last ran two days ago and wrote its rows + a cursor in the old shape.
    const OLD_RUN = TODAY - 2 * DAY;
    const legacy = Object.fromEntries(
      [BDAY, REVIEW, COURSE].map((o) => [o.href, legacyRows(o.body, OLD_RUN).map((r) => r.soid)]),
    );
    // Sanity: the old build really did get the old series wrong and the new one right.
    expect(legacy[BDAY.href]).not.toContain("BDAY-1::20270305");
    expect(legacy[REVIEW.href].every((s) => !s.endsWith("T170000Z"))).toBe(true);
    expect(legacy[COURSE.href]).toContain("COURSE-1::20261104T170000Z");
    const oldCursor = JSON.stringify({
      collections: { [URL]: { syncToken: "tok-old", ctag: "ctag-old", hrefSoids: legacy } },
    });

    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        // Nothing changed on the server: the ctag is the one the old build stored.
        { [URL]: { present: [BDAY, REVIEW, COURSE], nextToken: "tok-old", ctag: "ctag-old" } },
        { [URL]: { nextToken: "tok-old", ctag: "ctag-old" } },
      ],
    );
    const c = clock(TODAY);
    const conn = new IcloudCalendarConnector(factory, { now: c.now });

    const r1 = await drain(conn.sync(ctx(oldCursor)));
    const calls1 = transport.takeCalls();
    expect(ops(calls1)).toEqual(["discover", "fetchCtag", "multiget"]);
    expect(new Set(calls1[2].hrefs)).toEqual(new Set([BDAY.href, REVIEW.href, COURSE.href]));

    // Every wrong row is marked deleted; no right row is.
    const deleted = new Set(dels(r1));
    for (const s of [...legacy[BDAY.href], ...legacy[REVIEW.href]]) expect(deleted.has(s)).toBe(true);
    for (const s of legacy[COURSE.href]) expect(deleted.has(s)).toBe(false);
    // The right rows are present; a row that was already right keeps its id.
    const upIds = ups(r1).map((r) => r.externalId);
    expect(upIds).toContain("BDAY-1::20270305");
    for (const s of legacy[COURSE.href]) expect(upIds).toContain(s);
    const review = ups(r1).filter((r) => rowOf(r).uid === "REVIEW-1");
    expect(review.length).toBeGreaterThan(60);
    for (const r of review) expect((rowOf(r).starts_at as string).slice(11)).toBe("17:00:00.000Z");
    // No id is both deleted and live.
    for (const id of upIds) expect(deleted.has(id)).toBe(false);

    const cur1 = JSON.parse(lastCursor(r1) as string);
    expect(cur1.collections[URL].refreshedAt).toBe(new Date(TODAY).toISOString());
    expect(cur1.collections[URL].syncToken).toBe("tok-old");

    // The next poll, an hour later: an unchanged calendar costs the one ctag probe, nothing more.
    c.set(TODAY + 60 * 60 * 1000);
    const r2 = await drain(conn.sync(ctx(lastCursor(r1))));
    expect(r2).toEqual([]);
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
  });

  it("an unchanged series keeps rows for the whole forward window, and no row is deleted for getting old", async () => {
    const T0 = TODAY;
    const renamed = obj(
      "review",
      seriesIcs("REVIEW-1", ["DTSTART:20200101T170000Z", "DTEND:20200101T180000Z", "RRULE:FREQ=WEEKLY"], {
        summary: "Review (renamed)",
      }),
      "e2",
    );
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        { [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } }, // T0: first sync
        { [URL]: { nextToken: "t1", ctag: "a" } }, // T0 + 3 d: nothing changed, re-read not due
        { [URL]: { nextToken: "t1", ctag: "a" } }, // T0 + 30 d: nothing changed, re-read due
        { [URL]: { changed: [renamed], nextToken: "t2", ctag: "b" } }, // T0 + 120 d: renamed
        { [URL]: { deletions: [REVIEW.href], nextToken: "t3", ctag: "c" } }, // T0 + 121 d: deleted
      ],
    );
    const c = clock(T0);
    const conn = new IcloudCalendarConnector(factory, { now: c.now });
    const maxStart = (recs: RawRecord[]) =>
      Math.max(...ups(recs).map((r) => Date.parse(rowOf(r).starts_at as string)));

    const r0 = await drain(conn.sync(ctx()));
    transport.takeCalls();
    const firstRows = ups(r0).map((r) => r.externalId);
    expect(maxStart(r0)).toBeGreaterThanOrEqual(T0 + 400 * DAY);

    // Three days on: no re-read (rare), and the rows written at T0 still reach 400 days ahead.
    c.set(T0 + 3 * DAY);
    const r1 = await drain(conn.sync(ctx(lastCursor(r0))));
    expect(r1).toEqual([]);
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
    expect(maxStart(r0)).toBeGreaterThanOrEqual(T0 + 3 * DAY + 400 * DAY);

    // Thirty days on: the unchanged series is re-read and reaches 400 days past the new today.
    c.set(T0 + 30 * DAY);
    const r2 = await drain(conn.sync(ctx(lastCursor(r0))));
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
    expect(maxStart(r2)).toBeGreaterThanOrEqual(T0 + 30 * DAY + 400 * DAY);
    // About four weeks of rows fell behind the window — none is marked deleted, all stay tracked.
    expect(dels(r2)).toEqual([]);
    const fellBehind = firstRows.filter((id) => !ups(r2).some((r) => r.externalId === id));
    expect(fellBehind.length).toBeGreaterThanOrEqual(4);
    const held2: string[] = JSON.parse(lastCursor(r2) as string).collections[URL].hrefSoids[REVIEW.href];
    for (const id of fellBehind) expect(held2).toContain(id);

    // The event changes much later: still nothing deleted for being old.
    c.set(T0 + 120 * DAY);
    const r3 = await drain(conn.sync(ctx(lastCursor(r2))));
    expect(dels(r3)).toEqual([]);
    expect(ups(r3).every((r) => rowOf(r).summary === "Review (renamed)")).toBe(true);

    // The event is deleted on the server: now every row it ever had here is marked deleted,
    // including the ones from the very first sync that are long behind the window.
    c.set(T0 + 121 * DAY);
    const r4 = await drain(conn.sync(ctx(lastCursor(r3))));
    const deleted = new Set(dels(r4));
    for (const id of firstRows) expect(deleted.has(id)).toBe(true);
  });

  it("a hostile invitation does not stop the rest of the calendar from syncing", async () => {
    const hostile = obj(
      "invite",
      seriesIcs("INVITE-1", ["DTSTART:19900101T000000Z", "RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30"], {
        summary: "Prize",
      }),
    );
    const { factory } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [hostile, REVIEW, BDAY], nextToken: "t1", ctag: "a" } }],
    );
    const conn = new IcloudCalendarConnector(factory, { now: () => TODAY });
    const recs = await drain(conn.sync(ctx()));
    const byUid = (uid: string) => ups(recs).filter((r) => rowOf(r).uid === uid);
    expect(byUid("INVITE-1").map((r) => r.externalId)).toEqual(["INVITE-1"]);
    expect(rowOf(byUid("INVITE-1")[0]).expansion?.complete).toBe(false);
    expect(byUid("REVIEW-1").length).toBeGreaterThan(60);
    expect(byUid("BDAY-1").map((r) => r.externalId)).toEqual(["BDAY-1::20270305"]);
  });

  it("a failed re-read keeps the sync alive and is retried on the next poll", async () => {
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        { [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } },
        { [URL]: { nextToken: "t1", ctag: "a", multigetFails: true } },
        { [URL]: { nextToken: "t1", ctag: "a" } },
      ],
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = clock(TODAY);
    const conn = new IcloudCalendarConnector(factory, { now: c.now });
    const cursor0 = lastCursor(await drain(conn.sync(ctx())));
    transport.takeCalls();

    c.set(TODAY + 30 * DAY);
    const r1 = await drain(conn.sync(ctx(cursor0)));
    expect(r1).toEqual([]); // nothing to write, so the runner keeps the T0 cursor: still due
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain(URL);
    transport.takeCalls();

    c.set(TODAY + 30 * DAY + 15 * 60 * 1000);
    const r2 = await drain(conn.sync(ctx(cursor0)));
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
    expect(ups(r2).length).toBeGreaterThan(60);
  });

  it("the re-read asks for at most 500 events per request and covers every tracked event", async () => {
    const many = Array.from({ length: 501 }, (_, i) =>
      obj(`one-${i}`, singleEventIcs(`ONE-${i}`, new Date("2027-02-01T15:00:00Z"))),
    );
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        { [URL]: { changed: many, nextToken: "t1", ctag: "a" } },
        { [URL]: { nextToken: "t1", ctag: "a" } },
      ],
    );
    const c = clock(TODAY);
    const conn = new IcloudCalendarConnector(factory, { now: c.now });
    const cursor0 = lastCursor(await drain(conn.sync(ctx())));
    transport.takeCalls();
    c.set(TODAY + 8 * DAY);
    await drain(conn.sync(ctx(cursor0)));
    const gets = transport.takeCalls().filter((x) => x.op === "multiget");
    expect(gets.length).toBe(2);
    expect(gets.every((g) => (g.hrefs?.length ?? 0) <= 500)).toBe(true);
    expect(new Set(gets.flatMap((g) => g.hrefs ?? []))).toEqual(new Set(many.map((m) => m.href)));
  });

  it("a damaged cursor falls back to a full sync", async () => {
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } }],
    );
    const conn = new IcloudCalendarConnector(factory, { now: () => TODAY });
    const recs = await drain(conn.sync(ctx("{not json")));
    const sc = transport.takeCalls().filter((x) => x.op === "syncCollection");
    expect(sc).toEqual([{ op: "syncCollection", url: URL, token: null }]);
    expect(ups(recs).length).toBeGreaterThan(60);
  });
});
