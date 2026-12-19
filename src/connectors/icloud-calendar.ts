// iCloud CalDAV calendar connector (read-only; provider "apple", sector "calendar"). Consumes ONE
// Apple credential (Apple ID + app-specific password) shared with icloud-contacts + icloud-mail via
// dav-core. Spec docs/specs/icloud-connector.md §Calendar, ADR 0030.
//
// SYNC (per collection, re-discovered every run — partition host never persisted):
//   1. Depth:0 getctag gate — an unchanged ctag with a stored sync-token ⇒ nothing changed (one cheap
//      PROPFIND). First run (no stored ctag) always proceeds.
//   2. RFC 6578 sync-collection with the stored sync-token (WORKS on iCloud). Changed objects carry
//      their calendar-data body; removed hrefs (404-in-report) → tombstones (ADR 0004).
//   3. Each changed .ics is parsed with ical.js and EXPANDED CLIENT-SIDE (ICAL.RecurExpansion) into
//      per-occurrence rows within a bounded window; RECURRENCE-ID overrides are reconciled to the
//      master by UID; TZID is resolved from the EMBEDDED VTIMEZONE (never a hardcoded table).
//   4. RE-READ: the window moves with the clock, but the change report only lists events that
//      CHANGED — a birthday or a weekly meeting nobody edits is never in it. So every
//      REFRESH_INTERVAL_DAYS each collection multigets the bodies of the hrefs it already tracks and
//      expands them again against today's window. A cursor without a re-read time (one written before
//      this existed) is due at once, which is how an existing install repairs rows an older build
//      stored. Between re-reads an unchanged collection still costs only step 1.
//
// EXPANSION always walks a series from its TRUE first date. (ical.js `Event.iterator(t)` does not
// start reading at t: t REPLACES DTSTART, so the weekday, day of month, clock time, COUNT and
// INTERVAL phase all come from t — which once gave every old series wrong dates.) The walk is
// bounded per event (ExpansionLimits): a step count, a row count and a wall-clock limit, because an
// event body is untrusted input (an invitation from a stranger lands in the calendar) and ical.js
// can loop without end inside ONE call for some rules. An event that hits a bound yields ONE marker
// row for the series (raw.expansion.complete = false) instead of occurrence rows, so the gap is
// visible rather than looking like an event with no occurrences.
//
// DELETION MODEL: a CalDAV resource (one .ics href) holds a master VEVENT + its RECURRENCE-ID
// overrides, which we expand into MANY occurrence rows (source_object_id `${UID}` or
// `${UID}::${recurrenceId}`). The cursor persists, per collection, the map href → [soids] that are
// live for it. On a 404-in-report we tombstone every soid that href held. On a re-expansion a soid
// stays live while the read confirms it: produced in the window, or an occurrence that has merely
// moved behind the window and that the series still contains (rows are never marked deleted only
// because they got old). Every other soid it held is tombstoned (a shrunk RRULE, an added EXDATE,
// a removed override, a row an older build got wrong). Deletions are yielded BEFORE upserts so a
// moved/recreated UID ends LIVE.
//
// SECURITY (S1): ctx.secret is the ASP and ctx.username the Apple ID — both credentials, never
// logged. Every failure throws a clean `apple: …` message (dav-core masks upstream detail).

import { createContext, Script } from "node:vm";
import ICAL from "ical.js";
import type {
  Connector,
  RawRecord,
  SyncContext,
  SyncPolicy,
  ActionSpec,
  ActionResult,
} from "./types.js";
import {
  type DavCredential,
  type DavObject,
  type DavTransport,
  type DavTransportFactory,
  getDavTransportFactory,
} from "./dav-core.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// Bounded client-side expansion window (ADR 0030). Occurrences whose start (or scheduled slot) falls
// in [now − PAST_DAYS, now + FUTURE_DAYS + REFRESH_MARGIN_DAYS] are materialized. Rows that fall
// behind the window are kept, not deleted (see DELETION MODEL above).
const EXPAND_PAST_DAYS = 90;
const EXPAND_FUTURE_DAYS = 400;

// How often a collection re-reads the events it already holds so that an UNCHANGED repeating event
// keeps rows for the whole forward window. Rare on purpose: one multiget of every tracked href.
const REFRESH_INTERVAL_DAYS = 7;
// Every expansion reaches this far past the 400-day horizon, so the rows written at one re-read still
// cover a full 400 days ahead until the next one lands (the interval, plus a day for poll jitter).
const REFRESH_MARGIN_DAYS = REFRESH_INTERVAL_DAYS + 1;
// hrefs per re-read multiget — bounds the size of one response for a very large calendar.
const REFRESH_MULTIGET_CHUNK = 500;

/**
 * The work bounds for opening ONE event (one UID in a resource) into rows. An event body is
 * untrusted input, so each bound is a ceiling on what a hostile rule can cost, set well above what a
 * real calendar needs. Exported as a test seam; production always uses DEFAULT_EXPANSION_LIMITS.
 */
export interface ExpansionLimits {
  /**
   * Occurrences walked from the series' true first date. Deterministic. 30,000 reaches a daily
   * series begun in the 1940s; it stops a rule like "every second since 1990" in well under a
   * second, long before the window.
   */
  maxSteps: number;
  /** Rows one event may produce in the window (a daily series produces about 500). */
  maxRows: number;
  /**
   * Wall-clock bound on ALL ical.js work for one event. The step count cannot bound everything:
   * ical.js loops without end inside a single call for some rules (a DAILY rule limited to 30
   * February) and for a time-zone block with a runaway rule. Measured real series finish in tens of
   * milliseconds.
   */
  timeLimitMs: number;
}

export const DEFAULT_EXPANSION_LIMITS: Readonly<ExpansionLimits> = Object.freeze({
  maxSteps: 30_000,
  maxRows: 2_000,
  timeLimitMs: 500,
});

/** Why an event's occurrences were left out (raw.expansion.reason on its marker row). */
export type ExpansionWithheldReason = "too_many_steps" | "too_many_rows" | "too_slow" | "unreadable";

const WITHHELD_NOTE: Record<ExpansionWithheldReason, string> = {
  too_many_steps: "its rule repeats too often since its first date to walk within the limit",
  too_many_rows: "its rule has more occurrences in the window than one event may store",
  too_slow: "working out its dates did not finish within the time limit",
  unreadable: "its rule or dates could not be read",
};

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
  /**
   * Present ONLY on a marker row: the event's occurrences were left out, and this one row (keyed by
   * the bare UID) stands for the whole event. Its rule is in `ics`.
   */
  expansion?: { complete: false; reason: ExpansionWithheldReason; note: string };
}

/**
 * Per-connection cursor (JSON): per-collection sync-token + ctag + the href → [soids] map + when the
 * collection last re-read every event it tracks. `refreshedAt` is additive: a cursor written before it
 * existed parses with null, which makes the re-read (and so the repair) due at once.
 */
interface CalCollectionState {
  syncToken: string | null;
  ctag: string | null;
  hrefSoids: Record<string, string[]>;
  refreshedAt: string | null;
}
interface CalCursor {
  collections: Record<string, CalCollectionState>;
}

// ── ical.js extraction helpers (module-private, pure) ────────────────────────────────

function mailAddr(v: string | null | undefined): string | null {
  if (typeof v !== "string" || v === "") return null;
  const m = v.trim().replace(/^mailto:/i, "");
  return m === "" ? null : m;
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

/** The DTSTART TZID as embedded (IANA); "floating"/"UTC" and unset resolve sensibly, never a table. */
function tzidOf(t: ICAL.Time | null | undefined): string | null {
  if (t == null) return null;
  const zone = t.zone;
  const tzid = zone && typeof zone.tzid === "string" ? zone.tzid : null;
  if (tzid == null || tzid === "floating") return null;
  return tzid;
}

function statusOf(comp: ICAL.Component): string | null {
  const s = comp.getFirstPropertyValue("status");
  return typeof s === "string" && s !== "" ? s.toLowerCase() : null;
}

function updatedAtOf(comp: ICAL.Component): string | null {
  for (const name of ["last-modified", "dtstamp"]) {
    const v = comp.getFirstPropertyValue(name);
    if (v instanceof ICAL.Time) {
      const iso = timeToIso(v);
      if (iso != null) return iso;
    }
  }
  return null;
}

function attendeesOf(comp: ICAL.Component): unknown[] {
  const out: unknown[] = [];
  for (const p of comp.getAllProperties("attendee")) {
    const val = p.getFirstValue();
    out.push({
      email: mailAddr(typeof val === "string" ? val : null),
      name: p.getParameter("cn") ?? null,
      partstat: p.getParameter("partstat") ?? null,
      role: p.getParameter("role") ?? null,
    });
  }
  return out;
}

/** The self-attendee PARTSTAT, matched by the account email (ctx.username). null when unknown. */
function ownerResponseOf(comp: ICAL.Component, selfEmail: string | null): string | null {
  if (selfEmail == null || selfEmail === "") return null;
  const self = selfEmail.toLowerCase();
  for (const p of comp.getAllProperties("attendee")) {
    const val = p.getFirstValue();
    const email = mailAddr(typeof val === "string" ? val : null);
    if (email != null && email.toLowerCase() === self) {
      const ps = p.getParameter("partstat");
      return typeof ps === "string" && ps !== "" ? ps.toLowerCase() : null;
    }
  }
  return null;
}

/** Build the per-occurrence raw payload from an ICAL.Event view of the (possibly overridden) instance. */
function buildInstanceRaw(
  soid: string,
  uid: string,
  view: ICAL.Event,
  opts: {
    startIso: string | null;
    endIso: string | null;
    startTz: string | null;
    allDay: boolean;
    isRecurring: boolean;
    recurrenceMasterId: string | null;
    originalStart: string | null;
    originalStartTz: string | null;
    selfEmail: string | null;
    ics: string;
  },
): AppleEventInstanceRaw {
  const comp = view.component;
  return {
    source_object_id: soid,
    uid,
    summary: view.summary ?? null,
    description: view.description ?? null,
    location: view.location ?? null,
    starts_at: opts.startIso,
    ends_at: opts.endIso,
    start_tz: opts.startTz,
    all_day: opts.allDay,
    status: statusOf(comp),
    organizer_email: mailAddr(view.organizer),
    owner_response: ownerResponseOf(comp, opts.selfEmail),
    is_recurring: opts.isRecurring,
    recurrence_master_id: opts.recurrenceMasterId,
    original_start: opts.originalStart,
    original_start_tz: opts.originalStartTz,
    html_link: null,
    updated_at: updatedAtOf(comp),
    attendees: attendeesOf(comp),
    ics: opts.ics,
  };
}

// ── The bound that holds for ANY ical.js input ───────────────────────────────────────
//
// ical.js is synchronous, and for some inputs a single call never returns (a DAILY rule limited to a
// date that does not exist; a VTIMEZONE whose own rule repeats every second). A counter in OUR loop
// cannot stop a loop inside the library. node:vm's `timeout` can: its watchdog terminates whatever
// JavaScript is running, including host functions called from the script. The context is NOT a
// sandbox and runs nothing untrusted: the only code it executes is `job()`, which calls our own
// expansion. Termination is caught here, and the event's partial work is discarded by the caller.
const BOUND_CONTEXT = createContext({ job: undefined as (() => unknown) | undefined });
const BOUND_SCRIPT = new Script("job()");

type Bounded<T> = { ok: true; value: T } | { ok: false; timedOut: boolean };

function runBounded<T>(job: () => T, timeoutMs: number): Bounded<T> {
  BOUND_CONTEXT.job = job;
  try {
    return { ok: true, value: BOUND_SCRIPT.runInContext(BOUND_CONTEXT, { timeout: timeoutMs }) as T };
  } catch (err) {
    const code = err != null && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
    return { ok: false, timedOut: code === "ERR_SCRIPT_EXECUTION_TIMEOUT" };
  } finally {
    BOUND_CONTEXT.job = undefined;
  }
}

/** Epoch ms of an ICAL.Time, or NaN. */
function timeToMs(t: ICAL.Time | null | undefined): number {
  if (t == null) return NaN;
  return t.toJSDate().getTime();
}

type UidGroup = { master?: ICAL.Component; overrides: ICAL.Component[] };

interface ExpansionWindow {
  startMs: number;
  endMs: number;
}

/** What opening one event produced: its rows, or the reason they were left out. */
type GroupOutcome =
  | { complete: true; rows: AppleEventInstanceRaw[]; retained: string[] }
  | { complete: false; reason: ExpansionWithheldReason };

class ExpansionWithheld extends Error {
  constructor(readonly reason: ExpansionWithheldReason) {
    super(reason);
  }
}

/**
 * Open ONE event (a UID's master + overrides) into rows. Runs inside runBounded; every ical.js call it
 * makes (including time-zone conversion) is under the wall-clock bound. Throws ExpansionWithheld for a
 * step/row bound; any other throw means the event could not be read.
 *
 * `prior` is the set of soids this resource's href last held. An occurrence the walk passes that is
 * NOT in the window but IS in `prior` is "retained": it has only moved behind the window, the series
 * still contains it, so its row stays live and untouched.
 */
function expandGroup(
  uid: string,
  g: UidGroup,
  win: ExpansionWindow,
  selfEmail: string | null,
  body: string,
  prior: ReadonlySet<string>,
  limits: ExpansionLimits,
): GroupOutcome {
  const inWindow = (ms: number) => ms >= win.startMs && ms <= win.endMs;

  if (g.master == null) {
    // Detached overrides delivered without a master (an invitation to ONE occurrence of somebody
    // else's series). Each is one concrete event, so — like a one-off event — it is stored whatever
    // its date: a window here would only make it vanish as it gets old, or hide a far-off one.
    const rows: AppleEventInstanceRaw[] = [];
    for (const ov of g.overrides) {
      const ovEv = new ICAL.Event(ov);
      const recId = ovEv.recurrenceId;
      const soid = `${uid}::${recId ? recId.toICALString() : "override"}`;
      rows.push(
        buildInstanceRaw(soid, uid, ovEv, {
          startIso: timeToIso(ovEv.startDate),
          endIso: timeToIso(ovEv.endDate),
          startTz: tzidOf(ovEv.startDate),
          allDay: ovEv.startDate?.isDate === true,
          isRecurring: true,
          recurrenceMasterId: uid,
          originalStart: timeToIso(recId),
          originalStartTz: tzidOf(recId),
          selfEmail,
          ics: body,
        }),
      );
    }
    return { complete: true, rows, retained: [] };
  }

  const masterEv = new ICAL.Event(g.master);
  for (const ov of g.overrides) {
    try {
      masterEv.relateException(new ICAL.Event(ov));
    } catch {
      // a mismatched override — skip relating it (defensive)
    }
  }

  if (!masterEv.isRecurring()) {
    return {
      complete: true,
      rows: [
        buildInstanceRaw(uid, uid, masterEv, {
          startIso: timeToIso(masterEv.startDate),
          endIso: timeToIso(masterEv.endDate),
          startTz: tzidOf(masterEv.startDate),
          allDay: masterEv.startDate?.isDate === true,
          isRecurring: false,
          recurrenceMasterId: null,
          originalStart: null,
          originalStartTz: null,
          selfEmail,
          ics: body,
        }),
      ],
      retained: [],
    };
  }

  // Walk far enough to meet an override that moves a LATER occurrence into the window.
  let walkUntilMs = win.endMs;
  for (const ov of masterEv.exceptions ? Object.values(masterEv.exceptions) : []) {
    const recIdMs = timeToMs(ov.recurrenceId);
    if (inWindow(timeToMs(ov.startDate)) && Number.isFinite(recIdMs)) {
      walkUntilMs = Math.max(walkUntilMs, recIdMs);
    }
  }
  const hasOverrides = g.overrides.length > 0;

  // NO argument to iterator(): in ical.js an argument REPLACES DTSTART (see the header).
  const iterator = masterEv.iterator();
  const startTz = tzidOf(masterEv.startDate);
  const rows: AppleEventInstanceRaw[] = [];
  const retained: string[] = [];
  let steps = 0;
  for (;;) {
    if (steps >= limits.maxSteps) throw new ExpansionWithheld("too_many_steps");
    steps++;
    const next = iterator.next();
    if (!next) break; // the series has ended (COUNT / UNTIL) — nothing after it
    const slotMs = timeToMs(next); // the occurrence's scheduled instant (its RECURRENCE-ID)
    if (!Number.isFinite(slotMs)) throw new ExpansionWithheld("unreadable");
    if (slotMs > walkUntilMs) break; // occurrences are ascending by slot
    // An id is the slot's own recurrence-id, never where the walk began or how many steps it took.
    const soid = `${uid}::${next.toICALString()}`;
    // Without overrides an occurrence starts at its slot; only an override can move it.
    const details = hasOverrides ? masterEv.getOccurrenceDetails(next) : null;
    const startMs = details ? timeToMs(details.startDate) : slotMs;
    // In the window by its actual start OR its slot: an occurrence moved out of the window still
    // updates its row, so the row never keeps the time it had before the move.
    if (inWindow(startMs) || inWindow(slotMs)) {
      if (rows.length >= limits.maxRows) throw new ExpansionWithheld("too_many_rows");
      const d = details ?? masterEv.getOccurrenceDetails(next);
      rows.push(
        buildInstanceRaw(soid, uid, d.item, {
          startIso: timeToIso(d.startDate),
          endIso: timeToIso(d.endDate),
          startTz: tzidOf(d.startDate) ?? startTz,
          allDay: d.startDate?.isDate === true,
          isRecurring: true,
          recurrenceMasterId: uid,
          originalStart: timeToIso(next),
          originalStartTz: tzidOf(next) ?? startTz,
          selfEmail,
          ics: body,
        }),
      );
    } else if (prior.has(soid)) {
      retained.push(soid);
    }
  }
  // Keep tracking at most maxRows rows behind the window (the most recent). An older one is not
  // deleted — it simply stops being tracked, so a cursor cannot grow without bound.
  if (retained.length > limits.maxRows) retained.splice(0, retained.length - limits.maxRows);
  return { complete: true, rows, retained };
}

/**
 * The ONE row that stands for an event whose occurrences were left out. Keyed by the bare UID (never
 * an occurrence id), dated at the event's own DTSTART/DTEND when they can be worked out within a short
 * bound, and marked in raw.expansion so neither the store nor an agent can mistake it for an event
 * with no occurrences.
 */
function markerRow(
  uid: string,
  g: UidGroup,
  reason: ExpansionWithheldReason,
  selfEmail: string | null,
  body: string,
  timeLimitMs: number,
): AppleEventInstanceRaw {
  const comp = (g.master ?? g.overrides[0]) as ICAL.Component;
  const recurring =
    g.master == null || g.master.hasProperty("rrule") || g.master.hasProperty("rdate");
  const expansion = { complete: false as const, reason, note: `Occurrences left out: ${WITHHELD_NOTE[reason]}.` };
  const full = runBounded(() => {
    const ev = new ICAL.Event(comp);
    return buildInstanceRaw(uid, uid, ev, {
      startIso: timeToIso(ev.startDate),
      endIso: timeToIso(ev.endDate),
      startTz: tzidOf(ev.startDate),
      allDay: ev.startDate?.isDate === true,
      isRecurring: recurring,
      recurrenceMasterId: recurring ? uid : null,
      originalStart: null,
      originalStartTz: null,
      selfEmail,
      ics: body,
    });
  }, Math.min(timeLimitMs, 100));
  if (full.ok) return { ...full.value, expansion };
  // Even the event's own dates could not be worked out: keep only what needs no time conversion.
  const text = (name: string): string | null => {
    try {
      const v = comp.getFirstPropertyValue(name);
      return typeof v === "string" && v !== "" ? v : null;
    } catch {
      return null;
    }
  };
  return {
    source_object_id: uid,
    uid,
    summary: text("summary"),
    description: text("description"),
    location: text("location"),
    starts_at: null,
    ends_at: null,
    start_tz: null,
    all_day: false,
    status: text("status")?.toLowerCase() ?? null,
    organizer_email: null,
    owner_response: null,
    is_recurring: recurring,
    recurrence_master_id: recurring ? uid : null,
    original_start: null,
    original_start_tz: null,
    html_link: null,
    updated_at: null,
    attendees: [],
    ics: body,
    expansion,
  };
}

/**
 * Parse ONE CalDAV resource (an .ics that may hold a master VEVENT + its RECURRENCE-ID overrides) and
 * EXPAND it client-side into per-occurrence RawRecords within [windowStart, windowEnd]. Pure +
 * defensive: a malformed body yields no records, and no input makes it throw or run unbounded (see
 * ExpansionLimits). TZIDs resolve from the resource's OWN embedded VTIMEZONEs. Exported for tests.
 *
 * `opts.prior` is the soids this resource's href last held; `retained` returns the ones that are
 * behind the window but still occurrences of the series (their rows stay live, untouched). A caller
 * tombstones every prior soid that is in neither `soids` nor `retained`.
 */
export function expandCalendarObject(
  body: string,
  windowStart: Date,
  windowEnd: Date,
  selfEmail: string | null = null,
  opts: { prior?: Iterable<string>; limits?: Partial<ExpansionLimits> } = {},
): { records: RawRecord[]; soids: string[]; retained: string[] } {
  const limits: ExpansionLimits = { ...DEFAULT_EXPANSION_LIMITS, ...opts.limits };
  const empty = { records: [], soids: [], retained: [] };
  // Parse + gather subcomponents defensively: ICAL.parse tolerates junk (returns a malformed jCal),
  // so the whole structural walk is guarded — any throw yields no records.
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
    return empty;
  }
  if (vevents.length === 0) return empty;

  // Group VEVENTs by UID → { master?, overrides[] }.
  const groups = new Map<string, UidGroup>();
  for (const ve of vevents) {
    let uid: unknown;
    try {
      uid = ve.getFirstPropertyValue("uid");
    } catch {
      continue;
    }
    if (typeof uid !== "string" || uid === "") continue;
    const g = groups.get(uid) ?? { overrides: [] };
    if (ve.hasProperty("recurrence-id")) g.overrides.push(ve);
    else g.master = ve;
    groups.set(uid, g);
  }

  const prior = new Set(opts.prior ?? []);
  const win: ExpansionWindow = { startMs: windowStart.getTime(), endMs: windowEnd.getTime() };
  const records: RawRecord[] = [];
  const soids: string[] = [];
  const retained: string[] = [];
  const push = (raw: AppleEventInstanceRaw) => {
    records.push({ object: "calendar_event", externalId: raw.source_object_id, raw });
    soids.push(raw.source_object_id);
  };

  for (const [uid, g] of groups) {
    // Each event is bounded on its own, so one hostile event costs at most its bound and never
    // stops the other events in the calendar from being read.
    const ran = runBounded(() => {
      try {
        return expandGroup(uid, g, win, selfEmail, body, prior, limits);
      } catch (err) {
        const reason: ExpansionWithheldReason =
          err instanceof ExpansionWithheld ? err.reason : "unreadable";
        return { complete: false, reason } as GroupOutcome;
      }
    }, limits.timeLimitMs);
    const outcome: GroupOutcome = ran.ok
      ? ran.value
      : { complete: false, reason: ran.timedOut ? "too_slow" : "unreadable" };
    if (outcome.complete) {
      for (const raw of outcome.rows) push(raw);
      retained.push(...outcome.retained);
    } else {
      push(markerRow(uid, g, outcome.reason, selfEmail, body, limits.timeLimitMs));
    }
  }

  return { records, soids, retained };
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
            hrefSoids:
              o.hrefSoids != null && typeof o.hrefSoids === "object" && !Array.isArray(o.hrefSoids)
                ? sanitizeHrefSoids(o.hrefSoids as Record<string, unknown>)
                : {},
            // Absent in a cursor from an older build → null → the re-read (the repair) is due now.
            refreshedAt: typeof o.refreshedAt === "string" ? o.refreshedAt : null,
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

function sanitizeHrefSoids(m: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [href, v] of Object.entries(m)) {
    if (Array.isArray(v)) out[href] = v.filter((x): x is string => typeof x === "string");
  }
  return out;
}

/** Is this collection's periodic re-read due? Missing, garbled or future-dated ⇒ due. */
function refreshDue(refreshedAt: string | null, now: number): boolean {
  if (refreshedAt == null) return true;
  const at = Date.parse(refreshedAt);
  if (!Number.isFinite(at) || at > now) return true;
  return now - at >= REFRESH_INTERVAL_DAYS * DAY_MS;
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

/** The one masked line a failed re-read leaves (never a URL, account, or upstream detail). */
function warnRefreshFailed(): void {
  console.warn("apple calendar: the periodic re-read of unchanged events failed; it will retry next poll");
}

// ── Connector ────────────────────────────────────────────────────────────────────────

export class IcloudCalendarConnector implements Connector<CalendarEventRow> {
  readonly provider = "apple";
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

  /** `opts.now` is the clock (a test seam; production reads Date.now). */
  constructor(factory?: DavTransportFactory, opts: { now?: () => number } = {}) {
    this.factoryOverride = factory ?? null;
    this.now = opts.now ?? Date.now;
  }

  private transport(cred: DavCredential): DavTransport {
    return (this.factoryOverride ?? getDavTransportFactory())(cred);
  }

  /**
   * Per collection (re-discovered every run): ctag gate → sync-collection incremental → expand +
   * diff, then — every REFRESH_INTERVAL_DAYS, or at once for a cursor from an older build — a re-read
   * of every tracked href that this run did not already read. Deletions are yielded BEFORE upserts (a
   * moved/recreated UID ends live); the final cursor rides the LAST yielded record.
   */
  async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
    const username = ctx.username;
    const appPassword = ctx.secret;
    if (!username || !appPassword) throw new Error("apple: missing app-specific password or Apple ID");
    const cred: DavCredential = { username, appPassword };
    const selfEmail = username;

    const transport = this.transport(cred);
    const now = this.now();
    const windowStart = new Date(now - EXPAND_PAST_DAYS * DAY_MS);
    const windowEnd = new Date(now + (EXPAND_FUTURE_DAYS + REFRESH_MARGIN_DAYS) * DAY_MS);

    const prior = parseCursor(ctx.cursor);
    const nextCursor: CalCursor = { collections: {} };

    const collections = await transport.discover("caldav");

    const deletions: RawRecord[] = [];
    const upserts: RawRecord[] = [];
    const tombstone = (soid: string) =>
      deletions.push({ object: "calendar_event", deleted: true, externalId: soid, raw: null });
    const breathe = makeBreather();

    for (const col of collections) {
      const stored: CalCollectionState = prior.collections[col.url] ?? {
        syncToken: null,
        ctag: null,
        hrefSoids: {},
        refreshedAt: null,
      };
      const hrefSoids: Record<string, string[]> = { ...stored.hrefSoids };
      const state: CalCollectionState = { ...stored, hrefSoids };
      // hrefs whose body this run already expanded (a re-read skips them).
      const read = new Set<string>();

      // Expand one body and diff it against what its href held: keep what the read confirms (in the
      // window, or an occurrence that only moved behind it), tombstone the rest.
      const reexpand = (href: string, body: string) => {
        const held = hrefSoids[href] ?? [];
        const { records, soids, retained } = expandCalendarObject(body, windowStart, windowEnd, selfEmail, {
          prior: held,
        });
        const live = [...new Set([...retained, ...soids])];
        const keep = new Set(live);
        for (const old of held) if (!keep.has(old)) tombstone(old);
        for (const rec of records) upserts.push(rec);
        hrefSoids[href] = live;
        read.add(href);
      };

      // ctag gate: an unchanged ctag with an existing sync-token means nothing changed.
      let changed = true;
      if (stored.syncToken != null && stored.ctag != null) {
        let liveCtag: string | null = null;
        try {
          liveCtag = await transport.fetchCtag(col.url);
        } catch {
          liveCtag = null; // a failed probe: fall through and sync (never silently skip forever)
        }
        if (liveCtag != null && liveCtag === stored.ctag) changed = false;
      }

      if (changed) {
        const res = await transport.syncCollection(col.url, stored.syncToken);

        // Removed hrefs (404-in-report) → tombstone every soid that href held.
        for (const href of res.deletions) {
          for (const soid of hrefSoids[href] ?? []) tombstone(soid);
          delete hrefSoids[href];
        }

        // Changed objects → expand + diff against the soids that href held.
        for (const obj of res.changed as DavObject[]) {
          reexpand(obj.href, obj.body);
          await breathe();
        }

        // A fresh ctag (best-effort) so the next poll's gate is accurate.
        let freshCtag = col.ctag;
        try {
          freshCtag = (await transport.fetchCtag(col.url)) ?? col.ctag;
        } catch {
          freshCtag = col.ctag;
        }
        state.syncToken = res.nextToken || stored.syncToken;
        state.ctag = freshCtag;
        // A report from no token lists every object, so this run has read them all.
        if (stored.syncToken == null) state.refreshedAt = new Date(now).toISOString();
      }

      // The periodic re-read: an unchanged event is never in the change report, so without this its
      // rows would stop at the horizon of its last read (and an older build's rows would never be
      // corrected). Never a deletion signal: an href missing from the answer keeps its rows — only the
      // change report's 404 deletes.
      if (refreshDue(state.refreshedAt, now)) {
        const hrefs = Object.keys(hrefSoids).filter((h) => !read.has(h));
        try {
          for (let i = 0; i < hrefs.length; i += REFRESH_MULTIGET_CHUNK) {
            const chunk = hrefs.slice(i, i + REFRESH_MULTIGET_CHUNK);
            const asked = new Set(chunk);
            for (const obj of await transport.multiget("caldav", col.url, chunk)) {
              if (!asked.has(obj.href) || read.has(obj.href)) continue;
              reexpand(obj.href, obj.body);
              await breathe();
            }
          }
          state.refreshedAt = new Date(now).toISOString();
        } catch {
          // Keep what was read (each href's diff is complete on its own); stay due, retry next poll.
          warnRefreshFailed();
        }
      }

      nextCursor.collections[col.url] = state;
    }

    const cursorStr = JSON.stringify(nextCursor);
    // Deletions FIRST, then upserts; the last record carries the cursor.
    const ordered = [...deletions, ...upserts];
    for (let i = 0; i < ordered.length; i++) {
      if (i === ordered.length - 1) ordered[i].cursor = cursorStr;
      yield ordered[i];
    }
    // A zero-record run leaves the cursor untouched (idempotent re-sync next poll), mirroring gmail.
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
