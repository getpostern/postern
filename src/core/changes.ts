// get_changes — what changed since a position (ADR 0042, plan docs/specs/know-what-changed.md).
//
// One core primitive over the record of changes. The adapters (MCP `get_changes`, REST `POST /api/changes`)
// call this and decide nothing. The agent keeps the position (`cursor`); Postern keeps no state per agent,
// so a cursor survives a restart, a new session and a rotated agent key, and gives no access by itself:
// every statement is scoped to the CALLER's user and to the sectors the caller is granted NOW. Nor does it
// tell anything: it is sealed, opens only for the user it was made for, and holds the database's counters
// out of the agent's sight (THE CURSOR, below).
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
//                 reset    the cursor is from no record this store holds (a restore from a backup), or it
//                          is not a cursor Postern gave this user (changed, made up, another user's, sealed
//                          before a rotation of the vault's key). One answer for all of them. No changes;
//                          `cursor` is a fresh one from now.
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

import { createHmac } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { AccessDenied, assertSector, sectorOf, ALL_SECTORS, type AuthContext } from "../auth/index.js";
import { timed } from "../obs/duration.js";
import { REGISTRY } from "./schema.js";
import { QueryValidationError, buildSelect, recordSatisfies, strictWhereProblem, unknownSectorError } from "./query.js";
import { CursorKeyUnavailable } from "./errors.js";
import { CHANGE_BOUNDS } from "../changes/bounds.js";
import { aeadOpen, aeadSeal } from "../secrets/aead.js";
import { purposeKey } from "../secrets/key.js";
import {
  comparePositions,
  countChangesAfter,
  currentGeneration,
  entryMatches,
  examinePosition,
  isSeqText,
  maxXid8Text,
  positionAtTime,
  positionNow,
  readChangesAfter,
  walkEntries,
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
  /** One REGISTRY key: only changes of that object's records (design note §15). */
  object?: string;
  /** With `object`: only changes of records that satisfy this, in `query`'s grammar for that object. */
  where?: Record<string, unknown>;
}

/** A condition on values: one object, and `where` in query's grammar. */
export interface ChangeCondition {
  key: string;
  where: Record<string, unknown>;
  /** A keyed digest of the condition, hex: what a cursor binds. */
  digest: string;
}

/** The most `where` may hold: fields, and characters of its JSON. */
export const WHERE_BOUNDS = { fields: 16, jsonChars: 2_048 } as const;

/**
 * What a condition may cost (design note §17). A read or count with a condition examines at most
 * `readEntries` entries per call (each one record probe), then says `has_more`/`more`. The matcher's walk of
 * one user, when the user has requests with a condition, examines at most `probesPerTick` divided among them
 * (at least `minWalk` entries), so one tick's work for one user is bounded and the rest waits for the next.
 */
export const CONDITION_BOUNDS = { readEntries: 2_000, probesPerTick: 20_000, minWalk: 100 } as const;

/** `where` with its keys sorted at every level: one condition, one text (a request's id, a cursor's digest). */
export function canonicalWhere(where: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(canonicalJson(where)) as Record<string, unknown>;
}

/** A canonical JSON text: object keys sorted at every level; arrays in order. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * The condition of a call, checked: `object` a REGISTRY key whose sector the key is granted now (checked
 * first), `where` bounded and validated by query's own builder (its own messages), before any SQL runs.
 */
export function resolveCondition(ctx: AuthContext, object: unknown, where: unknown): ChangeCondition | undefined {
  if (object === undefined) {
    if (where !== undefined) throw new QueryValidationError("where needs object: the REGISTRY key whose records it is about (such as finance.transaction)");
    return undefined;
  }
  if (typeof object !== "string" || object.length > 64) throw new QueryValidationError("object takes one REGISTRY key (such as finance.transaction)");
  assertSector(ctx, object); // the permission check, first
  if (!Object.hasOwn(REGISTRY, object)) throw unknownSectorError(object, "object");
  let w: Record<string, unknown> = {};
  if (where !== undefined) {
    if (where === null || typeof where !== "object" || Array.isArray(where)) throw new QueryValidationError("where must be an object of fields, as query takes it");
    if (Object.keys(where).length > WHERE_BOUNDS.fields) throw new QueryValidationError(`where may name at most ${WHERE_BOUNDS.fields} fields`);
    // Fields and operators in query's own words first; then exact values only (design note §17), before
    // anything is canonical: a non-finite number would become `null` in JSON, and so another condition.
    recordSatisfies(object, where as Record<string, unknown>, [], "$1", "$2");
    const problem = strictWhereProblem(object, where as Record<string, unknown>);
    if (problem) throw new QueryValidationError(problem);
    const text = canonicalJson(where);
    if (text.length > WHERE_BOUNDS.jsonChars) throw new QueryValidationError(`where may be at most ${WHERE_BOUNDS.jsonChars} characters of JSON`);
    w = JSON.parse(text) as Record<string, unknown>;
    recordSatisfies(object, w, [], "$1", "$2"); // query's own validation; the SQL is built again where it runs
  }
  const digest = createHmac("sha256", conditionKey()).update(`${object}\n${canonicalJson(w)}`).digest().subarray(0, CONDITION_BYTES).toString("hex");
  return { key: object, where: w, digest };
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
  /**
   * With held_back: since when the first change this read would give has waited (ISO time): the caller's own
   * change, never the start of the write that holds it, which may be another user's.
   */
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
// SEALED (plan: "A position tells nothing about what the caller may not read"; design note, section 20).
// A position is the database's own counters: a transaction id of the whole Postgres server and the record's
// entry number, which move with every user's and every sector's writes. So the agent never sees them, and
// cannot make one up: a cursor is `base64url(version ‖ nonce ‖ AES-256-GCM(fields) ‖ tag)`, sealed with the
// vault's AEAD (src/secrets/aead.ts: a fresh random 96-bit nonce, a 128-bit tag) under a key derived from
// the vault's master key for this purpose alone (src/secrets/key.ts `purposeKey`). The form's version and
// the USER are its associated data, so a cursor opens only for the user it was made for. A cursor that
// does not open, whatever is wrong with it, is `null`, and the read answers it as `reset`: one answer. The
// length is fixed (75 bytes, so 100 characters, every one carrying six bits), and two cursors for one
// position share nothing. A rotation of the master key makes every cursor before it a `reset`.
//
// The sealed fields, 46 bytes, numbers big-endian:
//   generation 16, txid 8, seq 8   the position (src/changes/position.ts).
//   told 8      the newest horizon move this cursor was already told about (0: none), so a prune is
//               reported once per cursor walk.
//   toldFor 2   the sectors `told` speaks for, as bits of CURSOR_SECTOR_BITS. Under `*` the sectors asked
//               change with the grants; a sector granted later was told nothing, whatever `told` says.
//   flags 1     bit 0: the sectors are `*` (the default: every sector granted at each call); bit 1: the
//               kinds are `*` (every kind).
//   sectors 2   otherwise the sectors followed, as bits of CURSOR_SECTOR_BITS.
//   kinds 1     otherwise the kinds followed, as bits of CURSOR_KIND_BITS.
// In a ChangeCursor the sectors and kinds are `*` or the sorted names, comma-separated (CursorFilter).

/** The form's version, the first byte of every cursor. 1 was the first build's text form (never released). */
const CURSOR_VERSION = 2;
/** What the cursor key is derived for (src/secrets/key.ts `purposeKey`): no other purpose shares it. */
const CURSOR_PURPOSE = "get_changes cursor";
const FIELDS_BYTES = 46;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SEALED_BYTES = 1 + NONCE_BYTES + FIELDS_BYTES + TAG_BYTES; // 75, a multiple of 3: no padding, no spare bits
/** A cursor that binds a condition (design note §15): the same fields, then the condition's keyed digest. */
const CONDITION_VERSION = 3;
const CONDITION_BYTES = 9;
const CONDITION_SEALED_BYTES = SEALED_BYTES + CONDITION_BYTES; // 84, a multiple of 3 too
export const CONDITION_CURSOR_CHARS = (CONDITION_SEALED_BYTES / 3) * 4;
const CONDITION_FLAG = 4;
/** Every cursor's length. Below MAX_CURSOR_CHARS, the bound stated to the code that keeps cursors. */
export const CURSOR_CHARS = (SEALED_BYTES / 3) * 4;
export const MAX_CURSOR_CHARS = 512;
const CURSOR_TEXT = /^[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ALL = "*";
const ALL_SECTORS_FLAG = 1;
const ALL_KINDS_FLAG = 2;

/**
 * Each sector's bit in a cursor. APPEND ONLY: cursors in agents' hands name sectors by these bits, so a
 * sector moved to another bit would make a cursor follow, or look told about, a sector it never did. A
 * sector missing here cannot be followed by a cursor (encodeCursor throws) and is never in a `toldFor`
 * mask, so it is weighed as told nothing (a prune may be said twice, never not at all); a unit test fails
 * until a new sector is added at the end.
 */
export const CURSOR_SECTOR_BITS: readonly string[] = ["finance", "health", "mail", "contacts", "calendar", "home"];
/** Each kind's bit in a cursor. APPEND ONLY, for the same reason; a unit test pins it. */
export const CURSOR_KIND_BITS: readonly string[] = ["appeared", "changed", "removed", "returned", "replaced"];

/** The bits of `names` in `table`. `strict`: a name with no bit is a bug here, never a silent drop. */
function toBits(names: readonly string[], table: readonly string[], strict: boolean): number {
  let m = 0;
  for (const n of names) {
    const bit = table.indexOf(n);
    if (bit >= 0) m |= 1 << bit;
    else if (strict) throw new Error(`change cursor: '${n}' has no bit (add it at the end of the cursor's bit table)`);
  }
  return m;
}

/** The names of the bits of `m`, in table order; null when `m` has a bit the table does not name. */
function fromBits(m: number, table: readonly string[]): string[] | null {
  if (m >>> table.length !== 0) return null;
  return table.filter((_n, bit) => (m & (1 << bit)) !== 0);
}

/** What a cursor follows: `*` or a sorted, comma-separated list, for sectors and for kinds. */
export interface CursorFilter {
  sectors: string;
  kinds: string;
  /** The condition this cursor binds: its keyed digest, hex. Absent: none. */
  condition?: string;
}

export interface ChangeCursor {
  position: ChangePosition;
  told: string;
  /** The sectors `told` speaks for (sorted as CURSOR_SECTOR_BITS). Absent: the sectors the cursor follows. */
  toldFor?: string[];
  filter: CursorFilter;
}

// The cursor key's failure is CursorKeyUnavailable (errors.ts, the closed list of the caller's errors): an
// agent gets one fixed sentence; the operator's log gets the cause. Re-exported here.
export { CursorKeyUnavailable };

/** The key of a condition's digest: its own purpose, never the position's seal key. */
function conditionKey(): Buffer {
  try {
    return purposeKey(CONDITION_PURPOSE);
  } catch (err) {
    process.stderr.write(`[pci-gateway] get_changes: the vault key could not be resolved: ${err instanceof Error ? err.message : String(err)}\n`);
    throw new CursorKeyUnavailable();
  }
}
const CONDITION_PURPOSE = "get_changes condition";

function cursorKey(): Buffer {
  try {
    return purposeKey(CURSOR_PURPOSE);
  } catch (err) {
    // stderr only (stdout is the MCP stdio protocol channel). The cause names a path, never key bytes.
    process.stderr.write(`[pci-gateway] get_changes: the vault key could not be resolved: ${err instanceof Error ? err.message : String(err)}\n`);
    throw new CursorKeyUnavailable();
  }
}

/** The associated data of a cursor: the form's version, and the user it opens for. */
function cursorAad(userId: string, version = CURSOR_VERSION): string {
  return `postern ${CURSOR_PURPOSE} v${version} user ${userId}`;
}

/**
 * Seal a cursor for `userId`. `key` is for tests; the read always uses the installation's cursor key.
 * Throws only on a cursor Postern cannot have made (a number past 64 bits, a sector or kind with no bit).
 */
export function encodeCursor(c: ChangeCursor, userId: string, key?: Buffer): string {
  const p = c.position;
  if (!UUID.test(p.generation)) throw new Error("change cursor: the generation is not a uuid");
  const toldFor = c.toldFor ?? (c.filter.sectors === ALL ? [] : c.filter.sectors.split(","));
  const f = Buffer.alloc(FIELDS_BYTES);
  Buffer.from(p.generation.replace(/-/g, ""), "hex").copy(f, 0);
  f.writeBigUInt64BE(BigInt(p.txid), 16);
  f.writeBigUInt64BE(BigInt(p.seq), 24);
  f.writeBigUInt64BE(BigInt(c.told), 32);
  f.writeUInt16BE(toBits(toldFor, CURSOR_SECTOR_BITS, false), 40);
  const allSectors = c.filter.sectors === ALL;
  const allKinds = c.filter.kinds === ALL;
  f[42] = (allSectors ? ALL_SECTORS_FLAG : 0) | (allKinds ? ALL_KINDS_FLAG : 0);
  f.writeUInt16BE(allSectors ? 0 : toBits(c.filter.sectors.split(","), CURSOR_SECTOR_BITS, true), 43);
  f[45] = allKinds ? 0 : toBits(c.filter.kinds.split(","), CURSOR_KIND_BITS, true);
  const cond = c.filter.condition;
  if (cond !== undefined && !/^[0-9a-f]{18}$/.test(cond)) throw new Error("change cursor: the condition is not a digest");
  const fields = cond === undefined ? f : Buffer.concat([f, Buffer.from(cond, "hex")]);
  if (cond !== undefined) fields[42] |= CONDITION_FLAG;
  const version = cond === undefined ? CURSOR_VERSION : CONDITION_VERSION;
  const { ciphertext, nonce } = aeadSeal(key ?? cursorKey(), fields, cursorAad(userId, version));
  const sealed = Buffer.concat([Buffer.of(version), nonce, ciphertext]);
  if (sealed.length !== (cond === undefined ? SEALED_BYTES : CONDITION_SEALED_BYTES)) throw new Error("change cursor: unexpected sealed length");
  return sealed.toString("base64url");
}

/**
 * The cursor `s` holds, when Postern made it for `userId` with this installation's key; null for anything
 * else, whatever is wrong with it (the caller answers that as a reset). The checks before the seal is opened
 * only spare the work; the seal decides. `key` is for tests.
 */
export function decodeCursor(s: string, userId: string, key?: Buffer): ChangeCursor | null {
  if (typeof s !== "string" || (s.length !== CURSOR_CHARS && s.length !== CONDITION_CURSOR_CHARS) || !CURSOR_TEXT.test(s)) return null;
  const sealed = Buffer.from(s, "base64url");
  const version = s.length === CURSOR_CHARS ? CURSOR_VERSION : CONDITION_VERSION;
  if (sealed.length !== (version === CURSOR_VERSION ? SEALED_BYTES : CONDITION_SEALED_BYTES) || sealed[0] !== version || sealed.toString("base64url") !== s) return null;
  const k = key ?? cursorKey(); // outside the try: a vault with no usable key is loud, not a reset
  let all: Buffer;
  try {
    all = aeadOpen(k, sealed.subarray(1 + NONCE_BYTES), sealed.subarray(1, 1 + NONCE_BYTES), cursorAad(userId, version));
  } catch {
    return null; // not sealed by this key for this user: changed, made up, another user's, another key's
  }
  if (all.length !== FIELDS_BYTES + (version === CURSOR_VERSION ? 0 : CONDITION_BYTES)) return null;
  const f = all.subarray(0, FIELDS_BYTES);
  const condition = version === CURSOR_VERSION ? undefined : all.subarray(FIELDS_BYTES).toString("hex");
  if ((condition !== undefined) !== ((f[42] & CONDITION_FLAG) !== 0)) return null;
  const hex = f.subarray(0, 16).toString("hex");
  const generation = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const seq = f.readBigUInt64BE(24).toString();
  if (!isSeqText(seq)) return null; // a bigint holds less than 64 bits; Postern never seals more
  const toldFor = fromBits(f.readUInt16BE(40), CURSOR_SECTOR_BITS);
  const flags = f[42];
  const sectorBits = f.readUInt16BE(43);
  const kindBits = f[45];
  if (toldFor === null || (flags & ~(ALL_SECTORS_FLAG | ALL_KINDS_FLAG | CONDITION_FLAG)) !== 0) return null;
  const named = (all: boolean, bits: number, table: readonly string[]): string | null => {
    if (all) return bits === 0 ? ALL : null;
    const names = fromBits(bits, table);
    return names && names.length > 0 ? [...names].sort().join(",") : null;
  };
  const sectors = named((flags & ALL_SECTORS_FLAG) !== 0, sectorBits, CURSOR_SECTOR_BITS);
  const kinds = named((flags & ALL_KINDS_FLAG) !== 0, kindBits, CURSOR_KIND_BITS);
  if (sectors === null || kinds === null) return null;
  // Only sectors this build knows: a cursor of a build that had a sector this one lacks is a reset.
  if (sectors !== ALL && !sectors.split(",").every((x) => ALL_SECTORS.includes(x))) return null;
  if (kinds !== ALL && !kinds.split(",").every((x) => (CHANGE_KINDS as readonly string[]).includes(x))) return null;
  return {
    position: { generation, txid: f.readBigUInt64BE(16).toString(), seq },
    told: f.readBigUInt64BE(32).toString(),
    toldFor,
    filter: condition === undefined ? { sectors, kinds } : { sectors, kinds, condition },
  };
}

// WHAT AN ANSWER MAY NAME. A cursor carries its sectors, and a cursor can be presented by another key of
// the same user (a position gives no access, plan "An agent can ask"). So an answer names a sector only
// when this caller is granted it now or named it in this very call. Any other sector the cursor follows is
// "sectors this key is not granted": no name, and no count of how many.

/** The sectors an answer may name to this caller: granted now, or named in this call. */
type MayName = (sector: string) => boolean;

/** The cursor's sectors as this caller may be told them. */
function sayFollowed(list: string[], mayName: MayName): string {
  const shown = list.filter(mayName);
  if (shown.length === list.length) return shown.join(", ");
  return shown.length === 0 ? "sectors this key is not granted" : `${shown.join(", ")} and sectors this key is not granted`;
}

function describeFilter(f: CursorFilter, mayName: MayName): string {
  const sectors = f.sectors === ALL ? "every granted sector" : sayFollowed(f.sectors.split(","), mayName);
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

/**
 * The 403 for a cursor that names its sectors when this key is granted none of them. `named`: the sector
 * this call named that is refused, if any (the only sector the answer names).
 */
function noSectorLeft(named?: string): AccessDenied {
  return new AccessDenied(
    named,
    undefined,
    "This cursor follows only sectors this key is not granted: start a new cursor for the sectors you are " +
      "granted (call without cursor, or with since)",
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
  /** A condition on values: only entries of its object whose record satisfies it. */
  condition?: ChangeCondition;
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
  const given = typeof params.cursor === "string" ? decodeCursor(params.cursor, ctx.userId) : null;
  const givenSectors = given && given.filter.sectors !== ALL ? given.filter.sectors.split(",") : null;
  const namedInCall = Array.isArray(params.sectors) ? params.sectors.filter((x): x is string => typeof x === "string") : [];
  const mayName: MayName = (x) => ctx.grantedSectors.has(x) || namedInCall.includes(x);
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
        // Under a cursor, a real sector that is not granted (any more) is refused with the way on. In the
        // same words whether or not the cursor opened: which refusal comes says nothing about the cursor.
        if (err instanceof AccessDenied && typeof params.cursor === "string" && err.sector && ALL_SECTORS.includes(err.sector)) {
          if (givenSectors && !givenSectors.some((x) => ctx.grantedSectors.has(x))) throw noSectorLeft(err.sector);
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
    if (wider.length > 0 && !widen) throw widening(cursor!.filter, `sectors ${wider.join(", ")}`, mayName);
    sectors = named;
    sectorSpec = named.join(",");
  } else if (followed) {
    sectors = followed.filter((x) => ctx.grantedSectors.has(x));
    const gone = followed.filter((x) => !ctx.grantedSectors.has(x));
    if (sectors.length === 0) throw noSectorLeft();
    sectorSpec = sectors.join(",");
    if (gone.length > 0) {
      // `gone` is not granted and not named in this call: it is never named here.
      notice = `This cursor now follows ${sectors.join(", ")}: any sector it followed that this key is not granted is left out.`;
    }
  } else {
    sectors = ALL_SECTORS.filter((s) => ctx.grantedSectors.has(s) && RECORDED_SECTORS.has(s)).sort();
  }

  // Kinds. Every kind named is the same question as no kinds: no filter, and the same cursor.
  const followedKinds = cursor && cursor.filter.kinds !== ALL ? (cursor.filter.kinds.split(",") as ChangeKind[]) : null;
  let kinds: ChangeKind[] | undefined;
  if (namedKinds) {
    const wider = followedKinds ? namedKinds.filter((k) => !followedKinds.includes(k)) : [];
    if (wider.length > 0) throw widening(cursor!.filter, `kinds ${wider.join(", ")}`, mayName);
    if (namedKinds.length < CHANGE_KINDS.length) kinds = namedKinds;
  } else if (followedKinds) {
    kinds = followedKinds;
  }
  // A condition (design note §15). Its object's sector is the request's one sector. Under a cursor that binds
  // a condition, the call must give the same one: the read skipped what did not match it, so any other
  // question from there would skip changes. A cursor without one may be given one: it narrows.
  const condition = resolveCondition(ctx, params.object, params.where);
  const bound = cursor?.filter.condition;
  if (bound !== undefined && condition?.digest !== bound) {
    throw new QueryValidationError(
      condition
        ? "this cursor was made for another condition (object and where). Under a cursor a condition stays as it was made: give the same object and where, or start another cursor (call without cursor, or with since)."
        : "this cursor was made for a condition: give the same object and where with it, or start another cursor for a question without one (call without cursor, or with since).",
    );
  }
  if (condition) {
    const sector = sectorOf(condition.key);
    if (!sectors.includes(sector)) {
      if (named) throw new QueryValidationError(`object ${condition.key} is not in the sectors this call names (${named.join(", ")})`);
      throw widening(cursor!.filter, `sector ${sector}`, mayName);
    }
    sectors = [sector];
    sectorSpec = sector;
  }
  const filter: CursorFilter = { sectors: sectorSpec, kinds: kinds ? kinds.join(",") : ALL, ...(condition ? { condition: condition.digest } : {}) };
  return { sectors, kinds, limit, filter, start, notice, condition };
}

/** The refusal of a wider question under a cursor. */
function widening(followed: CursorFilter, extra: string, mayName: MayName): QueryValidationError {
  return new QueryValidationError(
    `this cursor follows ${describeFilter(followed, mayName)}, and this call adds ${extra}. Under a cursor a call may ask ` +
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
  "This cursor is not one that this store gave you (the store was restored from a backup or its key was changed, " +
  "or the cursor was changed). Read the current state of the sectors you follow with query, then continue from cursor.";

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
    encodeCursor({ position: await positionNow(q), told: "0", toldFor: sectors, filter }, ctx.userId);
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
  let budget: number = CHANGE_BOUNDS.readScanEntries;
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

  if (req.condition) budget = Math.min(budget, CONDITION_BOUNDS.readEntries);
  const page = await readChangesAfter(q, ctx.userId, sectors, from, limit, { kinds, gate, budget, condition: req.condition });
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
    cursor: encodeCursor({ position: page.next, told, toldFor, filter }, ctx.userId),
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
  object?: string;
  where?: Record<string, unknown>;
  /**
   * A named sector that the cursor does not follow is followed from the cursor's position, instead of being
   * refused as widening: a sector given back to a key is followed again (ADR 0046 decision 4). Every named
   * sector must still be granted now. Kinds are never widened.
   */
  widen?: boolean;
}

/**
 * Matching changes of one (sector, record type, kind). `object` is the REGISTRY key, null for none. `first`
 * and `last` are the `change_id`s of the group's first and last matching change in position order: what
 * get_changes gives the same caller for the same entries, never a counter, and the same for one range every
 * time (a cursor is not: it is sealed afresh at every answer). A wake-up's `eventId` is made from them.
 */
export interface ChangesGroup {
  sector: string;
  object: string | null;
  kind: ChangeKind;
  n: number;
  first: string;
  last: string;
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
  const req = resolveRequest(ctx, { cursor: params.cursor, sectors: params.sectors, kinds: params.kinds, object: params.object, where: params.where }, params.widen === true);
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
 * cursor? One indexed probe per sector, user-scoped, of any kind and with no gate: a yes is only a reason to count
 * (the count then applies the kinds, the gate and the position check), so a yes for an entry that the count
 * does not take yet costs one count and loses nothing. A cursor that is not this store's (a restore, or not
 * a cursor) answers yes, so that the count says reset.
 */
export async function changesRecordedAfter(
  ctx: AuthContext,
  params: { cursor: string; sectors?: string[]; widen?: boolean; object?: string; where?: Record<string, unknown> },
): Promise<boolean> {
  // Sector by sector (a condition is not looked at here: a yes is then checked by the count, which applies it).
  const req = resolveRequest(ctx, { cursor: params.cursor, sectors: params.sectors, object: params.object, where: params.where }, params.widen === true);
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
  // Under the walks' plan (WALK_PLAN), as the read and the count: the index probe is then the only way in, so
  // what the question examines never follows other users' or other sectors' entries, whatever the
  // statistics say (a sequential scan of a small table would read everyone's entries).
  const q = await pool.connect();
  try {
    await q.query(`begin read only; ${WALK_PLAN}`);
    const r = await q.query<{ any: boolean; same: boolean | null }>(
      `select (${probes.join(" or ")}) as any,
              (select generation::text = $4 from change_log_meta where id = 1) as same`,
      values,
    );
    await q.query("commit");
    const row = r.rows[0];
    return row.same !== true || row.any === true;
  } catch (err) {
    await q.query("rollback").catch(() => {});
    throw err;
  } finally {
    q.release();
  }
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
    encodeCursor({ position: await positionNow(q), told: "0", toldFor: sectors, filter }, ctx.userId);
  if (start.from !== "cursor") return none(await fresh(), "ok"); // start from now (a `since` never reaches here)
  const cursor = start.cursor;
  const covered = cursor?.toldFor ?? [];
  const examined = cursor ? await examinePosition(q, ctx.userId, sectors, cursor.position, cursor.told, covered) : null;
  if (!cursor || !examined || examined.reset) return none(await fresh(), "reset");
  const tooOld = examined.tooOld;
  // The `told` bookkeeping, exactly as the read does it (readInOneSnapshot).
  const told = tooOld.length > 0 ? maxXid8Text(cursor.told, examined.newestMove) : cursor.told;
  const toldFor = tooOld.length > 0 ? sectors : [...new Set([...covered, ...sectors])];
  const counted = await countChangesAfter(q, ctx.userId, sectors, cursor.position, {
    kinds,
    gate: examined.gate,
    condition: req.condition,
    ...(req.condition ? { budget: Math.min(CHANGE_BOUNDS.readScanEntries, CONDITION_BOUNDS.readEntries) } : {}),
  });
  const groups: ChangesGroup[] = counted.groups.map((g) => ({
    sector: g.sector,
    object: g.object === null ? null : (KEY_BY_OBJECT.get(`${g.sector}\u0000${g.object}`) ?? null),
    kind: g.kind as ChangeKind,
    n: g.n,
    first: g.first,
    last: g.last,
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
    from: encodeCursor({ position: cursor.position, told: cursor.told, toldFor: covered, filter }, ctx.userId),
    cursor: encodeCursor({ position: counted.next, told, toldFor, filter }, ctx.userId),
  };
  if (tooOld.length > 0) result.too_old = tooOld;
  return result;
}

// ── Examining for many saved requests at once (the matcher's tick, ADR 0046) ──────────────────────────
//
// One user's saved requests each keep a position up to which the matcher has examined the record. A tick
// asks, for all of them at once, how many matching entries are past each one's position: ONE bounded walk
// of the user's record from the oldest of those positions to the gate, over the sectors the requests ask for
// (each a sector its key may read now), and each request is given only the entries past its own position,
// in its own sectors and kinds. It tells only whether there is something to tell; the wake-up itself is
// counted by `countChanges` from the request's position, so that it equals what get_changes returns.

export interface ExamineRequest {
  /** The request's key as it is NOW (its grant re-read at this tick). */
  ctx: AuthContext;
  /** How far this request has been examined: a cursor of this user. */
  cursor: string;
  sectors?: string[];
  kinds?: string[];
  object?: string;
  where?: Record<string, unknown>;
}

export type Examined =
  /**
   * `matched`: entries past its position in its sectors and kinds; `seen`: in its sectors, of any kind;
   * `passed`: of any sector the walk read (the walk went past it: a reason to move its position on).
   */
  | { status: "ok"; matched: number; seen: number; passed: number; more: boolean; next: string }
  | { status: "reset"; next: string }
  | { status: "denied"; error: unknown };

export async function examineChanges(userId: string, requests: ExamineRequest[]): Promise<Examined[]> {
  const out: Examined[] = new Array(requests.length);
  const live: { i: number; req: ChangesRequest; cursor: ChangeCursor }[] = [];
  const resets: number[] = [];
  requests.forEach((r, i) => {
    if (r.ctx.userId !== userId) {
      out[i] = { status: "denied", error: new AccessDenied(undefined, undefined, "another user's request") };
      return;
    }
    try {
      const req = resolveRequest(r.ctx, { cursor: r.cursor, sectors: r.sectors, kinds: r.kinds, object: r.object, where: r.where }, true);
      if (req.start.from !== "cursor" || !req.start.cursor) resets.push(i);
      else live.push({ i, req, cursor: req.start.cursor });
      if (req.start.from === "cursor" && req.start.cursor) out[i] = { status: "ok", matched: 0, seen: 0, passed: 0, more: false, next: r.cursor };
    } catch (e) {
      out[i] = { status: "denied", error: e };
    }
  });
  if (live.length === 0 && resets.length === 0) return out;
  const q = await pool.connect();
  try {
    await q.query(`begin isolation level repeatable read read only; ${WALK_PLAN}`);
    const generation = await currentGeneration(q);
    const fresh = async (filter: CursorFilter, sectors: string[]): Promise<string> =>
      encodeCursor({ position: await positionNow(q), told: "0", toldFor: sectors, filter }, userId);
    const usable = live.filter((l) => l.cursor.position.generation === generation);
    for (const l of live) if (l.cursor.position.generation !== generation) resets.push(l.i);
    for (const i of resets) {
      const r = requests[i];
      const req = resolveRequest(r.ctx, { sectors: r.sectors, kinds: r.kinds, object: r.object, where: r.where });
      out[i] = { status: "reset", next: await fresh(req.filter, req.sectors) };
    }
    if (usable.length > 0) {
      let from = usable[0].cursor.position;
      for (const l of usable) if (comparePositions(l.cursor.position, from) < 0) from = l.cursor.position;
      const sectors = [...new Set(usable.flatMap((l) => l.req.sectors))].sort();
      const conditioned = usable.filter((l) => l.req.condition).length;
      const walk = await walkEntries(q, userId, sectors, from, conditioned > 0 ? { budget: Math.max(CONDITION_BOUNDS.minWalk, Math.floor(CONDITION_BOUNDS.probesPerTick / conditioned)) } : {});
      for (const l of usable) {
        const own = l.cursor.position;
        let matched = 0;
        let seen = 0;
        let passed = 0;
        const named: string[] = []; // a condition's: the rows its candidate entries name, and their kinds
        const namedKinds: string[] = [];
        const object = l.req.condition ? REGISTRY[l.req.condition.key].object : null;
        for (const e of walk.entries) {
          if (comparePositions({ generation: own.generation, txid: e.txid, seq: e.seq }, own) <= 0) continue;
          passed++;
          if (!l.req.sectors.includes(e.sector)) continue;
          seen++;
          if (l.req.kinds && !l.req.kinds.includes(e.kind as ChangeKind)) continue;
          if (object !== null) {
            if (e.object === object && e.rowId) {
              named.push(e.rowId);
              namedKinds.push(e.kind);
            }
            continue;
          }
          matched++;
        }
        if (l.req.condition && named.length > 0) {
          // One statement per request with a condition, in the walk's snapshot, under its own savepoint: how
          // many of the entries' records match it, each read by its primary key (design note §17). A failure
          // is this request's alone: the others of this user go on (and the matcher ends this one).
          const values: unknown[] = [userId, named, namedKinds];
          await q.query("savepoint wake_condition");
          try {
            const r = await q.query<{ n: number }>(
              `select count(*)::int as n from unnest($2::uuid[], $3::text[]) as e(row_id, kind) where ${entryMatches(l.req.condition, values, "e.kind", "e.row_id")}`,
              values,
            );
            await q.query("release savepoint wake_condition");
            matched = r.rows[0].n;
          } catch (err) {
            await q.query("rollback to savepoint wake_condition");
            out[l.i] = { status: "denied", error: err };
            continue;
          }
        }
        const next = comparePositions(walk.next, own) > 0 ? walk.next : own;
        out[l.i] = {
          status: "ok",
          matched,
          seen,
          passed,
          more: walk.more,
          next: encodeCursor({ position: next, told: l.cursor.told, toldFor: l.cursor.toldFor, filter: l.req.filter }, userId),
        };
      }
    }
    await q.query("commit");
    return out;
  } catch (err) {
    await q.query("rollback").catch(() => {});
    throw err;
  } finally {
    q.release();
  }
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
