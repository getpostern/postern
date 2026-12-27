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
//      of the answer) is not done: it stays due and is asked for by the rule for an entry not read.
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
// read again by the rule for an entry not read (a change on the server is read when it is reported). One bad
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
// href is lost by that copy (see below); history rows (untracked) stay live. Deletions are yielded
// BEFORE upserts so a moved/recreated UID ends LIVE.
//
// ONE ID, MANY COPIES. Row ids are the UID within the connection, and one UID can be served by more
// than one calendar of the account (an invitation keeps the organizer's UID; a group calendar lists
// the same event), or by two hrefs of one calendar. Each (calendar, href) that tracks an id is a copy
// of it. Ids never change (an id change would re-id every stored event). The rule, decided over every
// calendar at the end of a run:
//   - an id is removed only when no copy tracks it any more (and a copy lost it, not only moved it to
//     history);
//   - the row shows ONE copy, and keeps showing that copy while it exists, whatever the others do: a
//     change to another copy is not written (so two copies that differ, in the person's own answer
//     for one, never take turns);
//   - a new row, or a row whose copy went: a copy read in this run first, then the calendar whose
//     address (its key) sorts first, then the href. When the shown copy goes, the row takes the
//     other copy's values as a CHANGE (an upsert, never a removal and an appearance); a copy this run
//     did not read is fetched for it, and one that cannot be fetched is owed a read (the row keeps its
//     values meanwhile).
// The cursor records which copy an id shows only for an id that more than one copy tracks; with no
// record (one copy, or a cursor from a build before this one) the one previous copy is the shown one,
// and two previous copies are chosen between once, by the rule above.
//
// HREF FORMS. A server writes one href in more than one form (relative or absolute, "@" or "%40", a
// trailing slash). Every store and every lookup uses the href's key (davHrefKey, made in dav-core and
// nowhere else); what is sent is the form the server last wrote (`sendAs`, kept only where it is not
// the key). A cursor that stored hrefs as the server wrote them is read by key, so it works as it is.
//
// AN ENTRY NOT READ (src/connectors/dav-unread.ts, the rule shared with contacts). A member the change
// report lists as changed whose body was asked for and did not come back (left out of the multiget, a
// 5xx or other non-404 status on its own entry, a 403 on its report entry) is not removed and not
// skipped: it is OWED a read, in the same cursor as the position that moved past it. A body that came
// back and cannot be read is the same case. Either way the entry has an `unread` record: it is asked
// again on the next polls, then once a day, and given up a week after its first failure (until the
// server reports a new version). The run is a success all the same: the connection stays healthy, its
// first load ends, and the count of entries not read (ctx.unreadable) is what the connection shows. A
// 404 on its own multiget entry is its removal. Its read writes every row it holds, as a changed body
// would. A run in which the server drops a large share of the bodies is a failed run (isBrokenRun).
// A reported change whose body came back and cannot be read is owed too: its rows are those of an
// older version, so the read that finally opens it writes every row, as for any change.
//
// CLAIMS (the record of changes, ADR 0042; src/changes/claim.ts; design note
// docs/specs/know-what-changed.windows.design.md, section 10). Three writes of this connector are not
// news, though rows appear or go: the window reaching a date, history arriving, and the repair. Each
// appearance and removal they make carries a claim, on evidence in hand at write time, and anything
// else is recorded. There is no claim without SyncContext.watchingSince, and none on a record that the
// change report of a collection already read lists.
// HOW AN EVENT CAME decides whether it can be history at all, and the cursor keeps it per event
// (CalCollectionState.loaded): an event first met in a FIRST READ of its collection (the first load, or
// a calendar new to the account) can be history; one a change report listed while Postern watched is
// news, and so is one a report has listed since, whatever its stamps say (a client writes them, and an
// invitation carries the organizer's). In doubt (no stored memory of how it came), news.
//   1. The next date of a known series: a re-read of an event that this copy already tracks rows of,
//      of a plain date of its rule (ExpandedResource.implied), in a run in which the collection's tag
//      did not move from before its change report to after its re-read (`stable`; no tag, not stable).
//      The body is then the one Postern last applied: every change since was listed by a report and
//      applied, or is owed. (The gate already skips a whole collection on that tag.) Whichever way the
//      event came: the agent was told of its series, or the series is history.
//   2. Loaded history: an event met in a first read whose occurrence's own updated_at (its source edit
//      time) is more than SEEN_MARGIN_MS before watching began: in that first read; in a stable re-read;
//      or in the read of an entry that first read listed and could not open (owed), when it is read.
//   3. The repair (ADR 0041): a re-read of an event a cursor from before that build tracked, in a stable
//      run. Its new rows are claimed as appearances. A row the older build stored that the read shows was
//      never a real occurrence is claimed as a removal, when every copy that lost the id lost it so.
// A takeover read (ONE ID, MANY COPIES) claims nothing: it updates a row that exists. The REGISTRY's
// calendar object has no 7-day history rule (src/core/schema.ts): these claims decide alone.
//
// THE UTC REWRITE (docs/specs/the-npm-install-behaves-as-the-container-did.md, acceptance 2). A build before
// this one read a time without a zone (an all-day date, a floating time) in the PROCESS's zone, and the npm
// install ran in the machine's zone: east of UTC it stored an all-day event on the evening before. A row is
// written again only when its event changes, so such a row stays wrong. Every collection state this build
// writes says ZONE_MARK; one without it has each event it tracks owed ONE read from the source that writes
// every row it holds, as a changed body does (`rewrite`). A row that was right is written with the same
// values, and the record of changes records nothing; a wrong row is updated to its right value, one `changed`
// entry, which no claim can silence and which is true. The read claims as a re-read does, so a new row is not
// made news by it. A key leaves the list when it is read; the mark is saved with the cursor, so it happens
// once. Rows that already left tracking (history behind the window) cannot be asked for and stay as they are.

// SECURITY (S1): ctx.secret is the ASP and ctx.username the Apple ID — both credentials, never
// logged. Every failure throws a clean `apple: …` message (dav-core masks upstream detail). The one
// log line a run may emit carries counts only (never a URL, UID, account or event text).

import ICAL from "ical.js";
import type { Connector, RawRecord, SyncContext, SyncPolicy, ActionSpec, ActionResult } from "./types.js";
import {
  type DavCollection,
  type DavConnectorNames,
  type DavCredential,
  type DavObject,
  type DavTransport,
  type DavTransportFactory,
  davHrefKey,
  getDavTransportFactory,
  ICLOUD_NAMES,
} from "./dav-core.js";
import {
  type Unread,
  clampUnread,
  failedAgain,
  isBrokenRun,
  mayAsk,
  mergeUnread,
  parseUnread,
} from "./dav-unread.js";
import { RetryableError } from "../sync/errors.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A collection state whose rows read a time without a zone as UTC (CalCollectionState.zone, THE UTC REWRITE). */
const ZONE_MARK = "utc";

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
/**
 * An event whose read wrote rows in a run that may then have failed is not read again before this (the
 * memory note). An event that could not be read follows the rule in dav-unread.ts instead.
 */
const REREAD_RETRY_MS = DAY_MS;
/** No stored "not before" time is honoured further ahead than this (a clock that was ahead, a damaged value). */
const UNREADABLE_RETRY_MS = REREAD_BATCH_DAYS * DAY_MS;
/** hrefs per re-read multiget — bounds the size of one response for a very large calendar. */
const REREAD_MULTIGET_CHUNK = 500;
/**
 * The record of changes (CLAIMS, below): an occurrence whose own source edit time is more than this
 * before Postern began to watch is loaded history. The margin is toward recording: it covers the skew
 * between the clock that wrote LAST-MODIFIED (a phone, a server) and the database clock that timed the
 * start of watching. A day is far above any skew, and the cost is a little noise for the last day.
 */
const SEEN_MARGIN_MS = DAY_MS;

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
  /** key → the href as the server last wrote it, where that is not the key: the form that is sent. */
  sendAs?: Record<string, string>;
  /**
   * Keys owed a full read: a change the server listed and did not let us read, or the copy that must
   * now be shown for an id whose shown copy went. Each is due now; its read writes every row it holds.
   */
  owed?: string[];
  /** Keys that could not be read, and when each may be asked again (dav-unread.ts). */
  unread?: Record<string, Unread>;
  /**
   * Keys whose rows a build from before ADR 0041 wrote (its cursor had no due dates), not yet read by
   * this build: their first re-read is the repair (CLAIMS). A key leaves the list when it is read.
   */
  repair?: string[];
  /**
   * ZONE_MARK when this build wrote the state: its rows read a time without a zone as UTC (timeToMs). A state
   * without it may hold rows that an earlier build stored in the machine's zone, east or west of UTC.
   */
  zone?: string;
  /**
   * Keys owed ONE read that writes every row they hold (THE UTC REWRITE in the header): set for every tracked
   * key of a state without ZONE_MARK. A key leaves the list when it is read.
   */
  rewrite?: string[];
  /**
   * Keys of the events Postern first met in a FIRST READ of this collection (the connection's first
   * load, or the first read of a calendar new to the account), and that no change report has listed
   * since: only these can be loaded history (CLAIMS). Stored as a bitmap over the sorted keys of
   * `hrefSoids` (encodeKeySet). A cursor from an earlier build has none: every event it tracks then
   * counts as met in a first read. A stored map that does not decode marks none (in doubt, news).
   */
  loaded?: string[];
}
/** A collection as it is written to the cursor: `loaded` as its bitmap. */
type StoredCollection = Omit<CalCollectionState, "loaded"> & { loaded: string };
interface CalCursor {
  collections: Record<string, CalCollectionState>;
  /**
   * id → the copy it shows (`collection url \n key`), for an id that more than one copy tracks (ONE ID,
   * MANY COPIES). An id with one copy shows that copy and needs no entry.
   */
  owners?: Record<string, string>;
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

// A TIME WITHOUT A ZONE (an all-day date, a floating time) IS READ AS UTC, as the container read it: an all-day
// event is stored at UTC midnight of its date, as Google's and Microsoft's are. ical.js `toJSDate()` reads such
// a time in the PROCESS's zone (`new Date(y, m, d)`), which on a machine east of UTC stored an all-day event on
// the evening before. `toUnixTime()` is what `toJSDate()` itself uses for every time that has a zone, and it
// reads a time without one as UTC. (The process is on UTC as well, src/utc.ts; this holds without it.)

function timeToIso(t: ICAL.Time | null | undefined): string | null {
  if (t == null) return null;
  try {
    const ms = timeToMs(t);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch {
    return null;
  }
}

/** Epoch ms of an ICAL.Time (NaN when it has none). May throw: callers decide what a throw costs. */
function timeToMs(t: ICAL.Time | null | undefined): number {
  if (t == null) return NaN;
  return t.toUnixTime() * 1000;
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
  /**
   * The ids of `records` that are plain dates of their series' rule: not a moved or edited occurrence
   * (an override), not an extra date (RDATE). What a known series implies, whatever the window shows of
   * it; the record of changes may call such a date's arrival in the window no news (see CLAIMS).
   */
  implied: string[];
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
    implied: [],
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
function produce(c: ExpandContext, raw: AppleEventInstanceRaw, startMs: number): boolean {
  const id = raw.source_object_id;
  if (c.rows < c.limits.maxRows) c.rows++;
  else if (!c.held.has(id)) {
    leaveOut(c, startMs);
    return false;
  }
  c.out.records.push({ object: "calendar_event", externalId: id, raw });
  c.out.soids.push(id);
  c.out.track.push(id);
  c.decided.add(id);
  return true;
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
  // The extra dates (RDATE) of the series, by instant: such a date is not implied by the rule.
  const extraMs = new Set<number>();
  for (const prop of masterComp.getAllProperties("rdate")) {
    for (const v of safe(() => prop.getValues()) ?? []) {
      const ms = safe(() => timeToMs(v instanceof ICAL.Period ? v.start : (v as ICAL.Time)));
      if (ms != null && Number.isFinite(ms)) extraMs.add(ms);
    }
  }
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
        const wrote = produce(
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
        // A plain date of the rule: its details are the series' own, and the rule (not an RDATE) gave it.
        if (wrote && item === masterEv && !extraMs.has(slotMs)) c.out.implied.push(soid);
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
    // Register the resource's embedded VTIMEZONEs so a time's TZID resolves to its offsets.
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
      implied: [],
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

/**
 * Read a stored cursor. Every href in it is read as its key (davHrefKey), so a cursor from a build
 * that stored hrefs as the server wrote them works as it is: two forms of one href become one entry
 * with the ids of both, and the server's form, where it is not the key, is kept to send.
 */
function parseCursor(cursor: string | undefined): CalCursor {
  const empty: CalCursor = { collections: {} };
  if (!cursor) return empty;
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (isPlainObject(parsed) && isPlainObject(parsed.collections)) {
      const out: CalCursor = { collections: {} };
      for (const [url, v] of Object.entries(parsed.collections)) {
        if (isPlainObject(v)) out.collections[url] = parseCollection(url, v);
      }
      if (isPlainObject(parsed.owners)) out.owners = sanitizeStrings(parsed.owners);
      return out;
    }
  } catch {
    // garbled cursor → fresh full sync
  }
  return empty;
}

function parseCollection(url: string, o: Record<string, unknown>): CalCollectionState {
  const sendAs = isPlainObject(o.sendAs) ? sanitizeStrings(o.sendAs) : {};
  const keyOf = (href: string): string => {
    const key = davHrefKey(href, url);
    if (key !== href && !(key in sendAs)) sendAs[key] = href;
    return key;
  };
  const hrefSoids: Record<string, string[]> = {};
  for (const [href, soids] of Object.entries(isPlainObject(o.hrefSoids) ? sanitizeHrefSoids(o.hrefSoids) : {})) {
    const key = keyOf(href);
    hrefSoids[key] = key in hrefSoids ? [...new Set([...hrefSoids[key], ...soids])] : soids;
  }
  /** Two forms of one href: the earlier time wins (due sooner, held back less). */
  const byKey = (m: Record<string, number>): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [href, at] of Object.entries(m)) {
      const key = keyOf(href);
      out[key] = key in out ? Math.min(out[key], at) : at;
    }
    return out;
  };
  const owed = Array.isArray(o.owed) ? o.owed.filter((x): x is string => typeof x === "string") : [];
  const repair = Array.isArray(o.repair) ? o.repair.filter((x): x is string => typeof x === "string") : [];
  const rewrite = Array.isArray(o.rewrite) ? o.rewrite.filter((x): x is string => typeof x === "string") : [];
  const unread: Record<string, Unread> = {};
  for (const [href, v] of Object.entries(isPlainObject(o.unread) ? o.unread : {})) {
    const u = parseUnread(v);
    if (u == null) continue;
    const key = keyOf(href);
    unread[key] = mergeUnread(unread[key], u);
  }
  return {
    syncToken: typeof o.syncToken === "string" ? o.syncToken : null,
    ctag: typeof o.ctag === "string" ? o.ctag : null,
    hrefSoids,
    // Absent in a cursor from an older build → null → every repeating event is due once.
    rereadAt: isPlainObject(o.rereadAt) ? byKey(sanitizeRereadAt(o.rereadAt)) : null,
    retryAt: isPlainObject(o.retryAt) ? byKey(sanitizeRetryAt(o.retryAt)) : {},
    readAt: typeof o.readAt === "number" && Number.isFinite(o.readAt) ? o.readAt : null,
    sendAs,
    owed: [...new Set(owed.map(keyOf))],
    unread,
    repair: [...new Set(repair.map(keyOf))],
    ...(typeof o.zone === "string" ? { zone: o.zone } : {}),
    rewrite: [...new Set(rewrite.map(keyOf))],
    // A cursor from an earlier build does not say how its events came: each counts as met in a first read.
    loaded: !Object.hasOwn(o, "loaded")
      ? Object.keys(hrefSoids)
      : typeof o.loaded === "string"
        ? decodeKeySet(o.loaded, Object.keys(hrefSoids))
        : [],
  };
}

/**
 * A subset of `keys` as `<count>:<base64 bitmap>`, one bit per key in sorted order: about one byte per
 * eight events, where a list of the keys would cost each key's length again. Exported for the tests.
 */
export function encodeKeySet(keys: readonly string[], set: ReadonlySet<string>): string {
  const sorted = [...keys].sort();
  const bytes = new Uint8Array(Math.ceil(sorted.length / 8));
  sorted.forEach((k, i) => {
    if (set.has(k)) bytes[i >> 3] |= 1 << (i & 7);
  });
  return `${sorted.length}:${Buffer.from(bytes).toString("base64")}`;
}

/** The keys an encodeKeySet value marks among `keys`; none when it was made for another set of keys or is damaged. */
export function decodeKeySet(value: string, keys: readonly string[]): string[] {
  const m = /^(\d+):([A-Za-z0-9+/]*={0,2})$/.exec(value);
  const sorted = [...keys].sort();
  if (!m || Number(m[1]) !== sorted.length) return [];
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length !== Math.ceil(sorted.length / 8)) return [];
  return sorted.filter((_k, i) => (bytes[i >> 3] & (1 << (i & 7))) !== 0);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

function sanitizeStrings(m: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m)) if (typeof v === "string") out[k] = v;
  return out;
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

/** Give the event loop a turn now and then while opening many events, so reads stay responsive. */
function makeBreather(sliceMs = 25): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < sliceMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = performance.now();
  };
}

function addTo<K, V>(m: Map<K, Set<V>>, k: K, v: V): void {
  const s = m.get(k);
  if (s == null) m.set(k, new Set([v]));
  else s.add(v);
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
//   - a removal (a 404 in the report, or an event a full read does not list) that wrote nothing: that
//     the href is gone. A removal that wrote is NOT remembered: if its run failed, the next run must
//     find the href still tracked, so that it writes the removal again;
//   - a change report whose changes wrote nothing: the sync-token and ctag it moved to (only from the
//     token it was read with), so the same unreadable change is not fetched and opened every poll;
//   - which copy an id shows, when that was decided without writing anything.
// After a restart this memory is empty and the cursor alone decides: at most one repeat.

type Remembered =
  | {
      kind: "state";
      soids: string[];
      rereadAt: number | null;
      retryAt: number | null;
      owed: boolean;
      unread: Unread | null;
      /** Still owed the repair (CLAIMS): nothing of this build has read it yet. */
      repair: boolean;
      /** Still owed the UTC rewrite (CalCollectionState.rewrite). */
      rewrite: boolean;
      /** Met in a first read, and listed by no change report since (CalCollectionState.loaded). */
      loaded: boolean;
    }
  | { kind: "retry"; notBefore: number }
  /** The href is gone, and its removal wrote nothing. */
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
  /** A copy (`${collection key}\n${href key}`) → what a recent run decided for it. */
  hrefs: Map<string, Remembered>;
  /** collection key → the change report a recent run consumed without writing anything. */
  cols: Map<string, RememberedCollection>;
  /** id → the copy it shows (null: none recorded), decided by a run that wrote nothing for the id. */
  owners: Map<string, string | null>;
}

/** A copy of an event: `${collection key}\n${href key}`. Sorting these sorts by calendar, then by href. */
const memKey = (collectionUrl: string, key: string) => `${collectionUrl}\n${key}`;
const splitMemKey = (copy: string): [string, string] => {
  const i = copy.indexOf("\n");
  return [copy.slice(0, i), copy.slice(i + 1)];
};

/** One collection's work in one run. */
interface CollectionRun {
  col: DavCollection;
  /** The collection's key (davHrefKey of its URL): what a copy and this process's memory name it by. */
  colKey: string;
  stored: CalCollectionState;
  state: CalCollectionState & {
    rereadAt: Record<string, number>;
    sendAs: Record<string, string>;
    unread: Record<string, Unread>;
  };
  owed: Set<string>;
  /** Keys that were failing when this run began (they never count towards a broken run). */
  failingAtStart: Set<string>;
  /** Keys this run read, or tried to read (not tried again in this run). */
  read: Set<string>;
  /** Copies the change report touched (null: the gate skipped the report). */
  reportCopies: Set<string> | null;
  /** Keys owed the repair (CalCollectionState.repair). */
  repair: Set<string>;
  /** Keys owed the UTC rewrite (CalCollectionState.rewrite). */
  rewrite: Set<string>;
  /** The stored cursor has no state for the collection: this is its first read (CLAIMS). */
  firstRead: boolean;
  /** Keys met in a first read and listed by no report since (CalCollectionState.loaded). */
  loaded: Set<string>;
  /** The collection's tag as this run began to read it (before its change report), or null. */
  startCtag: string | null;
  /** A re-read in this run made a claim that holds only if the collection did not change meanwhile. */
  wantsStable: boolean;
  /** The tag read after the re-read is `startCtag`: nothing in the collection changed during the run. */
  stable: boolean;
}

/**
 * What one read made for one id: the row, whether it must be written even if nothing moves, and on
 * what evidence its appearance would not be news (CLAIMS): `loaded` holds by itself, `stable` only when
 * the collection did not change during the run; null, never.
 */
interface Produced {
  rec: RawRecord;
  mustWrite: boolean;
  basis: "loaded" | "stable" | null;
}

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
    // The record of changes: see CLAIMS in the header for the evidence behind each.
    claims: {
      calendar_event: {
        appeared:
          "the window reached a plain date of a series this calendar holds and that did not change; or an " +
          "event Postern first met in a first read of its calendar was last changed at the source a day or " +
          "more before Postern began to watch; or the one-time repair of rows an older build stored with wrong dates",
        removed:
          "the one-time repair: the row an older build stored was never a real occurrence of the series, and " +
          "the calendar did not change during the run",
      },
    },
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
    const none: ConnectionMemory = { emitted: null, hrefs: new Map(), cols: new Map(), owners: new Map() };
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
   * diff, then a re-read of the tracked events that are due (see RE-READ in the header). Then, over
   * every collection at once, which copy each id shows (ONE ID, MANY COPIES). Deletions are yielded
   * BEFORE upserts (a moved/recreated UID ends live); the final cursor rides the LAST yielded record.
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
    // The record of changes (CLAIMS): no anchor, no claim. Compared at day scale, so the milliseconds
    // a Date keeps are enough.
    const watching = ctx.watchingSince instanceof Date ? ctx.watchingSince.getTime() : NaN;
    const claimsOn = Number.isFinite(watching);
    const seenBefore = watching - SEEN_MARGIN_MS;

    const prior = parseCursor(ctx.cursor);
    const remembered = this.recall(ctx.connectionId, ctx.cursor, Object.keys(prior.collections).length === 0);
    const decided = new Map<string, Remembered>(); // this run's outcome per copy

    const collections = await transport.discover("caldav");
    const breathe = makeBreather();
    let unreadableCount = 0;
    let notBackCount = 0;
    let failedRequests = 0;
    // The broken-run line (dav-unread.ts): the changed bodies a change report asked for, and those not
    // back, among entries not failing before. Only changes count: a re-read of unchanged events that
    // fails never holds back the changes of the same run (its entries follow the rule instead).
    let freshAsked = 0;
    let freshNotBack = 0;
    const unfinished: string[] = []; // why this run is not a plain success (no data in the words)

    const owners = new Map(Object.entries(prior.owners ?? {}));
    for (const [soid, owner] of remembered.owners) {
      if (owner == null) owners.delete(soid);
      else owners.set(soid, owner);
    }
    const produced = new Map<string, Map<string, Produced>>(); // id → copy → what its read made
    const lostBy = new Map<string, Set<string>>(); // id → the copies that lost it in this run
    const quietLoss = new Map<string, Set<string>>(); // id → the copies that lost it in a repair read (CLAIMS)
    const readOutcomes = new Map<string, { soids: string[]; rereadAt: number | null }>();
    const removals = new Set<string>(); // copies whose href is gone

    // 1. Every collection's state as this run begins: the cursor, then what this process remembers.
    const runs: CollectionRun[] = collections.map((col) => {
      // A collection is found in the cursor by its key too, so another form of its URL (or another
      // partition host for the same path) is the same collection.
      const colKey = davHrefKey(col.url, col.url);
      const storedAs =
        col.url in prior.collections
          ? col.url
          : Object.keys(prior.collections).find((u) => davHrefKey(u, u) === colKey);
      const stored: CalCollectionState = (storedAs != null ? prior.collections[storedAs] : undefined) ?? {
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
      const sendAs: Record<string, string> = { ...(stored.sendAs ?? {}) };
      const owed = new Set(stored.owed ?? []);
      const repair = new Set(stored.repair ?? []);
      const rewrite = new Set(stored.rewrite ?? []);
      const loaded = new Set(stored.loaded ?? []);
      const unread: Record<string, Unread> = {};
      for (const [key, u] of Object.entries(stored.unread ?? {})) unread[key] = clampUnread(u, now);
      const state = { ...stored, hrefSoids, rereadAt, retryAt, sendAs, unread, readAt: now };
      const movedOn = remembered.cols.get(colKey);
      // What Postern knows of a collection is what it STORED: with or without a restart since the last
      // run, a collection the saved cursor does not hold is read for the first time.
      const firstRead = storedAs == null;
      if (movedOn != null && movedOn.from === stored.syncToken) {
        state.syncToken = movedOn.syncToken;
        state.ctag = movedOn.ctag;
      }
      // A retry time is never more than a week ahead when written; one further out (a clock that was
      // ahead, a damaged value) holds nothing back.
      for (const [key, at] of Object.entries(retryAt)) if (at > now + UNREADABLE_RETRY_MS) delete retryAt[key];

      // A cursor from an older build (no due dates) or one written by a clock ahead of this one: every
      // event whose rows depend on the window is read once against today's window.
      const clockWentBack = stored.readAt != null && stored.readAt > now + DAY_MS;
      if (stored.syncToken != null && (stored.rereadAt == null || clockWentBack)) {
        for (const [key, soids] of Object.entries(hrefSoids)) {
          if (!mayRepeat(soids)) continue;
          rereadAt[key] = 0;
          // Rows an older build wrote: this build's first read of them is the repair (CLAIMS).
          if (stored.rereadAt == null && soids.length > 0) repair.add(key);
        }
      }
      // THE UTC REWRITE: a state that an earlier build wrote may hold rows of a time without a zone stored in
      // the machine's zone. Every event it tracks is owed one read that writes all of its rows (see the header).
      if (storedAs != null && stored.zone !== ZONE_MARK) for (const key of Object.keys(hrefSoids)) rewrite.add(key);
      // What this process decided after the cursor it was given was written (see the memory note).
      for (const [copy, r] of remembered.hrefs) {
        const [url, key] = splitMemKey(copy);
        if (url !== colKey) continue;
        if (r.kind === "state") {
          hrefSoids[key] = r.soids;
          if (r.rereadAt == null) delete rereadAt[key];
          else rereadAt[key] = r.rereadAt;
          if (r.retryAt == null) delete retryAt[key];
          else retryAt[key] = r.retryAt;
          if (r.owed) owed.add(key);
          else owed.delete(key);
          if (r.unread != null) unread[key] = r.unread;
          else delete unread[key];
          if (r.repair) repair.add(key);
          else repair.delete(key);
          if (r.rewrite) rewrite.add(key);
          else rewrite.delete(key);
          if (r.loaded) loaded.add(key);
          else loaded.delete(key);
        } else if (r.kind === "removed") {
          delete hrefSoids[key];
          delete rereadAt[key];
          delete retryAt[key];
          delete sendAs[key];
          delete unread[key];
          owed.delete(key);
          repair.delete(key);
          rewrite.delete(key);
          loaded.delete(key);
        } else if (key in hrefSoids) {
          retryAt[key] = Math.max(retryAt[key] ?? 0, r.notBefore);
        }
      }
      // An event owed a read is due now (unless it is waiting out a retry); so is one owed the UTC rewrite.
      for (const key of owed) {
        if (key in hrefSoids) rereadAt[key] = Math.min(rereadAt[key] ?? now, now);
        else owed.delete(key);
      }
      for (const key of rewrite) {
        if (key in hrefSoids) rereadAt[key] = Math.min(rereadAt[key] ?? now, now);
        else rewrite.delete(key);
      }
      const failingAtStart = new Set(Object.keys(unread));
      return {
        col,
        colKey,
        stored,
        state,
        owed,
        failingAtStart,
        read: new Set<string>(),
        reportCopies: null,
        repair,
        rewrite,
        firstRead,
        loaded,
        startCtag: null,
        wantsStable: false,
        stable: false,
      };
    });
    const runByUrl = new Map(runs.map((r) => [r.colKey, r]));

    /** Every id → the copies that track it, across all collections. */
    const holdersOf = (): Map<string, string[]> => {
      const m = new Map<string, string[]>();
      for (const run of runs) {
        for (const [key, soids] of Object.entries(run.state.hrefSoids)) {
          const copy = memKey(run.colKey, key);
          for (const soid of soids) {
            const l = m.get(soid);
            if (l == null) m.set(soid, [copy]);
            else if (l[l.length - 1] !== copy) l.push(copy);
          }
        }
      }
      return m;
    };
    const prevHolders = holdersOf();

    /** The key of an href the server wrote; its form is kept to send when it is not the key. */
    const keyOf = (run: CollectionRun, href: string): string => {
      const key = davHrefKey(href, run.col.url);
      if (key === href) delete run.state.sendAs[key];
      else run.state.sendAs[key] = href;
      return key;
    };
    const sendForm = (run: CollectionRun, key: string) => run.state.sendAs[key] ?? key;
    /** May this key be asked for now? Not while it waits out a retry, and not once it is given up. */
    const askable = (run: CollectionRun, key: string) =>
      (run.state.retryAt[key] ?? 0) <= now && mayAsk(run.state.unread[key], now);
    /** One more failed try for this key (dav-unread.ts). */
    const failed = (run: CollectionRun, key: string): Unread => {
      const u = failedAgain(run.state.unread[key], now);
      run.state.unread[key] = u;
      return u;
    };
    /** What a copy's state is now, for this process's memory. */
    const stateOf = (run: CollectionRun, key: string, owed = run.owed.has(key)): Remembered => ({
      kind: "state",
      soids: run.state.hrefSoids[key] ?? [],
      rereadAt: run.state.rereadAt[key] ?? null,
      retryAt: run.state.retryAt[key] ?? null,
      owed,
      unread: run.state.unread[key] ?? null,
      repair: run.repair.has(key),
      rewrite: run.rewrite.has(key),
      loaded: run.loaded.has(key),
    });

    /**
     * Opens one body and records what it makes; which copy is written is decided later. `changed`: the
     * change report listed it. `takeover`: read only to show this copy of an id whose shown copy went.
     */
    const apply = (run: CollectionRun, key: string, body: string, changed: boolean, takeover = false): void => {
      const { state, owed } = run;
      const copy = memKey(run.colKey, key);
      run.read.add(key);
      const held = state.hrefSoids[key] ?? [];
      const x = expandCalendarObject(body, windowStart, windowEnd, selfEmail, {
        held,
        limits: this.limits,
      });
      if (!x.readable) {
        // "We could not read it" is not "the source has none": nothing it holds is touched, and it
        // is read again by the rule for an entry not read (an event with no rows yet is tracked with
        // none). Owed before or not, it is the same case.
        unreadableCount++;
        state.hrefSoids[key] = held;
        state.rereadAt[key] = Math.min(state.rereadAt[key] ?? now, now);
        // A reported change that cannot be read is owed: the rows it holds are an older version's.
        if (changed) owed.add(key);
        failed(run, key);
        decided.set(copy, stateOf(run, key));
        return;
      }
      // A changed body, or one owed a full read, rewrites every row; an unchanged body re-read writes
      // only the rows it did not hold. One owed the UTC rewrite writes every row too, and claims as a re-read.
      const owedRead = owed.has(key);
      const writeAll = changed || owedRead || run.rewrite.has(key);
      const heldSet = new Set(held);
      // CLAIMS: on what evidence a new row's appearance here is not news. Only an event met in a first
      // read can be history; one a report brought is news, but for the next plain dates of its series.
      const reread = claimsOn && !changed && !owedRead && !takeover;
      const lateRead = claimsOn && !changed && owedRead && !takeover;
      const repairRead = reread && run.repair.has(key);
      const historyRead = claimsOn && changed && run.firstRead && !owedRead && !takeover;
      const metFirst = run.loaded.has(key);
      const implied = new Set(x.implied);
      /** The source last changed it a margin before watching began (no usable time: not history). */
      const oldStamp = (rec: RawRecord): boolean => {
        const ms = Date.parse((rec.raw as AppleEventInstanceRaw).updated_at ?? "");
        return Number.isFinite(ms) && ms < seenBefore;
      };
      const basisOf = (rec: RawRecord): Produced["basis"] => {
        if (heldSet.has(rec.externalId)) return null; // this copy holds its row: it is rewritten, never appears
        if (historyRead) return oldStamp(rec) ? "loaded" : null;
        // Owed since a first read listed it and its body did not come back: still that first read.
        if (lateRead) return metFirst && oldStamp(rec) ? "stable" : null;
        if (!reread) return null;
        if (repairRead || (held.length > 0 && implied.has(rec.externalId))) return "stable";
        return metFirst && oldStamp(rec) ? "stable" : null;
      };
      for (const id of x.gone) {
        addTo(lostBy, id, copy);
        if (repairRead) addTo(quietLoss, id, copy);
      }
      if (repairRead && x.gone.length > 0) run.wantsStable = true;
      for (const rec of x.records) {
        const id = rec.externalId;
        let m = produced.get(id);
        if (m == null) produced.set(id, (m = new Map()));
        const basis = basisOf(rec);
        if (basis === "stable") run.wantsStable = true;
        m.set(copy, { rec, mustWrite: writeAll || !heldSet.has(id), basis });
      }
      run.repair.delete(key);
      run.rewrite.delete(key);
      state.hrefSoids[key] = x.track;
      delete state.retryAt[key];
      delete state.unread[key];
      owed.delete(key);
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
      if (due == null) delete state.rereadAt[key];
      else state.rereadAt[key] = due;
      readOutcomes.set(copy, { soids: x.track, rereadAt: due });
    };
    // Asked for and not received: still due (its due date stands), and asked again by the rule for an
    // entry not read (the next polls first).
    const notBack = (run: CollectionRun, key: string) => {
      notBackCount++;
      run.read.add(key);
      failed(run, key);
      decided.set(memKey(run.colKey, key), stateOf(run, key));
    };
    /** The source removed the href: every id it tracks is lost by this copy. */
    const dropHref = (run: CollectionRun, key: string) => {
      const copy = memKey(run.colKey, key);
      for (const soid of run.state.hrefSoids[key] ?? []) addTo(lostBy, soid, copy);
      delete run.state.hrefSoids[key];
      delete run.state.rereadAt[key];
      delete run.state.retryAt[key];
      delete run.state.sendAs[key];
      delete run.state.unread[key];
      run.owed.delete(key);
      run.repair.delete(key);
      run.rewrite.delete(key);
      run.loaded.delete(key);
      removals.add(copy);
      run.reportCopies?.add(copy);
    };
    /** Fetch these keys' bodies (a multiget per chunk) and open them as unchanged reads. */
    const fetchBodies = async (run: CollectionRun, keys: string[], takeover = false): Promise<boolean> => {
      for (let i = 0; i < keys.length; i += REREAD_MULTIGET_CHUNK) {
        const chunk = keys.slice(i, i + REREAD_MULTIGET_CHUNK);
        let got: DavObject[];
        try {
          got = await transport.multiget("caldav", run.col.url, chunk.map((k) => sendForm(run, k)));
        } catch {
          // Nothing in this request came back. Ask again later, not on every poll.
          failedRequests++;
          for (const k of chunk) notBack(run, k);
          return false;
        }
        const asked = new Set(chunk);
        const answered = new Set<string>();
        for (const obj of got) {
          const key = davHrefKey(obj.href, run.col.url);
          if (!asked.has(key) || answered.has(key)) continue;
          answered.add(key);
          apply(run, key, obj.body, false, takeover);
          await breathe();
        }
        // An event the answer left out is not deleted (only the change report says that) and not done.
        for (const k of chunk) if (!answered.has(k)) notBack(run, k);
      }
      return true;
    };

    // 2. Per collection: the gate, the change report, the re-read.
    for (const run of runs) {
      const { col, state } = run;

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
      run.startCtag = liveCtag;

      if (changed) {
        const from = state.syncToken;
        run.reportCopies = new Set();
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
        run.startCtag = ctagBefore;
        const res = await transport.syncCollection(col.url, from, "caldav");

        // A read from the start (no token, or a token the server refused) lists every member and no
        // removal. An event tracked here that it does not list was removed meanwhile: it is removed as
        // a 404 in a report would remove it. A read that lists nothing at all while events are tracked
        // removes them only when a second, different request (the listing) agrees. When the listing
        // disagrees, the answer is not trusted: nothing is removed, no position is kept, and the next
        // poll reads this calendar from the start again (the other calendars go on as usual).
        let trusted = true;
        if (res.fullRead === true && res.members != null) {
          const listed = new Set(res.members.map((h) => keyOf(run, h)));
          const tracked = Object.keys(state.hrefSoids);
          if (listed.size === 0 && tracked.length > 0) {
            const listing = await transport.listEtags(col.url, "caldav");
            trusted = listing.length === 0;
          }
          if (trusted) {
            for (const key of tracked) if (!listed.has(key)) dropHref(run, key);
          } else {
            unfinished.push("a calendar answered a full read with no events while it lists events; nothing was removed");
          }
        }

        // Removed hrefs (404-in-report) → every id that href tracks is lost by this copy.
        for (const href of res.deletions) dropHref(run, keyOf(run, href));

        // A change report lists a new version of an entry: one that was failing starts its tries
        // afresh (a read from the start lists every member, so it is no new version).
        const newVersion = (key: string) => {
          if (res.fullRead !== true) delete state.unread[key];
        };
        // How each listed event came (CLAIMS): in a first read, it is met there; otherwise the server
        // listed it while Postern watched, so it is news, unless a read from the start lists an event
        // Postern already tracks (that is no change), which keeps what it had.
        const arrived = (key: string) => {
          if (run.firstRead) run.loaded.add(key);
          else if (res.fullRead !== true || !(key in state.hrefSoids)) run.loaded.delete(key);
        };
        for (const obj of res.changed as DavObject[]) {
          if (!run.failingAtStart.has(keyOf(run, obj.href))) freshAsked++;
        }
        for (const href of res.unread ?? []) {
          if (!run.failingAtStart.has(keyOf(run, href))) freshAsked++;
        }

        // Changed objects → expand + diff against the ids that href tracks.
        for (const obj of res.changed as DavObject[]) {
          const key = keyOf(run, obj.href);
          newVersion(key);
          arrived(key);
          apply(run, key, obj.body, true);
          run.reportCopies.add(memKey(run.colKey, key));
          await breathe();
        }

        // Changed members whose body did not come back (or whose entry was refused): not removed, not
        // read. They are owed a full read, asked for by the rule for an entry not read (dav-unread.ts),
        // and counted until they are read. The position moves with that list in the same cursor, so
        // the change is never skipped.
        for (const href of res.unread ?? []) {
          const key = keyOf(run, href);
          if (run.read.has(key)) continue;
          run.read.add(key);
          arrived(key);
          state.hrefSoids[key] ??= [];
          run.owed.add(key);
          state.rereadAt[key] = Math.min(state.rereadAt[key] ?? now, now);
          delete state.retryAt[key];
          newVersion(key);
          if (!run.failingAtStart.has(key)) freshNotBack++;
          failed(run, key);
          decided.set(memKey(run.colKey, key), stateOf(run, key, true));
        }

        // A position the server refused is never stored back: a full read with no new token starts
        // from the beginning again.
        state.syncToken = trusted ? res.nextToken || (res.fullRead === true ? null : from) : null;
        state.ctag = trusted ? (ctagBefore ?? col.ctag) : null;
      }

      // The re-read: only events that can gain an occurrence are ever due (and those owed a read).
      // When one is, take every event due within the batch span, most urgent first — except one
      // still waiting out a retry.
      const pending = Object.keys(state.rereadAt).filter(
        (k) => k in state.hrefSoids && !run.read.has(k) && askable(run, k),
      );
      if (pending.some((k) => state.rereadAt[k] <= now)) {
        const batch = pending
          .filter((k) => state.rereadAt[k] <= now + REREAD_BATCH_DAYS * DAY_MS)
          .sort((a, b) => state.rereadAt[a] - state.rereadAt[b]);
        // A failed request ends this collection's re-read; the rest stays due for the next poll.
        await fetchBodies(run, batch);
      }
      // A claim of the re-read holds only if nothing in the collection changed while it ran (CLAIMS): its
      // tag is read again, once, and only when such a claim was made.
      if (run.wantsStable) {
        let after: string | null = null;
        try {
          after = await transport.fetchCtag(col.url, "caldav");
        } catch {
          after = null;
        }
        run.stable = run.startCtag != null && after != null && after === run.startCtag;
      }
    }

    // 3. Which copy each id this run touched shows, over every collection (ONE ID, MANY COPIES).
    const hrefExists = (copy: string): boolean => {
      const [url, key] = splitMemKey(copy);
      const run = runByUrl.get(url);
      return run != null && key in run.state.hrefSoids;
    };
    /** Does this copy's read evidence hold now (CLAIMS)? `stable` needs the collection's tag to have held. */
    const holds = (copy: string, basis: Produced["basis"]): boolean =>
      basis === "loaded" || (basis === "stable" && runByUrl.get(splitMemKey(copy)[0])?.stable === true);
    const resolve = (holders: Map<string, string[]>) => {
      const tombs: string[] = [];
      const quietTombs = new Set<string>(); // tombs every losing copy lost in a repair read (CLAIMS)
      const writes: RawRecord[] = [];
      const needBody = new Set<string>(); // copies whose body this run must read to show them
      const wroteBy = new Set<string>(); // copies a written row or removal came from
      const quiet = new Map<string, string | null>(); // ids decided with nothing written → owner
      const nextOwners = new Map<string, string | null>();
      const touched = new Set([...produced.keys(), ...lostBy.keys()]);
      for (const soid of touched) {
        const hs = holders.get(soid) ?? [];
        const before = prevHolders.get(soid) ?? [];
        const prev = owners.get(soid) ?? (before.length === 1 ? before[0] : undefined);
        const losers = lostBy.get(soid);
        // The shown copy no longer tracks the id but its href is there and did not lose it: the
        // occurrence went behind the window there (history). Its row stays as it is.
        const wentToHistory =
          prev != null && !hs.includes(prev) && hrefExists(prev) && !(losers?.has(prev) ?? false);
        if (hs.length === 0) {
          if (losers != null && !wentToHistory) {
            tombs.push(soid);
            const ql = quietLoss.get(soid);
            if ([...losers].every((c) => (ql?.has(c) ?? false) && holds(c, "stable"))) quietTombs.add(soid);
            for (const c of losers) wroteBy.add(c);
          } else quiet.set(soid, null);
          nextOwners.set(soid, null);
          continue;
        }
        const prods = produced.get(soid);
        let owner: string;
        // The shown copy stays shown while it tracks the id, and while it keeps it as history.
        if (prev != null && (hs.includes(prev) || wentToHistory)) owner = prev;
        else {
          // A new row, or a row whose copy went: a copy read in this run first, then the calendar
          // whose address sorts first, then the href.
          const readNow = hs.filter((c) => prods?.has(c));
          owner = [...(readNow.length > 0 ? readNow : hs)].sort()[0];
        }
        const needsValues = owner !== prev && !wentToHistory;
        const p = prods?.get(owner);
        let wrote = false;
        if (p != null && (p.mustWrite || needsValues)) {
          writes.push(holds(owner, p.basis) ? { ...p.rec, claim: "appeared" } : p.rec);
          wroteBy.add(owner);
          for (const c of losers ?? []) wroteBy.add(c);
          wrote = true;
        } else if (p == null && needsValues) {
          needBody.add(owner);
        }
        const recorded = !hs.includes(owner) || hs.length >= 2 ? owner : null;
        nextOwners.set(soid, recorded);
        if (!wrote) quiet.set(soid, recorded);
      }
      return { tombs, quietTombs, writes, needBody, wroteBy, quiet, nextOwners };
    };

    let out = resolve(holdersOf());
    if (out.needBody.size > 0) {
      // A row whose copy went takes another copy's values as a change: read the copies it needs that
      // this run has not read, then decide again.
      const byRun = new Map<CollectionRun, string[]>();
      for (const copy of out.needBody) {
        const [url, key] = splitMemKey(copy);
        const run = runByUrl.get(url);
        if (run == null || run.read.has(key) || !askable(run, key)) continue;
        byRun.set(run, [...(byRun.get(run) ?? []), key]);
      }
      for (const [run, keys] of byRun) await fetchBodies(run, keys, true);
      out = resolve(holdersOf());
    }
    // A copy that must be shown and could not be read: the row keeps the values it has (never
    // removed while a copy is there), and that copy is owed a full read.
    for (const copy of out.needBody) {
      const [url, key] = splitMemKey(copy);
      const run = runByUrl.get(url);
      if (run == null || !(key in run.state.hrefSoids)) continue;
      run.owed.add(key);
      run.state.rereadAt[key] = Math.min(run.state.rereadAt[key] ?? now, now);
      decided.set(copy, stateOf(run, key, true));
    }

    // 4. What each copy decided, now that it is known whether it wrote (see the memory note).
    for (const [copy, r] of readOutcomes) {
      const [url, key] = splitMemKey(copy);
      decided.set(
        copy,
        out.wroteBy.has(copy)
          ? { kind: "retry", notBefore: now + REREAD_RETRY_MS }
          : {
              kind: "state",
              soids: r.soids,
              rereadAt: r.rereadAt,
              retryAt: null,
              owed: runByUrl.get(url)?.owed.has(key) ?? false,
              unread: null,
              repair: runByUrl.get(url)?.repair.has(key) ?? false,
              rewrite: runByUrl.get(url)?.rewrite.has(key) ?? false,
              loaded: runByUrl.get(url)?.loaded.has(key) ?? false,
            },
      );
    }
    for (const copy of removals) {
      if (out.wroteBy.has(copy)) decided.delete(copy);
      else decided.set(copy, { kind: "removed" });
    }
    const decidedCols = new Map<string, RememberedCollection>();
    for (const run of runs) {
      if (run.reportCopies == null || [...run.reportCopies].some((c) => out.wroteBy.has(c))) continue;
      decidedCols.set(run.colKey, { from: run.stored.syncToken, syncToken: run.state.syncToken, ctag: run.state.ctag });
    }

    // 5. The next cursor.
    const holders = holdersOf();
    const nextCursor: Omit<CalCursor, "collections"> & { collections: Record<string, StoredCollection> } = {
      collections: {},
    };
    let unreadCount = 0;
    for (const run of runs) {
      const s = run.state;
      for (const k of Object.keys(s.rereadAt)) if (!(k in s.hrefSoids)) delete s.rereadAt[k];
      for (const [k, at] of Object.entries(s.retryAt)) if (!(k in s.hrefSoids) || at <= now) delete s.retryAt[k];
      for (const k of Object.keys(s.sendAs)) if (!(k in s.hrefSoids)) delete s.sendAs[k];
      for (const k of Object.keys(s.unread)) if (!(k in s.hrefSoids)) delete s.unread[k];
      for (const k of run.owed) if (!(k in s.hrefSoids)) run.owed.delete(k);
      for (const k of run.repair) if (!(k in s.hrefSoids)) run.repair.delete(k);
      for (const k of run.rewrite) if (!(k in s.hrefSoids)) run.rewrite.delete(k);
      unreadCount += Object.keys(s.unread).length;
      const entry: StoredCollection = {
        syncToken: s.syncToken,
        ctag: s.ctag,
        hrefSoids: s.hrefSoids,
        rereadAt: s.rereadAt,
        retryAt: s.retryAt,
        readAt: now,
        // Always written, an empty set too: its absence means a cursor from an earlier build.
        loaded: encodeKeySet(Object.keys(s.hrefSoids), run.loaded),
        // Always written: its absence means rows that may be in an earlier build's zone (THE UTC REWRITE).
        zone: ZONE_MARK,
      };
      if (Object.keys(s.sendAs).length > 0) entry.sendAs = s.sendAs;
      if (run.owed.size > 0) entry.owed = [...run.owed];
      if (run.repair.size > 0) entry.repair = [...run.repair];
      if (run.rewrite.size > 0) entry.rewrite = [...run.rewrite];
      if (Object.keys(s.unread).length > 0) entry.unread = s.unread;
      nextCursor.collections[run.col.url] = entry;
    }
    // A record is kept while it decides something: the id has more than one copy, or its shown copy
    // keeps it as history while another copy still tracks it (so that copy's removal does not
    // remove the row). An id no copy tracks needs none.
    const ownersOut: Record<string, string> = {};
    for (const soid of new Set([...owners.keys(), ...out.nextOwners.keys()])) {
      const owner = out.nextOwners.has(soid) ? out.nextOwners.get(soid) : owners.get(soid);
      const hs = holders.get(soid) ?? [];
      if (owner == null || hs.length === 0) continue;
      if (hs.includes(owner) ? hs.length >= 2 : hrefExists(owner)) ownersOut[soid] = owner;
    }
    if (Object.keys(ownersOut).length > 0) nextCursor.owners = ownersOut;

    if (unreadableCount > 0 || notBackCount > 0) {
      console.warn(
        `${this.names.provider} calendar: ${unreadableCount} event(s) could not be read in full and kept their rows; ` +
          `${notBackCount} event(s) due for a re-read did not come back (${failedRequests} request(s) failed) ` +
          "and will be asked for again later",
      );
    }
    // A server that dropped a large share of what it was asked for failed this run: nothing is written,
    // nothing is remembered, and the run is tried again (dav-unread.ts, isBrokenRun).
    if (isBrokenRun(freshAsked, freshNotBack)) {
      throw new RetryableError(
        `${this.names.provider} calendar: the server did not return ${freshNotBack} of the ${freshAsked} ` +
          "events it was asked for; nothing was written, and the sync is tried again",
      );
    }
    // The entries this connection holds and could not read: the connection shows the count, and the
    // run is a success for everything else.
    ctx.unreadable = unreadCount;
    // Not a plain success: what was read is written, and the run says what is still to read.
    if (unfinished.length > 0) ctx.unfinished = unfinished.join("; ");

    const cursorStr = JSON.stringify(nextCursor);
    // Deletions FIRST, then upserts; the last record carries the cursor.
    const ordered: RawRecord[] = [
      ...out.tombs.map(
        (soid): RawRecord => ({
          object: "calendar_event",
          deleted: true,
          externalId: soid,
          raw: null,
          ...(out.quietTombs.has(soid) ? { claim: "removed" as const } : {}),
        }),
      ),
      ...out.writes,
    ];
    this.remember(ctx.connectionId, remembered, decided, decidedCols, out.quiet, ordered.length > 0 ? cursorStr : null);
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
    decidedOwners: Map<string, string | null>,
    emitted: string | null,
  ): void {
    const hrefs = new Map(before.hrefs);
    for (const [key, r] of decided) hrefs.set(key, r);
    // An entry is always relative to the token in the cursor this run was given, so a newer one
    // replaces an older one; a report that wrote leaves the older entry as it was (true still).
    const cols = new Map(before.cols);
    for (const [url, r] of decidedCols) cols.set(url, r);
    const owners = new Map(before.owners);
    for (const [soid, owner] of decidedOwners) owners.set(soid, owner);
    if (hrefs.size === 0 && cols.size === 0 && owners.size === 0 && emitted == null) this.memory.delete(connectionId);
    else this.memory.set(connectionId, { emitted, hrefs, cols, owners });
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
