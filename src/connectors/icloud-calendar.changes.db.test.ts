// The iCloud calendar in the record of changes (ADR 0042; design note know-what-changed.windows.design.md,
// section 10), through the REAL runner and the REAL capture trigger. Gated on DATABASE_URL (the ADR-0015
// guard forces a *_test database). The DAV server is faked (FakeCalTransport) and the connector's clock
// is fixed; every time the trigger compares is planted, so nothing depends on the machine's date. All
// data is invented.
//
// The rule: an appearance is not news only when the source says the record has not changed since
// before Postern began to watch, or when it is the next date of a series Postern holds whose body did
// not change; the one-time repair of ADR 0041 is not news either. Everything else is recorded, also in
// the same run as a re-read or the repair. Each test names, in its comment, the mutation that turned it
// red.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { RawRecord } from "./types.js";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { CAL_COLLECTION, FakeCalTransport, legacyRows, seriesIcs, type CalRound } from "./icloud-calendar.fixtures.js";
import { davHrefKey, type DavCollection, type DavObject } from "./dav-core.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-00000000ca81";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const TODAY = Date.parse("2026-12-19T12:00:00Z");
/** When Postern began to watch, planted after each first load. */
const WATCH = "2026-06-01T00:00:00Z";
/** Source edit times: before watching began, while Postern watched, and today. */
const BEFORE = "20260101T000000Z";
const DURING = "20261101T000000Z";
const NOW_LM = "20261219T110000Z";
const URL = CAL_COLLECTION.url;
/** How far ahead the connector keeps rows (its window: 90 days back, 414 ahead). */
const AHEAD = 414 * DAY;
const WORK: DavCollection = { url: "https://p11-caldav.icloud.com/1234/calendars/work/", displayName: "Work", ctag: "w0", syncToken: null };

/** An instant in iCalendar's UTC form (also how an occurrence id names its date). */
const ical = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
/** iCalendar's UTC form back to ISO 8601. */
const iso = (v: string) => `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}T${v.slice(9, 11)}:${v.slice(11, 13)}:${v.slice(13, 15)}Z`;
/** The first Monday, 09:00 UTC, strictly after `ms`. */
function mondayAfter(ms: number): number {
  const d = new Date(ms);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 9);
  while (t <= ms || new Date(t).getUTCDay() !== 1) t += DAY;
  return t;
}
const obj = (name: string, body: string, etag = "e1", url = URL): DavObject => ({ href: `${url}${name}.ics`, etag, body });
/** A weekly series, Mondays 09:00 UTC from `start` (default 5 January 2026), last changed at `lastModified`. */
const weekly = (
  uid: string,
  lastModified: string,
  o: { summary?: string; start?: string; extra?: string[]; overrides?: string[][] } = {},
) =>
  seriesIcs(
    uid,
    [`DTSTART:${o.start ?? "20260105T090000Z"}`, "DURATION:PT30M", "RRULE:FREQ=WEEKLY", `LAST-MODIFIED:${lastModified}`, ...(o.extra ?? [])],
    { summary: o.summary ?? uid, overrides: o.overrides },
  );
/** A one-time event at `atMs`, last changed at `lastModified`. */
const once = (uid: string, atMs: number, lastModified: string, summary = uid) =>
  seriesIcs(uid, [`DTSTART:${ical(atMs)}`, "DURATION:PT1H", `LAST-MODIFIED:${lastModified}`], { summary });

type Entry = { kind: string; soid: string; fields: Record<string, unknown> | null };
const line = (e: Entry) => `${e.kind} ${e.soid}`;

interface Conn {
  id: string;
  clock: { ms: number };
  rounds: Array<Record<string, CalRound>>;
  transport: FakeCalTransport;
  connector: IcloudCalendarConnector;
}

describe.skipIf(!HAS_DB)("iCloud calendar: the record holds real news and only that (DB, DAV faked)", () => {
  let pool: typeof import("../db.js").pool;
  let secretRef: string;
  const credentials: string[] = [];

  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    const { seal } = await import("../secrets/index.js");
    await pool.query(`insert into users (id, label) values ($1, 'icloud-cal-changes') on conflict (id) do nothing`, [USER]);
    secretRef = await seal({ userId: USER, provider: "apple", purpose: "access" }, "dummy-apple-asp");
  });

  afterAll(async () => {
    for (const c of credentials) await pool.query(`delete from provider_credentials where id = $1`, [c]);
    await pool.query(`delete from secrets where ref = $1`, [secretRef]);
    await pool.query(`delete from users where id = $1`, [USER]);
    await pool.end();
  });

  /** A fresh calendar connection with its own fake server and connector (whose memory lives across its runs). */
  async function connection(o: { createdMs?: number; collections?: DavCollection[] } = {}): Promise<Conn> {
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status, external_item_id)
       values ($1, 'apple', 'static_token', $2, 'someone@example.com', 'active', $3) returning id`,
      [USER, secretRef, `icloud-cal-changes-${process.pid}-${credentials.length}`],
    );
    credentials.push(cred.rows[0].id as string);
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status, created_at)
       values ($1, $2, 'calendar', 'apple', 'active', $3) returning id`,
      [USER, cred.rows[0].id, new Date(o.createdMs ?? TODAY - 400 * DAY)],
    );
    const clock = { ms: TODAY };
    const rounds: Array<Record<string, CalRound>> = [];
    const c: Conn = {
      id: conn.rows[0].id as string,
      clock,
      rounds,
      transport: new FakeCalTransport(o.collections ?? [CAL_COLLECTION], rounds),
      connector: new IcloudCalendarConnector(() => c.transport, { now: () => clock.ms }),
    };
    return c;
  }

  /** The same connection's server now lists these calendars (a calendar shared into the account). */
  function relist(c: Conn, collections: DavCollection[]): void {
    c.rounds = [];
    c.transport = new FakeCalTransport(collections, c.rounds);
  }

  /** A restart: a new connector instance, with no memory of earlier runs. */
  function restart(c: Conn): void {
    const clock = c.clock;
    c.connector = new IcloudCalendarConnector(() => c.transport, { now: () => clock.ms });
  }

  async function entries(id: string): Promise<Entry[]> {
    const r = await pool.query(
      `select kind, source_object_id as soid, fields from change_log where connection_id = $1 order by txid, seq`,
      [id],
    );
    return r.rows as Entry[];
  }

  /** One run through the real runner, at `at` when given; returns the entries it recorded. */
  async function sync(c: Conn, round: Record<string, CalRound>, at?: number): Promise<Entry[]> {
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    if (at != null) c.clock.ms = at;
    c.rounds.push(round);
    registerConnector(c.connector);
    const before = (await entries(c.id)).length;
    const r = await syncConnection(c.id, { attempts: 1 });
    expect(r.ok, r.error).toBe(true);
    return (await entries(c.id)).slice(before);
  }

  /** Plant the start of watching (after a real first load ended it). */
  async function watchFrom(c: Conn, iso = WATCH): Promise<void> {
    const r = await pool.query(
      `update change_log_load set watching_since = $2, history_before = null, history_loading_until = null
        where connection_id = $1 and loaded returning 1`,
      [c.id, iso],
    );
    expect(r.rowCount).toBe(1);
  }

  /** The latest due date of these events in the saved cursor: at it, each of them is re-read. */
  async function due(c: Conn, objs: DavObject[], url = URL): Promise<number> {
    const r = await pool.query(`select cursor from connectors where id = $1`, [c.id]);
    const at = JSON.parse(r.rows[0].cursor as string).collections[url].rereadAt as Record<string, number>;
    const each = objs.map((o) => at[davHrefKey(o.href, url)]);
    for (const t of each) expect(typeof t).toBe("number");
    return Math.max(...each);
  }

  async function live(c: Conn, prefix: string): Promise<string[]> {
    const r = await pool.query(
      `select source_object_id from calendar_events
        where connection_id = $1 and deleted_at is null and starts_with(source_object_id, $2) order by 1`,
      [c.id, prefix],
    );
    return r.rows.map((x) => x.source_object_id as string);
  }

  // Mutations: the connector never claims (the next dates of KNOWN and MADE are recorded); the source-time
  // evidence is read for a record the change report of a known calendar lists (INVITE goes quiet); a removal
  // is claimed outside the repair (the excluded date's removal goes quiet).
  it("the next date of a known series is quiet; a change, a deletion and a cancelled occurrence in the same run are recorded", async () => {
    const c = await connection();
    const known = obj("known", weekly("KNOWN", BEFORE));
    const gone = obj("gone", weekly("GONE", BEFORE));
    const cancel = obj("cancel", weekly("CANCEL", BEFORE));
    const dentist = obj("dentist", once("DENTIST", TODAY + 30 * DAY, BEFORE, "Dentist"));
    expect(await sync(c, { [URL]: { changed: [known, gone, cancel, dentist], nextToken: "t1", ctag: "c1" } })).toEqual([]);
    await watchFrom(c);

    // A series made while Postern watched is news when it is first read. So is an invitation that arrives
    // now with the organizer's old LAST-MODIFIED: the change report says it is new in this calendar.
    const made = obj("made", weekly("MADE", DURING));
    const invite = obj("invite", once("INVITE", TODAY + 12 * DAY, BEFORE, "Invitation"));
    const first = await sync(c, { [URL]: { changed: [made, invite], nextToken: "t2", ctag: "c2" } }, TODAY + HOUR);
    expect(first.length).toBeGreaterThan(50);
    expect(first.filter((e) => e.soid === "INVITE").map(line)).toEqual(["appeared INVITE"]);
    expect(first.every((e) => e.kind === "appeared" && (e.soid.startsWith("MADE::") || e.soid === "INVITE"))).toBe(true);

    // At their due date the next dates of KNOWN and MADE enter the window. In the same run DENTIST moves,
    // GONE is deleted, and one date of CANCEL is excluded.
    const at = await due(c, [known, made]);
    const knownBefore = await live(c, "KNOWN::");
    const madeBefore = await live(c, "MADE::");
    const goneRows = await live(c, "GONE::");
    const cancelBefore = await live(c, "CANCEL::");
    const excluded = mondayAfter(at + 30 * DAY);
    const log = await sync(
      c,
      {
        [URL]: {
          changed: [
            obj("dentist", once("DENTIST", TODAY + 31 * DAY, NOW_LM, "Dentist"), "e2"),
            obj("cancel", weekly("CANCEL", NOW_LM, { extra: [`EXDATE:${ical(excluded)}`] }), "e2"),
          ],
          deletions: [gone.href],
          present: [known, made],
          nextToken: "t3",
          ctag: "c3",
        },
      },
      at,
    );
    const knownAfter = await live(c, "KNOWN::");
    const madeAfter = await live(c, "MADE::");
    expect(knownAfter.length).toBeGreaterThan(knownBefore.length); // the next dates were written…
    expect(madeAfter.length).toBeGreaterThan(madeBefore.length);
    const cancelNew = (await live(c, "CANCEL::")).filter((s) => !cancelBefore.includes(s));
    expect(cancelNew.length).toBeGreaterThan(0);
    // …and only real news is recorded: the move, every row of the deleted series, the excluded date, and
    // the dates an edited series brings (an edited body is never claimed).
    expect(log.map(line).sort()).toEqual(
      [
        "changed DENTIST",
        ...goneRows.map((s) => `removed ${s}`),
        `removed CANCEL::${ical(excluded)}`,
        ...cancelNew.map((s) => `appeared ${s}`),
      ].sort(),
    );
    expect(Object.keys(log.find((e) => e.soid === "DENTIST")?.fields ?? {})).toContain("starts_at");
  });

  // Mutation: the tag check after the re-read is dropped (`stable` always true): the next date goes quiet.
  it("a change between the change report and the re-read: the next date is recorded, and the next report gives changed", async () => {
    const c = await connection();
    const known = obj("known", weekly("RACE", BEFORE, { summary: "Review" }));
    await sync(c, { [URL]: { changed: [known], nextToken: "t1", ctag: "c1" } });
    await watchFrom(c);
    const at = await due(c, [known]);
    const before = await live(c, "RACE::");
    const edited = obj("known", weekly("RACE", NOW_LM, { summary: "Review (room 4)" }), "e2");
    // The gate sees the tag the cursor holds, so no report; the body changes before the re-read asks.
    const log = await sync(
      c,
      { [URL]: { present: [known], nextToken: "t1", ctag: "c1", changeBeforeMultiget: { objects: [edited], ctag: "c1-moved" } } },
      at,
    );
    const entered = (await live(c, "RACE::")).filter((s) => !before.includes(s));
    expect(entered.length).toBeGreaterThan(0);
    expect(log.map(line).sort()).toEqual(entered.map((s) => `appeared ${s}`).sort());

    const next = await sync(c, { [URL]: { changed: [edited], nextToken: "t2", ctag: "c2" } }, at + HOUR);
    // Every row it held is rewritten, except the ones that went behind the window meanwhile (history).
    const held = before.filter((s) => Date.parse(iso(s.slice("RACE::".length))) >= at + HOUR - 90 * DAY);
    expect(held.length).toBeLessThan(before.length);
    expect(next.map(line).sort()).toEqual(held.map((s) => `changed ${s}`).sort());
    expect(next.every((e) => Object.keys(e.fields ?? {}).includes("summary"))).toBe(true);
  });

  // Mutations: an override counts as a plain date of the rule (MOVED-LATE goes quiet); the source-time
  // evidence is dropped (MOVED-EARLY, an override from before watching, is recorded).
  it("an occurrence edited while Postern watched, beyond the window, is recorded when it enters; one edited before is quiet", async () => {
    const c = await connection();
    const early = mondayAfter(TODAY + AHEAD); // beyond the window when the series is first read
    const late = early + 7 * DAY;
    const override = (slot: number, summary: string, lm: string) => [
      `RECURRENCE-ID:${ical(slot)}`,
      `DTSTART:${ical(slot + HOUR)}`,
      "DURATION:PT30M",
      `SUMMARY:${summary}`,
      `LAST-MODIFIED:${lm}`,
    ];
    const v1 = obj("ovr", weekly("OVR", BEFORE, { overrides: [override(early, "Moved early", BEFORE)] }));
    await sync(c, { [URL]: { changed: [v1], nextToken: "t1", ctag: "c1" } });
    await watchFrom(c);
    // While Postern watches, another far occurrence is moved: nothing in the window changes, so nothing yet.
    const v2 = obj(
      "ovr",
      weekly("OVR", BEFORE, { overrides: [override(early, "Moved early", BEFORE), override(late, "Moved late", DURING)] }),
      "e2",
    );
    expect(await sync(c, { [URL]: { changed: [v2], nextToken: "t2", ctag: "c2" } }, TODAY + HOUR)).toEqual([]);

    const at = (await due(c, [v2])) + DAY; // due, and a day on: both far dates are inside the window
    const before = await live(c, "OVR::");
    const log = await sync(c, { [URL]: { present: [v2], nextToken: "t2", ctag: "c2" } }, at);
    const entered = (await live(c, "OVR::")).filter((s) => !before.includes(s));
    expect(entered).toContain(`OVR::${ical(early)}`);
    expect(entered).toContain(`OVR::${ical(late)}`);
    expect(log.map(line)).toEqual([`appeared OVR::${ical(late)}`]);
  });

  // Mutation: the next-date evidence does not need rows already held (FUTURE-NEW's first date goes quiet).
  it("a series that starts beyond the window: made while watching, its first date is recorded when it enters; made before, it is quiet", async () => {
    const c = await connection();
    const start = ical(mondayAfter(TODAY + AHEAD));
    const old = obj("future-old", weekly("FUTURE-OLD", BEFORE, { start }));
    // A run saves its cursor only when it writes a row, so each of these also brings a one-time event.
    await sync(c, { [URL]: { changed: [old, obj("one-a", once("ONE-A", TODAY + 3 * DAY, BEFORE))], nextToken: "t1", ctag: "c1" } });
    await watchFrom(c);
    const made = obj("future-new", weekly("FUTURE-NEW", DURING, { start }));
    const second = await sync(
      c,
      { [URL]: { changed: [made, obj("one-b", once("ONE-B", TODAY + 4 * DAY, NOW_LM))], nextToken: "t2", ctag: "c2" } },
      TODAY + HOUR,
    );
    expect(second.map(line)).toEqual(["appeared ONE-B"]);
    expect(await live(c, "FUTURE-")).toEqual([]);

    const at = (await due(c, [old, made])) + DAY;
    const log = await sync(c, { [URL]: { present: [old, made], nextToken: "t2", ctag: "c2" } }, at);
    expect((await live(c, "FUTURE-OLD::")).length).toBeGreaterThan(0);
    const madeRows = await live(c, "FUTURE-NEW::");
    expect(madeRows.length).toBeGreaterThan(0);
    expect(log.map(line).sort()).toEqual(madeRows.map((s) => `appeared ${s}`).sort());
  });

  // Mutation: a reported change whose body cannot be read is not owed (the re-read that opens it claims the
  // moved dates as next dates: only the removals are recorded).
  it("a reported change that cannot be read, then a readable re-read: every removal and appearance is recorded", async () => {
    const c = await connection();
    const v1 = obj("moving", weekly("MOVING", BEFORE));
    await sync(c, { [URL]: { changed: [v1], nextToken: "t1", ctag: "c1" } });
    await watchFrom(c);
    const before = await live(c, "MOVING::");
    // Moved an hour later: every date is a new id. The report's body is cut short; the server's is whole.
    const v2 = weekly("MOVING", NOW_LM, { start: "20260105T100000Z" });
    const cut = obj("moving", v2.slice(0, v2.indexOf("END:VEVENT")), "e2");
    expect(await sync(c, { [URL]: { changed: [cut], nextToken: "t2", ctag: "c2" } }, TODAY + HOUR)).toEqual([]);
    expect(await live(c, "MOVING::")).toEqual(before);

    const log = await sync(c, { [URL]: { present: [obj("moving", v2, "e2")], nextToken: "t2", ctag: "c2" } }, TODAY + 2 * HOUR);
    const after = await live(c, "MOVING::");
    expect(after.some((s) => before.includes(s))).toBe(false);
    expect(log.map(line).sort()).toEqual([...before.map((s) => `removed ${s}`), ...after.map((s) => `appeared ${s}`)].sort());
  });

  // Mutation: the first read of a calendar new to the connection claims on nothing (OLD-ONE and OLD-SERIES are
  // recorded), or claims everything (PAST-TODAY goes quiet).
  it("a calendar shared into the account after the first load: events last changed before watching are quiet, one made today for a past date is recorded", async () => {
    const c = await connection();
    const home = obj("home", once("HOME-1", TODAY + 5 * DAY, BEFORE));
    await sync(c, { [URL]: { changed: [home], nextToken: "t1", ctag: "c1" } });
    await watchFrom(c);
    relist(c, [CAL_COLLECTION, WORK]);
    const log = await sync(
      c,
      {
        [URL]: { present: [home], nextToken: "t1", ctag: "c1" },
        [WORK.url]: {
          changed: [
            obj("old-one", once("OLD-ONE", TODAY + 40 * DAY, BEFORE), "e1", WORK.url),
            obj("old-series", weekly("OLD-SERIES", BEFORE), "e1", WORK.url),
            obj("past-today", once("PAST-TODAY", TODAY - 60 * DAY, NOW_LM), "e1", WORK.url),
          ],
          nextToken: "w1",
          ctag: "w1",
        },
      },
      TODAY + HOUR,
    );
    expect((await live(c, "OLD-SERIES::")).length).toBeGreaterThan(50);
    expect(await live(c, "OLD-ONE")).toEqual(["OLD-ONE"]);
    expect(log.map(line)).toEqual(["appeared PAST-TODAY"]);
  });

  // Mutation: the calendar part declares no `appeared` claim (the batch is not stamped, and the 7-day
  // history rule hides the event).
  it("an event made today, dated 60 days back, on a connection made 30 days ago: recorded", async () => {
    const made = TODAY - 30 * DAY;
    const c = await connection({ createdMs: made });
    await sync(c, { [URL]: { changed: [obj("home", once("HOME-2", TODAY + 5 * DAY, BEFORE))], nextToken: "t1", ctag: "c1" } });
    await watchFrom(c, new Date(made).toISOString());
    const log = await sync(
      c,
      { [URL]: { changed: [obj("logged", once("LOGGED", TODAY - 60 * DAY, NOW_LM, "Logged after the fact"))], nextToken: "t2", ctag: "c2" } },
      TODAY + HOUR,
    );
    expect(log.map(line)).toEqual(["appeared LOGGED"]);
  });

  // ── The repair (ADR 0041): an install whose rows and cursor an older build wrote ──────────────────────

  const OLD_RUN = TODAY - 2 * DAY;
  const BDAY = obj("bday", seriesIcs("BDAY", ["DTSTART;VALUE=DATE:20150305", "RRULE:FREQ=YEARLY", `LAST-MODIFIED:${BEFORE}`], { summary: "Birthday" }));
  const REVIEW = obj("review", seriesIcs("REVIEW", ["DTSTART:20200101T170000Z", "DTEND:20200101T180000Z", "RRULE:FREQ=WEEKLY", `LAST-MODIFIED:${BEFORE}`]));
  // Began inside the older build's window, so that build stored the right rows for it.
  const COURSE = obj("course", seriesIcs("COURSE", ["DTSTART:20261104T170000Z", "DTEND:20261104T180000Z", "RRULE:FREQ=WEEKLY;COUNT=10", `LAST-MODIFIED:${BEFORE}`]));
  const SHIFT = obj("shift", seriesIcs("SHIFT", ["DTSTART:20200106T080000Z", "DURATION:PT8H", "RRULE:FREQ=WEEKLY", `LAST-MODIFIED:${BEFORE}`], { summary: "Shift" }));
  const CANC = obj("canc", weekly("CANC", BEFORE, { start: "20261102T090000Z" }));
  const DENT = obj("dent", once("DENT", TODAY + 20 * DAY, BEFORE));
  const DROP = obj("drop", once("DROP", TODAY + 25 * DAY, BEFORE));

  /** Stand up the older build's rows and cursor for these events, through the normal ingest path. */
  async function olderBuild(c: Conn, objs: DavObject[]): Promise<Record<string, string[]>> {
    const { registerConnector, ingestRecords } = await import("../sync/index.js");
    const records: RawRecord[] = [];
    const soidsByHref: Record<string, string[]> = {};
    // The values this build writes for a right id (a UTC series, as these are), so a right row is the same row.
    const raw = (soid: string, uid: string, summary: string | null, startsAt: string, endsAt: string | null, body: string, recurring: boolean) => ({
      source_object_id: soid, uid, summary, description: null, location: null, starts_at: startsAt, ends_at: endsAt,
      start_tz: "UTC", all_day: false, status: null, organizer_email: null, owner_response: null, is_recurring: recurring,
      recurrence_master_id: recurring ? uid : null, original_start: recurring ? startsAt : null,
      original_start_tz: recurring ? "UTC" : null, html_link: null, updated_at: null, attendees: [], ics: body,
    });
    for (const o of objs) {
      const rows = legacyRows(o.body, OLD_RUN);
      if (rows.length === 0) {
        const uid = /UID:(.*)/.exec(o.body)![1].trim();
        const at = /DTSTART:(\d{8}T\d{6}Z)/.exec(o.body)![1];
        soidsByHref[o.href] = [uid];
        const end = new Date(Date.parse(iso(at)) + HOUR).toISOString();
        records.push({ object: "calendar_event", externalId: uid, raw: raw(uid, uid, uid, iso(at), end, o.body, false) });
        continue;
      }
      soidsByHref[o.href] = rows.map((r) => r.soid);
      for (const r of rows) {
        records.push({ object: "calendar_event", externalId: r.soid, raw: raw(r.soid, r.uid, r.summary, r.startsAt, r.endsAt, o.body, true) });
      }
    }
    // The older build's cursor shape: no due dates.
    records[records.length - 1].cursor = JSON.stringify({
      collections: { [URL]: { syncToken: "tok-old", ctag: "ctag-old", hrefSoids: soidsByHref } },
    });
    registerConnector(c.connector);
    const res = await ingestRecords(c.id, records);
    expect(res.ok, res.error).toBe(true);
    await watchFrom(c);
    expect(await entries(c.id)).toEqual([]);
    return soidsByHref;
  }

  // Mutations: the repair claims nothing (BDAY's and REVIEW's wrong rows are recorded removed, their right
  // rows appeared); the repair also claims a series the change report lists (SHIFT's goes quiet).
  it("the repair is quiet; a change, a deletion, a cancelled occurrence and a series that changed, in the same run, are recorded", async () => {
    const c = await connection();
    const legacy = await olderBuild(c, [BDAY, REVIEW, COURSE, SHIFT, CANC, DENT, DROP]);
    expect(legacy[BDAY.href]).not.toContain("BDAY::20270305"); // the older build got the birthday wrong
    const cancBefore = legacy[CANC.href];
    const excluded = mondayAfter(TODAY + 20 * DAY);
    expect(cancBefore).toContain(`CANC::${ical(excluded)}`);

    const log = await sync(c, {
      [URL]: {
        changed: [
          obj("shift", SHIFT.body.replace("SUMMARY:Shift", "SUMMARY:Night shift"), "e2"),
          obj("canc", weekly("CANC", NOW_LM, { start: "20261102T090000Z", extra: [`EXDATE:${ical(excluded)}`] }), "e2"),
          obj("dent", once("DENT", TODAY + 21 * DAY, NOW_LM), "e2"),
        ],
        deletions: [DROP.href],
        present: [BDAY, REVIEW, COURSE],
        nextToken: "tok-new",
        ctag: "ctag-new",
      },
    });
    // The repair happened: the birthday is on its day, and every wrong row is gone.
    expect(await live(c, "BDAY::")).toEqual(["BDAY::20270305"]);
    for (const s of [...legacy[BDAY.href], ...legacy[REVIEW.href]]) expect((await live(c, s)).length).toBe(0);
    const shiftNow = await live(c, "SHIFT::");
    const cancNew = (await live(c, "CANC::")).filter((s) => !cancBefore.includes(s));
    expect(log.map(line).sort()).toEqual(
      [
        "changed DENT",
        "removed DROP",
        `removed CANC::${ical(excluded)}`,
        ...cancNew.map((s) => `appeared ${s}`),
        // The series that changed at the source in the repair's run: its wrong rows go, its right rows come.
        ...legacy[SHIFT.href].map((s) => `removed ${s}`),
        ...shiftNow.map((s) => `appeared ${s}`),
      ].sort(),
    );
  });

  // Mutations: the repair list is not kept in the cursor (after the restart the read is an ordinary re-read,
  // whose removals are recorded); the tag check is dropped (the second connection's repair goes quiet).
  it("a repair whose request failed is read on a later poll, after a restart: still quiet; with the calendar changing during that run, recorded", async () => {
    const c = await connection();
    const legacy = await olderBuild(c, [BDAY, REVIEW, DENT]);
    // The first run after the upgrade: a change is written (so the cursor is saved), the repair's request fails.
    const first = await sync(c, {
      [URL]: { changed: [obj("dent", once("DENT", TODAY + 21 * DAY, NOW_LM), "e2")], present: [BDAY, REVIEW], nextToken: "t1", ctag: "c1", multigetFails: true },
    });
    expect(first.map(line)).toEqual(["changed DENT"]);
    expect((await live(c, "BDAY::")).sort()).toEqual([...legacy[BDAY.href]].sort());
    restart(c);
    const later = await sync(c, { [URL]: { present: [BDAY, REVIEW], nextToken: "t1", ctag: "c1" } }, TODAY + DAY);
    expect(await live(c, "BDAY::")).toEqual(["BDAY::20270305"]);
    expect(later).toEqual([]);

    // The same repair while something else in the calendar changes: the tag moves, nothing is claimed.
    const d = await connection();
    const legacyD = await olderBuild(d, [BDAY, REVIEW]);
    const other = obj("other", once("OTHER", TODAY + 9 * DAY, NOW_LM));
    const log = await sync(d, {
      [URL]: { present: [BDAY, REVIEW], nextToken: "tok-old", ctag: "ctag-old", changeBeforeMultiget: { objects: [other], ctag: "ctag-moved" } },
    });
    const right = [...(await live(d, "BDAY::")), ...(await live(d, "REVIEW::"))];
    expect(right).toContain("BDAY::20270305");
    expect(log.map(line).sort()).toEqual(
      [...[...legacyD[BDAY.href], ...legacyD[REVIEW.href]].map((s) => `removed ${s}`), ...right.map((s) => `appeared ${s}`)].sort(),
    );
  });
});
