// THE UTC REWRITE (docs/specs/the-npm-install-behaves-as-the-container-did.md, acceptance 2; the header of
// icloud-calendar.ts). A cursor that an earlier build wrote has no zone mark: its rows of a time without a
// zone may be in the machine's zone. Each event it tracks is read ONCE from the source, and every row it holds
// is written again with today's values; the next poll reads nothing more. Fake transport, fixed clock, no DB:
// icloud-calendar.changes.db.test.ts shows what the record of changes says about it.
//
// MUTATIONS: never owe the rewrite (drop the `rewrite.add` loop) → "reads every tracked event once" goes red;
// owe it on every run (ignore ZONE_MARK) → "and only once" goes red.

import { describe, it, expect } from "vitest";
import type { RawRecord, SyncContext } from "./types.js";
import { IcloudCalendarConnector, type CalendarEventRow } from "./icloud-calendar.js";
import {
  CAL_COLLECTION,
  allDayIcs,
  makeFakeCalFactory,
  seriesIcs,
  singleEventIcs,
  type CalRound,
} from "./icloud-calendar.fixtures.js";
import { davHrefKey, type DavObject } from "./dav-core.js";

const DAY = 24 * 60 * 60 * 1000;
const TODAY = Date.parse("2026-12-19T12:00:00Z");
const URL = CAL_COLLECTION.url;
const obj = (name: string, body: string): DavObject => ({ href: `${URL}${name}.ics`, etag: "e1", body });

const ALLDAY = obj("allday", allDayIcs("AD-R", "20270310", "Invented holiday"));
const TIMED = obj("timed", singleEventIcs("TIMED-R", new Date("2027-02-01T15:00:00Z")));
const BDAY = obj("bday", seriesIcs("BDAY-R", ["DTSTART;VALUE=DATE:20150305", "RRULE:FREQ=YEARLY"]));
const ALL = [ALLDAY, TIMED, BDAY];

function ctx(cursor?: string): SyncContext {
  return {
    userId: "u1",
    connectionId: "c1",
    secretRef: "ref",
    secret: "app-specific-password",
    username: "someone@example.com",
    sector: "calendar",
    cursor,
  };
}

async function drain(it: AsyncIterable<RawRecord>): Promise<RawRecord[]> {
  const out: RawRecord[] = [];
  for await (const r of it) out.push(r);
  return out;
}

const lastCursor = (recs: RawRecord[]) => recs[recs.length - 1]?.cursor;
const ops = (calls: { op: string }[]) => calls.map((c) => c.op);
const multigot = (calls: Array<{ op: string; hrefs?: string[] }>) =>
  new Set(calls.filter((c) => c.op === "multiget").flatMap((c) => c.hrefs ?? []));

/** The cursor of a first read made today, as an earlier build wrote it: with no zone mark. */
async function cursorOfAnEarlierBuild(): Promise<{ cursor: string; held: string[] }> {
  const { factory } = makeFakeCalFactory(
    [CAL_COLLECTION],
    [{ [URL]: { changed: ALL, nextToken: "t1", ctag: "a" } }],
  );
  const first = await drain(new IcloudCalendarConnector(factory, { now: () => TODAY }).sync(ctx()));
  const cur = JSON.parse(lastCursor(first) as string) as {
    collections: Record<string, Record<string, unknown>>;
  };
  expect(cur.collections[URL].zone).toBe("utc"); // guard: this build writes the mark
  delete cur.collections[URL].zone;
  return { cursor: JSON.stringify(cur), held: first.filter((r) => !r.deleted).map((r) => r.externalId) };
}

describe("an install whose cursor an earlier build wrote", () => {
  it("reads every tracked event once, and writes every row it holds, at UTC midnight for an all-day date", async () => {
    const { cursor, held } = await cursorOfAnEarlierBuild();
    const unchanged: Record<string, CalRound> = { [URL]: { present: ALL, nextToken: "t1", ctag: "a" } };
    const { factory, transport } = makeFakeCalFactory([CAL_COLLECTION], [unchanged, unchanged]);
    let now = TODAY + 60 * 60 * 1000;
    const conn = new IcloudCalendarConnector(factory, { now: () => now });

    const r1 = await drain(conn.sync(ctx(cursor)));
    const calls1 = transport.takeCalls();
    // Every event it tracks, the one-offs too (an earlier build's re-read took only repeating events).
    expect(multigot(calls1)).toEqual(new Set(ALL.map((o) => o.href)));
    expect(r1.filter((r) => r.deleted)).toEqual([]);
    const written = r1.filter((r) => !r.deleted);
    expect(new Set(written.map((r) => r.externalId))).toEqual(new Set(held));
    const allDay = written.find((r) => r.externalId === "AD-R")?.raw as CalendarEventRow;
    expect(allDay.starts_at).toBe("2027-03-10T00:00:00.000Z");
    const next = JSON.parse(lastCursor(r1) as string).collections[URL];
    expect(next.zone).toBe("utc");
    expect(next.rewrite).toBeUndefined();

    // And only once: the next poll, an hour later, costs the one tag probe, nothing more.
    now += 60 * 60 * 1000;
    const r2 = await drain(conn.sync(ctx(lastCursor(r1))));
    expect(r2).toEqual([]);
    expect(ops(transport.takeCalls())).toEqual(["discover", "fetchCtag"]);
  });

  it("an event not read in a run stays owed, in the cursor, until it is read", async () => {
    const { cursor } = await cursorOfAnEarlierBuild();
    const { factory, transport } = makeFakeCalFactory(
      [CAL_COLLECTION],
      [
        // The first try leaves the all-day event out of the server's answer.
        { [URL]: { present: ALL, nextToken: "t1", ctag: "a", multigetDrop: [ALLDAY.href] } },
        { [URL]: { present: ALL, nextToken: "t1", ctag: "a" } },
      ],
    );
    let now = TODAY + 60 * 60 * 1000;
    const conn = new IcloudCalendarConnector(factory, { now: () => now });
    const r1 = await drain(conn.sync(ctx(cursor)));
    transport.takeCalls();
    const next = JSON.parse(lastCursor(r1) as string).collections[URL];
    expect(next.zone).toBe("utc");
    expect(next.rewrite).toEqual([davHrefKey(ALLDAY.href, URL)]);

    // A later poll, past the retry: it is read then, and its row is written.
    now += 2 * DAY;
    const r2 = await drain(conn.sync(ctx(lastCursor(r1))));
    expect(multigot(transport.takeCalls()).has(ALLDAY.href)).toBe(true);
    expect(r2.some((r) => r.externalId === "AD-R" && !r.deleted)).toBe(true);
    expect(JSON.parse(lastCursor(r2) as string).collections[URL].rewrite).toBeUndefined();
  });
});
