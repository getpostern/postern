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
//        sectors? bare sector names (default: every granted sector). Each is checked before any SQL.
//        kinds?   any of appeared | changed | removed | returned | replaced.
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
// A CURSOR FOLLOWS ONE QUESTION. It carries the sectors and kinds it was made with, and a call that asks
// for other ones is refused. A cursor continues from the last place it looked, so a wider question under
// the same cursor would skip what the narrower one never looked at.
//
// THE COST OF ONE CALL IS BOUNDED (src/changes/position.ts): every scan stops after a fixed number of
// entries, so a filter that matches little returns a short page whose cursor has moved on.
//
// THE POLL MODE OF THE MCP EVENTS EXTENSION is the shape this keeps close to, without implementing it: an
// absent cursor starts from now with no events; an unusable cursor is not an error but a fresh cursor with
// `truncated`; order holds; the server keeps no state per client. One change maps 1:1 onto one event:
// `change_id` is the eventId, `kind` the name, `seen_at` the timestamp, the rest the data.
//
// ONE SNAPSHOT. The position check, the page and the current values are read in one read-only
// REPEATABLE READ transaction. Read separately, a prune that commits between the check and the page would
// delete entries the check said were still held: the answer would be short and still say `ok`.
//
// Finance entries come only from the finance publish step (a later pull request); until then the finance
// sector answers with no changes. Nothing here reads change_log_stage.

import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { assertSector, sectorOf, ALL_SECTORS, type AuthContext } from "../auth/index.js";
import { timed } from "../obs/duration.js";
import { REGISTRY } from "./schema.js";
import { QueryValidationError, buildSelect } from "./query.js";
import { CHANGE_BOUNDS } from "../changes/bounds.js";
import {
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
  /** changed / returned: {field: [before, after]}. Absent for appeared and removed (identity only). */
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
// `c1.<generation>.<txid>.<seq>.<told>.<sectors>.<kinds>`. Opaque to an agent; stable for us.
//   generation, txid, seq  the position (src/changes/position.ts).
//   told     the newest horizon move this cursor was already told about (0: none), so a prune is
//            reported once per cursor walk.
//   sectors  `*` (the default: every sector granted at each call) or the sorted names, comma-separated.
//   kinds    `*` (every kind) or the sorted kinds, comma-separated.

const CURSOR_PREFIX = "c1";
const MAX_CURSOR_CHARS = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECTOR_LIST = /^[a-z][a-z0-9_]*(,[a-z][a-z0-9_]*)*$/;
const ALL = "*";

/** What a cursor follows: `*` or a sorted, comma-separated list, for sectors and for kinds. */
export interface CursorFilter {
  sectors: string;
  kinds: string;
}

export interface ChangeCursor {
  position: ChangePosition;
  told: string;
  filter: CursorFilter;
}

export function encodeCursor(c: ChangeCursor): string {
  const p = c.position;
  return [CURSOR_PREFIX, p.generation, p.txid, p.seq, c.told, c.filter.sectors, c.filter.kinds].join(".");
}

/** null for anything that is not a cursor Postern could have given (the caller answers that as a reset). */
export function decodeCursor(s: string): ChangeCursor | null {
  if (s.length > MAX_CURSOR_CHARS) return null;
  const parts = s.split(".");
  if (parts.length !== 7 || parts[0] !== CURSOR_PREFIX) return null;
  const [, generation, txid, seq, told, sectors, kinds] = parts;
  if (!UUID.test(generation) || !isXid8Text(txid) || !isSeqText(seq) || !isXid8Text(told)) return null;
  if (sectors !== ALL && !SECTOR_LIST.test(sectors)) return null;
  if (kinds !== ALL && !kinds.split(",").every((k) => (CHANGE_KINDS as readonly string[]).includes(k))) return null;
  return { position: { generation, txid, seq }, told, filter: { sectors, kinds } };
}

function describeFilter(f: CursorFilter): string {
  const sectors = f.sectors === ALL ? "every granted sector" : f.sectors.split(",").join(", ");
  const kinds = f.kinds === ALL ? "every kind" : f.kinds.split(",").join(", ");
  return `sectors: ${sectors}; kinds: ${kinds}`;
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
}

/** Validate everything, then check every named sector. Throws before any SQL; nothing unchecked goes on. */
function resolveRequest(ctx: AuthContext, params: ChangesParams): ChangesRequest {
  let sectors: string[];
  let sectorSpec = ALL;
  if (params.sectors !== undefined) {
    if (!Array.isArray(params.sectors) || params.sectors.length === 0) {
      throw new QueryValidationError("sectors must name at least one sector (omit it for every granted sector)");
    }
    for (const s of params.sectors) {
      if (typeof s !== "string") throw new QueryValidationError("sectors takes sector names");
      assertSector(ctx, s); // the permission check, first, for every named sector
      if (s.includes(".")) {
        throw new QueryValidationError(`sectors takes bare sector names (${s.split(".")[0]}, not ${s})`);
      }
    }
    sectors = [...new Set(params.sectors)].sort();
    sectorSpec = sectors.join(",");
  } else {
    // Every sector granted NOW: a sector taken away is simply not read, old entries included.
    sectors = ALL_SECTORS.filter((s) => ctx.grantedSectors.has(s) && RECORDED_SECTORS.has(s)).sort();
  }

  let kinds: ChangeKind[] | undefined;
  let kindSpec = ALL;
  if (params.kinds !== undefined) {
    if (!Array.isArray(params.kinds) || params.kinds.length === 0) {
      throw new QueryValidationError(`kinds must name at least one of ${CHANGE_KINDS.join(", ")}`);
    }
    for (const k of params.kinds) {
      if (typeof k !== "string" || !(CHANGE_KINDS as readonly string[]).includes(k)) {
        throw new QueryValidationError(`unknown kind: ${quoted(k)} (allowed: ${CHANGE_KINDS.join(", ")})`);
      }
    }
    const unique = [...new Set(params.kinds)].sort() as ChangeKind[];
    // Every kind named is the same question as no kinds: no filter, and the same cursor.
    if (unique.length < CHANGE_KINDS.length) {
      kinds = unique;
      kindSpec = unique.join(",");
    }
  }

  if (params.limit !== undefined && (typeof params.limit !== "number" || !Number.isInteger(params.limit) || params.limit < 1)) {
    throw new QueryValidationError(`limit must be an integer >= 1 (capped at ${MAX_LIMIT})`);
  }
  const limit = Math.min(params.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const filter: CursorFilter = { sectors: sectorSpec, kinds: kindSpec };

  if (params.cursor != null && params.since !== undefined) {
    throw new QueryValidationError("give cursor or since, not both");
  }
  let start: Start;
  if (params.since !== undefined) {
    start = { from: "since", at: parseSince(params.since, Date.now()) };
  } else if (params.cursor == null) {
    start = { from: "now" };
  } else {
    if (typeof params.cursor !== "string") throw new QueryValidationError("cursor must be a string");
    const cursor = decodeCursor(params.cursor);
    if (cursor && (cursor.filter.sectors !== filter.sectors || cursor.filter.kinds !== filter.kinds)) {
      throw new QueryValidationError(
        `this cursor follows ${describeFilter(cursor.filter)}, and this call asks for ${describeFilter(filter)}. ` +
          "A cursor follows one question: under other sectors or kinds it would skip changes. Ask with the same " +
          "sectors and kinds, or start another cursor for the new question (call without cursor, or with since).",
      );
    }
    start = { from: "cursor", cursor };
  }
  return { sectors, kinds, limit, filter, start };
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
  const fresh = async (): Promise<string> => encodeCursor({ position: await positionNow(q), told: "0", filter });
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
  let gate: string | null = null; // this snapshot's gate, read with the position: the page need not read it again
  if (start.from === "since") {
    const at = await positionAtTime(q, ctx.userId, sectors, start.at);
    from = at.position;
    gate = at.gate;
    tooOld = at.tooOld;
    told = at.newestMove ?? "0"; // every horizon was weighed against `since`, so all count as told
  } else if (start.from === "now") {
    return empty(await fresh()); // start from now: no changes, a cursor
  } else {
    const cursor = start.cursor;
    const examined = cursor ? await examinePosition(q, ctx.userId, sectors, cursor.position, cursor.told) : null;
    if (!cursor || !examined || examined.reset) {
      return { ...empty(await fresh()), status: "reset", truncated: true, message: RESET_MESSAGE, bounds: bounds() };
    }
    from = cursor.position;
    gate = examined.gate;
    tooOld = examined.tooOld;
    told = tooOld.length > 0 ? maxXid8Text(cursor.told, examined.newestMove) : cursor.told;
  }

  const page = await readChangesAfter(q, ctx.userId, sectors, from, limit, { kinds, gate });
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
    cursor: encodeCursor({ position: page.next, told, filter }),
    has_more: page.more,
    held_back: heldBack,
  };
  const messages: string[] = [];
  if (tooOld.length > 0) {
    result.too_old = tooOld;
    messages.push(tooOldMessage(tooOld));
    result.bounds = bounds();
  }
  if (heldBack && page.heldSince) {
    result.held_since = page.heldSince.toISOString();
    const now = Date.now();
    if (now - page.heldSince.getTime() > CHANGE_BOUNDS.heldWarnAfterMs) messages.push(heldTooLongMessage(page.heldSince, now));
  }
  if (messages.length > 0) result.message = messages.join(" ");
  return result;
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
