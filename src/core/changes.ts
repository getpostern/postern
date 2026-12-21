// get_changes — what changed since a position (ADR 0042, plan docs/specs/know-what-changed.md).
//
// One core primitive over the record of changes. The adapters (MCP `get_changes`, REST `POST /api/changes`)
// call this and decide nothing. The agent keeps the position (`cursor`); Postern keeps no state per agent,
// so a cursor survives a restart, a new session and a rotated key, and gives no access by itself: every
// statement is scoped to the CALLER's user and to the sectors the caller is granted NOW.
//
// THE CONTRACT
//   in:  cursor?  a cursor from an earlier answer. Absent or null: start from now (no changes, a cursor).
//        since?   an ISO-8601 time with a zone, from 1970 to now: start with what Postern saw at or after it.
//        sectors? bare sector names (default: every granted sector; under a cursor, the cursor's sectors that
//                 are still granted). Each is checked before any SQL.
//        kinds?   any of appeared | changed | removed | returned | replaced (default under a cursor: its own).
//        limit?   1..500, default 100.
//        includeCurrent?  attach each record's CURRENT values, exactly as `query` would serve them.
//   out: status   ok       every change after the cursor, in the asked sectors, is here or on a later page;
//                 too_old  for the sectors in `too_old` the record no longer reaches back to the cursor
//                          (pruning, or a time before the record began): some of their changes are gone.
//                          Everything still held comes as usual; read those sectors' current state. Said
//                          ONCE per cursor walk: the cursor carries the prune it was told about.
//                 reset    the cursor is from no record this store holds (a restore from a backup, or not a
//                          cursor Postern gave). No changes; `cursor` is a fresh one from now.
//        truncated  status is not ok (the poll-mode flag).
//        changes, count, cursor, has_more (ask again now), held_back (newer changes wait behind an open
//        write: ask again LATER, not now), held_since (with held_back: since when), message (plain words).
//
// EVERY INPUT IS CHECKED AT THE EDGE OF THIS FUNCTION, before any SQL: a value that is not usable is either
// refused with a QueryValidationError an agent can act on, or (a cursor) answered as `reset`. No input can
// reach the database as a value it would refuse, so no input can make a database error.
//
// A CURSOR CAN NARROW, NEVER WIDEN. It carries the sectors and kinds it follows. Under a cursor, a call may
// leave `sectors` and `kinds` out (the cursor's own, less any sector no longer granted) or name fewer of
// them; the next cursor follows what the call asked. A call that names a sector or kind the cursor does not
// follow is refused: a cursor continues from the last place it looked, so a wider question under it would
// skip what the narrower one never looked at. So a sector taken away never strands a cursor: it goes on
// with the sectors still granted, and misses nothing in them.
//
// THE COST OF ONE CALL IS BOUNDED (src/changes/position.ts): one budget of examined entries covers every
// walk of one call, so a filter that matches little returns a short page whose cursor has moved on.
//
// THE MCP EVENTS EXTENSION (src/mcp/events.ts) is served over `countChanges` below, not over this read: a
// wake-up counts what this read would return from a position and carries no change itself (ADR 0046). The
// read keeps the shapes poll mode needs: an absent cursor starts from now with no changes; an unusable
// cursor is not an error but a fresh cursor with `truncated`; order holds; the server keeps no state per
// client.
//
// ONE SNAPSHOT. The position check, the page and the current values are read in one read-only
// REPEATABLE READ transaction. Read separately, a prune that commits between the check and the page would
// delete entries the check said were still held: the answer would be short and still say `ok`.
//
// Finance entries come only from the finance publish step (src/changes/publish.ts), once the finance dedup
// has decided what is served. Nothing here reads change_log_stage.

import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { AccessDenied, assertSector, sectorOf, ALL_SECTORS, type AuthContext } from "../auth/index.js";
import { timed } from "../obs/duration.js";
import { REGISTRY } from "./schema.js";
import { QueryValidationError, buildSelect } from "./query.js";
import { CHANGE_BOUNDS } from "../changes/bounds.js";
import {
  countChangesAfter,
  examinePosition,
  isSeqText,
  isXid8Text,
  maxXid8Text,
  positionAtTime,
  positionNow,
  readChangesAfter,
  type ChangeEntry,
  type ChangePosition,
} from "../changes/position.js";

export const CHANGE_KINDS = ["appeared", "changed", "removed", "returned", "replaced"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
/** query()'s `in` cap: current values are fetched in chunks of this many ids per object. */
const CURRENT_CHUNK = 200;
/** A `since` up to this far after the server's clock is taken: an agent's clock may run a little ahead. */
const SINCE_AHEAD_MS = 5 * 60_000;
/** The earliest `since` taken. Nothing can be recorded before it; an earlier time is a mistake. */
const SINCE_EARLIEST = "1970-01-01T00:00:00Z";

export interface ChangesParams {
  cursor?: string | null;
  since?: string;
  sectors?: string[];
  kinds?: string[];
  limit?: number;
  includeCurrent?: boolean;
}

export interface ChangeOut {
  change_id: string;
  kind: string;
  sector: string;
  /** The REGISTRY key of the record (what query/get_record take as `sector`); null for a key this build lacks. */
  object: string | null;
  record_id?: string;
  source_object_id?: string;
  connection_id: string;
  seen_at: string;
  /**
   * changed / returned: {field: [before, after]}. replaced (finance): `id` [old, new] and each served field
   * that differs between the two records; only `id` means a change of id only. Absent for appeared and
   * removed (identity only).
   */
  fields?: Record<string, unknown>;
  /** With includeCurrent: the record as query serves it NOW, or null when query would not serve it. */
  current?: Record<string, unknown> | null;
}

export interface ChangesResult {
  status: "ok" | "too_old" | "reset";
  truncated: boolean;
  too_old?: string[];
  /** Plain words, on too_old, on reset, and on a hold too long to be a sync: what happened and what to do. */
  message?: string;
  bounds?: { max_age_days: number; max_entries_per_sector: number };
  count: number;
  changes: ChangeOut[];
  cursor: string;
  has_more: boolean;
  held_back: boolean;
  /** With held_back: since when changes have been held (ISO time). */
  held_since?: string;
}

function bounds(): ChangesResult["bounds"] {
  return { max_age_days: CHANGE_BOUNDS.maxAgeDays, max_entries_per_sector: CHANGE_BOUNDS.maxEntriesPerSector };
}

/** (sector, record object name) → REGISTRY key. The record stores the object NAME (`message`). */
const KEY_BY_OBJECT = new Map<string, string>(
  Object.entries(REGISTRY).map(([key, s]) => [`${key.split(".")[0]}\u0000${s.object}`, key]),
);
/** The sectors the record can hold: those with at least one REGISTRY table. */
const RECORDED_SECTORS = new Set(Object.keys(REGISTRY).map((k) => k.split(".")[0]));

// ── The cursor ──────────────────────────────────────────────────────────────────────────────────────
//
// `c1.<generation>.<txid>.<seq>.<told>.<toldFor>.<sectors>.<kinds>`. Opaque to an agent; stable for us.
//   generation, txid, seq  the position (src/changes/position.ts).
//   told     the newest horizon move this cursor was already told about (0: none), so a prune is
//            reported once per cursor walk.
//   toldFor  the sectors `told` speaks for, as a bit mask in hex (CURSOR_SECTOR_BITS). Under `*` the
//            sectors asked change with the grants; a sector granted later was told nothing, whatever
//            `told` says, so its older prunes are still reported.
//   sectors  `*` (the default: every sector granted at each call) or the sorted names, comma-separated.
//   kinds    `*` (every kind) or the sorted kinds, comma-separated.

const CURSOR_PREFIX = "c1";
const MAX_CURSOR_CHARS = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECTOR_LIST = /^[a-z][a-z0-9_]*(,[a-z][a-z0-9_]*)*$/;
const ALL = "*";
const MASK = /^[0-9a-f]{1,4}$/;

/**
 * Each sector's bit in a cursor's `toldFor` mask. APPEND ONLY: cursors in agents' hands name sectors by
 * these bits, so a sector moved to another bit would make a cursor look told about a sector it never
 * was. A sector missing here is never in a mask, so it is weighed as told nothing (a prune may be said
 * twice, never not at all); a unit test fails until a new sector is added at the end.
 */
export const CURSOR_SECTOR_BITS: readonly string[] = ["finance", "health", "mail", "contacts", "calendar", "home"];

function encodeMask(sectors: readonly string[]): string {
  let m = 0;
  for (const s of sectors) {
    const bit = CURSOR_SECTOR_BITS.indexOf(s);
    if (bit >= 0) m |= 1 << bit;
  }
  return m.toString(16);
}

function decodeMask(hex: string): string[] {
  const m = parseInt(hex, 16);
  return CURSOR_SECTOR_BITS.filter((_s, bit) => (m & (1 << bit)) !== 0);
}

/** What a cursor follows: `*` or a sorted, comma-separated list, for sectors and for kinds. */
export interface CursorFilter {
  sectors: string;
  kinds: string;
}

export interface ChangeCursor {
  position: ChangePosition;
  told: string;
  /** The sectors `told` speaks for (sorted as CURSOR_SECTOR_BITS). Absent: the sectors the cursor follows. */
  toldFor?: string[];
  filter: CursorFilter;
}

export function encodeCursor(c: ChangeCursor): string {
  const p = c.position;
  const toldFor = c.toldFor ?? (c.filter.sectors === ALL ? [] : c.filter.sectors.split(","));
  return [CURSOR_PREFIX, p.generation, p.txid, p.seq, c.told, encodeMask(toldFor), c.filter.sectors, c.filter.kinds].join(".");
}

/** null for anything that is not a cursor Postern could have given (the caller answers that as a reset). */
export function decodeCursor(s: string): ChangeCursor | null {
  if (s.length > MAX_CURSOR_CHARS) return null;
  const parts = s.split(".");
  if (parts.length !== 8 || parts[0] !== CURSOR_PREFIX) return null;
  const [, generation, txid, seq, told, mask, sectors, kinds] = parts;
  if (!UUID.test(generation) || !isXid8Text(txid) || !isSeqText(seq) || !isXid8Text(told) || !MASK.test(mask)) return null;
  // Only sectors this build knows: a cursor Postern gave names nothing else.
  if (sectors !== ALL && (!SECTOR_LIST.test(sectors) || !sectors.split(",").every((x) => ALL_SECTORS.includes(x)))) return null;
  if (kinds !== ALL && !kinds.split(",").every((k) => (CHANGE_KINDS as readonly string[]).includes(k))) return null;
  return { position: { generation, txid, seq }, told, toldFor: decodeMask(mask), filter: { sectors, kinds } };
}

function describeFilter(f: CursorFilter): string {
  const sectors = f.sectors === ALL ? "every granted sector" : f.sectors.split(",").join(", ");
  const kinds = f.kinds === ALL ? "every kind" : f.kinds.split(",").join(", ");
  return `sectors: ${sectors}; kinds: ${kinds}`;
}

/** The one sentence a 403 under a cursor adds: how the cursor goes on without the sector. */
function goOnWithout(sector: string): string {
  return (
    `A cursor goes on without ${sector}: call again naming only sectors you are granted, or leave sectors out ` +
    "to follow the cursor's sectors that are still granted"
  );
}

/** The 403 for a cursor that names its sectors when none of them is granted any more. */
function noSectorLeft(gone: string[]): AccessDenied {
  return new AccessDenied(
    gone[0],
    undefined,
    `This cursor follows only sectors that are no longer granted (${gone.join(", ")}): start a new cursor ` +
      "for the sectors you are granted (call without cursor, or with since)",
  );
}

// ── `since` ─────────────────────────────────────────────────────────────────────────────────────────
//
// A real instant in a sane range, or a refusal an agent can act on. Date.parse is not used: it takes
// "1", rolls 2026-02-30 over to March, and takes years that Postgres refuses.

const SINCE_FORM = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?([Zz]|[+-]\d{2}:\d{2})$/;

/** An input echoed back in a message: cut short, and never converted (String() can throw on an object). */
function quoted(raw: unknown): string {
  if (typeof raw !== "string") return `a ${raw === null ? "null" : typeof raw}`;
  return `'${raw.length > 40 ? `${raw.slice(0, 40)}…` : raw}'`;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** The instant `since` names, as an ISO string, or a QueryValidationError. Fractions beyond ms are cut. */
export function parseSince(raw: unknown, nowMs: number): string {
  const m = typeof raw === "string" ? SINCE_FORM.exec(raw) : null;
  if (!m) {
    throw new QueryValidationError(
      `since must be an ISO-8601 time with a time zone, like 2026-12-01T09:00:00Z or 2026-12-01T10:00:00+01:00; got ${quoted(raw)}`,
    );
  }
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) => Number(m[i]));
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const ms = m[7] === undefined ? 0 : Number(m[7].padEnd(3, "0").slice(0, 3));
  const zone = m[8].toUpperCase();
  const offHours = zone === "Z" ? 0 : Number(zone.slice(1, 3));
  const offMinutes = zone === "Z" ? 0 : Number(zone.slice(4, 6));
  if (
    month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) ||
    hour > 23 || minute > 59 || second > 59 || offHours > 23 || offMinutes > 59
  ) {
    throw new QueryValidationError(`since names a time that does not exist: ${quoted(raw)} (check the day of the month, the hour and the zone)`);
  }
  // Date.UTC reads a year below 100 as 19xx; nothing before 1900 is in range anyway.
  const sign = zone.startsWith("-") ? -1 : 1;
  const at = year < 1900 ? Number.NEGATIVE_INFINITY : Date.UTC(year, month - 1, day, hour, minute, second, ms) - sign * (offHours * 60 + offMinutes) * 60_000;
  if (at < Date.parse(SINCE_EARLIEST)) {
    throw new QueryValidationError(
      `since must be on or after ${SINCE_EARLIEST}; got ${quoted(raw)}. To read everything the record still holds, use ${SINCE_EARLIEST}`,
    );
  }
  if (at > nowMs + SINCE_AHEAD_MS) {
    throw new QueryValidationError(
      `since is in the future (the server's time is ${new Date(nowMs).toISOString()}): give a time in the past, ` +
        "or call without cursor and since to start from now",
    );
  }
  return new Date(at).toISOString();
}

// ── The request ─────────────────────────────────────────────────────────────────────────────────────

type Start = { from: "now" } | { from: "since"; at: string } | { from: "cursor"; cursor: ChangeCursor | null };

interface ChangesRequest {
  sectors: string[];
  kinds?: ChangeKind[];
  limit: number;
  filter: CursorFilter;
  start: Start;
  /** Plain words for the answer: the cursor's sectors that are no longer granted, now left out. */
  notice?: string;
}

/**
 * Validate everything, then check every named sector. Throws before any SQL; nothing unchecked goes on.
 * `widen` (a wake-up's count only, never the read): a named sector that the cursor does not follow is
 * followed from the cursor's position, where the read refuses it. Each named sector is still checked first.
 */
function resolveRequest(ctx: AuthContext, params: ChangesParams, widen = false): ChangesRequest {
  // Decoded first (no SQL), so that a refusal under a cursor can say how that cursor goes on.
  const given = typeof params.cursor === "string" ? decodeCursor(params.cursor) : null;
  const givenSectors = given && given.filter.sectors !== ALL ? given.filter.sectors.split(",") : null;
  let named: string[] | undefined;
  if (params.sectors !== undefined) {
    if (!Array.isArray(params.sectors) || params.sectors.length === 0) {
      throw new QueryValidationError("sectors must name at least one sector (omit it for every granted sector)");
    }
    for (const s of params.sectors) {
      if (typeof s !== "string") throw new QueryValidationError("sectors takes sector names");
      try {
        assertSector(ctx, s); // the permission check, first, for every named sector
      } catch (err) {
        // Under a cursor, a real sector that is not granted (any more) is refused with the way on.
        if (err instanceof AccessDenied && given && err.sector && ALL_SECTORS.includes(err.sector)) {
          if (givenSectors && !givenSectors.some((x) => ctx.grantedSectors.has(x))) throw noSectorLeft(givenSectors);
          throw new AccessDenied(err.sector, undefined, goOnWithout(err.sector));
        }
        throw err;
      }
      if (s.includes(".")) {
        throw new QueryValidationError(`sectors takes bare sector names (${s.split(".")[0]}, not ${s})`);
      }
    }
    named = [...new Set(params.sectors)].sort();
  }

  let namedKinds: ChangeKind[] | undefined;
  if (params.kinds !== undefined) {
    if (!Array.isArray(params.kinds) || params.kinds.length === 0) {
      throw new QueryValidationError(`kinds must name at least one of ${CHANGE_KINDS.join(", ")}`);
    }
    for (const k of params.kinds) {
      if (typeof k !== "string" || !(CHANGE_KINDS as readonly string[]).includes(k)) {
        throw new QueryValidationError(`unknown kind: ${quoted(k)} (allowed: ${CHANGE_KINDS.join(", ")})`);
      }
    }
    namedKinds = [...new Set(params.kinds)].sort() as ChangeKind[];
  }

  if (params.limit !== undefined && (typeof params.limit !== "number" || !Number.isInteger(params.limit) || params.limit < 1)) {
    throw new QueryValidationError(`limit must be an integer >= 1 (capped at ${MAX_LIMIT})`);
  }
  const limit = Math.min(params.limit ?? DEFAULT_LIMIT, MAX_LIMIT);

  if (params.cursor != null && params.since !== undefined) {
    throw new QueryValidationError("give cursor or since, not both");
  }
  let start: Start;
  let cursor: ChangeCursor | null = null;
  if (params.since !== undefined) {
    start = { from: "since", at: parseSince(params.since, Date.now()) };
  } else if (params.cursor == null) {
    start = { from: "now" };
  } else {
    if (typeof params.cursor !== "string") throw new QueryValidationError("cursor must be a string");
    cursor = given;
    start = { from: "cursor", cursor };
  }

  // Sectors. Named: those (each checked above). Left out: every sector granted NOW (a sector taken away is
  // simply not read, old entries included), or, under a cursor that names its sectors, those still granted.
  let sectors: string[];
  let sectorSpec = ALL;
  let notice: string | undefined;
  const followed = cursor && cursor.filter.sectors !== ALL ? cursor.filter.sectors.split(",") : null;
  if (named) {
    const wider = followed ? named.filter((x) => !followed.includes(x)) : [];
    if (wider.length > 0 && !widen) throw widening(cursor!.filter, `sectors ${wider.join(", ")}`);
    sectors = named;
    sectorSpec = named.join(",");
  } else if (followed) {
    sectors = followed.filter((x) => ctx.grantedSectors.has(x));
    const gone = followed.filter((x) => !ctx.grantedSectors.has(x));
    if (sectors.length === 0) throw noSectorLeft(gone);
    sectorSpec = sectors.join(",");
    if (gone.length > 0) {
      notice = `${gone.join(", ")} ${gone.length > 1 ? "are" : "is"} no longer granted: this cursor now follows ${sectors.join(", ")}.`;
    }
  } else {
    sectors = ALL_SECTORS.filter((s) => ctx.grantedSectors.has(s) && RECORDED_SECTORS.has(s)).sort();
  }

  // Kinds. Every kind named is the same question as no kinds: no filter, and the same cursor.
  const followedKinds = cursor && cursor.filter.kinds !== ALL ? (cursor.filter.kinds.split(",") as ChangeKind[]) : null;
  let kinds: ChangeKind[] | undefined;
  if (namedKinds) {
    const wider = followedKinds ? namedKinds.filter((k) => !followedKinds.includes(k)) : [];
    if (wider.length > 0) throw widening(cursor!.filter, `kinds ${wider.join(", ")}`);
    if (namedKinds.length < CHANGE_KINDS.length) kinds = namedKinds;
  } else if (followedKinds) {
    kinds = followedKinds;
  }
  const filter: CursorFilter = { sectors: sectorSpec, kinds: kinds ? kinds.join(",") : ALL };
  return { sectors, kinds, limit, filter, start, notice };
}

/** The refusal of a wider question under a cursor. */
function widening(followed: CursorFilter, extra: string): QueryValidationError {
  return new QueryValidationError(
    `this cursor follows ${describeFilter(followed)}, and this call adds ${extra}. Under a cursor a call may ask ` +
      "for fewer sectors or kinds, never more: a wider question would skip changes the cursor never looked at. " +
      "Ask for the cursor's sectors and kinds or fewer, or start another cursor for the wider question " +
      "(call without cursor, or with since).",
  );
}

function tooOldMessage(sectors: string[]): string {
  const list = sectors.join(", ");
  return (
    `Some changes in ${list} after your position are no longer held: the record keeps ${CHANGE_BOUNDS.maxAgeDays} days ` +
    `and at most ${CHANGE_BOUNDS.maxEntriesPerSector} changes per sector, and holds nothing from before it began. ` +
    `Read the current state of ${list} with query, then keep following cursor. This cursor is told this once; ` +
    "it is told again only if more is pruned."
  );
}

const RESET_MESSAGE =
  "This cursor is not from the record this store holds now (the store was restored from a backup, or the cursor " +
  "is not one Postern gave). Read the current state of the sectors you follow with query, then continue from cursor.";

/** The words for a hold that lasts too long to be a sync (CHANGE_BOUNDS.heldWarnAfterMs). */
export function heldTooLongMessage(since: Date, nowMs: number): string {
  const minutes = Math.max(1, Math.floor((nowMs - since.getTime()) / 60_000));
  return (
    `Changes have been held back since ${since.toISOString()} (${minutes} minutes). A session on the Postgres server ` +
    "has a write transaction open, and Postern gives out no change made after that transaction began until it " +
    "ends, so that none is skipped. A sync never takes this long. Tell the person: look on the Postgres server for " +
    "a session that is idle in a transaction (in pg_stat_activity: state 'idle in transaction', an old " +
    "xact_start), and end that transaction. Nothing is lost: keep your cursor, and the changes come when it ends."
  );
}

/**
 * The current values of the records in a page, under query()'s own rules: the SELECT is built by
 * buildSelect, so it is user-scoped, serves live rows only (and, in finance, served rows only), and
 * projects query's default fields (never `raw`, never a jsonb column). One statement per object per 200 ids.
 */
async function currentValues(
  q: PoolClient,
  ctx: AuthContext,
  entries: ChangeEntry[],
): Promise<Map<string, Record<string, unknown>>> {
  const idsByKey = new Map<string, Set<string>>();
  for (const e of entries) {
    const key = e.object === null ? undefined : KEY_BY_OBJECT.get(`${e.sector}\u0000${e.object}`);
    if (!key || !e.rowId) continue;
    const ids = idsByKey.get(key) ?? new Set<string>();
    ids.add(e.rowId);
    idsByKey.set(key, ids);
  }
  const out = new Map<string, Record<string, unknown>>();
  for (const [key, ids] of idsByKey) {
    const all = [...ids];
    for (let i = 0; i < all.length; i += CURRENT_CHUNK) {
      const chunk = all.slice(i, i + CURRENT_CHUNK);
      const { sql, values } = buildSelect(ctx, { sector: key, where: { id: { in: chunk } }, limit: chunk.length });
      const res = await q.query(sql, values);
      for (const row of res.rows as Array<Record<string, unknown>>) out.set(`${key}\u0000${String(row.id)}`, row);
    }
  }
  return out;
}

function toOut(e: ChangeEntry, current: Map<string, Record<string, unknown>> | null): ChangeOut {
  const key = e.object === null ? null : (KEY_BY_OBJECT.get(`${e.sector}\u0000${e.object}`) ?? null);
  const out: ChangeOut = {
    change_id: e.changeId,
    kind: e.kind,
    sector: e.sector,
    object: key,
    connection_id: e.connectionId,
    seen_at: e.seenAt.toISOString(),
  };
  if (e.rowId) out.record_id = e.rowId;
  if (e.sourceObjectId) out.source_object_id = e.sourceObjectId;
  if (e.fields) out.fields = e.fields;
  if (current) out.current = key && e.rowId ? (current.get(`${key}\u0000${e.rowId}`) ?? null) : null;
  return out;
}

/**
 * What changed since `cursor` (or since a time, or from now), for the caller's granted sectors.
 * AuthContext first; every named sector is denied before any SQL; every statement is user-scoped.
 */
export async function getChanges(ctx: AuthContext, params: ChangesParams = {}): Promise<ChangesResult> {
  const req = resolveRequest(ctx, params);
  const meta: Record<string, unknown> = { sectors: req.sectors.length, changes: 0 };
  return timed("get_changes", meta, async () => {
    const q = await pool.connect();
    try {
      // One snapshot, and the walks' plan (WALK_PLAN): one round trip.
      await q.query(`begin isolation level repeatable read read only; ${WALK_PLAN}`);
      const result = await readInOneSnapshot(q, ctx, params, req);
      await q.query("commit");
      meta.changes = result.count;
      return result;
    } catch (err) {
      await q.query("rollback").catch(() => {});
      throw err;
    } finally {
      q.release();
    }
  });
}

/**
 * THE WALKS' PLAN. The read's bound holds only while each walk is an ordered index walk that stops early
 * (src/changes/position.ts). With a window of readScanEntries rows, the planner weighs that walk against
 * reading the whole table and sorting it, and on a record shared by several people (the index's order then
 * does not follow the table's) it chose the second: a parallel scan of the table, sorted on disk, about 10,000
 * buffers where the walk reads under 60. So the read's transaction turns table and bitmap scans off for its
 * walks; the ordered index walk is then the only way in. JIT goes off too: a walk with a large window can
 * cost enough on paper to be compiled first, about 50 ms for a statement that runs in a fraction of one.
 * SET LOCAL ends with the transaction; the defaults come back before the current values are read
 * (`query`'s own statement, which keeps its own plan).
 */
const WALK_PLAN = "set local enable_seqscan = off; set local enable_bitmapscan = off; set local jit = off";
const QUERY_PLAN =
  "set local enable_seqscan to default; set local enable_bitmapscan to default; set local jit to default";

async function readInOneSnapshot(
  q: PoolClient,
  ctx: AuthContext,
  params: ChangesParams,
  req: ChangesRequest,
): Promise<ChangesResult> {
  const { sectors, kinds, limit, filter, start } = req;
  const fresh = async (): Promise<string> =>
    encodeCursor({ position: await positionNow(q), told: "0", toldFor: sectors, filter });
  const empty = (cursor: string): ChangesResult => ({
    status: "ok",
    truncated: false,
    count: 0,
    changes: [],
    cursor,
    has_more: false,
    held_back: false,
  });

  let from: ChangePosition;
  let tooOld: string[] = [];
  let told = "0";
  let toldFor: string[] = sectors; // the sectors `told` speaks for in the next cursor
  let gate: string | null = null; // this snapshot's gate, read with the position: the page need not read it again
  // ONE budget of examined entries for the whole call: what the `since` start used is not the page's.
  let budget = CHANGE_BOUNDS.readScanEntries;
  if (start.from === "since") {
    const at = await positionAtTime(q, ctx.userId, sectors, start.at, budget);
    from = at.position;
    gate = at.gate;
    tooOld = at.tooOld;
    told = at.newestMove ?? "0"; // every horizon was weighed against `since`, so all count as told
    budget -= at.examined;
  } else if (start.from === "now") {
    return empty(await fresh()); // start from now: no changes, a cursor
  } else {
    const cursor = start.cursor;
    const covered = cursor?.toldFor ?? [];
    const examined = cursor ? await examinePosition(q, ctx.userId, sectors, cursor.position, cursor.told, covered) : null;
    if (!cursor || !examined || examined.reset) {
      return { ...empty(await fresh()), status: "reset", truncated: true, message: RESET_MESSAGE, bounds: bounds() };
    }
    from = cursor.position;
    gate = examined.gate;
    tooOld = examined.tooOld;
    if (tooOld.length > 0) {
      // Told now, of every asked sector's horizon: the new value speaks for these sectors and no others.
      told = maxXid8Text(cursor.told, examined.newestMove);
      toldFor = sectors;
    } else {
      // Nothing said: `told` still speaks for what it did, and every asked sector now counts as told up to
      // it (each was weighed, the new ones against 0, and none had a prune past the cursor).
      told = cursor.told;
      toldFor = [...new Set([...covered, ...sectors])];
    }
  }

  const page = await readChangesAfter(q, ctx.userId, sectors, from, limit, { kinds, gate, budget });
  let current = null;
  if (params.includeCurrent === true) {
    await q.query(QUERY_PLAN);
    current = await currentValues(q, ctx, page.entries);
  }
  const changes = page.entries.map((e) => toOut(e, current));
  // has_more and held_back never both: while there is more to read now, the hold is not the next step.
  const heldBack = page.heldBack && !page.more;
  const result: ChangesResult = {
    status: tooOld.length > 0 ? "too_old" : "ok",
    truncated: tooOld.length > 0,
    count: changes.length,
    changes,
    cursor: encodeCursor({ position: page.next, told, toldFor, filter }),
    has_more: page.more,
    held_back: heldBack,
  };
  const messages: string[] = [];
  if (req.notice) messages.push(req.notice);
  if (tooOld.length > 0) {
    result.too_old = tooOld;
    messages.push(tooOldMessage(tooOld));
    result.bounds = bounds();
  }
  if (heldBack && page.heldSince) {
    result.held_since = page.heldSince.toISOString();
    // How long, by the database's clock: the clock the hold's start comes from.
    const forMs = page.heldForMs ?? 0;
    if (forMs > CHANGE_BOUNDS.heldWarnAfterMs) messages.push(heldTooLongMessage(page.heldSince, page.heldSince.getTime() + forMs));
  }
  if (messages.length > 0) result.message = messages.join(" ");
  return result;
}

// ── Counting, for a wake-up (ADR 0046) ────────────────────────────────────────────────────────────────
//
// A WAKE-UP IS A READ. It counts exactly what `getChanges` would return to the same caller from the same
// cursor: the same request rules (resolveRequest: every named sector checked first, a cursor narrows and
// never widens), the same snapshot, the same position check (reset, too old, said once), the same gate and
// the same budget of examined entries. It returns counts, kinds, sectors, record types and positions, and
// never a value: the agent reads the changes themselves with get_changes, from `from`.

export interface CountChangesParams {
  cursor?: string | null;
  sectors?: string[];
  kinds?: string[];
  /**
   * A named sector that the cursor does not follow is followed from the cursor's position, instead of being
   * refused as widening: a sector given back to a key is followed again (ADR 0046 decision 4). Every named
   * sector must still be granted now. Kinds are never widened.
   */
  widen?: boolean;
}

/** Matching changes of one (sector, record type, kind). `object` is the REGISTRY key, null for none. */
export interface ChangesGroup {
  sector: string;
  object: string | null;
  kind: ChangeKind;
  n: number;
}

export interface ChangesCount {
  status: "ok" | "too_old" | "reset";
  /** status is not ok (the Events `truncated`). */
  truncated: boolean;
  too_old?: string[];
  /** Matching changes between `from` and `cursor`; a lower bound when `more`. */
  count: number;
  /** The examined window filled before the gate: count again now, from `cursor`. */
  more: boolean;
  kinds: Partial<Record<ChangeKind, number>>;
  /** The sectors and REGISTRY keys that hold matching changes (sorted). */
  sectors: string[];
  objects: string[];
  /** The same counts, per (sector, record type, kind): for a caller that adds counts up across calls. */
  groups: ChangesGroup[];
  /** The earliest time Postern saw a matching change (a `since` that reads them all); null when none. */
  first_seen_at: string | null;
  /** A get_changes cursor that reads exactly these changes first: the start position, with this call's filter. */
  from: string;
  /** Continue from here. */
  cursor: string;
}

/**
 * Count what `getChanges(ctx, {cursor, sectors, kinds})` would return, without returning it. AuthContext
 * first; every named sector denied before any SQL; user-scoped. No cursor: start from now (nothing counted,
 * a cursor). It writes no duration line of its own: a held stream calls it every few seconds, and its
 * callers time it.
 */
export async function countChanges(ctx: AuthContext, params: CountChangesParams = {}): Promise<ChangesCount> {
  const req = resolveRequest(ctx, { cursor: params.cursor, sectors: params.sectors, kinds: params.kinds }, params.widen === true);
  const q = await pool.connect();
  try {
    await q.query(`begin isolation level repeatable read read only; ${WALK_PLAN}`);
    const result = await countInOneSnapshot(q, ctx, req);
    await q.query("commit");
    return result;
  } catch (err) {
    await q.query("rollback").catch(() => {});
    throw err;
  } finally {
    q.release();
  }
}

/**
 * THE CHEAP QUESTION a held stream asks before it counts: has anything been recorded for this caller, in
 * these sectors (each checked first, as the read checks it; default: every sector granted now), past this
 * cursor? One indexed statement, user-scoped, of any kind and with no gate: a yes is only a reason to count
 * (the count then applies the kinds, the gate and the position check), so a yes for an entry that the count
 * does not take yet costs one count and loses nothing. A cursor that is not this store's (a restore, or not
 * a cursor) answers yes, so that the count says reset.
 */
export async function changesRecordedAfter(ctx: AuthContext, params: { cursor: string; sectors?: string[]; widen?: boolean }): Promise<boolean> {
  const req = resolveRequest(ctx, { cursor: params.cursor, sectors: params.sectors }, params.widen === true);
  if (req.start.from !== "cursor" || !req.start.cursor) return true;
  if (req.sectors.length === 0) return false;
  const pos = req.start.cursor.position;
  // One probe of the position index per sector (an equality on the sector, then the position as a range),
  // so the answer costs a few index pages whatever the record holds below the cursor. Sectors are values.
  const values: unknown[] = [ctx.userId, pos.txid, pos.seq, pos.generation];
  const probes = req.sectors.map((sector) => {
    values.push(sector);
    return `exists (select 1 from change_log l where l.user_id = $1 and l.sector = $${values.length}
                       and (l.txid, l.seq) > ($2::xid8, $3::bigint))`;
  });
  const r = await pool.query<{ any: boolean; same: boolean | null }>(
    `select (${probes.join(" or ")}) as any,
            (select generation::text = $4 from change_log_meta where id = 1) as same`,
    values,
  );
  const row = r.rows[0];
  return row.same !== true || row.any === true;
}

async function countInOneSnapshot(q: PoolClient, ctx: AuthContext, req: ChangesRequest): Promise<ChangesCount> {
  const { sectors, kinds, filter, start } = req;
  const none = (cursor: string, status: ChangesCount["status"]): ChangesCount => ({
    status,
    truncated: status !== "ok",
    count: 0,
    more: false,
    kinds: {},
    sectors: [],
    objects: [],
    groups: [],
    first_seen_at: null,
    from: cursor,
    cursor,
  });
  const fresh = async (): Promise<string> =>
    encodeCursor({ position: await positionNow(q), told: "0", toldFor: sectors, filter });
  if (start.from !== "cursor") return none(await fresh(), "ok"); // start from now (a `since` never reaches here)
  const cursor = start.cursor;
  const covered = cursor?.toldFor ?? [];
  const examined = cursor ? await examinePosition(q, ctx.userId, sectors, cursor.position, cursor.told, covered) : null;
  if (!cursor || !examined || examined.reset) return none(await fresh(), "reset");
  const tooOld = examined.tooOld;
  // The `told` bookkeeping, exactly as the read does it (readInOneSnapshot).
  const told = tooOld.length > 0 ? maxXid8Text(cursor.told, examined.newestMove) : cursor.told;
  const toldFor = tooOld.length > 0 ? sectors : [...new Set([...covered, ...sectors])];
  const counted = await countChangesAfter(q, ctx.userId, sectors, cursor.position, { kinds, gate: examined.gate });
  const groups: ChangesGroup[] = counted.groups.map((g) => ({
    sector: g.sector,
    object: g.object === null ? null : (KEY_BY_OBJECT.get(`${g.sector}\u0000${g.object}`) ?? null),
    kind: g.kind as ChangeKind,
    n: g.n,
  }));
  const result: ChangesCount = {
    status: tooOld.length > 0 ? "too_old" : "ok",
    truncated: tooOld.length > 0,
    ...summarizeGroups(groups),
    more: counted.more,
    groups,
    first_seen_at: counted.firstSeen ? counted.firstSeen.toISOString() : null,
    // The start position with THIS call's filter (a narrowed one, if the call narrowed), so that
    // get_changes from it reads these changes and no others.
    from: encodeCursor({ position: cursor.position, told: cursor.told, toldFor: covered, filter }),
    cursor: encodeCursor({ position: counted.next, told, toldFor, filter }),
  };
  if (tooOld.length > 0) result.too_old = tooOld;
  return result;
}

/** Count, kinds, sectors and record types of a set of groups (a wake-up's figures). */
export function summarizeGroups(groups: readonly ChangesGroup[]): Pick<ChangesCount, "count" | "kinds" | "sectors" | "objects"> {
  const kinds: Partial<Record<ChangeKind, number>> = {};
  const sectors = new Set<string>();
  const objects = new Set<string>();
  let count = 0;
  for (const g of groups) {
    if (g.n <= 0) continue;
    count += g.n;
    kinds[g.kind] = (kinds[g.kind] ?? 0) + g.n;
    sectors.add(g.sector);
    if (g.object !== null) objects.add(g.object);
  }
  return { count, kinds, sectors: [...sectors].sort(), objects: [...objects].sort() };
}

/** The audit's coarse sector for a get_changes call: the one sector asked for, else null (several, or all). */
export function changesAuditSector(params: ChangesParams | undefined): string | null {
  const s = params?.sectors;
  if (!Array.isArray(s) || s.length !== 1 || typeof s[0] !== "string") return null;
  try {
    return sectorOf(s[0]);
  } catch {
    return null;
  }
}
