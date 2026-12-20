// get_changes — what changed since a position (ADR 0042, plan docs/specs/know-what-changed.md).
//
// One core primitive over the record of changes. The adapters (MCP `get_changes`, REST `POST /api/changes`)
// call this and decide nothing. The agent keeps the position (`cursor`); Postern keeps no state per agent,
// so a cursor survives a restart, a new session and a rotated key, and gives no access by itself: every
// statement is scoped to the CALLER's user and to the sectors the caller is granted NOW.
//
// THE CONTRACT
//   in:  cursor?  a cursor from an earlier answer. Absent or null: start from now (no changes, a cursor).
//        since?   an ISO time instead of a cursor: start with what Postern saw at or after it.
//        sectors? bare sector names (default: every granted sector). Each is checked before any SQL.
//        kinds?   any of appeared | changed | removed | returned | replaced.
//        limit?   1..500, default 100.
//        includeCurrent?  attach each record's CURRENT values, exactly as `query` would serve them.
//   out: status   ok       every change after the cursor, in the asked sectors, is here or on a later page;
//                 too_old  for the sectors in `too_old` the record no longer reaches back to the cursor
//                          (pruning, or a time before the record began): some of their changes are gone.
//                          Everything still held comes as usual; read those sectors' current state.
//                 reset    the cursor is from no record this store holds (a restore from a backup, or not a
//                          cursor Postern gave). No changes; `cursor` is a fresh one from now.
//        truncated  status is not ok (the poll-mode flag).
//        changes, count, cursor, has_more (a full page: ask again now), held_back (newer changes wait
//        behind an open write: ask again LATER, not now).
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
  decodePosition,
  encodePosition,
  examinePosition,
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
  /** Plain words, on too_old and reset only: what happened and what to do. */
  message?: string;
  bounds?: { max_age_days: number; max_entries_per_sector: number };
  count: number;
  changes: ChangeOut[];
  cursor: string;
  has_more: boolean;
  held_back: boolean;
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

/** Validate everything that needs no SQL, then check every named sector. Throws before any SQL. */
function resolveRequest(ctx: AuthContext, params: ChangesParams): { sectors: string[]; kinds?: ChangeKind[]; limit: number } {
  let sectors: string[];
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
  } else {
    // Every sector granted NOW: a sector taken away is simply not read, old entries included.
    sectors = ALL_SECTORS.filter((s) => ctx.grantedSectors.has(s) && RECORDED_SECTORS.has(s)).sort();
  }

  let kinds: ChangeKind[] | undefined;
  if (params.kinds !== undefined) {
    if (!Array.isArray(params.kinds) || params.kinds.length === 0) {
      throw new QueryValidationError(`kinds must name at least one of ${CHANGE_KINDS.join(", ")}`);
    }
    for (const k of params.kinds) {
      if (!(CHANGE_KINDS as readonly string[]).includes(k)) {
        throw new QueryValidationError(`unknown kind: ${String(k)} (allowed: ${CHANGE_KINDS.join(", ")})`);
      }
    }
    kinds = [...new Set(params.kinds)] as ChangeKind[];
  }

  if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 1)) {
    throw new QueryValidationError(`limit must be an integer >= 1 (capped at ${MAX_LIMIT})`);
  }
  const limit = Math.min(params.limit ?? DEFAULT_LIMIT, MAX_LIMIT);

  if (params.cursor != null && params.since !== undefined) {
    throw new QueryValidationError("give cursor or since, not both");
  }
  if (params.cursor != null && typeof params.cursor !== "string") throw new QueryValidationError("cursor must be a string");
  if (params.since !== undefined) {
    if (typeof params.since !== "string" || Number.isNaN(Date.parse(params.since))) {
      throw new QueryValidationError(`since must be an ISO-8601 time; got '${String(params.since)}'`);
    }
  }
  return { sectors, kinds, limit };
}

function tooOldMessage(sectors: string[]): string {
  const list = sectors.join(", ");
  return (
    `Some changes in ${list} after your position are no longer held: the record keeps ${CHANGE_BOUNDS.maxAgeDays} days ` +
    `and at most ${CHANGE_BOUNDS.maxEntriesPerSector} changes per sector, and holds nothing from before it began. ` +
    `Read the current state of ${list} with query, then keep following cursor.`
  );
}

const RESET_MESSAGE =
  "This cursor is not from the record this store holds now (the store was restored from a backup, or the cursor " +
  "is not one Postern gave). Read the current state of the sectors you follow with query, then continue from cursor.";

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
  const { sectors, kinds, limit } = resolveRequest(ctx, params);
  const meta: Record<string, unknown> = { sectors: sectors.length, changes: 0 };
  return timed("get_changes", meta, async () => {
    const q = await pool.connect();
    try {
      await q.query("begin isolation level repeatable read read only");
      const result = await readInOneSnapshot(q, ctx, params, sectors, kinds, limit);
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

async function readInOneSnapshot(
  q: PoolClient,
  ctx: AuthContext,
  params: ChangesParams,
  sectors: string[],
  kinds: ChangeKind[] | undefined,
  limit: number,
): Promise<ChangesResult> {
  const fresh = async (): Promise<string> => encodePosition(await positionNow(q));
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
  if (params.since !== undefined) {
    const at = await positionAtTime(q, ctx.userId, sectors, new Date(params.since));
    from = at.position;
    tooOld = at.tooOld;
  } else if (params.cursor == null) {
    return empty(await fresh()); // start from now: no changes, a cursor
  } else {
    const pos = decodePosition(params.cursor);
    const examined = pos ? await examinePosition(q, ctx.userId, sectors, pos) : null;
    if (!pos || !examined || examined.reset) {
      return { ...empty(await fresh()), status: "reset", truncated: true, message: RESET_MESSAGE, bounds: bounds() };
    }
    from = pos;
    tooOld = examined.tooOld;
  }

  const page = await readChangesAfter(q, ctx.userId, sectors, from, limit, { kinds });
  const current = params.includeCurrent === true ? await currentValues(q, ctx, page.entries) : null;
  const changes = page.entries.map((e) => toOut(e, current));
  const result: ChangesResult = {
    status: tooOld.length > 0 ? "too_old" : "ok",
    truncated: tooOld.length > 0,
    count: changes.length,
    changes,
    cursor: encodePosition(page.next),
    has_more: page.more,
    held_back: page.heldBack,
  };
  if (tooOld.length > 0) {
    result.too_old = tooOld;
    result.message = tooOldMessage(tooOld);
    result.bounds = bounds();
  }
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
