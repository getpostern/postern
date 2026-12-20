// iCloud CalDAV calendar connector (read-only; provider "apple", sector "calendar"). Consumes ONE
// Apple credential (Apple ID + app-specific password) shared with icloud-contacts + icloud-mail via
// dav-core. Spec docs/specs/icloud-connector.md §Calendar, ADR 0030.
//
// SYNC (per collection, re-discovered every run — partition host never persisted):
//   1. Depth:0 getctag gate — an unchanged ctag with a stored sync-token ⇒ nothing changed (one cheap
//      PROPFIND). First run (no stored ctag) always proceeds.
//   2. RFC 6578 sync-collection with the stored sync-token (WORKS on iCloud). Changed objects carry
//      their calendar-data body; removed hrefs (404-in-report) → tombstones (ADR 0004).
//   3. Each changed .ics is parsed with ical.js and EXPANDED CLIENT-SIDE into one row per occurrence
//      in a window that moves with the clock; RECURRENCE-ID overrides are reconciled to the master by
//      UID; TZID is resolved from the EMBEDDED VTIMEZONE (never a hardcoded table).
//   4. RE-READ. The change report lists only events that CHANGED, so a weekly meeting nobody edits
//      would stop having rows 400 days after it was last read. Each read therefore records, per
//      event, the date its next occurrence enters the window; when that date comes, the event's body
//      is fetched again (multiget) and only the occurrences that entered are written. An event that
//      cannot gain occurrences (a one-off, a series that has ended) is never re-read. A cursor from a
//      build before this one has no such dates: every repeating event in it is re-read once, which is
//      how an install repairs the rows that build got wrong. Between re-reads an unchanged collection
//      still costs only step 1. An event asked for and not received (a failed request, a body left out
//      of the answer) is not done: it stays due and is asked for again a day later, not every poll.
//      What a run decided that its cursor cannot carry (the runner saves a cursor only from a record,
//      and only when the whole run succeeds) is remembered in this process — see the memory note.
//
// EXPANSION always walks a series from its TRUE first date. (ical.js `Event.iterator(t)` does not
// start reading at t: t REPLACES DTSTART, so the weekday, day of month, clock time, COUNT and
// INTERVAL phase all come from t — which once gave every old series wrong dates.) The work per
// resource is bounded by COUNTS only (ExpansionLimits), so the same event gives the same result on any
// machine. The candidate dates a rule tries are counted WHILE ical.js walks, inside its own calls, so
// even a rule it never finishes (daily, only on 30 February) stops at the bound. A time-zone block
// with a runaway rule is not walked by us and still hangs or exhausts memory as it did before this
// design; parsing untrusted bodies outside the gateway process is a separate change.
// The two bounds on the walk answer "can this rule be read at all"; the bound on rows answers "how
// much of it do we store". An event with more occurrences in the window than the row bound is read
// and gets its nearest rows, from the back of the window forward; the rest come as time passes (it is
// read again a week later). A tracked id stays only when the walk meets it as a real occurrence, or
// when the walk bounds stop the walk before it, however far ahead it is dated.
//
// AN EVENT THAT CANNOT BE OPENED IN FULL NEVER COSTS ROWS. A body that does not parse, a VEVENT
// without a UID, a rule or first date that cannot be read, a series that begins before the year 100
// (ical.js cannot walk it), a library error while walking the dates, or a walk bound reached before
// the window is done: the resource is "unreadable", nothing it held is marked deleted, nothing
// replaces it, and its tracking stays as it was so a later good read can diff against it; it is
// read again a week later (a change on the server is read when it is reported). One bad
// value that does not decide the dates (LAST-MODIFIED, DTEND, an EXDATE/RDATE value that cannot be
// read) costs only that value, and one occurrence whose details cannot be read costs only that
// occurrence (a row it already has is left as it is).
//
// DELETION MODEL: a CalDAV resource (one .ics href) holds a master VEVENT + its RECURRENCE-ID
// overrides, which we expand into MANY occurrence rows (source_object_id `${UID}` or
// `${UID}::${recurrenceId}`). The cursor keeps, per href, the ids it tracks. A read of the href
// sorts every tracked id into one of:
//   - an occurrence in the window (or one ahead of it that it already holds) → its row is written
//     (a changed body rewrites them all; a re-read of an unchanged body writes only new ones);
//   - an occurrence that is entirely behind the window → HISTORY: its row stays live exactly as it
//     was, and it leaves tracking, so the cursor does not grow with the age of the install;
//   - not an occurrence at all (an id an older build got wrong, a date now excluded, a slot a
//     shortened rule no longer has) → tombstoned, however far back it is dated.
// A row is never marked deleted only because it got old. On a 404-in-report every TRACKED id of the
// href is tombstoned; history rows (untracked) stay live. Deletions are yielded BEFORE upserts so a
// moved/recreated UID ends LIVE.
//
// SECURITY (S1): ctx.secret is the ASP and ctx.username the Apple ID — both credentials, never
// logged. Every failure throws a clean `apple: …` message (dav-core masks upstream detail). The one
// log line a run may emit carries counts only (never a URL, UID, account or event text).

import ICAL from "ical.js";
import type { Connector, RawRecord, SyncContext, SyncPolicy, ActionSpec, ActionResult } from "./types.js";
import {
  type DavConnectorNames,
  type DavCredential,
  type DavObject,
  type DavTransport,
  type DavTransportFactory,
  getDavTransportFactory,
  ICLOUD_NAMES,
} from "./dav-core.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// The window (ADR 0030): occurrences from PAST_DAYS back to the forward horizon get rows.
const EXPAND_PAST_DAYS = 90;
/** The promise: every occurrence up to this many days ahead has a row. */
const FORWARD_DAYS = 400;
/** How late a re-read may land (a failed request retried, a missed poll) before the promise dips. */
const REREAD_SLACK_DAYS = 7;
/** A re-read takes every event due within this many days, so a collection re-reads about weekly. */
const REREAD_BATCH_DAYS = 7;
/**
 * How far ahead every read reaches. An event is due again when its first occurrence that has no row
 * yet is FORWARD + SLACK days away; a batch read up to BATCH days early still reaches that occurrence,
 * so every event a re-read takes gains at least one row.
 */
const EXPAND_FUTURE_DAYS = FORWARD_DAYS + REREAD_SLACK_DAYS + REREAD_BATCH_DAYS;
/** An event a re-read asked for and did not get back (request failed, body missing) is asked again after this. */
const REREAD_RETRY_MS = DAY_MS;
/** An event whose body could not be read in full is read again after this (its rows are kept meanwhile). */
const UNREADABLE_RETRY_MS = REREAD_BATCH_DAYS * DAY_MS;
/** hrefs per re-read multiget — bounds the size of one response for a very large calendar. */
const REREAD_MULTIGET_CHUNK = 500;

/**
 * The work bounds for opening ONE resource (one .ics href) into rows. Counts, never time: the same
 * body gives the same result on a fast machine and a slow one. Reaching a walk bound before the window
 * is done makes the resource unreadable (it keeps the rows it has); reaching one after it only stops
 * the check of the tracked ids further on. Reaching the row bound refuses nothing. Exported as a test
 * seam; production uses the defaults. Times below were measured on a busy laptop (load 14–22).
 */
export interface ExpansionLimits {
  /**
   * Candidate dates the rules may try, counted while ical.js walks (see `meter`). Measured counts: an
   * hourly rule in working hours on weekdays since 2000, about 92,000; the last weekday of every month
   * since 2000, about 155,000; every day of the year by a yearly rule since 2000, about 20,500. Every
   * minute of 29 February since 1900 is stopped after 0.5 s, daily on 30 February after 4.5 s, and the
   * last day of every month since the year 100 after 1.0 s.
   */
  maxCandidates: number;
  /**
   * Occurrences walked from each series' true first date. A daily series begun a hundred years ago
   * needs about 37,300 to reach the end of the window (0.4 s); one every two hours since 2010, about
   * 79,000 (0.7 s). An hourly rule since 2000 is stopped after 1.3 s, a daily one since the year 1000
   * after 1.8 s, and every day of the year by a yearly rule since the year 100 after 2.3 s.
   */
  maxSteps: number;
  /**
   * Rows one resource stores. A daily series has about 500 in the window; an hourly reminder in
   * working hours on weekdays, about 3,200; one every two hours, about 6,000, so it gets its nearest
   * 5,000 and the rest as time passes. This also bounds an invitation that carries overrides only.
   */
  maxRows: number;
}

export const DEFAULT_EXPANSION_LIMITS: Readonly<ExpansionLimits> = Object.freeze({
  maxCandidates: 1_000_000,
  maxSteps: 200_000,
  maxRows: 5_000,
});

// ── Normalized row (the REGISTRY `calendar` scalars minus `id`; never `raw`/`attendees`) ──
export interface CalendarEventRow {
  source_object_id: string;
  summary: string | null;
  description: string | null;
  location: string | null;
  starts_at: string | null; // ISO UTC (resolved via embedded VTIMEZONE)
  ends_at: string | null;
  start_tz: string | null; // the DTSTART TZID (IANA), as embedded
  all_day: boolean; // DTSTART VALUE=DATE
  status: string | null; // confirmed | cancelled | tentative
  organizer_email: string | null;
  owner_response: string | null; // the self-attendee PARTSTAT (matched by ctx.username), else null
  is_recurring: boolean;
  recurrence_master_id: string | null; // the UID for occurrences/overrides
  original_start: string | null; // the occurrence's scheduled start (RECURRENCE-ID)
  original_start_tz: string | null;
  html_link: string | null; // iCloud has none
  updated_at: string | null; // LAST-MODIFIED / DTSTAMP
}

/** The per-occurrence `raw` payload (attendees ride here, like google — NOT a normalize output). */
interface AppleEventInstanceRaw extends CalendarEventRow {
  uid: string;
  attendees: unknown[];
  ics: string; // the raw iCalendar text of the whole resource (spec: store the raw iCalendar in raw)
}

/**
 * Per-connection cursor (JSON): per collection, the sync-token + ctag, the href → [tracked ids] map,
 * and (added by this build) href → epoch ms when that event must be read again plus the clock of the
 * run that wrote the state. A cursor from an older build has neither: it parses with `rereadAt: null`,
 * which makes every repeating event in it due once (the repair).
 */
interface CalCollectionState {
  syncToken: string | null;
  ctag: string | null;
  hrefSoids: Record<string, string[]>;
  /** href → epoch ms the event is due for a re-read. An href absent here is never re-read. */
  rereadAt: Record<string, number> | null;
  /** href → epoch ms before which it is not asked for again (a failed or unreadable read). */
  retryAt: Record<string, number>;
  /** Epoch ms of the run that wrote this state. */
  readAt: number | null;
}
interface CalCursor {
  collections: Record<string, CalCollectionState>;
}

// ── ical.js extraction helpers (module-private, pure) ────────────────────────────────

/** Run a read of one value; a value ical.js cannot read is null (it costs that value only). */
function safe<T>(read: () => T): T | null {
  try {
    const v = read();
    return v === undefined ? null : v;
  } catch {
    return null;
  }
}

function mailAddr(v: string | null | undefined): string | null {
  if (typeof v !== "string" || v === "") return null;
  const m = v.trim().replace(/^mailto:/i, "");
  return m === "" ? null : m;
}

function textOf(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function timeToIso(t: ICAL.Time | null | undefined): string | null {
  if (t == null) return null;
  try {
    const d = t.toJSDate();
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  } catch {
    return null;
  }
}

/** Epoch ms of an ICAL.Time (NaN when it has none). May throw: callers decide what a throw costs. */
function timeToMs(t: ICAL.Time | null | undefined): number {
  if (t == null) return NaN;
  return t.toJSDate().getTime();
}

/** The DTSTART TZID as embedded (IANA); "floating"/"UTC" and unset resolve sensibly, never a table. */
function tzidOf(t: ICAL.Time | null | undefined): string | null {
  if (t == null) return null;
  const zone = safe(() => t.zone);
  const tzid = zone && typeof zone.tzid === "string" ? zone.tzid : null;
  if (tzid == null || tzid === "floating") return null;
  return tzid;
}

function statusOf(comp: ICAL.Component): string | null {
  const s = safe(() => comp.getFirstPropertyValue("status"));
  return typeof s === "string" && s !== "" ? s.toLowerCase() : null;
}

function updatedAtOf(comp: ICAL.Component): string | null {
  for (const name of ["last-modified", "dtstamp"]) {
    const v = safe(() => comp.getFirstPropertyValue(name));
    if (v instanceof ICAL.Time) {
      const iso = timeToIso(v);
      if (iso != null) return iso;
    }
  }
  return null;
}

function attendeesOf(comp: ICAL.Component): unknown[] {
  const out: unknown[] = [];
  for (const p of safe(() => comp.getAllProperties("attendee")) ?? []) {
    const val = safe(() => p.getFirstValue());
    out.push({
      email: mailAddr(typeof val === "string" ? val : null),
      name: safe(() => p.getParameter("cn")),
      partstat: safe(() => p.getParameter("partstat")),
      role: safe(() => p.getParameter("role")),
    });
  }
  return out;
}

/** The self-attendee PARTSTAT, matched by the account email (ctx.username). null when unknown. */
function ownerResponseOf(comp: ICAL.Component, selfEmail: string | null): string | null {
  if (selfEmail == null || selfEmail === "") return null;
  const self = selfEmail.toLowerCase();
  for (const p of safe(() => comp.getAllProperties("attendee")) ?? []) {
    const val = safe(() => p.getFirstValue());
    const email = mailAddr(typeof val === "string" ? val : null);
    if (email != null && email.toLowerCase() === self) {
      const ps = safe(() => p.getParameter("partstat"));
      return typeof ps === "string" && ps !== "" ? ps.toLowerCase() : null;
    }
  }
  return null;
}

/**
 * Build the per-occurrence raw payload from an ICAL.Event view of the (possibly overridden) instance.
 * Every descriptive property is read on its own: one that cannot be read is null, never the row.
 */
function buildInstanceRaw(
  soid: string,
  uid: string,
  view: ICAL.Event,
  opts: {
    start: ICAL.Time;
    end: ICAL.Time | null;
    fallbackTz: string | null;
    isRecurring: boolean;
    recurrenceMasterId: string | null;
    originalStart: ICAL.Time | null;
    selfEmail: string | null;
    ics: string;
  },
): AppleEventInstanceRaw {
  const comp = view.component;
  return {
    source_object_id: soid,
    uid,
    summary: textOf(safe(() => view.summary)),
    description: textOf(safe(() => view.description)),
    location: textOf(safe(() => view.location)),
    starts_at: timeToIso(opts.start),
    ends_at: timeToIso(opts.end),
    start_tz: tzidOf(opts.start) ?? opts.fallbackTz,
    all_day: opts.start.isDate === true,
    status: statusOf(comp),
    organizer_email: mailAddr(textOf(safe(() => view.organizer))),
    owner_response: ownerResponseOf(comp, opts.selfEmail),
    is_recurring: opts.isRecurring,
    recurrence_master_id: opts.recurrenceMasterId,
    original_start: timeToIso(opts.originalStart),
    original_start_tz: opts.originalStart ? (tzidOf(opts.originalStart) ?? opts.fallbackTz) : null,
    html_link: null,
    updated_at: updatedAtOf(comp),
    attendees: attendeesOf(comp),
    ics: opts.ics,
  };
}

// ── Expansion ────────────────────────────────────────────────────────────────────────

/** Thrown inside the expansion when the resource cannot be opened in full. Never escapes it. */
class Unreadable extends Error {}

type UidGroup = { master?: ICAL.Component; overrides: ICAL.Component[] };

/** What one read of a resource decided. */
export interface ExpandedResource {
  /** false: the resource could not be opened in full. Every list is empty; keep what it holds. */
  readable: boolean;
  /** One row per occurrence: in the window, or ahead of it and already tracked. */
  records: RawRecord[];
  /** The ids of `records`. */
  soids: string[];
  /** The ids to track for the href from now on (history behind the window leaves tracking). */
  track: string[];
  /** Tracked ids the resource no longer has: mark them deleted. */
  gone: string[];
  /**
   * When the first occurrence without a row starts (epoch ms): one ahead of the window, or, when the
   * row bound shortened the read, the first one it left out. null if none will come.
   */
  nextEntryMs: number | null;
  /** true: the row bound was reached and later occurrences were left out (they come as time passes). */
  shortened: boolean;
}

function unreadable(): ExpandedResource {
  return {
    readable: false,
    records: [],
    soids: [],
    track: [],
    gone: [],
    nextEntryMs: null,
    shortened: false,
  };
}

/** ical.js gave up after 500 excluded dates in a row; its iterator resumes where it stopped. */
function isTooManyExclusions(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("max tries have occurred");
}

/**
 * The latest instant a tracked id's slot can stand for (its date-time read as UTC, plus a day to
 * cover any zone), or null when the id is not in slot form. Used only to decide how far to walk and
 * which ids a walk stopped by a bound could not check.
 */
function heldSlotBoundMs(slot: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(slot);
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  return Number.isFinite(ms) ? ms + DAY_MS : null;
}

/**
 * Drop each EXDATE / RDATE property whose values ical.js cannot read as a date or period (an unknown
 * VALUE type, a value that is not a date). Left in, one such property makes the library throw on
 * every step; dropped, it costs only the dates it listed.
 */
function dropUnreadableDateLists(comp: ICAL.Component): void {
  for (const name of ["exdate", "rdate"]) {
    for (const prop of comp.getAllProperties(name)) {
      let ok = true;
      try {
        for (const v of prop.getValues()) {
          const t = v instanceof ICAL.Period && name === "rdate" ? v.start : v;
          if (!(t instanceof ICAL.Time) || !Number.isFinite(timeToMs(t))) ok = false;
        }
      } catch {
        ok = false;
      }
      if (!ok) comp.removeProperty(prop);
    }
  }
}

interface ExpandContext {
  winStart: number;
  winEnd: number;
  held: ReadonlySet<string>;
  selfEmail: string | null;
  body: string;
  limits: ExpansionLimits;
  candidates: number;
  steps: number;
  rows: number;
  out: ExpandedResource;
  /** Tracked ids this read has decided (written, kept as they are, or moved to history). */
  decided: Set<string>;
  nextEntry: number;
  /** The row bound has been reached: every further occurrence the href does not hold is left out. */
  full: boolean;
  /** The start of the first occurrence left out at or after the back of the window. */
  leftOut: number;
  /** `candidates` when ical.js's date caches were last emptied. */
  cacheResetAt: number;
}

/** Thrown inside the walk when a count bound is reached. Never escapes the expansion. */
class BoundReached extends Error {}

/** The ical.js iterator method that tries ONE candidate date, per FREQ. */
const FREQ_STEP: Record<string, string> = {
  SECONDLY: "next_second",
  MINUTELY: "next_minute",
  HOURLY: "next_hour",
  DAILY: "next_day",
  WEEKLY: "next_week",
  MONTHLY: "next_month",
  YEARLY: "next_year",
};

/**
 * ical.js remembers the weekday and week number of every date it has seen in two objects shared by
 * the whole process, and never forgets one. Past about 50,000 dates each lookup slows down: walking
 * 200,000 dates took 18.3 s with them, 1.7 s with them emptied as it went. They are only a memo, so
 * emptying them changes no answer.
 */
const ICAL_DATE_CACHES = ["_dowCache", "_wnCache"];
const CACHE_RESET_EVERY = 16_384;

function emptyIcalDateCaches(): void {
  const time = ICAL.Time as unknown as Record<string, unknown>;
  for (const name of ICAL_DATE_CACHES) if (name in time) time[name] = {};
}

function charge(c: ExpandContext, units: number): void {
  c.candidates += units;
  if (c.candidates - c.cacheResetAt >= CACHE_RESET_EVERY) {
    c.cacheResetAt = c.candidates;
    emptyIcalDateCaches();
  }
  if (c.candidates > c.limits.maxCandidates) throw new BoundReached();
}

/** Count every call of one ical.js iterator method against the candidate bound (see ExpansionLimits). */
function meterMethod(
  c: ExpandContext,
  target: Record<string, unknown>,
  name: string,
  units: (self: Record<string, unknown>) => number,
): void {
  const original = target[name];
  // A library build without this method: the walk could not be bounded, so it is not walked.
  if (typeof original !== "function") throw new Unreadable();
  target[name] = function (this: Record<string, unknown>, ...args: unknown[]): unknown {
    const result: unknown = (original as (...a: unknown[]) => unknown).apply(this, args);
    charge(c, units(this));
    return result;
  };
}

/**
 * Count, WHILE it walks, every candidate date each rule of the series tries: one per call of the
 * FREQ's step, the weekdays tested for each day checked against BYDAY, and the days a year expands to.
 * This counts what the library actually does, so COUNT and UNTIL are honoured and a rule that expands
 * (every day of the year) or filters (one minute a year) is measured, never estimated. The count stops
 * a walk inside one library call, which is where a narrow filter spends its time.
 */
function meter(c: ExpandContext, expansion: ICAL.RecurExpansion): void {
  const iterators: unknown = (expansion as unknown as { ruleIterators?: unknown }).ruleIterators;
  if (!Array.isArray(iterators)) throw new Unreadable();
  for (const it of iterators as Array<Record<string, unknown>>) {
    const freq = (it.rule as { freq?: unknown } | undefined)?.freq;
    const step = typeof freq === "string" ? FREQ_STEP[freq] : undefined;
    if (step == null) throw new Unreadable();
    const byDay = (it.by_data as { BYDAY?: unknown } | undefined)?.BYDAY;
    const weekdays = Array.isArray(byDay) ? Math.max(1, byDay.length) : 1;
    meterMethod(c, it, step, () => 1);
    meterMethod(c, it, "is_day_in_byday", () => weekdays);
    meterMethod(c, it, "expand_year_days", (self) =>
      Array.isArray(self.days) ? Math.max(1, self.days.length) : 1,
    );
  }
}

function inWindow(c: ExpandContext, ms: number): boolean {
  return ms >= c.winStart && ms <= c.winEnd;
}

/** The row bound is reached: an occurrence starting at `startMs` gets no row this read. */
function leaveOut(c: ExpandContext, startMs: number): void {
  c.full = true;
  if (Number.isFinite(startMs) && startMs >= c.winStart) c.leftOut = Math.min(c.leftOut, startMs);
}

/**
 * Write one occurrence's row. Past the row bound an occurrence the href already holds is still
 * rewritten (that stores nothing new and keeps its row true to the body); any other is left out.
 */
function produce(c: ExpandContext, raw: AppleEventInstanceRaw, startMs: number): void {
  const id = raw.source_object_id;
  if (c.rows < c.limits.maxRows) c.rows++;
  else if (!c.held.has(id)) {
    leaveOut(c, startMs);
    return;
  }
  c.out.records.push({ object: "calendar_event", externalId: id, raw });
  c.out.soids.push(id);
  c.out.track.push(id);
  c.decided.add(id);
}

/** A tracked id whose row this read could not rebuild: it stays tracked, its row untouched. */
function keep(c: ExpandContext, soid: string): void {
  if (!c.held.has(soid) || c.decided.has(soid)) return;
  c.out.track.push(soid);
  c.decided.add(soid);
}

function enters(c: ExpandContext, ...ms: number[]): void {
  for (const m of ms) if (Number.isFinite(m) && m > c.winEnd) c.nextEntry = Math.min(c.nextEntry, m);
}

/** An invitation to occurrences of somebody else's series: each override is one concrete event. */
function expandDetached(c: ExpandContext, uid: string, overrides: ICAL.Component[]): void {
  // Stored whatever its date, like a one-off: its set of ids is fixed by the body, not by the clock.
  const items: Array<{ soid: string; ev: ICAL.Event; recId: ICAL.Time; start: ICAL.Time; ms: number }> = [];
  for (const ov of overrides) {
    const ev = new ICAL.Event(ov);
    const recId = safe(() => ev.recurrenceId);
    // Without its id we cannot tell which tracked row it is, so the resource is unreadable.
    if (!(recId instanceof ICAL.Time)) throw new Unreadable();
    const soid = `${uid}::${recId.toICALString()}`;
    try {
      const start = ev.startDate;
      const ms = timeToMs(start);
      if (!Number.isFinite(ms)) throw new Error("no start");
      items.push({ soid, ev, recId, start, ms });
    } catch {
      keep(c, soid);
    }
  }
  // Under the row bound the nearest come first: from the back of the window forward, then the ones
  // before it, latest first.
  items.sort((a, b) => {
    const aAhead = a.ms >= c.winStart;
    if (aAhead !== b.ms >= c.winStart) return aAhead ? -1 : 1;
    return aAhead ? a.ms - b.ms : b.ms - a.ms;
  });
  for (const { soid, ev, recId, start, ms } of items) {
    try {
      produce(
        c,
        buildInstanceRaw(soid, uid, ev, {
          start,
          end: safe(() => ev.endDate),
          fallbackTz: null,
          isRecurring: true,
          recurrenceMasterId: uid,
          originalStart: recId,
          selfEmail: c.selfEmail,
          ics: c.body,
        }),
        ms,
      );
    } catch {
      keep(c, soid);
    }
  }
}

function expandSingle(c: ExpandContext, uid: string, masterEv: ICAL.Event): void {
  // Its one date decides everything about it: if it cannot be read, the resource is unreadable.
  let start: ICAL.Time;
  let ms: number;
  try {
    start = masterEv.startDate;
    ms = timeToMs(start);
    if (!Number.isFinite(ms)) throw new Error("no start");
  } catch {
    throw new Unreadable();
  }
  produce(
    c,
    buildInstanceRaw(uid, uid, masterEv, {
      start,
      end: safe(() => masterEv.endDate),
      fallbackTz: null,
      isRecurring: false,
      recurrenceMasterId: null,
      originalStart: null,
      selfEmail: c.selfEmail,
      ics: c.body,
    }),
    ms,
  );
}

function expandSeries(
  c: ExpandContext,
  uid: string,
  masterComp: ICAL.Component,
  overrides: ICAL.Component[],
): void {
  const masterEv = new ICAL.Event(masterComp);
  dropUnreadableDateLists(masterComp);
  for (const ov of overrides) {
    try {
      masterEv.relateException(new ICAL.Event(ov));
    } catch {
      // An override whose RECURRENCE-ID cannot be read: its change is lost, its slot shows the series.
    }
  }

  let dtstart: ICAL.Time;
  try {
    dtstart = masterEv.startDate;
    if (!Number.isFinite(timeToMs(dtstart))) throw new Error("no start");
  } catch {
    throw new Unreadable();
  }
  // ical.js cannot walk across the year 100 (JavaScript dates read years 0–99 as 1900–1999): one step
  // there can take seconds, and a weekly rule with weekdays never returns. Nothing real repeats from
  // that far back, so such a series is unreadable rather than walked.
  if (dtstart.year < 100) throw new Unreadable();
  const startTz = tzidOf(dtstart);
  const duration = safe(() => masterEv.duration); // a broken DTEND costs every row its end, not its row

  // Overrides, keyed as ical.js keys them (the RECURRENCE-ID's wall-clock string). A UTC key is also
  // matched by instant, as ical.js does when the series has a zone and the override has none.
  const exceptions = masterEv.exceptions as unknown as Record<string, ICAL.Event>;
  const exceptionKeys = Object.keys(exceptions);
  const utcKeyMs = new Set<number>();
  for (const k of exceptionKeys) if (k.endsWith("Z")) utcKeyMs.add(Date.parse(k));
  const hasRangeExceptions =
    (masterEv as unknown as { rangeExceptions: unknown[] }).rangeExceptions.length > 0;

  // Walk to the end of the window, and on as far as an override that moves a LATER occurrence into
  // the window and every id this href tracks: a tracked id stays only when the walk meets it as a real
  // occurrence, however far ahead it is dated. Only a count bound reached after the window is done
  // stops that check early, and then the ids past where it stopped are kept, since they could not be
  // checked.
  let walkUntil = c.winEnd;
  /** No override's slot stands for an instant before this. */
  let exceptionsFrom = Infinity;
  const exceptionSpans: Array<{ slotMs: number; startMs: number }> = [];
  for (const ex of Object.values(exceptions)) {
    let slotMs = NaN;
    let startMs = NaN;
    try {
      slotMs = timeToMs(ex.recurrenceId);
      startMs = timeToMs(ex.startDate);
    } catch {
      // its occurrence is handled (or kept) where the walk meets its slot
    }
    exceptionSpans.push({ slotMs, startMs });
    exceptionsFrom = Number.isFinite(slotMs) ? Math.min(exceptionsFrom, slotMs - DAY_MS) : -Infinity;
    if (inWindow(c, startMs) && Number.isFinite(slotMs)) walkUntil = Math.max(walkUntil, slotMs);
  }
  const prefix = `${uid}::`;
  const heldHere: Array<{ id: string; boundMs: number }> = [];
  let heldUntil = -Infinity;
  /** No id this href tracks stands for an instant before this. */
  let heldFrom = Infinity;
  for (const id of c.held) {
    if (!id.startsWith(prefix)) continue;
    const bound = heldSlotBoundMs(id.slice(prefix.length));
    if (bound == null) continue; // not an occurrence id: it is gone unless produced
    heldHere.push({ id, boundMs: bound });
    heldUntil = Math.max(heldUntil, bound);
    heldFrom = Math.min(heldFrom, bound - 2 * DAY_MS);
  }
  walkUntil = Math.max(walkUntil, heldUntil);
  // Before this, a slot is behind the window, tracked by no id and moved by no override: there is
  // nothing to do with it but count it. (A range override can move any later slot, so it allows none.)
  const quietUntil = hasRangeExceptions ? -Infinity : Math.min(c.winStart, heldFrom, exceptionsFrom);

  // NO argument to iterator(): in ical.js an argument REPLACES DTSTART (see the header).
  let iterator: ICAL.RecurExpansion;
  try {
    iterator = masterEv.iterator();
    meter(c, iterator);
  } catch {
    throw new Unreadable();
  }
  const utc = ICAL.Timezone.utcTimezone;
  let ended = false;
  /** A count bound ended the walk once the window was done; the slot it last reached. */
  let stopped = false;
  let lastSlotMs = -Infinity;
  for (;;) {
    let next: ICAL.Time | ICAL.Period | null;
    try {
      if (c.steps >= c.limits.maxSteps) throw new BoundReached();
      next = iterator.next() as ICAL.Time | ICAL.Period | null;
      c.steps++;
    } catch (err) {
      // 500 excluded dates in a row: the library throws but keeps its place. Count the dates it
      // skipped against the bound and read on.
      if (isTooManyExclusions(err)) {
        c.steps += 500;
        continue;
      }
      // A bound reached once every row the read gets is decided (the walk is past the window, or the
      // row bound is reached) stops only the check of the tracked ids further on.
      if (err instanceof BoundReached && (c.full || lastSlotMs > c.winEnd)) {
        stopped = true;
        break;
      }
      throw new Unreadable(); // a bound inside the window, or a library error: the dates cannot be known
    }
    if (!next) {
      ended = true; // the series has ended (COUNT / UNTIL) — no occurrence enters after this
      break;
    }
    // An RDATE given as a PERIOD comes back as one: its start is the slot, its end the occurrence's.
    const slot = next instanceof ICAL.Period ? next.start : next;
    let slotMs: number;
    try {
      slotMs = timeToMs(slot);
    } catch {
      throw new Unreadable();
    }
    if (!Number.isFinite(slotMs)) throw new Unreadable();
    // Past the row bound, only the tracked ids are still walked to.
    if (slotMs > (c.full ? heldUntil : walkUntil)) {
      enters(c, slotMs); // occurrences are ascending by slot: this is the first one not walked
      break;
    }
    lastSlotMs = slotMs;
    if (slotMs < quietUntil) continue;
    const periodEnd = next instanceof ICAL.Period ? safe(() => (next as ICAL.Period).getEnd()) : null;
    // An id is the slot's own recurrence-id, never where the walk began or how many steps it took.
    const soid = `${prefix}${slot.toICALString()}`;
    const tracked = c.held.has(soid);

    // Where this occurrence starts and ends, and whose details it carries. Only an override moves it.
    let item: ICAL.Event = masterEv;
    let start: ICAL.Time = slot;
    let end: ICAL.Time | null;
    let startMs = slotMs;
    try {
      let ex: ICAL.Event | undefined;
      if (exceptionKeys.length > 0) {
        ex = exceptions[slot.toString()];
        if (ex == null && utcKeyMs.has(slotMs)) ex = exceptions[slot.convertToZone(utc).toString()];
      }
      if (ex != null) {
        item = ex;
        start = ex.startDate;
        end = safe(() => ex.endDate);
      } else if (hasRangeExceptions) {
        const d = masterEv.getOccurrenceDetails(slot);
        item = d.item;
        start = d.startDate;
        end = safe(() => d.endDate);
      } else if (periodEnd != null) {
        end = periodEnd;
      } else if (duration != null) {
        end = slot.clone();
        end.addDuration(duration);
      } else {
        end = null;
      }
      startMs = timeToMs(start);
      if (!Number.isFinite(startMs)) throw new Error("no start");
    } catch {
      keep(c, soid); // its details cannot be read: a row it has is left as it is
      continue;
    }

    const behind = slotMs < c.winStart && startMs < c.winStart;
    if (inWindow(c, slotMs) || inWindow(c, startMs) || (tracked && !behind)) {
      try {
        produce(
          c,
          buildInstanceRaw(soid, uid, item, {
            start,
            end,
            fallbackTz: startTz,
            isRecurring: true,
            recurrenceMasterId: uid,
            originalStart: slot,
            selfEmail: c.selfEmail,
            ics: c.body,
          }),
          startMs,
        );
      } catch {
        keep(c, soid);
      }
    } else if (behind) {
      // History: a real occurrence that has left the back of the window. Its row stays exactly as it
      // is, and it leaves tracking.
      if (tracked) c.decided.add(soid);
    } else {
      enters(c, slotMs, startMs); // ahead of the window, no row yet: it gets one when it enters
    }
  }
  if (stopped) {
    // The ids past the last slot reached could not be checked: they stay as they are.
    for (const h of heldHere) if (h.boundMs > lastSlotMs) keep(c, h.id);
    enters(c, lastSlotMs + 1); // the next occurrence is no earlier than this
  }
  // An override whose slot lies past the walk but whose start is ahead of the window enters there.
  if (!ended) for (const s of exceptionSpans) if (s.slotMs > walkUntil) enters(c, s.startMs);
}

/**
 * Parse ONE CalDAV resource (an .ics that may hold a master VEVENT + its RECURRENCE-ID overrides) and
 * EXPAND it client-side into per-occurrence RawRecords in [windowStart, windowEnd]. Never throws.
 * TZIDs resolve from the resource's OWN embedded VTIMEZONEs. Exported for tests.
 *
 * `opts.held` is the ids this resource's href tracks now; the result says which to write, which to
 * keep tracking, which are gone (see the DELETION MODEL in the header) and when the next occurrence
 * enters the window. `readable: false` means the resource could not be opened in full and nothing
 * may be concluded from this read.
 */
export function expandCalendarObject(
  body: string,
  windowStart: Date,
  windowEnd: Date,
  selfEmail: string | null = null,
  opts: { held?: Iterable<string>; limits?: Partial<ExpansionLimits> } = {},
): ExpandedResource {
  const limits: ExpansionLimits = { ...DEFAULT_EXPANSION_LIMITS, ...opts.limits };
  let vevents: ICAL.Component[];
  try {
    const comp = new ICAL.Component(ICAL.parse(body));
    // Register the resource's embedded VTIMEZONEs so toJSDate() resolves TZIDs correctly.
    for (const vt of comp.getAllSubcomponents("vtimezone")) {
      try {
        const tz = new ICAL.Timezone(vt);
        if (tz.tzid && !ICAL.TimezoneService.has(tz.tzid)) ICAL.TimezoneService.register(vt);
      } catch {
        // ignore a malformed VTIMEZONE — floating/UTC handling still applies
      }
    }
    vevents = comp.getAllSubcomponents("vevent");
  } catch {
    return unreadable(); // a body that does not parse (truncated, damaged) says nothing about its rows
  }

  // Group VEVENTs by UID → { master?, overrides[] }. A VEVENT we cannot identify makes the resource
  // unreadable: we could not tell which of its tracked rows it is.
  const groups = new Map<string, UidGroup>();
  try {
    for (const ve of vevents) {
      const uid: unknown = ve.getFirstPropertyValue("uid");
      if (typeof uid !== "string" || uid === "") return unreadable();
      const g = groups.get(uid) ?? { overrides: [] };
      if (ve.hasProperty("recurrence-id")) g.overrides.push(ve);
      else g.master = ve;
      groups.set(uid, g);
    }
  } catch {
    return unreadable();
  }

  const held = new Set(opts.held ?? []);
  const c: ExpandContext = {
    winStart: windowStart.getTime(),
    winEnd: windowEnd.getTime(),
    held,
    selfEmail,
    body,
    limits,
    candidates: 0,
    steps: 0,
    rows: 0,
    out: {
      readable: true,
      records: [],
      soids: [],
      track: [],
      gone: [],
      nextEntryMs: null,
      shortened: false,
    },
    decided: new Set(),
    nextEntry: Infinity,
    full: false,
    leftOut: Infinity,
    cacheResetAt: 0,
  };
  emptyIcalDateCaches();
  try {
    for (const [uid, g] of groups) {
      if (g.master == null) {
        expandDetached(c, uid, g.overrides);
        continue;
      }
      const master = g.master;
      const recurring = master.hasProperty("rrule") || master.hasProperty("rdate");
      if (recurring) expandSeries(c, uid, master, g.overrides);
      else expandSingle(c, uid, new ICAL.Event(master));
    }
  } catch {
    return unreadable(); // a bound reached, or a library error while working out the dates
  }
  for (const id of held) if (!c.decided.has(id)) c.out.gone.push(id);
  const nextEntry = Math.min(c.nextEntry, c.leftOut);
  c.out.nextEntryMs = Number.isFinite(nextEntry) ? nextEntry : null;
  c.out.shortened = c.full;
  return c.out;
}

// ── Cursor (de)serialization ─────────────────────────────────────────────────────────

function parseCursor(cursor: string | undefined): CalCursor {
  const empty: CalCursor = { collections: {} };
  if (!cursor) return empty;
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const cols = (parsed as { collections?: unknown }).collections;
      if (cols != null && typeof cols === "object" && !Array.isArray(cols)) {
        const out: CalCursor = { collections: {} };
        for (const [url, v] of Object.entries(cols as Record<string, unknown>)) {
          if (v == null || typeof v !== "object") continue;
          const o = v as Record<string, unknown>;
          out.collections[url] = {
            syncToken: typeof o.syncToken === "string" ? o.syncToken : null,
            ctag: typeof o.ctag === "string" ? o.ctag : null,
            hrefSoids: isPlainObject(o.hrefSoids) ? sanitizeHrefSoids(o.hrefSoids) : {},
            // Absent in a cursor from an older build → null → every repeating event is due once.
            rereadAt: isPlainObject(o.rereadAt) ? sanitizeRereadAt(o.rereadAt) : null,
            retryAt: isPlainObject(o.retryAt) ? sanitizeRetryAt(o.retryAt) : {},
            readAt: typeof o.readAt === "number" && Number.isFinite(o.readAt) ? o.readAt : null,
          };
        }
        return out;
      }
    }
  } catch {
    // garbled cursor → fresh full sync
  }
  return empty;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

function sanitizeHrefSoids(m: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [href, v] of Object.entries(m)) {
    if (Array.isArray(v)) out[href] = v.filter((x): x is string => typeof x === "string");
  }
  return out;
}

/** A due date that is not a finite number is read as "due now": a damaged value never stops re-reads. */
function sanitizeRereadAt(m: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [href, v] of Object.entries(m)) out[href] = typeof v === "number" && Number.isFinite(v) ? v : 0;
  return out;
}

/** A retry time that is not a finite number holds nothing back. */
function sanitizeRetryAt(m: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [href, v] of Object.entries(m)) if (typeof v === "number" && Number.isFinite(v)) out[href] = v;
  return out;
}

/** Could this href's rows depend on the window? (Every id but a one-off's bare UID does; so does none.) */
function mayRepeat(soids: string[]): boolean {
  return soids.length === 0 || soids.some((s) => s.includes("::"));
}

/**
 * The form-independent key of an href: its path with percent-escapes decoded and no trailing slash.
 * A server may answer a multiget with an absolute URL, another host, or other escaping than it was
 * asked with; all of those name the same event.
 */
function hrefKey(href: string, base: string): string {
  let path = href;
  try {
    path = new URL(href, base).pathname;
  } catch {
    // keep the raw form
  }
  return path
    .split("/")
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join("/")
    .replace(/\/+$/, "");
}

/** Give the event loop a turn now and then while opening many events, so reads stay responsive. */
function makeBreather(sliceMs = 25): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < sliceMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = performance.now();
  };
}

// ── What this process remembers between runs ──────────────────────────────────────────
//
// The runner saves a cursor only from a yielded record, and only when the run succeeds. So a re-read
// that found nothing to write, a change that could not be read (it writes nothing either), or a
// re-read whose run then failed on another record, cannot record itself in the cursor — and would
// otherwise repeat on every poll. The connector therefore remembers, per connection, what its last
// runs decided until a saved cursor is seen to contain it:
//   - a read that wrote nothing for the href: its new tracking and due dates (true whether or not the
//     run's cursor was saved, since nothing for it had to land);
//   - a read that wrote rows for the href: only "not again before" one retry interval, because if the
//     run failed those rows may not have landed and the href must be read again, but not every poll;
//   - a change report whose changes wrote nothing: the sync-token and ctag it moved to (only from the
//     token it was read with), so the same unreadable change is not fetched and opened every poll.
// After a restart this memory is empty and the cursor alone decides: at most one repeat.

type Remembered =
  | { kind: "state"; soids: string[]; rereadAt: number | null; retryAt: number | null }
  | { kind: "retry"; notBefore: number }
  /** The change report said the href is gone. */
  | { kind: "removed" };

/** A change report that wrote nothing: from `from`, the collection moved to this token and ctag. */
interface RememberedCollection {
  from: string | null;
  syncToken: string | null;
  ctag: string | null;
}

interface ConnectionMemory {
  /** The cursor the last run that yielded records carried; seen again in ctx.cursor ⇒ it was saved. */
  emitted: string | null;
  /** `${collectionUrl}\n${href}` → what a recent run decided for it. */
  hrefs: Map<string, Remembered>;
  /** collection url → the change report a recent run consumed without writing anything. */
  cols: Map<string, RememberedCollection>;
}

const memKey = (collectionUrl: string, href: string) => `${collectionUrl}\n${href}`;

// ── Connector ────────────────────────────────────────────────────────────────────────

export class IcloudCalendarConnector implements Connector<CalendarEventRow> {
  readonly provider: string;
  readonly sector = "calendar";
  readonly objectType = "calendar_event";

  readonly policy: SyncPolicy = {
    mode: "poll",
    defaultIntervalSec: 900,
    // Floor 300s (spec D5): iCloud publishes no DAV rate limits — a conservative minutes-scale floor
    // with ctag-gating so an unchanged collection costs one cheap Depth:0 PROPFIND per poll.
    minIntervalSec: 300,
    freshnessToleranceSec: 900,
    supportsIncremental: true,
  };

  readonly actions: ActionSpec[] = [];

  private readonly factoryOverride: DavTransportFactory | null;
  private readonly now: () => number;
  private readonly limits: Partial<ExpansionLimits> | undefined;
  private readonly names: DavConnectorNames;
  private readonly memory = new Map<string, ConnectionMemory>();

  /**
   * `opts.now` is the clock and `opts.limits` the expansion bounds (test seams; production omits
   * both). `opts.names` is how a provider other than iCloud that reads CalDAV with this class (the
   * Google composite) names itself; iCloud's names are the default.
   */
  constructor(
    factory?: DavTransportFactory,
    opts: { now?: () => number; limits?: Partial<ExpansionLimits>; names?: DavConnectorNames } = {},
  ) {
    this.factoryOverride = factory ?? null;
    this.now = opts.now ?? Date.now;
    this.limits = opts.limits;
    this.names = opts.names ?? ICLOUD_NAMES;
    this.provider = this.names.provider;
  }

  private transport(cred: DavCredential): DavTransport {
    return (this.factoryOverride ?? getDavTransportFactory())(cred);
  }

  /** What this process remembers for the connection, dropped once a saved cursor contains it. */
  private recall(connectionId: string, cursor: string | undefined, fullSync: boolean): ConnectionMemory {
    const none: ConnectionMemory = { emitted: null, hrefs: new Map(), cols: new Map() };
    const m = this.memory.get(connectionId);
    if (m == null) return none;
    if (fullSync || (m.emitted != null && m.emitted === cursor)) {
      this.memory.delete(connectionId);
      return none;
    }
    return m;
  }

  /**
   * Per collection (re-discovered every run): ctag gate → sync-collection incremental → expand +
   * diff, then a re-read of the tracked events that are due (see RE-READ in the header). Deletions
   * are yielded BEFORE upserts (a moved/recreated UID ends live); the final cursor rides the LAST
   * yielded record.
   */
  async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
    const username = ctx.username;
    const appPassword = ctx.secret;
    if (!username || !appPassword) throw new Error(this.names.missingCredential);
    const cred: DavCredential = { username, appPassword };
    const selfEmail = username;

    const transport = this.transport(cred);
    const now = this.now();
    const windowStart = new Date(now - EXPAND_PAST_DAYS * DAY_MS);
    const windowEnd = new Date(now + EXPAND_FUTURE_DAYS * DAY_MS);

    const prior = parseCursor(ctx.cursor);
    const remembered = this.recall(ctx.connectionId, ctx.cursor, Object.keys(prior.collections).length === 0);
    const decided = new Map<string, Remembered>(); // this run's outcome per href
    const decidedCols = new Map<string, RememberedCollection>();
    const nextCursor: CalCursor = { collections: {} };

    const collections = await transport.discover("caldav");

    const deletions: RawRecord[] = [];
    const upserts: RawRecord[] = [];
    const tombstone = (soid: string) =>
      deletions.push({ object: "calendar_event", deleted: true, externalId: soid, raw: null });
    const breathe = makeBreather();
    let unreadableCount = 0;
    let notBackCount = 0;
    let failedRequests = 0;

    for (const col of collections) {
      const stored: CalCollectionState = prior.collections[col.url] ?? {
        syncToken: null,
        ctag: null,
        hrefSoids: {},
        rereadAt: {},
        retryAt: {},
        readAt: null,
      };
      const hrefSoids: Record<string, string[]> = { ...stored.hrefSoids };
      const rereadAt: Record<string, number> = { ...(stored.rereadAt ?? {}) };
      const retryAt: Record<string, number> = { ...stored.retryAt };
      const state: CalCollectionState = { ...stored, hrefSoids, rereadAt, retryAt, readAt: now };
      const movedOn = remembered.cols.get(col.url);
      if (movedOn != null && movedOn.from === stored.syncToken) {
        state.syncToken = movedOn.syncToken;
        state.ctag = movedOn.ctag;
      }
      // A retry time is never more than a week ahead when written; one further out (a clock that was
      // ahead, a damaged value) holds nothing back.
      for (const [href, at] of Object.entries(retryAt))
        if (at > now + UNREADABLE_RETRY_MS) delete retryAt[href];

      // A cursor from an older build (no due dates) or one written by a clock ahead of this one: every
      // event whose rows depend on the window is read once against today's window.
      const clockWentBack = stored.readAt != null && stored.readAt > now + DAY_MS;
      if (stored.syncToken != null && (stored.rereadAt == null || clockWentBack)) {
        for (const [href, soids] of Object.entries(hrefSoids)) if (mayRepeat(soids)) rereadAt[href] = 0;
      }
      // What this process decided after the cursor it was given was written (see the memory note).
      for (const [key, r] of remembered.hrefs) {
        const [url, href] = key.split("\n", 2);
        if (url !== col.url) continue;
        if (r.kind === "state") {
          hrefSoids[href] = r.soids;
          if (r.rereadAt == null) delete rereadAt[href];
          else rereadAt[href] = r.rereadAt;
          if (r.retryAt == null) delete retryAt[href];
          else retryAt[href] = r.retryAt;
        } else if (r.kind === "removed") {
          delete hrefSoids[href];
          delete rereadAt[href];
          delete retryAt[href];
        } else if (href in hrefSoids) {
          retryAt[href] = Math.max(retryAt[href] ?? 0, r.notBefore);
        }
      }

      const read = new Set<string>();
      /** Opens one body and records the outcome; true if it wrote anything. */
      const apply = (href: string, body: string, changed: boolean): boolean => {
        read.add(href);
        const held = hrefSoids[href] ?? [];
        const x = expandCalendarObject(body, windowStart, windowEnd, selfEmail, {
          held,
          limits: this.limits,
        });
        if (!x.readable) {
          // "We could not read it" is not "the source has none": nothing it holds is touched, and
          // it is read again later (an event with no rows yet is tracked with none).
          unreadableCount++;
          hrefSoids[href] = held;
          rereadAt[href] = Math.min(rereadAt[href] ?? now, now);
          retryAt[href] = now + UNREADABLE_RETRY_MS;
          decided.set(memKey(col.url, href), {
            kind: "state",
            soids: held,
            rereadAt: rereadAt[href],
            retryAt: retryAt[href],
          });
          return false;
        }
        const heldSet = new Set(held);
        let wrote = false;
        for (const id of x.gone) {
          tombstone(id);
          wrote = true;
        }
        for (const rec of x.records) {
          // An unchanged body re-read: a row it already has is the same row — write only new ones.
          if (!changed && heldSet.has(rec.externalId)) continue;
          upserts.push(rec);
          wrote = true;
        }
        hrefSoids[href] = x.track;
        delete retryAt[href];
        // Due when its first occurrence without a row is FORWARD + SLACK days away. An event the row
        // bound shortened has such an occurrence inside the window already: it is due a week later, so
        // its rows move forward with the window. (For any other event that date is more than a week
        // away, since its first occurrence without a row lies past the window end.)
        const due =
          x.nextEntryMs == null
            ? null
            : Math.max(
                x.nextEntryMs - (FORWARD_DAYS + REREAD_SLACK_DAYS) * DAY_MS,
                now + REREAD_BATCH_DAYS * DAY_MS,
              );
        if (due == null) delete rereadAt[href];
        else rereadAt[href] = due;
        decided.set(
          memKey(col.url, href),
          wrote
            ? { kind: "retry", notBefore: now + REREAD_RETRY_MS }
            : { kind: "state", soids: x.track, rereadAt: due, retryAt: null },
        );
        return wrote;
      };
      // Asked for and not received: still due (its due date stands), but not asked again for a day.
      const notBack = (href: string) => {
        notBackCount++;
        retryAt[href] = now + REREAD_RETRY_MS;
        decided.set(memKey(col.url, href), {
          kind: "state",
          soids: hrefSoids[href] ?? [],
          rereadAt: rereadAt[href] ?? null,
          retryAt: retryAt[href],
        });
      };

      // ctag gate: an unchanged ctag with an existing sync-token means nothing changed.
      let changed = true;
      let liveCtag: string | null = null;
      if (state.syncToken != null && state.ctag != null) {
        try {
          liveCtag = await transport.fetchCtag(col.url, "caldav");
        } catch {
          liveCtag = null; // a failed probe: fall through and sync (never silently skip forever)
        }
        if (liveCtag != null && liveCtag === state.ctag) changed = false;
      }

      if (changed) {
        const from = state.syncToken;
        // The tag stored for the next poll's gate is one read BEFORE the report. A tag read after it
        // would also cover a change made while the bodies were fetched, which the report's position
        // does not cover: the next poll's gate would then skip that change until some other change
        // moved the tag again. (The gate's own read is used when there was one.)
        let ctagBefore = liveCtag;
        if (ctagBefore == null) {
          try {
            ctagBefore = await transport.fetchCtag(col.url, "caldav");
          } catch {
            ctagBefore = null;
          }
        }
        const res = await transport.syncCollection(col.url, from, "caldav");
        let reportWrote = false;

        // A read from the start (no token, or a token the server refused) lists every member and no
        // removal. An event tracked here that it does not list was removed meanwhile: every id it
        // tracks is tombstoned, as a 404 in a report would do.
        if (res.fullRead === true && res.members != null) {
          const listed = new Set(res.members.map((h) => hrefKey(h, col.url)));
          for (const href of Object.keys(hrefSoids)) {
            if (listed.has(hrefKey(href, col.url))) continue;
            for (const soid of hrefSoids[href] ?? []) {
              tombstone(soid);
              reportWrote = true;
            }
            delete hrefSoids[href];
            delete rereadAt[href];
            delete retryAt[href];
            decided.set(memKey(col.url, href), { kind: "removed" });
          }
        }

        // Removed hrefs (404-in-report) → tombstone every id that href tracks.
        for (const href of res.deletions) {
          for (const soid of hrefSoids[href] ?? []) {
            tombstone(soid);
            reportWrote = true;
          }
          delete hrefSoids[href];
          delete rereadAt[href];
          delete retryAt[href];
          decided.set(memKey(col.url, href), { kind: "removed" });
        }

        // Changed objects → expand + diff against the ids that href tracks.
        for (const obj of res.changed as DavObject[]) {
          if (apply(obj.href, obj.body, true)) reportWrote = true;
          await breathe();
        }

        state.syncToken = res.nextToken || from;
        state.ctag = ctagBefore ?? col.ctag;
        if (!reportWrote) {
          decidedCols.set(col.url, { from: stored.syncToken, syncToken: state.syncToken, ctag: state.ctag });
        }
      }

      // The re-read: only events that can gain an occurrence are ever due. When one is, take every
      // event due within the batch span, most urgent first — except one still waiting out a retry.
      const pending = Object.keys(rereadAt).filter(
        (h) => h in hrefSoids && !read.has(h) && (retryAt[h] ?? 0) <= now,
      );
      if (pending.some((h) => rereadAt[h] <= now)) {
        const batch = pending
          .filter((h) => rereadAt[h] <= now + REREAD_BATCH_DAYS * DAY_MS)
          .sort((a, b) => rereadAt[a] - rereadAt[b]);
        for (let i = 0; i < batch.length; i += REREAD_MULTIGET_CHUNK) {
          const chunk = batch.slice(i, i + REREAD_MULTIGET_CHUNK);
          let got: DavObject[];
          try {
            got = await transport.multiget("caldav", col.url, chunk);
          } catch {
            // Nothing in this request came back. Ask again later, not on every poll; the rest of the
            // batch stays due and is asked for on the next poll.
            failedRequests++;
            for (const href of chunk) notBack(href);
            break;
          }
          const asked = new Map(chunk.map((h) => [hrefKey(h, col.url), h]));
          const answered = new Set<string>();
          for (const obj of got) {
            const href = asked.get(hrefKey(obj.href, col.url));
            if (href == null || answered.has(href)) continue;
            answered.add(href);
            apply(href, obj.body, false);
            await breathe();
          }
          // An event the answer left out is not deleted (only the change report says that) and not done.
          for (const href of chunk) if (!answered.has(href)) notBack(href);
        }
      }

      for (const href of Object.keys(rereadAt)) if (!(href in hrefSoids)) delete rereadAt[href];
      for (const [href, at] of Object.entries(retryAt))
        if (!(href in hrefSoids) || at <= now) delete retryAt[href];
      nextCursor.collections[col.url] = state;
    }

    if (unreadableCount > 0 || notBackCount > 0) {
      console.warn(
        `${this.names.provider} calendar: ${unreadableCount} event(s) could not be read in full and kept their rows; ` +
          `${notBackCount} event(s) due for a re-read did not come back (${failedRequests} request(s) failed) ` +
          "and will be asked for again later",
      );
    }

    const cursorStr = JSON.stringify(nextCursor);
    // Deletions FIRST, then upserts; the last record carries the cursor.
    const ordered = [...deletions, ...upserts];
    this.remember(ctx.connectionId, remembered, decided, decidedCols, ordered.length > 0 ? cursorStr : null);
    for (let i = 0; i < ordered.length; i++) {
      if (i === ordered.length - 1) ordered[i].cursor = cursorStr;
      yield ordered[i];
    }
    // A run that yields nothing leaves the stored cursor as it was; what it decided lives in this
    // process's memory (see the note above the connector).
  }

  private remember(
    connectionId: string,
    before: ConnectionMemory,
    decided: Map<string, Remembered>,
    decidedCols: Map<string, RememberedCollection>,
    emitted: string | null,
  ): void {
    const hrefs = new Map(before.hrefs);
    for (const [key, r] of decided) hrefs.set(key, r);
    // An entry is always relative to the token in the cursor this run was given, so a newer one
    // replaces an older one; a report that wrote leaves the older entry as it was (true still).
    const cols = new Map(before.cols);
    for (const [url, r] of decidedCols) cols.set(url, r);
    if (hrefs.size === 0 && cols.size === 0 && emitted == null) this.memory.delete(connectionId);
    else this.memory.set(connectionId, { emitted, hrefs, cols });
  }

  /** Map a per-occurrence raw payload → the REGISTRY `calendar` scalars (never `id`/`raw`/`attendees`). */
  normalize(rec: RawRecord): CalendarEventRow {
    const r = rec.raw as AppleEventInstanceRaw;
    return {
      source_object_id: r.source_object_id,
      summary: r.summary ?? null,
      description: r.description ?? null,
      location: r.location ?? null,
      starts_at: r.starts_at ?? null,
      ends_at: r.ends_at ?? null,
      start_tz: r.start_tz ?? null,
      all_day: r.all_day === true,
      status: r.status ?? null,
      organizer_email: r.organizer_email ?? null,
      owner_response: r.owner_response ?? null,
      is_recurring: r.is_recurring === true,
      recurrence_master_id: r.recurrence_master_id ?? null,
      original_start: r.original_start ?? null,
      original_start_tz: r.original_start_tz ?? null,
      html_link: null,
      updated_at: r.updated_at ?? null,
    };
  }

  /** Deterministic strong keys: { ical_uid: the VEVENT UID }. */
  strongKeys(rec: RawRecord): Record<string, string> {
    const r = rec.raw as AppleEventInstanceRaw | undefined;
    const uid = r?.uid;
    return uid != null && uid !== "" ? { ical_uid: String(uid) } : {};
  }

  /** Read-only (ADR 0030): CalDAV writes are a deferred follow-on. */
  async execute(): Promise<ActionResult> {
    throw new Error("IcloudCalendarConnector has no actions (calendar is read-only in V0)");
  }
}
