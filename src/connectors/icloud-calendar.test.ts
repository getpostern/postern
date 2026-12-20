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
  type CalRound,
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

  it("a malformed body is unreadable: no rows and nothing concluded (defensive, never throws)", () => {
    const none = { readable: false, records: [], soids: [], track: [], gone: [], nextEntryMs: null };
    expect(expandCalendarObject("not an ical", winStart, winEnd)).toEqual(none);
    expect(expandCalendarObject("", winStart, winEnd)).toEqual(none);
    // Even with rows held, an unreadable body marks none of them gone.
    expect(
      expandCalendarObject("not an ical", winStart, winEnd, null, { held: ["X::20260101T000000Z"] }),
    ).toEqual(none);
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
    expect(dels2.every((d) => typeof d.externalId === "string" && d.externalId.startsWith("REC-1"))).toBe(
      true,
    );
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
    const { records } = expandCalendarObject(
      body,
      new Date("2026-01-01T00:00:00Z"),
      new Date("2027-01-01T00:00:00Z"),
    );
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
    const { records } = expandCalendarObject(
      body,
      new Date("2026-01-01T00:00:00Z"),
      new Date("2027-01-01T00:00:00Z"),
    );
    expect(conn.strongKeys(records[0])).toEqual({ ical_uid: "SK-1" });
  });

  it("execute() throws (read-only)", async () => {
    await expect(conn.execute()).rejects.toThrow(/read-only/);
  });
});

// ── Repeating events get the right dates, however long ago they started ─────────────────────────

type Row = CalendarEventRow & { uid: string };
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
    const body = seriesIcs(
      "ENDS",
      ["DTSTART;TZID=America/New_York:20190109T090000", "RRULE:FREQ=WEEKLY;UNTIL=20270301T000000Z"],
      { withNy: true },
    );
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

  it("a tracked id is sorted by what the series says: history leaves tracking, a non-occurrence is gone", () => {
    const body = nyWeekly(["EXDATE;TZID=America/New_York:20260826T090000"]);
    const held = [
      "WED-NY::20260902T090000", // a real Wednesday, now behind the window → history
      "WED-NY::20260826T090000", // behind the window, but now excluded → gone
      "WED-NY::20260920T120000", // never an occurrence (the kind of id an older build wrote) → gone
      "OTHER-UID::20260902T090000", // not this event at all → gone
      "WED-NY::20280301T090000", // a real Wednesday AHEAD of the window that it already holds → kept accurate
    ];
    const out = expandCalendarObject(body, WIN_START, WIN_END, null, { held });
    expect(out.readable).toBe(true);
    expect(new Set(out.gone)).toEqual(
      new Set(["WED-NY::20260826T090000", "WED-NY::20260920T120000", "OTHER-UID::20260902T090000"]),
    );
    expect(out.track).not.toContain("WED-NY::20260902T090000"); // history: untracked …
    expect(out.gone).not.toContain("WED-NY::20260902T090000"); // … and never marked deleted
    expect(out.soids).not.toContain("WED-NY::20260902T090000"); // … and not rewritten
    expect(out.soids).toContain("WED-NY::20280301T090000");
    expect(out.track).toContain("WED-NY::20280301T090000");
  });

  it("a shortened rule: tracked slots it no longer has are gone, the ones it keeps stay", () => {
    const before = expandCalendarObject(nyWeekly(), WIN_START, WIN_END);
    const after = expandCalendarObject(
      nyWeekly().replace("RRULE:FREQ=WEEKLY", "RRULE:FREQ=WEEKLY;UNTIL=20270301T000000Z"),
      WIN_START,
      WIN_END,
      null,
      { held: before.soids },
    );
    expect(after.gone.length).toBeGreaterThan(40);
    expect(after.gone.every((id) => id > "WED-NY::20270301")).toBe(true);
    expect(after.soids.every((id) => id < "WED-NY::20270301")).toBe(true);
    expect(after.nextEntryMs).toBeNull(); // an ended series never gains an occurrence
  });
});

describe("expandCalendarObject — the work is bounded by counts, the same on every machine", () => {
  it("a daily event that has run for a hundred years is read in full at the default bounds", () => {
    const out = expandCalendarObject(
      seriesIcs("CENTURY", ["DTSTART:19261219T080000Z", "DURATION:PT5M", "RRULE:FREQ=DAILY"]),
      WIN_START,
      WIN_END,
    );
    expect(out.readable).toBe(true);
    expect(out.records.length).toBe(490); // every day from 21 Sep 2026 to 23 Jan 2028
    expect(rowOf(out.records[0]).starts_at).toBe("2026-09-21T08:00:00.000Z");
    expect(rowOf(out.records[489]).starts_at).toBe("2028-01-23T08:00:00.000Z");
  });

  it("a series that needs more steps than the bound is unreadable — decided by the count alone", () => {
    const body = seriesIcs("DAILY-2020", ["DTSTART:20200101T080000Z", "RRULE:FREQ=DAILY"]);
    // About 2,580 steps reach the end of this window.
    expect(
      expandCalendarObject(body, WIN_START, WIN_END, null, { limits: { maxSteps: 2_000 } }).readable,
    ).toBe(false);
    expect(
      expandCalendarObject(body, WIN_START, WIN_END, null, { limits: { maxSteps: 3_000 } }).readable,
    ).toBe(true);
  });

  it("more rows than the bound: unreadable, never a partial series", () => {
    const body = seriesIcs("WK", ["DTSTART:20200101T170000Z", "RRULE:FREQ=WEEKLY"]); // 70 rows here
    expect(expandCalendarObject(body, WIN_START, WIN_END, null, { limits: { maxRows: 69 } })).toMatchObject({
      readable: false,
      records: [],
    });
    expect(
      expandCalendarObject(body, WIN_START, WIN_END, null, { limits: { maxRows: 70 } }).records.length,
    ).toBe(70);
  });

  it("the row bound holds for an invitation that carries overrides only (no series)", () => {
    const pad = (n: number) => String(n).padStart(2, "0");
    const detached = (n: number) => {
      const lines = ["BEGIN:VCALENDAR", "VERSION:2.0"];
      for (let i = 0; i < n; i++) {
        const d = new Date(Date.UTC(2027, 0, 1) + i * 3600e3);
        const t = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}0000Z`;
        lines.push(
          "BEGIN:VEVENT",
          "UID:THEIRS",
          `RECURRENCE-ID:${t}`,
          `DTSTART:${t}`,
          "DURATION:PT30M",
          "END:VEVENT",
        );
      }
      lines.push("END:VCALENDAR");
      return ics(lines);
    };
    expect(
      expandCalendarObject(detached(30), WIN_START, WIN_END, null, { limits: { maxRows: 29 } }).readable,
    ).toBe(false);
    expect(
      expandCalendarObject(detached(30), WIN_START, WIN_END, null, { limits: { maxRows: 30 } }).records
        .length,
    ).toBe(30);
    // At the default bound: 5,001 overrides in one body are refused, not stored.
    const big = expandCalendarObject(detached(5_001), WIN_START, WIN_END);
    expect(big.readable).toBe(false);
    expect(big.records).toEqual([]);
  });

  it("a fine rule with a narrow filter, begun long ago, is refused by the candidate count before any walk", () => {
    // Every minute, but only on 29 February, since 1900: 67 million candidates inside a handful of
    // steps. Walked, it takes about half a minute; counted, it is refused at once.
    const body = seriesIcs("LEAP-MIN", [
      "DTSTART:19000101T000000Z",
      "RRULE:FREQ=MINUTELY;BYMONTH=2;BYMONTHDAY=29",
    ]);
    expect(expandCalendarObject(body, WIN_START, WIN_END)).toMatchObject({ readable: false, records: [] });
    // Begun in March 2025 it needs about 1.55 million: still more than the default allows.
    const recent = seriesIcs("LEAP-25", [
      "DTSTART:20250301T000000Z",
      "RRULE:FREQ=MINUTELY;BYMONTH=2;BYMONTHDAY=29",
    ]);
    expect(expandCalendarObject(recent, WIN_START, WIN_END).readable).toBe(false);
    // The same rule that ended a month after it began is counted only to its end.
    const ended = seriesIcs("LEAP-END", [
      "DTSTART:19000101T000000Z",
      "RRULE:FREQ=MINUTELY;BYMONTH=2;BYMONTHDAY=29;UNTIL=19000201T000000Z",
    ]);
    expect(expandCalendarObject(ended, WIN_START, WIN_END)).toMatchObject({
      readable: true,
      records: [],
      nextEntryMs: null,
    });
  });

  it("a series that begins before the year 100 is unreadable, never walked (ical.js cannot walk it)", () => {
    // Walked, this one never returns.
    const body = seriesIcs("ANCIENT", ["DTSTART:00010101T090000Z", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE"]);
    expect(expandCalendarObject(body, WIN_START, WIN_END)).toMatchObject({ readable: false, records: [] });
    // A yearly date from 1066 is old, not broken: it is read.
    const old = seriesIcs("HASTINGS", ["DTSTART;VALUE=DATE:10661014", "RRULE:FREQ=YEARLY"]);
    expect(expandCalendarObject(old, WIN_START, WIN_END).records.map((r) => r.externalId)).toEqual([
      "HASTINGS::20261014",
      "HASTINGS::20271014",
    ]);
  });

  it("an ordinary fine rule — hourly in working hours on weekdays since 2000 — is read in full", () => {
    const body = seriesIcs("HOURLY", [
      "DTSTART:20000103T090000Z",
      "DURATION:PT10M",
      "RRULE:FREQ=HOURLY;BYHOUR=9,10,11,12,13,14,15,16,17;BYDAY=MO,TU,WE,TH,FR",
    ]);
    const out = expandCalendarObject(body, WIN_START, WIN_END);
    expect(out.readable).toBe(true);
    expect(out.records.length).toBeGreaterThan(3_000);
    // About 245,000 candidates: the count decides, at any bound below it.
    expect(
      expandCalendarObject(body, WIN_START, WIN_END, null, { limits: { maxCandidates: 240_000 } }).readable,
    ).toBe(false);
    expect(
      expandCalendarObject(body, WIN_START, WIN_END, null, { limits: { maxCandidates: 250_000 } }).readable,
    ).toBe(true);
  });

  it("more than 500 excluded dates in a row cost nothing: the series reads on past them", () => {
    // A weekly series from Wednesday 7 Jan 2015 with its first 600 Wednesdays after that excluded
    // (through 1 Jul 2026). ical.js gives up after 500 in a row; the read must not.
    const ex: string[] = [];
    for (let i = 1; i <= 600; i++) {
      const d = new Date(Date.UTC(2015, 0, 7, 17) + i * 7 * DAY);
      ex.push(`EXDATE:${d.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`);
    }
    const out = expandCalendarObject(
      seriesIcs("MANY-EX", [
        "DTSTART:20150107T170000Z",
        "DTEND:20150107T180000Z",
        "RRULE:FREQ=WEEKLY",
        ...ex,
      ]),
      WIN_START,
      WIN_END,
    );
    expect(out.readable).toBe(true);
    expect(out.records.length).toBe(70);
    expect(rowOf(out.records[0]).starts_at).toBe("2026-09-23T17:00:00.000Z");
  });
});

describe("expandCalendarObject — small damage stays small", () => {
  const weekly = (extra: string[], overrides: string[][] = []) =>
    seriesIcs("DMG", ["DTSTART:20200101T170000Z", "DTEND:20200101T180000Z", "RRULE:FREQ=WEEKLY", ...extra], {
      overrides,
    });

  it("a LAST-MODIFIED that is not a date costs only that value (DTSTAMP stands in)", () => {
    const out = expandCalendarObject(weekly(["LAST-MODIFIED:not-a-date"]), WIN_START, WIN_END);
    expect(out.readable).toBe(true);
    expect(out.records.length).toBe(70);
    expect(rowOf(out.records[0]).updated_at).toBe("2026-01-01T00:00:00.000Z");
  });

  it("a DTEND that cannot be read costs only the end", () => {
    const body = seriesIcs("DMG", [
      "DTSTART:20200101T170000Z",
      "DTEND:2020-01-01 18:00",
      "RRULE:FREQ=WEEKLY",
    ]);
    const out = expandCalendarObject(body, WIN_START, WIN_END);
    expect(out.readable).toBe(true);
    expect(out.records.length).toBe(70);
    expect(rowOf(out.records[0]).starts_at).toBe("2026-09-23T17:00:00.000Z");
    expect(rowOf(out.records[0]).ends_at).toBeNull();
  });

  it("an EXDATE whose value cannot be read costs only that exclusion", () => {
    const out = expandCalendarObject(weekly(["EXDATE;VALUE=FOO:20270113T170000Z"]), WIN_START, WIN_END);
    expect(out.readable).toBe(true);
    expect(out.records.length).toBe(70); // the date it tried to exclude is still there: it was not readable
    expect(out.soids).toContain("DMG::20270113T170000Z");
  });

  it("an RDATE given as a PERIOD adds its occurrence, with the period's own end", () => {
    const out = expandCalendarObject(
      weekly(["RDATE;VALUE=PERIOD:20270114T170000Z/20270114T193000Z"]),
      WIN_START,
      WIN_END,
    );
    expect(out.readable).toBe(true);
    expect(out.records.length).toBe(71);
    const extra = out.records.find((r) => r.externalId === "DMG::20270114T170000Z") as RawRecord;
    expect(rowOf(extra).starts_at).toBe("2027-01-14T17:00:00.000Z");
    expect(rowOf(extra).ends_at).toBe("2027-01-14T19:30:00.000Z");
  });

  it("one occurrence whose details cannot be read costs only that occurrence (a row it has is kept)", () => {
    const body = weekly(
      [],
      [["RECURRENCE-ID:20270113T170000Z", "SUMMARY:Moved", "DTSTART:2027-01-13 19:00"]],
    );
    const out = expandCalendarObject(body, WIN_START, WIN_END, null, { held: ["DMG::20270113T170000Z"] });
    expect(out.readable).toBe(true);
    expect(out.records.length).toBe(69);
    expect(out.soids).not.toContain("DMG::20270113T170000Z");
    expect(out.track).toContain("DMG::20270113T170000Z"); // still tracked …
    expect(out.gone).toEqual([]); // … and not marked deleted
  });
});

// ── The sync: repair on upgrade, a rolling horizon, and what a poll costs ──────────────────────────

describe("IcloudCalendarConnector.sync — repeating events over time (fake transport, fixed clock)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const URL = CAL_COLLECTION.url;
  const obj = (name: string, body: string, etag = "e1"): DavObject => ({
    href: `${URL}${name}.ics`,
    etag,
    body,
  });
  const clock = (start: number) => {
    let ms = start;
    return { now: () => ms, set: (v: number) => void (ms = v) };
  };
  const dels = (recs: RawRecord[]) => recs.filter((r) => r.deleted).map((r) => r.externalId);
  const ups = (recs: RawRecord[]) => recs.filter((r) => !r.deleted);
  const lastCursor = (recs: RawRecord[]) => recs[recs.length - 1]?.cursor;
  const ops = (calls: { op: string }[]) => calls.map((c) => c.op);
  const quiet = (n: number, ctag = "a", nextToken = "t1"): Array<Record<string, CalRound>> =>
    Array.from({ length: n }, () => ({ [URL]: { nextToken, ctag } }));
  const colOf = (cursor: string | undefined) => JSON.parse(cursor as string).collections[URL];

  /** The runner's contract in miniature: rows land and the cursor is saved only when a run yields records. */
  class Runner {
    cursor: string | undefined;
    readonly rows = new Map<string, { live: boolean; raw: Row | null }>();
    constructor(private readonly conn: IcloudCalendarConnector) {}
    async poll(opts: { failsLater?: boolean } = {}): Promise<RawRecord[]> {
      const recs = await drain(this.conn.sync(ctx(this.cursor)));
      if (opts.failsLater) return recs; // another record failed the run: nothing it yielded was saved
      for (const r of recs) {
        if (r.deleted) {
          const row = this.rows.get(r.externalId);
          if (row) row.live = false;
        } else this.rows.set(r.externalId, { live: true, raw: rowOf(r) });
      }
      const c = lastCursor(recs);
      if (c != null) this.cursor = c;
      return recs;
    }
    live(uid: string): Row[] {
      return [...this.rows.values()].filter((v) => v.live && v.raw?.uid === uid).map((v) => v.raw as Row);
    }
  }

  const BDAY = obj(
    "bday",
    seriesIcs("BDAY-1", ["DTSTART;VALUE=DATE:20150305", "RRULE:FREQ=YEARLY"], { summary: "Birthday" }),
  );
  const REVIEW = obj(
    "review",
    seriesIcs("REVIEW-1", ["DTSTART:20200101T170000Z", "DTEND:20200101T180000Z", "RRULE:FREQ=WEEKLY"], {
      summary: "Review",
    }),
  );
  // Began inside the old build's window, so that build already stored the right rows for it.
  const COURSE = obj(
    "course",
    seriesIcs(
      "COURSE-1",
      ["DTSTART:20261104T170000Z", "DTEND:20261104T180000Z", "RRULE:FREQ=WEEKLY;COUNT=10"],
      {
        summary: "Course",
      },
    ),
  );
  const ONE = obj("one", singleEventIcs("ONE-1", new Date("2027-02-01T15:00:00Z")));
  const ENDED = obj(
    "ended",
    seriesIcs("ENDED-1", ["DTSTART:20180101T090000Z", "RRULE:FREQ=WEEKLY;UNTIL=20190101T000000Z"]),
  );

  it("an existing install repairs itself on the first sync after the upgrade, with no change on the server", async () => {
    // The old build last ran two days ago and wrote its rows + a cursor in the old shape.
    const OLD_RUN = TODAY - 2 * DAY;
    const legacy: Record<string, string[]> = Object.fromEntries(
      [BDAY, REVIEW, COURSE].map((o) => [o.href, legacyRows(o.body, OLD_RUN).map((r) => r.soid)]),
    );
    legacy[ONE.href] = ["ONE-1"]; // a one-off: the old build stored it right, whatever its date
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
        { [URL]: { present: [BDAY, REVIEW, COURSE, ONE], nextToken: "tok-old", ctag: "ctag-old" } },
        { [URL]: { nextToken: "tok-old", ctag: "ctag-old" } },
      ],
    );
    const c = clock(TODAY);
    const conn = new IcloudCalendarConnector(factory, { now: c.now });

    const r1 = await drain(conn.sync(ctx(oldCursor)));
    const calls1 = transport.takeCalls();
    expect(ops(calls1)).toEqual(["discover", "fetchCtag", "multiget"]);
    // Only the events whose rows depend on the window are re-read; the one-off is not.
    expect(new Set(calls1[2].hrefs)).toEqual(new Set([BDAY.href, REVIEW.href, COURSE.href]));

    // Every wrong row is marked deleted; no right row is.
    const deleted = new Set(dels(r1));
    for (const s of [...legacy[BDAY.href], ...legacy[REVIEW.href]]) expect(deleted.has(s)).toBe(true);
    for (const s of [...legacy[COURSE.href], "ONE-1"]) expect(deleted.has(s)).toBe(false);
    // The right rows are written; a row that was already right keeps its id and is not rewritten.
    const upIds = ups(r1).map((r) => r.externalId);
    expect(upIds).toContain("BDAY-1::20270305");
    for (const s of [...legacy[COURSE.href], "ONE-1"]) expect(upIds).not.toContain(s);
    const review = ups(r1).filter((r) => rowOf(r).uid === "REVIEW-1");
    expect(review.length).toBeGreaterThan(60);
    for (const r of review) expect((rowOf(r).starts_at as string).slice(11)).toBe("17:00:00.000Z");
    // No id is both deleted and live.
    for (const id of upIds) expect(deleted.has(id)).toBe(false);

    const cur1 = colOf(lastCursor(r1));
    expect(cur1.syncToken).toBe("tok-old");
    // Due dates now exist: the open-ended series are due again in a week or two; the rest never.
    expect(Object.keys(cur1.rereadAt).sort()).toEqual([BDAY.href, REVIEW.href].sort());
    for (const at of Object.values(cur1.rereadAt) as number[]) {
      expect(at).toBeGreaterThan(TODAY + 7 * DAY);
      expect(at).toBeLessThan(TODAY + 380 * DAY);
    }

    // The next poll, an hour later: an unchanged calendar costs the one ctag probe, nothing more.
    c.set(TODAY + 60 * 60 * 1000);
    const r2 = await drain(conn.sync(ctx(lastCursor(r1))));
    expect(r2).toEqual([]);
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
  });

  it("an unchanged series keeps rows for the whole forward window, and a poll costs one probe between re-reads", async () => {
    const DAILY = obj(
      "daily",
      seriesIcs("DAILY-1", ["DTSTART:20190601T080000Z", "DURATION:PT5M", "RRULE:FREQ=DAILY"]),
    );
    const HOURS = 60 * 24;
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [REVIEW, DAILY, ONE, ENDED], nextToken: "t1", ctag: "a" } }, ...quiet(HOURS)],
    );
    const c = clock(TODAY);
    const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
    await runner.poll();
    transport.takeCalls();

    let rereads = 0;
    let tombstones = 0;
    for (let h = 1; h <= HOURS; h++) {
      c.set(TODAY + h * 60 * 60 * 1000);
      const recs = await runner.poll();
      tombstones += dels(recs).length;
      const calls = ops(transport.takeCalls());
      const gets = calls.filter((op) => op === "multiget").length;
      rereads += gets;
      if (gets === 0) expect(calls).toEqual(["discover", "fetchCtag"]);
      // The promise holds at every poll: rows reach 400 days ahead, for both open-ended series.
      for (const uid of ["REVIEW-1", "DAILY-1"]) {
        const last = Math.max(...runner.live(uid).map((r) => Date.parse(r.starts_at as string)));
        expect(last).toBeGreaterThanOrEqual(c.now() + 400 * DAY - 7 * DAY);
        expect(last + 7 * DAY).toBeGreaterThanOrEqual(c.now() + 400 * DAY + 7 * DAY);
      }
      // A re-read writes only what is new: never a row already stored.
      for (const r of ups(recs))
        expect(runner.rows.get(r.externalId)?.raw?.uid).toMatch(/^(REVIEW-1|DAILY-1)$/);
    }
    expect(tombstones).toBe(0); // nothing is ever marked deleted for getting old
    // Sixty days: about one re-read a week (a batch every 7–8 days), never one per poll.
    expect(rereads).toBeGreaterThanOrEqual(7);
    expect(rereads).toBeLessThanOrEqual(9);
  });

  it("a re-read of an unchanged event writes only the occurrences that entered the window", async () => {
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } }, ...quiet(1)],
    );
    const c = clock(TODAY);
    const conn = new IcloudCalendarConnector(factory, { now: c.now });
    const r0 = await drain(conn.sync(ctx()));
    const first = new Set(ups(r0).map((r) => r.externalId));
    const due = colOf(lastCursor(r0)).rereadAt[REVIEW.href] as number;
    transport.takeCalls();

    c.set(due);
    const r1 = await drain(conn.sync(ctx(lastCursor(r0))));
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
    expect(dels(r1)).toEqual([]);
    const written = ups(r1).map((r) => r.externalId);
    expect(written.length).toBeGreaterThanOrEqual(1);
    expect(written.length).toBeLessThanOrEqual(3);
    for (const id of written) expect(first.has(id)).toBe(false);
  });

  it("only an event that can gain occurrences is ever re-read: never a one-off, an ended series or an invitation", async () => {
    const INVITE = obj(
      "invite",
      ics([
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:THEIRS",
        "RECURRENCE-ID:20270601T150000Z",
        "DTSTART:20270601T150000Z",
        "DTEND:20270601T160000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ]),
    );
    const WEEKS = 104;
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [ONE, ENDED, INVITE, REVIEW], nextToken: "t1", ctag: "a" } }, ...quiet(WEEKS)],
    );
    const c = clock(TODAY);
    const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
    await runner.poll();
    expect(Object.keys(colOf(runner.cursor).rereadAt)).toEqual([REVIEW.href]);
    transport.takeCalls();
    const asked = new Set<string>();
    for (let w = 1; w <= WEEKS; w++) {
      c.set(TODAY + w * 7 * DAY);
      await runner.poll();
      for (const call of transport.takeCalls()) for (const h of call.hrefs ?? []) asked.add(h);
    }
    expect([...asked]).toEqual([REVIEW.href]);
  });

  it("rows behind the window are history: untracked, never rewritten, never deleted; the cursor does not grow", async () => {
    const WEEKS = 156; // three years of weekly polls
    const { factory } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        { [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } },
        ...quiet(WEEKS),
        { [URL]: { deletions: [REVIEW.href], nextToken: "t2", ctag: "b" } },
      ],
    );
    const c = clock(TODAY);
    const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
    await runner.poll();
    const firstIds = [...runner.rows.keys()];
    const firstRaw = new Map([...runner.rows].map(([k, v]) => [k, JSON.stringify(v.raw)]));
    let maxTracked = 0;
    for (let w = 1; w <= WEEKS; w++) {
      c.set(TODAY + w * 7 * DAY);
      const recs = await runner.poll();
      expect(dels(recs)).toEqual([]);
      // A row that already exists is never rewritten.
      for (const r of ups(recs)) expect(firstRaw.has(r.externalId)).toBe(false);
      maxTracked = Math.max(maxTracked, colOf(runner.cursor).hrefSoids[REVIEW.href].length);
    }
    expect(maxTracked).toBeLessThanOrEqual(73); // the window holds 71–72 Wednesdays; history is not kept
    // The first rows are three years behind now: still live, exactly as written.
    for (const id of firstIds) {
      expect(runner.rows.get(id)?.live).toBe(true);
      expect(JSON.stringify(runner.rows.get(id)?.raw)).toBe(firstRaw.get(id));
    }
    // The series is deleted on the server: its tracked rows are marked deleted, history stays.
    const tracked = colOf(runner.cursor).hrefSoids[REVIEW.href] as string[];
    c.set(TODAY + (WEEKS + 1) * 7 * DAY);
    const gone = await runner.poll();
    expect(new Set(dels(gone))).toEqual(new Set(tracked));
    for (const id of firstIds) expect(runner.rows.get(id)?.live).toBe(true);
  });

  describe("an event that cannot be opened in full never costs rows", () => {
    const good = seriesIcs("FLAKY-1", [
      "DTSTART:20200101T170000Z",
      "DTEND:20200101T180000Z",
      "RRULE:FREQ=WEEKLY",
    ]);
    const reasons: Array<[string, string, Partial<{ maxSteps: number }>]> = [
      [
        "a count bound reached",
        good.replace("DTSTART:20200101T170000Z", "DTSTART:20000101T170000Z"),
        { maxSteps: 500 },
      ],
      [
        "a library error while walking the dates",
        good.replace("RRULE:FREQ=WEEKLY", "RRULE:FREQ=WEEKLY;BYMONTHDAY=3"),
        {},
      ],
      ["a body that does not parse", "BEGIN:VCALENDAR\r\nnot a calendar\r\nEND:VCALENDAR", {}],
      ["a truncated body", good.slice(0, good.indexOf("END:VEVENT")), {}],
      ["a VEVENT without a UID", good.replace("UID:FLAKY-1\r\n", ""), {}],
    ];
    for (const [reason, bad, limits] of reasons) {
      it(`${reason}: nothing is marked deleted, nothing replaces it, and a later deletion still finds its rows`, async () => {
        const { factory, transport } = makeFakeCalFactory(
          [CAL_COLLECTION],
          [
            { [URL]: { changed: [obj("flaky", good)], nextToken: "t1", ctag: "a" } },
            { [URL]: { changed: [obj("flaky", bad, "e2")], nextToken: "t2", ctag: "b" } },
            ...quiet(2, "b", "t2"),
            { [URL]: { deletions: [obj("flaky", bad).href], nextToken: "t3", ctag: "c" } },
          ],
        );
        vi.spyOn(console, "warn").mockImplementation(() => {});
        // The bounds are the connector's own seam; the first read is far inside them either way.
        const c = clock(TODAY);
        const conn = new IcloudCalendarConnector(factory, {
          now: c.now,
          limits: { maxSteps: 2_000, ...limits },
        });
        const runner = new Runner(conn);
        if (limits.maxSteps != null) {
          // The good read must be inside the bound, the bad one beyond it.
          expect(expandCalendarObject(good, WIN_START, WIN_END, null, { limits }).readable).toBe(true);
        }
        await runner.poll();
        const rows = runner.live("FLAKY-1").length;
        expect(rows).toBeGreaterThan(70);
        const tracked = colOf(runner.cursor).hrefSoids[obj("flaky", good).href];

        c.set(TODAY + 60 * 1000);
        const r1 = await runner.poll();
        expect(r1).toEqual([]); // no deletion, no replacement
        expect(runner.live("FLAKY-1").length).toBe(rows);
        transport.takeCalls();

        // It is read again later — not on the next poll, but a week on — and still keeps its rows.
        c.set(TODAY + 16 * 60 * 1000);
        expect(await runner.poll()).toEqual([]);
        expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
        c.set(TODAY + 7 * DAY + 2 * 60 * 1000);
        expect(await runner.poll()).toEqual([]);
        expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
        expect(runner.live("FLAKY-1").length).toBe(rows);

        c.set(TODAY + 7 * DAY + 3 * 60 * 1000);
        const r2 = await runner.poll();
        expect(new Set(dels(r2))).toEqual(new Set(tracked)); // tracking survived the unreadable reads
      });
    }

    it("unreadable → readable → unreadable: rows appear once it can be read and are kept after", async () => {
      const bad = good.slice(0, good.indexOf("END:VEVENT"));
      const href = obj("flaky", good).href;
      const { factory } = makeFakeCalFactory(
        [CAL_COLLECTION],
        [
          { [URL]: { changed: [obj("flaky", bad)], nextToken: "t1", ctag: "a" } },
          { [URL]: { changed: [obj("flaky", good, "e2")], nextToken: "t2", ctag: "b" } },
          { [URL]: { changed: [obj("flaky", bad, "e3")], nextToken: "t3", ctag: "c" } },
          { [URL]: { deletions: [href], nextToken: "t4", ctag: "d" } },
        ],
      );
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const c = clock(TODAY);
      const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
      expect(await runner.poll()).toEqual([]); // no rows yet → none
      c.set(TODAY + 60 * 1000);
      await runner.poll();
      const rows = runner.live("FLAKY-1").length;
      expect(rows).toBeGreaterThan(70);
      c.set(TODAY + 2 * 60 * 1000);
      expect(await runner.poll()).toEqual([]);
      expect(runner.live("FLAKY-1").length).toBe(rows);
      c.set(TODAY + 3 * 60 * 1000);
      await runner.poll();
      expect(runner.live("FLAKY-1").length).toBe(0); // the deletion found every tracked row
      void href;
    });

    it("the cursor a run saves still tracks an unreadable event's rows (no memory to lean on after a restart)", async () => {
      const bad = good.slice(0, good.indexOf("END:VEVENT"));
      const flaky = obj("flaky", good);
      const renamed = obj(
        "one",
        singleEventIcs("ONE-1", new Date("2027-02-01T15:00:00Z"), "Dentist (moved)"),
        "e2",
      );
      const rounds: Array<Record<string, CalRound>> = [
        { [URL]: { changed: [flaky, ONE], nextToken: "t1", ctag: "a" } },
        // The bad change rides a run that also writes a record, so this run's cursor IS saved.
        { [URL]: { changed: [obj("flaky", bad, "e2"), renamed], nextToken: "t2", ctag: "b" } },
        { [URL]: { deletions: [flaky.href], nextToken: "t3", ctag: "c" } },
      ];
      const { factory } = makeFakeCalFactory([CAL_COLLECTION], rounds);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const c = clock(TODAY);
      const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
      await runner.poll();
      const tracked = colOf(runner.cursor).hrefSoids[flaky.href] as string[];
      expect(tracked.length).toBeGreaterThan(70);
      c.set(TODAY + 60 * 1000);
      const r1 = await runner.poll();
      expect(dels(r1)).toEqual([]);
      expect(ups(r1).map((r) => r.externalId)).toEqual(["ONE-1"]);
      expect(colOf(runner.cursor).hrefSoids[flaky.href]).toEqual(tracked);
      // A restart: a new connector instance, so only the saved cursor speaks.
      const restarted = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
      restarted.cursor = runner.cursor;
      c.set(TODAY + 2 * 60 * 1000);
      const r2 = await restarted.poll();
      expect(new Set(dels(r2))).toEqual(new Set(tracked));
    });

    it("a run logs one constant line with counts only — never an event, an address or a UID", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { factory } = makeFakeCalFactory(
        [CAL_COLLECTION],
        [
          {
            [URL]: {
              changed: [
                obj("a", "BEGIN:VCALENDAR\r\nnot\r\nEND:VCALENDAR"),
                obj("b", good.slice(0, 200)),
                REVIEW,
              ],
              nextToken: "t1",
              ctag: "a",
            },
          },
        ],
      );
      const recs = await drain(new IcloudCalendarConnector(factory, { now: () => TODAY }).sync(ctx()));
      expect(ups(recs).length).toBeGreaterThan(60); // the readable event is read
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain("2 event(s) could not be read in full");
      for (const leak of ["FLAKY", "REVIEW", URL, "icloud.com", "me@"]) expect(line).not.toContain(leak);
    });
  });

  describe("a re-read that fails or comes back short is not done, and is asked for again later — not every poll", () => {
    const setup = async (round: CalRound) => {
      const { factory, transport } = makeFakeCalFactory(
        [CAL_COLLECTION],
        [
          { [URL]: { changed: [REVIEW, ONE], nextToken: "t1", ctag: "a" } },
          { [URL]: { ...round } },
          ...quiet(3, round.ctag, round.nextToken),
        ],
      );
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const c = clock(TODAY);
      const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
      await runner.poll();
      const due = colOf(runner.cursor).rereadAt[REVIEW.href] as number;
      transport.takeCalls();
      return { transport, c, runner, due };
    };

    it("a failed re-read in a run that also writes records is not recorded as done", async () => {
      const renamed = obj(
        "one",
        singleEventIcs("ONE-1", new Date("2027-02-01T15:00:00Z"), "Dentist (moved)"),
        "e2",
      );
      const { transport, c, runner, due } = await setup({
        changed: [renamed],
        nextToken: "t2",
        ctag: "b",
        multigetFails: true,
      });
      const before = runner.live("REVIEW-1").length;
      c.set(due);
      const r1 = await runner.poll();
      expect(ops(transport.takeCalls())).toEqual([
        "discover",
        "fetchCtag",
        "syncCollection",
        "fetchCtag",
        "multiget",
      ]);
      expect(ups(r1).map((r) => r.externalId)).toEqual(["ONE-1"]); // the run wrote, so its cursor was saved …
      expect(colOf(runner.cursor).rereadAt[REVIEW.href]).toBe(due); // … says the event is still due …
      expect(colOf(runner.cursor).retryAt[REVIEW.href]).toBe(due + DAY); // … and is asked for in a day
      expect(runner.live("REVIEW-1").length).toBe(before);

      c.set(due + 15 * 60 * 1000); // the next poll does not ask again
      await runner.poll();
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);

      c.set(due + DAY); // a day later it does, and the rows that entered are written
      const r3 = await runner.poll();
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
      expect(ups(r3).length).toBeGreaterThanOrEqual(1);
    });

    it("an event left out of the answer is neither deleted nor done", async () => {
      const { transport, c, runner, due } = await setup({
        nextToken: "t1",
        ctag: "a",
        multigetDrop: [REVIEW.href],
      });
      const before = runner.live("REVIEW-1").length;
      c.set(due);
      const r1 = await runner.poll();
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
      expect(dels(r1)).toEqual([]);
      expect(runner.live("REVIEW-1").length).toBe(before);
      c.set(due + 15 * 60 * 1000);
      await runner.poll();
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
      c.set(due + DAY);
      const r3 = await runner.poll();
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
      expect(ups(r3).length).toBeGreaterThanOrEqual(1);
    });

    for (const [label, form] of [
      ["an absolute URL on another host", (h: string) => h.replace("p11-caldav", "p42-caldav")],
      ["a bare path", (h: string) => new globalThis.URL(h).pathname],
      ["escaped characters", (h: string) => h.replace("review.ics", "%72eview.ics")],
      ["a trailing slash", (h: string) => `${h}/`],
    ] as const) {
      it(`an answer that names the event as ${label} is matched to what was asked`, async () => {
        const { transport, c, runner, due } = await setup({
          nextToken: "t1",
          ctag: "a",
          multigetHrefForm: form,
        });
        c.set(due);
        const r1 = await runner.poll();
        expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
        expect(ups(r1).length).toBeGreaterThanOrEqual(1);
        expect(colOf(runner.cursor).rereadAt[REVIEW.href]).toBeGreaterThan(due + 7 * DAY);
      });
    }

    it("asked for N and matched none is counted as N not back, never as done", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { transport, c, runner, due } = await setup({
        nextToken: "t1",
        ctag: "a",
        multigetHrefForm: (h) => h.replace("review.ics", "someone-else.ics"),
      });
      c.set(due);
      expect(await runner.poll()).toEqual([]);
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
      expect(String(warn.mock.calls.at(-1)?.[0])).toContain("1 event(s) due for a re-read did not come back");
      c.set(due + DAY);
      await runner.poll();
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
    });
  });

  it("the re-read asks for at most 500 events per request; a failed request is retried a day later, the rest next poll", async () => {
    // Cheap open-ended series (a yearly date), so 1,100 of them read quickly.
    const many = Array.from({ length: 1_100 }, (_, i) =>
      obj(`y-${i}`, seriesIcs(`Y-${i}`, ["DTSTART;VALUE=DATE:20270101", "RRULE:FREQ=YEARLY"])),
    );
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        { [URL]: { changed: many, nextToken: "t1", ctag: "a" } },
        { [URL]: { nextToken: "t1", ctag: "a", multigetFailCalls: [2] } },
        ...quiet(3),
      ],
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = clock(TODAY);
    const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
    await runner.poll();
    const due = Math.min(...(Object.values(colOf(runner.cursor).rereadAt) as number[]));
    transport.takeCalls();

    c.set(due);
    await runner.poll(); // request 1 ok, request 2 fails, request 3 not sent
    const gets1 = transport.takeCalls().filter((x) => x.op === "multiget");
    expect(gets1.map((g) => g.hrefs?.length)).toEqual([500, 500]);
    const failed = new Set(gets1[1].hrefs);

    c.set(due + 15 * 60 * 1000); // the rest of the batch, not the failed request
    await runner.poll();
    const gets2 = transport.takeCalls().filter((x) => x.op === "multiget");
    expect(gets2.map((g) => g.hrefs?.length)).toEqual([100]);
    expect(gets2[0].hrefs?.some((h) => failed.has(h))).toBe(false);

    c.set(due + 30 * 60 * 1000); // nothing left until the retry
    await runner.poll();
    expect(transport.takeCalls().filter((x) => x.op === "multiget")).toEqual([]);

    c.set(due + DAY);
    await runner.poll();
    const gets4 = transport.takeCalls().filter((x) => x.op === "multiget");
    expect(new Set(gets4.flatMap((g) => g.hrefs ?? []))).toEqual(failed);
  }, 30_000);

  describe("what a re-read decided survives a run whose cursor is not saved", () => {
    it("a re-read that found nothing to write is not repeated on the next polls", async () => {
      // An install of the old build that holds one ended series: the repair reads it and finds
      // nothing to change, so the run yields no record and its cursor cannot be saved.
      const oldCursor = JSON.stringify({
        collections: { [URL]: { syncToken: "tok-old", ctag: "ctag-old", hrefSoids: { [ENDED.href]: [] } } },
      });
      const rounds: Array<Record<string, CalRound>> = Array.from({ length: 5 }, () => ({
        [URL]: { present: [ENDED], nextToken: "tok-old", ctag: "ctag-old" },
      }));
      const { factory, transport } = makeFakeCalFactory([CAL_COLLECTION], rounds);
      const c = clock(TODAY);
      const conn = new IcloudCalendarConnector(factory, { now: c.now });
      expect(await drain(conn.sync(ctx(oldCursor)))).toEqual([]);
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
      for (const later of [60 * 60 * 1000, 3 * DAY, 30 * DAY]) {
        c.set(TODAY + later);
        expect(await drain(conn.sync(ctx(oldCursor)))).toEqual([]);
        expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
      }
      // After a restart the process has forgotten: the read happens once more, then not again.
      const restarted = new IcloudCalendarConnector(factory, { now: c.now });
      await drain(restarted.sync(ctx(oldCursor)));
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
    });

    it("a re-read whose run then failed for another reason is retried a day later, not on every poll", async () => {
      const { factory, transport } = makeFakeCalFactory(
        [CAL_COLLECTION],
        [{ [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } }, ...quiet(4)],
      );
      const c = clock(TODAY);
      const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
      await runner.poll();
      const due = colOf(runner.cursor).rereadAt[REVIEW.href] as number;
      transport.takeCalls();

      c.set(due);
      const lost = await runner.poll({ failsLater: true });
      expect(ups(lost).length).toBeGreaterThanOrEqual(1);
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);

      for (const later of [15 * 60 * 1000, 30 * 60 * 1000]) {
        c.set(due + later);
        await runner.poll();
        expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
      }
      c.set(due + DAY);
      const again = await runner.poll();
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
      // The rows the failed run did not save are written now.
      expect(new Set(ups(again).map((r) => r.externalId))).toEqual(
        new Set([...ups(lost).map((r) => r.externalId), ...ups(again).map((r) => r.externalId)]),
      );
      for (const r of ups(lost)) expect(runner.rows.get(r.externalId)?.live).toBe(true);
    });
  });

  it("changes that could not be read are not fetched again on every poll, one after another", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = (name: string) => obj(name, "BEGIN:VCALENDAR\r\nnot a calendar\r\nEND:VCALENDAR");
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        { [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } },
        { [URL]: { changed: [bad("x")], nextToken: "t2", ctag: "b" } },
        { [URL]: { changed: [bad("y")], nextToken: "t3", ctag: "c" } },
        ...quiet(2, "c", "t3"),
      ],
    );
    const c = clock(TODAY);
    const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
    await runner.poll();
    transport.takeCalls();
    for (const [i, token] of [
      [1, "t1"],
      [2, "t2"],
    ] as const) {
      c.set(TODAY + i * 15 * 60 * 1000);
      expect(await runner.poll()).toEqual([]); // nothing written, so the runner saves no cursor
      const sc = transport.takeCalls().filter((x) => x.op === "syncCollection");
      expect(sc.map((x) => x.token)).toEqual([token]); // each change report is fetched once
    }
    for (const i of [3, 4]) {
      c.set(TODAY + i * 15 * 60 * 1000);
      await runner.poll();
      expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
    }
  });

  it("a change written in a run that then failed is fetched again from the token the store has", async () => {
    const renamed = obj(
      "one",
      singleEventIcs("ONE-1", new Date("2027-02-01T15:00:00Z"), "Dentist (moved)"),
      "e2",
    );
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        { [URL]: { changed: [REVIEW, ONE], nextToken: "t1", ctag: "a" } },
        { [URL]: { changed: [renamed], nextToken: "t2", ctag: "b" } },
        { [URL]: { changed: [renamed], nextToken: "t2", ctag: "b" } },
      ],
    );
    const c = clock(TODAY);
    const runner = new Runner(new IcloudCalendarConnector(factory, { now: c.now }));
    await runner.poll();
    transport.takeCalls();
    c.set(TODAY + 15 * 60 * 1000);
    expect(ups(await runner.poll({ failsLater: true })).map((r) => r.externalId)).toEqual(["ONE-1"]);
    transport.takeCalls();
    c.set(TODAY + 30 * 60 * 1000);
    const again = await runner.poll();
    expect(
      transport
        .takeCalls()
        .filter((x) => x.op === "syncCollection")
        .map((x) => x.token),
    ).toEqual(["t1"]);
    expect(ups(again).map((r) => r.externalId)).toEqual(["ONE-1"]);
    expect(runner.rows.get("ONE-1")?.raw?.summary).toBe("Dentist (moved)");
  });

  it("a cursor written by a clock that was ahead: every repeating event is read once against today", async () => {
    const AHEAD = TODAY + 365 * DAY;
    const { factory: f1 } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } }],
    );
    const r0 = await drain(new IcloudCalendarConnector(f1, { now: () => AHEAD }).sync(ctx()));
    const aheadIds = new Set(ups(r0).map((r) => r.externalId));
    // The clock is put right. The calendar has not changed.
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { present: [REVIEW], nextToken: "t1", ctag: "a" } }],
    );
    const r1 = await drain(
      new IcloudCalendarConnector(factory, { now: () => TODAY }).sync(ctx(lastCursor(r0))),
    );
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
    expect(dels(r1)).toEqual([]); // nothing the ahead read wrote is a wrong row
    const starts = [...ups(r1).map((r) => rowOf(r).starts_at as string)].sort();
    expect(starts[0]).toBe("2026-09-23T17:00:00.000Z");
    for (const r of ups(r1)) expect(aheadIds.has(r.externalId)).toBe(false);
  });

  it("a damaged due date is read as due now, never as never", async () => {
    const { factory: f1 } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } }],
    );
    const r0 = await drain(new IcloudCalendarConnector(f1, { now: () => TODAY }).sync(ctx()));
    const cur = JSON.parse(lastCursor(r0) as string);
    cur.collections[URL].rereadAt[REVIEW.href] = "soon";
    const { factory, transport } = makeFakeCalFactory([CAL_COLLECTION], quiet(1));
    await drain(
      new IcloudCalendarConnector(factory, { now: () => TODAY + DAY }).sync(ctx(JSON.stringify(cur))),
    );
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
  });

  it("a retry time far ahead (a clock that was ahead, a damaged value) holds nothing back", async () => {
    const { factory: f1 } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [REVIEW], nextToken: "t1", ctag: "a" } }],
    );
    const r0 = await drain(new IcloudCalendarConnector(f1, { now: () => TODAY }).sync(ctx()));
    const cur = JSON.parse(lastCursor(r0) as string);
    cur.collections[URL].rereadAt[REVIEW.href] = TODAY;
    cur.collections[URL].retryAt = { [REVIEW.href]: TODAY + 1_000 * DAY };
    const { factory, transport } = makeFakeCalFactory([CAL_COLLECTION], quiet(1));
    await drain(
      new IcloudCalendarConnector(factory, { now: () => TODAY + DAY }).sync(ctx(JSON.stringify(cur))),
    );
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag", "multiget"]);
  });

  it("a hostile invitation does not stop the rest of the calendar from syncing", async () => {
    const hostile = obj(
      "invite",
      seriesIcs("INVITE-1", ["DTSTART:19900101T000000Z", "RRULE:FREQ=SECONDLY"], { summary: "Prize" }),
    );
    const { factory } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [{ [URL]: { changed: [hostile, REVIEW, BDAY], nextToken: "t1", ctag: "a" } }],
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const conn = new IcloudCalendarConnector(factory, { now: () => TODAY, limits: { maxSteps: 5_000 } });
    const recs = await drain(conn.sync(ctx()));
    const byUid = (uid: string) => ups(recs).filter((r) => rowOf(r).uid === uid);
    expect(byUid("INVITE-1")).toEqual([]); // no rows, never a partial series
    expect(byUid("REVIEW-1").length).toBeGreaterThan(60);
    expect(byUid("BDAY-1").map((r) => r.externalId)).toEqual(["BDAY-1::20270305"]);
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
