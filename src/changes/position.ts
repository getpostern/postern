// Positions in the record of changes, and the gated page read (ADR 0042).
//
// STORAGE LAYER, NOT A CORE PRIMITIVE. Nothing here takes an AuthContext. The read primitive,
// `getChanges` in src/core/changes.ts, wraps these with AuthContext, assertSector and the current grants;
// adapters call that, never this. Every function here takes the user id and the sectors as VALUES (bound
// parameters) and scopes every statement to them.
//
// THE LATE-COMMIT TRAP. A sequence gives its number at insert, not at commit: a transaction that inserted
// first and commits last would be skipped for ever by a reader that already passed its numbers. So an entry
// carries the id of the transaction that wrote it, and a read returns only entries whose transaction id is
// below the snapshot's xmin (the GATE). Every transaction below xmin has finished, and every transaction
// that starts later gets a higher id, so nothing can still appear below the line. Order is (txid, seq).
//
// THE COST OF A HOLD. A write transaction that stays open holds every reader at its id. The read then says
// so with `heldBack` — a separate signal from "there is more", because "there is more" means "ask again
// now" and a held-back read must not be retried in a loop — and with `heldSince`, so that a hold that never
// ends (a session left idle in a transaction, anywhere on the Postgres server) can be told apart from a sync.
// `heldSince` is the reader's OWN first waiting entry: what holds the gate may be another user's write.
//
// THE COST OF ONE CALL IS BOUNDED. Every scan here walks the position index `(user_id, sector, txid, seq)`
// from a lower bound, merged across sectors, and stops after a fixed number of entries, whatever the
// filters. ONE budget (CHANGE_BOUNDS.readScanEntries) covers every walk of one call: a `since` start says
// how many entries it examined, the page gets what is left, and the held-back check gets what the page left
// (and runs only when its answer is used). A filter that matches little gives a short page whose `next`
// has moved past everything examined, so an agent that keeps calling always moves forward. The scans are
// pipelines, never materialized: a page stops at its last row, a `since` start at its first match. Only a
// window that matched too little is walked to its end; the walk numbers its rows and marks its last one,
// so where the window ended, and how much it examined, come back from the same walk. The gate and the
// clock row are read first and passed as VALUES, so the planner sees them: a bound it cannot see is a
// guess, and on a large record the guess picked a sort of the sector.
//
// POSITIONS ARE NUMBERS. txid is an xid8 and seq a bigint; both travel as decimal text for the driver, are
// ordered in SQL by the table's typed columns, and are compared here as BigInt, never as strings.

import type { ClientBase, Pool } from "pg";
import { CHANGE_BOUNDS } from "./bounds.js";
import { REGISTRY } from "../core/schema.js";
import { recordGone, recordSatisfies } from "../core/query.js";

type Queryable = Pool | ClientBase;

export interface ChangePosition {
  generation: string;
  /** xid8, as decimal text. */
  txid: string;
  /** bigint, as decimal text. */
  seq: string;
}

/** The largest value an xid8 holds (unsigned 64-bit) and the largest a bigint holds. */
const XID8_MAX = (1n << 64n) - 1n;
const BIGINT_MAX = (1n << 63n) - 1n;
const DIGITS = /^\d{1,20}$/;

/** A decimal Postgres takes as an xid8 (0 .. 2^64-1). A longer or larger number is not a position. */
export function isXid8Text(s: string): boolean {
  return DIGITS.test(s) && BigInt(s) <= XID8_MAX;
}

/** A decimal Postgres takes as a non-negative bigint (0 .. 2^63-1). */
export function isSeqText(s: string): boolean {
  return DIGITS.test(s) && BigInt(s) <= BIGINT_MAX;
}

/** Compare two positions of ONE generation: negative, zero or positive. */
export function comparePositions(a: ChangePosition, b: ChangePosition): number {
  const ta = BigInt(a.txid);
  const tb = BigInt(b.txid);
  if (ta !== tb) return ta < tb ? -1 : 1;
  const sa = BigInt(a.seq);
  const sb = BigInt(b.seq);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

/** The larger of two xid8 values given as decimal text (compared as numbers). */
export function maxXid8Text(a: string, b: string | null): string {
  if (b === null) return a;
  return BigInt(b) > BigInt(a) ? b : a;
}

/** The position just before (txid, seq): an exclusive start that includes that entry. */
function justBefore(generation: string, txid: string, seq: string): ChangePosition {
  const s = BigInt(seq);
  if (s > 0n) return { generation, txid, seq: (s - 1n).toString() };
  const t = BigInt(txid);
  // seq is an identity that starts at 1, so this is only reachable for a planted entry. Every entry of the
  // previous transaction id is before (txid, 0) in position order, so starting after all of them is exact.
  return t > 0n ? { generation, txid: (t - 1n).toString(), seq: BIGINT_MAX.toString() } : { generation, txid: "0", seq: "0" };
}

/** The record's current generation (null only before the first start ran the boot check). */
export async function currentGeneration(q: Queryable): Promise<string | null> {
  const res = await q.query<{ generation: string }>(
    `select generation::text as generation from change_log_meta where id = 1`,
  );
  return res.rows[0]?.generation ?? null;
}

/** "From now": everything that commits after this call is after this position; a few just before may repeat. */
export async function positionNow(q: Queryable): Promise<ChangePosition> {
  const generation = await currentGeneration(q);
  if (!generation) throw new Error("change record: no generation yet (the start-up check has not run)");
  const res = await q.query<{ xmin: string }>(`select pg_snapshot_xmin(pg_current_snapshot())::text as xmin`);
  return { generation, txid: res.rows[0].xmin, seq: "0" };
}

export type PositionCheck =
  | { ok: true }
  | { ok: false; reason: "generation" | "ahead-of-cluster" | "ahead-of-sequence" | "pruned" };

/** Why a position cannot be continued at all: it belongs to no record this database holds. */
export type ResetReason = "generation" | "ahead-of-cluster" | "ahead-of-sequence";

/**
 * Can a read continue from `pos`? `reset` (the whole position is refused): a position from another
 * generation (a restore), or one ahead of what this database ever handed out (an in-place restore of an
 * older dump: the transaction id or the entry sequence is behind it). `tooOld`: the sectors whose record
 * was pruned past the position, so some of their changes after it are gone.
 *
 * `told` is the newest horizon move the cursor was already told about (0: none), and `toldFor` the sectors
 * that value speaks for. A horizon of one of those sectors that has not moved since (`moved_by <= told`) is
 * not reported again: one prune is reported once per cursor walk. A sector outside `toldFor` (granted after
 * the cursor last advanced `told`) is weighed as told nothing, so a prune older than `told` is still said.
 * `newestMove` is the newest move over the asked sectors, for the caller to carry in the next cursor.
 * `gate`: this snapshot's gate, for a page read in the same snapshot (it then need not read it again).
 */
export async function examinePosition(
  q: Queryable,
  userId: string,
  sectors: string[],
  pos: ChangePosition,
  told = "0",
  toldFor: readonly string[] = sectors,
): Promise<{ reset: ResetReason | null; tooOld: string[]; newestMove: string | null; gate: string | null }> {
  const generation = await currentGeneration(q);
  if (generation !== pos.generation) return { reset: "generation", tooOld: [], newestMove: null, gate: null };
  const res = await q.query<{
    ahead_cluster: boolean;
    ahead_seq: boolean;
    pruned: string[] | null;
    newest_move: string | null;
    gate: string;
  }>(
    // Ahead of the cluster: past xmax. A "now" position IS the gate (xmin), and on an idle database xmin
    // equals xmax, so `>=` here would refuse every fresh cursor that is used before the next write. A
    // `told` move is the id of a committed prune, so it is below xmax too.
    `select $2::xid8 > pg_snapshot_xmax(pg_current_snapshot())
              or $5::xid8 > pg_snapshot_xmax(pg_current_snapshot()) as ahead_cluster,
            $3::bigint > coalesce(pg_sequence_last_value(pg_get_serial_sequence('change_log', 'seq')::regclass), 0)
              as ahead_seq,
            (select array_agg(h.sector order by h.sector) from change_log_horizon h
              where h.user_id = $1 and h.sector = any($4::text[])
                and ($2::xid8, $3::bigint) < (h.txid, h.seq)
                and h.moved_by > case when h.sector = any($6::text[]) then $5::xid8 else '0'::xid8 end) as pruned,
            (select max(h.moved_by)::text from change_log_horizon h
              where h.user_id = $1 and h.sector = any($4::text[])) as newest_move,
            pg_snapshot_xmin(pg_current_snapshot())::text as gate`,
    [userId, pos.txid, pos.seq, sectors, told, [...toldFor]],
  );
  const r = res.rows[0];
  if (r.ahead_cluster) return { reset: "ahead-of-cluster", tooOld: [], newestMove: null, gate: r.gate };
  if (r.ahead_seq) return { reset: "ahead-of-sequence", tooOld: [], newestMove: null, gate: r.gate };
  return { reset: null, tooOld: r.pruned ?? [], newestMove: r.newest_move, gate: r.gate };
}

/** The PR 1 form of `examinePosition`: the first reason only, told about nothing. */
export async function checkPosition(
  q: Queryable,
  userId: string,
  sectors: string[],
  pos: ChangePosition,
): Promise<PositionCheck> {
  const x = await examinePosition(q, userId, sectors, pos);
  if (x.reset) return { ok: false, reason: x.reset };
  if (x.tooOld.length > 0) return { ok: false, reason: "pruned" };
  return { ok: true };
}

/**
 * One index walk per sector, in position order, from a lower bound (exclusive) and below an optional upper
 * transaction id, merged over the sectors and cut at `limitParam` entries. `cols` are columns of `l`; the
 * merged rows carry them. Sector names come from `$${firstSector}` on (values, never text in the SQL).
 */
/** A condition on values, for an entry: its object (the REGISTRY key) and `where` in query's grammar. */
export interface EntryCondition {
  key: string;
  where: Record<string, unknown>;
}

/**
 * The SQL predicate that an entry (alias `e`, with `object` and `row_id`) is of the condition's record type
 * and that the record it names satisfies `where`: query's own builder (`recordSatisfies`), with every value a
 * parameter pushed onto `params`, and `$1` the user.
 */
export function conditionSql(c: EntryCondition, params: unknown[], e: string): string {
  params.push(REGISTRY[c.key].object);
  const object = `$${params.length}`;
  return `(${e}.object = ${object} and ${entryMatches(c, params, `${e}.kind`, `${e}.row_id`)})`;
}

/**
 * Whether an entry (its kind and row id as SQL references) matches a condition: for a removal, the record as
 * its row still holds it, or, when the row is gone and cannot be checked, yes (a removal is never hidden;
 * design note §17); for every other kind, the record as query serves it now.
 */
export function entryMatches(c: EntryCondition, params: unknown[], kindRef: string, rowIdRef: string): string {
  const removed = `(${recordGone(c.key, rowIdRef)} or ${recordSatisfies(c.key, c.where, params, "$1", rowIdRef, { served: false })})`;
  const served = recordSatisfies(c.key, c.where, params, "$1", rowIdRef);
  return `(case when ${kindRef} = 'removed' then ${removed} else ${served} end)`;
}

function mergedWalk(
  sectors: string[],
  firstSector: number,
  cols: string,
  lower: [string, string],
  below: string | null,
  limitParam: string,
): string {
  const upper = below === null ? "" : ` and l.txid < ${below}`;
  const branches = sectors.map(
    (_s, i) => `(select ${cols} from change_log l
                  where l.user_id = $1 and l.sector = $${firstSector + i}
                    and (l.txid, l.seq) > (${lower[0]}::xid8, ${lower[1]}::bigint)${upper}
                  order by l.txid, l.seq
                  limit ${limitParam})`,
  );
  return `select u.* from (${branches.join(" union all ")}) u order by u.txid, u.seq limit ${limitParam}`;
}

/**
 * `mergedWalk` with each row numbered in position order (`rn`, from 1), and the window's last row marked
 * (`last`: no row after it, so its `rn` is how many entries the walk examined). A caller keeps the rows it
 * wants OR the row that says where the window ended, so one walk gives both, and stops at whichever comes
 * first. `lead` looks one row ahead and no further, so the walk stays a pipeline.
 */
function numberedWalk(
  sectors: string[],
  firstSector: number,
  cols: string,
  lower: [string, string],
  below: string | null,
  limitParam: string,
): string {
  return `select v.*, row_number() over o as rn, (lead(v.seq) over o) is null as last
            from (${mergedWalk(sectors, firstSector, cols, lower, below, limitParam)}) v
          window o as (order by v.txid, v.seq)`;
}

/**
 * Where a read that starts from a TIME begins, and which sectors that time is not covered for.
 *
 * THE BOUND. `seen_at` is the writer's transaction START, and a transaction gets its id at its first write,
 * so every entry seen at or after `since` has an id at or above the cluster's next id at `since`. The clock
 * (src/changes/clock.ts) holds that id about once a minute; the newest clock row at or before `since` is a
 * lower bound LO for every entry seen at or after it. That holds only while every writer of the record
 * stamps `seen_at` no later than its transaction got its id (the default `now()` does), and while the
 * database clock does not step backward.
 *
 * THE START. From LO, at most `budget` entries below the gate, merged over the sectors, are examined, and
 * the walk stops at the first seen at or after `since`; the start is just before it: exact. If none of them
 * is, and that many were there, the start is after the last one examined (all were seen before `since`);
 * some seen just before `since` may then still come. If the window ends at the gate, the start is the gate
 * (or LO, if higher: any transaction below LO got its id before the clock row, so it was seen before
 * `since`). The window never looks at or past the gate: an entry still uncommitted there may have been seen
 * after `since`, and a start past a committed entry above it would skip that one for ever. With no clock
 * row at or before `since` (the first minute of a record), LO is 0 and the window starts at the oldest
 * entry still held. `examined`: how many entries the walk examined, for the rest of the call's budget.
 *
 * `>=` and not `>`: an entry seen exactly at `since` is wanted. `since` is cut to milliseconds and
 * `seen_at` keeps microseconds, so only an entry seen on a whole millisecond can tie, and the tests plant one.
 *
 * Not covered (too old): every sector, when `since` is before the record's current generation began
 * (nothing was recorded then); a sector whose pruning removed an entry seen at or after `since`.
 * `newestMove`: the newest horizon move over the sectors. Every horizon is accounted for by this answer
 * (reported, or seen to hold only entries from before `since`), so the cursor carries it as already told.
 */
export async function positionAtTime(
  q: Queryable,
  userId: string,
  sectors: string[],
  since: string,
  budget: number = CHANGE_BOUNDS.readScanEntries,
): Promise<{ position: ChangePosition; tooOld: string[]; newestMove: string | null; gate: string; examined: number }> {
  const generation = await currentGeneration(q);
  if (!generation) throw new Error("change record: no generation yet (the start-up check has not run)");
  const scan = Math.max(1, budget);
  const facts = (
    await q.query<{ gate: string; lo: string; started: boolean | null; pruned: string[] | null; newest_move: string | null }>(
      `select pg_snapshot_xmin(pg_current_snapshot())::text as gate,
              coalesce(
                (select c.txid::text from change_log_clock c
                  where c.generation = $3::uuid and c.at <= $2::timestamptz
                  order by c.at desc limit 1),
                '0') as lo,
              (select started_at <= $2::timestamptz from change_log_meta where id = 1) as started,
              (select array_agg(h.sector order by h.sector) from change_log_horizon h
                where h.user_id = $1 and h.sector = any($4::text[]) and h.seen_at >= $2::timestamptz) as pruned,
              (select max(h.moved_by)::text from change_log_horizon h
                where h.user_id = $1 and h.sector = any($4::text[])) as newest_move`,
      [userId, since, generation, sectors],
    )
  ).rows[0];
  const tooOld = facts.started === true ? (facts.pruned ?? []) : [...sectors].sort();
  const lo: ChangePosition = { generation, txid: facts.lo, seq: "0" };
  const gate: ChangePosition = { generation, txid: facts.gate, seq: "0" };
  const fallback = comparePositions(lo, gate) > 0 ? lo : gate;
  if (sectors.length === 0) return { position: fallback, tooOld, newestMove: facts.newest_move, gate: facts.gate, examined: 0 };

  // $1 user, $2 $3 lower bound (LO, 0), $4 gate, $5 window, $6 since, $7.. sectors.
  const params: unknown[] = [userId, facts.lo, "0", facts.gate, scan, since];
  const first = params.length + 1;
  for (const s of sectors) params.push(s);
  // The first entry seen at or after `since`, or else the window's last row: one walk, which stops at
  // whichever comes first.
  const row = (
    await q.query<{ txid: string; seq: string; hit: boolean; rn: string }>(
      `select w.txid::text as txid, w.seq::text as seq, w.seen_at >= $6::timestamptz as hit, w.rn::text as rn
         from (${numberedWalk(sectors, first, "l.txid, l.seq, l.seen_at", ["$2", "$3"], "$4::xid8", "$5")}) w
        where w.seen_at >= $6::timestamptz or w.last
        order by w.txid, w.seq
        limit 1`,
      params,
    )
  ).rows[0];
  const examined = row ? Number(row.rn) : 0;
  let position: ChangePosition;
  if (row?.hit) position = justBefore(generation, row.txid, row.seq);
  else if (row && examined === scan) position = { generation, txid: row.txid, seq: row.seq }; // a full window, all seen before since
  else position = fallback; // the window reached the gate: nothing below it was seen at or after since
  return { position, tooOld, newestMove: facts.newest_move, gate: facts.gate, examined };
}

export interface ChangeEntry {
  changeId: string;
  txid: string;
  seq: string;
  connectionId: string;
  sector: string;
  object: string | null;
  rowId: string | null;
  sourceObjectId: string | null;
  kind: string;
  fields: Record<string, unknown> | null;
  seenAt: Date;
}

interface RawEntry {
  seq: string;
  txid: string;
  change_id: string;
  connection_id: string;
  sector: string;
  object: string | null;
  row_id: string | null;
  source_object_id: string | null;
  kind: string;
  fields: Record<string, unknown> | null;
  seen_at: string;
}

export interface ChangePage {
  entries: ChangeEntry[];
  /**
   * Continue from here. More than a page matched: the last entry returned. The window of examined entries
   * filled first (a filter that matches little): the last entry examined. Otherwise the gate (or `from`,
   * if that is later): every entry below the gate was looked at, so a read with nothing new does not
   * rescan it.
   */
  next: ChangePosition;
  /** Ask again now: more matched than a page held, or the examined window filled with more behind it. */
  more: boolean;
  /** Committed entries exist behind an open write transaction: ask again LATER, not now. */
  heldBack: boolean;
  /**
   * With heldBack: since when. The time the first waiting entry of this user and these sectors was seen
   * (with kinds, the first that matches, or the end of the examined stretch). Never the start of the
   * transaction that holds the gate: that may be another user's write. Null when nothing is held back.
   */
  heldSince: Date | null;
  /** With heldBack: how long, in ms, by the DATABASE's clock (the clock `heldSince` comes from). */
  heldForMs: number | null;
}

/**
 * One page of entries after `from`, in (txid, seq) order, for one user and the given sectors, never past
 * the gate. Sectors and kinds are values (parameters); one index walk per sector, merged in order.
 *
 * At most `limit` entries come back; one more is read, so a page that is exactly the last one says
 * `more: false`. Without kinds, the walk stops there. With kinds, at most `budget` entries (merged) are
 * examined, and one past them is looked at, so a window that ends exactly at the last entry below the gate
 * says `more: false` too. The walk stops as soon as the page is full, and a filter that matches little
 * returns a short page that continues from the last entry examined. The held-back check runs only when
 * there is nothing more to read now (otherwise its answer is not used), with what the page left of the
 * budget. Either way one call reads a bounded part of the index, whatever the size of the record.
 */
export async function readChangesAfter(
  q: Queryable,
  userId: string,
  sectors: string[],
  from: ChangePosition,
  limit: number,
  opts: { kinds?: readonly string[]; gate?: string | null; budget?: number; condition?: EntryCondition } = {},
): Promise<ChangePage> {
  const none = { heldBack: false, heldSince: null, heldForMs: null };
  if (sectors.length === 0) return { entries: [], next: from, more: false, ...none };
  const kinds = opts.kinds && opts.kinds.length > 0 ? [...opts.kinds] : null;
  // A filter: kinds, or a condition on values (design note §15). Either may leave most entries out.
  const filtered = kinds !== null || opts.condition !== undefined;
  const budget = Math.max(1, opts.budget ?? CHANGE_BOUNDS.readScanEntries);
  // With a filter: the budget, and one entry past it to know whether anything lies beyond. Without: the page + 1.
  const window = filtered ? budget : limit + 1;
  // The gate first, as a value: the caller's, when it read it in this snapshot (`opts.gate`), or read here.
  // In the read's REPEATABLE READ transaction every statement sees the same snapshot, so this is the gate of
  // the page below. On a plain pool a later statement may see a later gate; an earlier gate is the safe
  // side (it reads less, and skips nothing).
  const gate =
    opts.gate ??
    (await q.query<{ gate: string }>(`select pg_snapshot_xmin(pg_current_snapshot())::text as gate`)).rows[0].gate;

  // $1 user, $2 $3 from, $4 gate, $5 kinds, $6 rows out, $7 window, $8 walk length, $9.. sectors.
  const params: unknown[] = [userId, from.txid, from.seq, gate, kinds, filtered ? limit + 2 : limit + 1, window, filtered ? window + 1 : window];
  const first = params.length + 1;
  for (const s of sectors) params.push(s);
  const satisfies = opts.condition ? ` and ${conditionSql(opts.condition, params, "w")}` : "";
  // Without kinds the walk is the page (limit + 1 rows), so it carries the whole entry. With kinds it may
  // examine the whole budget, so it carries only what the filter and the merge need, and the page's entries
  // are fetched by their key afterwards: wide rows through the merge cost about a third more.
  const wide = `l.seq, l.txid, l.change_id, l.connection_id, l.sector, l.object, l.row_id,
                l.source_object_id, l.kind, l.fields, l.seen_at`;
  const narrow = opts.condition ? "l.txid, l.seq, l.sector, l.kind, l.object, l.row_id" : "l.txid, l.seq, l.sector, l.kind";
  // The matches inside the window, the window's end row (`rn = $7`) and the walk's last row (`last`: the one
  // past the window when there is one, else the last entry below the gate): one walk, which stops at a full
  // page or at its end. At most `limit + 1` matches are wanted, then those two rows: `limit + 2` holds them.
  const matches = `($5::text[] is null or w.kind = any($5::text[]))${satisfies} and w.rn <= $7`;
  const rows = (
    await q.query<RawEntry & { matched: boolean; at_end: boolean; last: boolean; rn: string }>(
      `select ${filtered ? "w.sector, w.kind" : "w.change_id, w.connection_id, w.sector, w.object, w.row_id, w.source_object_id, w.kind, w.fields, w.seen_at"},
              w.seq::text as seq, w.txid::text as txid, w.rn::text as rn, w.last,
              (${matches}) as matched,
              (w.rn = $7) as at_end
         from (${numberedWalk(sectors, first, filtered ? narrow : wide, ["$2", "$3"], "$4::xid8", "$8")}) w
        where (${matches}) or w.rn = $7 or w.last
        order by w.txid, w.seq
        limit $6`,
      params,
    )
  ).rows;
  const matched = rows.filter((e) => e.matched);
  const endRow = rows.find((e) => e.at_end) ?? null;
  const beyond = rows.some((e) => Number(e.rn) > window);
  let full: RawEntry[] = matched.slice(0, limit);
  if (filtered && full.length > 0) {
    // The page's entries, by key, in the same snapshot as the walk (the read's one transaction). Each key is
    // ONE probe of the position index (`lateral`, so the probe is the only plan): a plain join may be run as
    // a merge join over every entry of the user, in every sector, and its length, so the time of the call,
    // then follows the other sectors' entries (design note, section 20).
    full = (
      await q.query<RawEntry>(
        `select l.seq::text as seq, l.txid::text as txid, l.change_id, l.connection_id, l.sector, l.object,
                l.row_id, l.source_object_id, l.kind, l.fields, l.seen_at
           from unnest($2::text[], $3::text[], $4::text[]) as k(sector, txid, seq)
           cross join lateral (
             select * from change_log c
              where c.user_id = $1 and c.sector = k.sector and c.txid = k.txid::xid8 and c.seq = k.seq::bigint
              limit 1) l
          order by l.txid, l.seq`,
        [userId, full.map((e) => e.sector), full.map((e) => e.txid), full.map((e) => e.seq)],
      )
    ).rows;
  }
  const entries: ChangeEntry[] = full.map((e) => ({
    changeId: e.change_id,
    txid: e.txid,
    seq: e.seq,
    connectionId: e.connection_id,
    sector: e.sector,
    object: e.object,
    rowId: e.row_id,
    sourceObjectId: e.source_object_id,
    kind: e.kind,
    fields: e.fields,
    seenAt: new Date(e.seen_at),
  }));

  let next: ChangePosition;
  let more: boolean;
  if (matched.length > limit) {
    const last = matched[limit - 1];
    next = { generation: from.generation, txid: last.txid, seq: last.seq };
    more = true;
  } else if (filtered && endRow && beyond) {
    // The window filled before the gate with too few matches: continue after the last entry examined.
    next = { generation: from.generation, txid: endRow.txid, seq: endRow.seq };
    more = true;
  } else {
    // Nothing more below the gate: the gate itself is a safe place to continue from. (txid, seq) >
    // (gate, 0) is every entry whose transaction id is at or above the gate, and nothing below it is left.
    const g: ChangePosition = { generation: from.generation, txid: gate, seq: "0" };
    next = comparePositions(g, from) > 0 ? g : from;
    more = false;
  }
  // More to read now: the caller answers has_more, never held_back, so the check below would be thrown away.
  if (more) return { entries, next, more, ...none };

  // Held back: an entry after `from` at or above the gate that this read would give. ONE lower bound, the
  // later of `from` and (gate, -1), ordered like the index (two bounds made the planner scan the record).
  // With kinds, the walk gets what the page left of the budget (the page reached the gate, so its last row
  // says how much it examined); if that many entries are above the gate and none matches, the answer still
  // says held back (what lies beyond is not known; "ask again later" is the safe side).
  const examined = rows.reduce((n, e) => Math.max(n, Number(e.rn)), 0);
  const atGate = BigInt(from.txid) >= BigInt(gate);
  const heldFrom = atGate ? { txid: from.txid, seq: from.seq } : { txid: gate, seq: "-1" };
  const heldWindow = filtered ? Math.max(1, budget - examined) : 1;
  const heldParams: unknown[] = [userId, heldFrom.txid, heldFrom.seq, kinds, heldWindow];
  const heldFirst = heldParams.length + 1;
  for (const s of sectors) heldParams.push(s);
  const heldSatisfies = opts.condition ? ` and ${conditionSql(opts.condition, heldParams, "w")}` : "";
  // A matching entry, or the end of a full window of non-matching ones: either says held back. Since when,
  // and for how long by the DATABASE's clock (the clock `seen_at` comes from, never this process's), from
  // that entry of the caller's own: never the start of the transaction that holds the gate, which may be
  // another user's write (design note, section 20).
  const heldRow = (
    await q.query<{ seen_at: Date; for_ms: number }>(
      `select w.seen_at, (extract(epoch from clock_timestamp() - w.seen_at) * 1000)::float8 as for_ms
         from (${numberedWalk(sectors, heldFirst, opts.condition ? "l.txid, l.seq, l.kind, l.seen_at, l.object, l.row_id" : "l.txid, l.seq, l.kind, l.seen_at", ["$2", "$3"], null, "$5")}) w
        where (($4::text[] is null or w.kind = any($4::text[]))${heldSatisfies}) or w.rn = $5
        order by w.txid, w.seq
        limit 1`,
      heldParams,
    )
  ).rows[0];
  if (heldRow === undefined) return { entries, next, more, ...none };
  return { entries, next, more, heldBack: true, heldSince: heldRow.seen_at, heldForMs: Math.max(0, heldRow.for_ms) };
}

/** What a count of the record found: matching entries per (sector, object, kind), and where to go on from. */
export interface ChangeCount {
  /**
   * Per (sector, record type, kind): how many matched, and the change ids of the first and the last of them
   * in position order. Change ids are random and are what the read gives the caller for these same entries,
   * so they say nothing a read does not; with the counts they name one range the same way every time.
   */
  groups: Array<{ sector: string; object: string | null; kind: string; n: number; first: string; last: string }>;
  /** The earliest `seen_at` of a matching entry; null when nothing matched. */
  firstSeen: Date | null;
  /**
   * Continue from here. The examined window filled before the gate: the last entry examined (`more`).
   * Otherwise the gate (or `from`, if that is later): every entry below the gate after `from` was counted.
   */
  next: ChangePosition;
  /** The window of `budget` entries filled with more behind it: the count is a lower bound; count again now. */
  more: boolean;
}

/**
 * COUNT what `readChangesAfter` would page through: the entries after `from` and below the gate, in the
 * given sectors (and kinds), for one user, grouped by (sector, object, kind). The walk is the read's own
 * (one ordered index walk per sector, merged, the same gate), and it examines at most `budget` entries of
 * every kind, so a wake-up costs at most what one call of the read may cost. Nothing is returned but
 * counts and positions: a wake-up carries no content of the person's data (ADR 0046).
 *
 * The walk is one statement; the window is numbered once (`rn`) and kept for the two parts of the answer:
 * the counts of the matches inside the budget, and the last entry inside it (where a full window ends).
 */
export async function countChangesAfter(
  q: Queryable,
  userId: string,
  sectors: string[],
  from: ChangePosition,
  opts: { kinds?: readonly string[]; gate?: string | null; budget?: number; condition?: EntryCondition } = {},
): Promise<ChangeCount> {
  const atGateOrFrom = (gate: string): ChangePosition => {
    const g: ChangePosition = { generation: from.generation, txid: gate, seq: "0" };
    return comparePositions(g, from) > 0 ? g : from;
  };
  if (sectors.length === 0) return { groups: [], firstSeen: null, next: from, more: false };
  const kinds = opts.kinds && opts.kinds.length > 0 ? [...opts.kinds] : null;
  const budget = Math.max(1, opts.budget ?? CHANGE_BOUNDS.readScanEntries);
  const gate =
    opts.gate ??
    (await q.query<{ gate: string }>(`select pg_snapshot_xmin(pg_current_snapshot())::text as gate`)).rows[0].gate;
  // $1 user, $2 $3 from, $4 gate, $5 walk length (one past the budget), $6 budget, $7 kinds, $8.. sectors.
  const params: unknown[] = [userId, from.txid, from.seq, gate, budget + 1, budget, kinds];
  const first = params.length + 1;
  for (const s of sectors) params.push(s);
  const satisfies = opts.condition ? ` and ${conditionSql(opts.condition, params, "w")}` : "";
  const rows = (
    await q.query<{ part: string; sector: string | null; object: string | null; kind: string | null; n: number; first_seen: Date | null; txid: string | null; seq: string | null; first: string | null; last: string | null }>(
      `with w as materialized (
         select v.txid, v.seq, v.sector, v.object, v.kind, v.seen_at, v.change_id, v.row_id, row_number() over (order by v.txid, v.seq) as rn
           from (${mergedWalk(sectors, first, "l.txid, l.seq, l.sector, l.object, l.kind, l.seen_at, l.change_id, l.row_id", ["$2", "$3"], "$4::xid8", "$5")}) v),
       m as (
         select w.sector, w.object, w.kind, count(*)::int as n, min(w.seen_at) as first_seen, min(w.rn) as r0, max(w.rn) as r1
           from w
          where w.rn <= $6 and ($7::text[] is null or w.kind = any($7::text[]))${satisfies}
          group by w.sector, w.object, w.kind)
       select 'm'::text as part, m.sector, m.object, m.kind, m.n, m.first_seen,
              null::text as txid, null::text as seq, f.change_id::text as first, z.change_id::text as last
         from m join w f on f.rn = m.r0 join w z on z.rn = m.r1
       union all
       select 'e'::text, null, null, null, (select count(*)::int from w), null::timestamptz, e.txid::text, e.seq::text, null, null
         from (select w.txid, w.seq from w where w.rn <= $6 order by w.rn desc limit 1) e`,
      params,
    )
  ).rows;
  const groups = rows
    .filter((r) => r.part === "m")
    .map((r) => ({ sector: r.sector as string, object: r.object, kind: r.kind as string, n: r.n, first: r.first as string, last: r.last as string }));
  const firstSeen = rows
    .filter((r) => r.part === "m" && r.first_seen !== null)
    .reduce<Date | null>((min, r) => (min === null || r.first_seen! < min ? r.first_seen : min), null);
  const end = rows.find((r) => r.part === "e");
  const examined = end ? end.n : 0;
  if (end && examined > budget) {
    return { groups, firstSeen, next: { generation: from.generation, txid: end.txid!, seq: end.seq! }, more: true };
  }
  return { groups, firstSeen, next: atGateOrFrom(gate), more: false };
}

/** One entry the matcher's shared walk examined: its position, sector and kind, and nothing else. */
export interface WalkedEntry {
  txid: string;
  seq: string;
  sector: string;
  kind: string;
  /** The entry's record type and row: a request with a condition judges the record they name. */
  object: string | null;
  rowId: string | null;
}

/**
 * THE MATCHER'S SHARED WALK (ADR 0046; design note §3): one bounded walk of one user's record from `from`
 * to the gate, merged across `sectors` (each sector its own ordered index walk, bounded to this user and
 * that sector, as the read walks), at most `budget` entries. The matcher then gives each saved request the
 * entries past its own position, in its own sectors and kinds. `next`: where the next walk starts (the last
 * entry examined when the window filled, else the gate or `from`, if that is later).
 */
export async function walkEntries(
  q: Queryable,
  userId: string,
  sectors: string[],
  from: ChangePosition,
  opts: { gate?: string | null; budget?: number } = {},
): Promise<{ entries: WalkedEntry[]; next: ChangePosition; more: boolean; gate: string }> {
  const gate =
    opts.gate ??
    (await q.query<{ gate: string }>(`select pg_snapshot_xmin(pg_current_snapshot())::text as gate`)).rows[0].gate;
  const atGateOrFrom = (): ChangePosition => {
    const g: ChangePosition = { generation: from.generation, txid: gate, seq: "0" };
    return comparePositions(g, from) > 0 ? g : from;
  };
  if (sectors.length === 0) return { entries: [], next: atGateOrFrom(), more: false, gate };
  const budget = Math.max(1, opts.budget ?? CHANGE_BOUNDS.readScanEntries);
  // $1 user, $2 $3 from, $4 gate, $5 walk length (one past the budget), $6.. sectors.
  const params: unknown[] = [userId, from.txid, from.seq, gate, budget + 1];
  const first = params.length + 1;
  for (const s of sectors) params.push(s);
  const rows = (
    await q.query<WalkedEntry>(
      `select v.txid::text as txid, v.seq::text as seq, v.sector, v.kind, v.object, v.row_id::text as "rowId"
         from (${mergedWalk(sectors, first, "l.txid, l.seq, l.sector, l.kind, l.object, l.row_id", ["$2", "$3"], "$4::xid8", "$5")}) v`,
      params,
    )
  ).rows;
  if (rows.length > budget) {
    const kept = rows.slice(0, budget);
    const end = kept[kept.length - 1];
    return { entries: kept, next: { generation: from.generation, txid: end.txid, seq: end.seq }, more: true, gate };
  }
  return { entries: rows, next: atGateOrFrom(), more: false, gate };
}
