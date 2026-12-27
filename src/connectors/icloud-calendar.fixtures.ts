// Fixtures for the iCloud CalDAV calendar connector: real iCalendar bodies + a fake DavTransport
// (no real iCloud in tests). The fake serves scripted per-run "rounds" so a test drives discovery →
// ctag gate → sync-collection → re-read multiget deterministically, and it logs every call so a test
// can count what a poll cost. Every UID, address and place here is invented.

import ICAL from "ical.js";
import type {
  DavCollection,
  DavObject,
  DavTransport,
  DavTransportFactory,
  SyncCollectionResult,
} from "./dav-core.js";

const CRLF = "\r\n";
export function ics(lines: string[]): string {
  return lines.join(CRLF);
}

/** An embedded America/New_York VTIMEZONE (so TZID resolves from the body, not a hardcoded table). */
const VTIMEZONE_NY = [
  "BEGIN:VTIMEZONE",
  "TZID:America/New_York",
  "BEGIN:DAYLIGHT",
  "DTSTART:19700308T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
  "TZOFFSETFROM:-0500",
  "TZOFFSETTO:-0400",
  "TZNAME:EDT",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "DTSTART:19701101T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
  "TZOFFSETFROM:-0400",
  "TZOFFSETTO:-0500",
  "TZNAME:EST",
  "END:STANDARD",
  "END:VTIMEZONE",
];

/** iCal basic timestamp (YYYYMMDDTHHMMSS) in the event's local wall time. */
export function icalLocal(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(
    d.getUTCMinutes(),
  )}${p(d.getUTCSeconds())}`;
}

/** A single non-recurring timed event in America/New_York. */
export function singleEventIcs(uid: string, start: Date, summary = "Dentist"): string {
  const startL = icalLocal(start);
  const endL = icalLocal(new Date(start.getTime() + 30 * 60 * 1000));
  return ics([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Apple Inc.//iCloud//EN",
    ...VTIMEZONE_NY,
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    "LOCATION:Downtown",
    "DESCRIPTION:Routine cleaning",
    "STATUS:CONFIRMED",
    "ORGANIZER:mailto:me@icloud.com",
    "ATTENDEE;CN=Me;PARTSTAT=ACCEPTED:mailto:me@icloud.com",
    `DTSTART;TZID=America/New_York:${startL}`,
    `DTEND;TZID=America/New_York:${endL}`,
    "LAST-MODIFIED:20260101T000000Z",
    "DTSTAMP:20260101T000000Z",
    "END:VEVENT",
    "END:VCALENDAR",
  ]);
}

/** An all-day event (DTSTART VALUE=DATE). */
export function allDayIcs(uid: string, ymd: string, summary = "Holiday"): string {
  return ics([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Apple Inc.//iCloud//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    `DTSTART;VALUE=DATE:${ymd}`,
    "DTSTAMP:20260101T000000Z",
    "END:VEVENT",
    "END:VCALENDAR",
  ]);
}

/**
 * A daily recurring event (5 occurrences) with ONE RECURRENCE-ID override (the 3rd moved +1h,
 * re-summarized). Anchored at `firstStart` (local NY wall time).
 */
export function recurringIcs(uid: string, firstStart: Date, count = 5): string {
  const startL = icalLocal(firstStart);
  const endL = icalLocal(new Date(firstStart.getTime() + 15 * 60 * 1000));
  const overrideRecId = icalLocal(new Date(firstStart.getTime() + 2 * 24 * 60 * 60 * 1000)); // day 3
  const ovStart = icalLocal(new Date(firstStart.getTime() + 2 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000));
  const ovEnd = icalLocal(new Date(firstStart.getTime() + 2 * 24 * 60 * 60 * 1000 + 75 * 60 * 1000));
  return ics([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Apple Inc.//iCloud//EN",
    ...VTIMEZONE_NY,
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "SUMMARY:Standup",
    `DTSTART;TZID=America/New_York:${startL}`,
    `DTEND;TZID=America/New_York:${endL}`,
    `RRULE:FREQ=DAILY;COUNT=${count}`,
    "ORGANIZER:mailto:boss@example.com",
    "LAST-MODIFIED:20260101T000000Z",
    "DTSTAMP:20260101T000000Z",
    "END:VEVENT",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `RECURRENCE-ID;TZID=America/New_York:${overrideRecId}`,
    "SUMMARY:Standup (moved)",
    `DTSTART;TZID=America/New_York:${ovStart}`,
    `DTEND;TZID=America/New_York:${ovEnd}`,
    "LAST-MODIFIED:20260102T000000Z",
    "DTSTAMP:20260102T000000Z",
    "END:VEVENT",
    "END:VCALENDAR",
  ]);
}

/**
 * One resource holding a master VEVENT (the given property lines after UID/SUMMARY) and any number of
 * RECURRENCE-ID overrides (each its own property lines after UID). Embeds the New York VTIMEZONE when
 * `withNy` is set. For the fixed-date cases that prove a series is read from its TRUE first date.
 */
export function seriesIcs(
  uid: string,
  master: string[],
  opts: { summary?: string; overrides?: string[][]; withNy?: boolean } = {},
): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iCloud//EN"];
  if (opts.withNy) lines.push(...VTIMEZONE_NY);
  lines.push(
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `SUMMARY:${opts.summary ?? "Series"}`,
    ...master,
    "DTSTAMP:20260101T000000Z",
    "END:VEVENT",
  );
  for (const ov of opts.overrides ?? []) {
    lines.push("BEGIN:VEVENT", `UID:${uid}`, ...ov, "DTSTAMP:20260102T000000Z", "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return ics(lines);
}

/** Epoch ms of a time, a time without a zone read as UTC (as the container did). */
const ms = (t: ICAL.Time): number => t.toUnixTime() * 1000;

/** A floating time whose wall clock is the UTC wall clock of `d`: what ICAL.Time.fromJSDate gave on UTC. */
function floatingUtc(d: Date): ICAL.Time {
  return new ICAL.Time(
    {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
      isDate: false,
    },
    ICAL.Timezone.localTimezone,
  );
}

/**
 * What a build BEFORE the repeating-event fix stored for one resource at time `now`: it handed the
 * window start to `ICAL.Event.iterator()`, which REPLACES the series' first date, so an old series got
 * rows on the wrong days. Reproduced here ONLY so a test can stand up an install that ran that build
 * (its rows + its cursor) and prove the upgrade repairs it. A series whose first date was inside that
 * window was read correctly then, and these are its right ids. `max` caps the occurrences per series.
 */
export function legacyRows(
  body: string,
  now: number,
  max = 2000,
): Array<{ soid: string; uid: string; summary: string | null; startsAt: string; endsAt: string | null }> {
  const day = 24 * 60 * 60 * 1000;
  const winStart = now - 90 * day;
  const winEnd = now + 400 * day;
  const comp = new ICAL.Component(ICAL.parse(body));
  const out: Array<{
    soid: string;
    uid: string;
    summary: string | null;
    startsAt: string;
    endsAt: string | null;
  }> = [];
  const vevents = comp.getAllSubcomponents("vevent");
  for (const master of vevents.filter((v) => !v.hasProperty("recurrence-id"))) {
    const ev = new ICAL.Event(master);
    for (const ov of vevents.filter((v) => v.hasProperty("recurrence-id")))
      ev.relateException(new ICAL.Event(ov));
    const uid = ev.uid;
    if (!ev.isRecurring()) continue;
    // As the older build ran in its container: a time without a zone read as UTC (src/utc.ts), whatever the
    // zone of the machine that runs the test.
    const seed = ms(ev.startDate) < winStart ? floatingUtc(new Date(winStart)) : undefined;
    const it = ev.iterator(seed);
    let next: ICAL.Time | null;
    let n = 0;
    while ((next = it.next()) && n < max) {
      n++;
      const d = ev.getOccurrenceDetails(next);
      const at = ms(d.startDate);
      if (at > winEnd) break;
      if (at < winStart) continue;
      out.push({
        soid: `${uid}::${d.recurrenceId.toICALString()}`,
        uid,
        summary: d.item.summary ?? null,
        startsAt: new Date(ms(d.startDate)).toISOString(),
        endsAt: d.endDate ? new Date(ms(d.endDate)).toISOString() : null,
      });
    }
  }
  return out;
}

// ── The fake transport ────────────────────────────────────────────────────────────────

export const CAL_COLLECTION: DavCollection = {
  url: "https://p11-caldav.icloud.com/1234/calendars/home/",
  displayName: "Home",
  ctag: "ctag-0",
  syncToken: null,
};

export interface CalRound {
  /** Objects the change report lists as changed this round (they also land in the server's state). */
  changed?: DavObject[];
  /** hrefs the change report lists as removed (404-in-report); they leave the server's state. */
  deletions?: string[];
  /** Objects on the server this round that the change report does NOT list (unchanged since before). */
  present?: DavObject[];
  nextToken: string;
  ctag: string;
  /** Make this round's multiget throw (a failed re-read). */
  multigetFails?: boolean;
  /** Make only these multigets of the round throw (1-based, in call order). */
  multigetFailCalls?: number[];
  /** hrefs whose body this round's multiget leaves out of its answer (a short answer). */
  multigetDrop?: string[];
  /** The form in which this round's multiget answer names each href (another host, escaping...). */
  multigetHrefForm?: (href: string) => string;
  /**
   * A change at the server AFTER this round's change report and before its first multiget: these
   * objects land in the server's state, and the collection's tag reads `ctag` from then on.
   */
  changeBeforeMultiget?: { objects: DavObject[]; ctag: string };
  /** The collection advertises no tag this round: every tag probe answers null. */
  noTag?: boolean;
}

/** One logged transport call. `hrefs` is set for multiget, `token` for syncCollection. */
export interface CalCall {
  op: "discover" | "fetchCtag" | "syncCollection" | "multiget" | "listEtags" | "healthProbe";
  url?: string;
  hrefs?: string[];
  token?: string | null;
}

/**
 * A per-collection scripted transport. discover() advances one round; each round drives one sync().
 * It keeps the server's state (what a multiget can return) across rounds: `changed` and `present`
 * put objects in it, `deletions` take them out.
 */
export class FakeCalTransport implements DavTransport {
  private round = -1;
  private multigetsThisRound = 0;
  readonly calls: CalCall[] = [];
  private readonly state = new Map<string, Map<string, DavObject>>();
  /** url → the tag after a change inside the round (CalRound.changeBeforeMultiget). */
  private readonly movedCtag = new Map<string, string>();
  constructor(
    private readonly collections: DavCollection[],
    private readonly rounds: Array<Record<string, CalRound>>,
  ) {}

  async discover(): Promise<DavCollection[]> {
    this.round++;
    this.multigetsThisRound = 0;
    this.movedCtag.clear();
    this.calls.push({ op: "discover" });
    for (const [url, r] of Object.entries(this.rounds[this.round] ?? {})) {
      const objs = this.state.get(url) ?? new Map<string, DavObject>();
      for (const o of [...(r.present ?? []), ...(r.changed ?? [])]) objs.set(o.href, o);
      for (const href of r.deletions ?? []) objs.delete(href);
      this.state.set(url, objs);
    }
    return this.collections;
  }
  private cur(url: string): CalRound | undefined {
    return this.rounds[this.round]?.[url];
  }
  async fetchCtag(url: string): Promise<string | null> {
    this.calls.push({ op: "fetchCtag", url });
    if (this.cur(url)?.noTag) return null;
    return this.movedCtag.get(url) ?? this.cur(url)?.ctag ?? null;
  }
  async syncCollection(url: string, syncToken: string | null): Promise<SyncCollectionResult> {
    this.calls.push({ op: "syncCollection", url, token: syncToken });
    const r = this.cur(url);
    if (!r) return { changed: [], deletions: [], nextToken: "" };
    return { changed: r.changed ?? [], deletions: r.deletions ?? [], nextToken: r.nextToken };
  }
  async listEtags(): Promise<never[]> {
    this.calls.push({ op: "listEtags" });
    return [];
  }
  async multiget(_kind: string, url: string, hrefs: string[]): Promise<DavObject[]> {
    this.calls.push({ op: "multiget", url, hrefs: [...hrefs] });
    const r = this.cur(url);
    this.multigetsThisRound++;
    if (r?.changeBeforeMultiget && !this.movedCtag.has(url)) {
      const objs = this.state.get(url) ?? new Map<string, DavObject>();
      for (const o of r.changeBeforeMultiget.objects) objs.set(o.href, o);
      this.state.set(url, objs);
      this.movedCtag.set(url, r.changeBeforeMultiget.ctag);
    }
    if (r?.multigetFails || r?.multigetFailCalls?.includes(this.multigetsThisRound)) {
      throw new Error("apple: multiget failed");
    }
    const objs = this.state.get(url);
    const drop = new Set(r?.multigetDrop ?? []);
    const form = r?.multigetHrefForm ?? ((h: string) => h);
    return hrefs.flatMap((h) => {
      const o = objs?.get(h);
      return o && !drop.has(h) ? [{ ...o, href: form(o.href) }] : [];
    });
  }
  async healthProbe(): Promise<{ ok: boolean; status: number }> {
    this.calls.push({ op: "healthProbe" });
    return { ok: true, status: 207 };
  }
  /** The calls made since the last time this was read (one sync's worth, when read after each). */
  takeCalls(): CalCall[] {
    return this.calls.splice(0, this.calls.length);
  }
}

export function makeFakeCalFactory(
  collections: DavCollection[],
  rounds: Array<Record<string, CalRound>>,
): { factory: DavTransportFactory; transport: FakeCalTransport } {
  const transport = new FakeCalTransport(collections, rounds);
  return { factory: () => transport, transport };
}
