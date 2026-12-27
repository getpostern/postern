// A time without a zone (an all-day date, a floating time) is stored as the container stored it, at UTC, in
// ANY zone of the process (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 1, acceptance 1).
// The zone is set inside the test, east and west of UTC, so the result does not depend on the zone of the
// machine that runs it. This file does not load src/utc.ts: it proves the calendar code alone.
//
// MUTATION: make timeToIso/timeToMs read `toJSDate()` again → red in both zones.

import { describe, it, expect, afterEach } from "vitest";
import { expandCalendarObject, type CalendarEventRow } from "./icloud-calendar.js";
import { allDayIcs, ics, seriesIcs } from "./icloud-calendar.fixtures.js";

const WIN_START = new Date("2026-01-01T00:00:00Z");
const WIN_END = new Date("2026-12-31T00:00:00Z");
const before = process.env.TZ;

afterEach(() => {
  if (before === undefined) delete process.env.TZ;
  else process.env.TZ = before;
});

const floating = ics([
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Example//Invented//EN",
  "BEGIN:VEVENT",
  "UID:FLOAT-1",
  "SUMMARY:Invented floating meeting",
  "DTSTART:20260310T090000",
  "DTEND:20260310T100000",
  "DTSTAMP:20260101T000000Z",
  "END:VEVENT",
  "END:VCALENDAR",
]);

const rowsOf = (body: string) =>
  expandCalendarObject(body, WIN_START, WIN_END).records.map((r) => r.raw as CalendarEventRow);

for (const zone of ["Asia/Kolkata", "America/Los_Angeles"]) {
  describe(`a time without a zone, with the process on ${zone}`, () => {
    const inZone = () => {
      process.env.TZ = zone;
      // Guard: the zone is really in force, so a pass is not a pass on UTC.
      expect(new Date(2026, 2, 10).getTimezoneOffset()).not.toBe(0);
    };

    it("stores an all-day event at UTC midnight of its date", () => {
      inZone();
      const [row] = rowsOf(allDayIcs("AD-1", "20260310"));
      expect(row.all_day).toBe(true);
      expect(row.starts_at).toBe("2026-03-10T00:00:00.000Z");
    });

    it("stores each date of an all-day series, and its original start, at UTC midnight", () => {
      inZone();
      const rows = rowsOf(seriesIcs("BDAY-Z", ["DTSTART;VALUE=DATE:20150305", "RRULE:FREQ=YEARLY"]));
      expect(rows.map((r) => r.starts_at)).toEqual(["2026-03-05T00:00:00.000Z"]);
      expect(rows.map((r) => r.original_start)).toEqual(["2026-03-05T00:00:00.000Z"]);
    });

    it("reads a floating time as UTC, as the container did", () => {
      inZone();
      const [row] = rowsOf(floating);
      expect(row.starts_at).toBe("2026-03-10T09:00:00.000Z");
      expect(row.ends_at).toBe("2026-03-10T10:00:00.000Z");
    });
  });
}
