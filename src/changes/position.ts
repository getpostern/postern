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
//
// THE COST OF ONE CALL IS BOUNDED. Every scan here walks the position index `(user_id, sector, txid, seq)`
// from a lower bound, merged across sectors, and stops after a fixed number of entries
// (CHANGE_BOUNDS.readScanEntries), whatever the filters. A filter that matches little gives a short page
// whose `next` has moved past everything examined, so an agent that keeps calling always moves forward.
// The scans are pipelines, never materialized: a page stops at its last row, a `since` start at its first
// match. Only a window that matched too little is walked to its end; the walk numbers its rows, so the
// last row of a full window comes back from the same walk. The gate and the clock row are read first and
// passed as VALUES, so the planner sees them: a bound it cannot see is a guess, and on a large record the
// guess picked a sort of the sector.
//
// POSITIONS ARE NUMBERS. txid is an xid8 and seq a bigint; both travel as decimal text for the driver, are
// ordered in SQL by the table's typed columns, and are compared here as BigInt, never as strings.

import type { ClientBase, Pool } from "pg";
import { CHANGE_BOUNDS } from "./bounds.js";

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
 * `told` is the newest horizon move the cursor was already told about (0: none). A horizon that has not
 * moved since (`moved_by <= told`) is not reported again: one prune is reported once per cursor walk.
 * `newestMove` is the newest move over the asked sectors, for the caller to carry in the next cursor.
 * `gate`: this snapshot's gate, for a page read in the same snapshot (it then need not read it again).
 */
export async function examinePosition(
  q: Queryable,
  userId: string,
  sectors: string[],
  pos: ChangePosition,
  told = "0",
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
                and h.moved_by > $5::xid8) as pruned,
            (select max(h.moved_by)::text from change_log_horizon h
              where h.user_id = $1 and h.sector = any($4::text[])) as newest_move,
            pg_snapshot_xmin(pg_current_snapshot())::text as gate`,
    [userId, pos.txid, pos.seq, sectors, told],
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
 * `mergedWalk` with each row numbered in position order (`rn`, from 1). A caller keeps the rows it wants
 * OR the row numbered `limitParam`: that row is the end of a full window, so one walk gives both the rows
 * and where the window ended, and stops at whichever comes first.
 */
function numberedWalk(
  sectors: string[],
  firstSector: number,
  cols: string,
  lower: [string, string],
  below: string | null,
  limitParam: string,
): string {
  return `select v.*, row_number() over (order by v.txid, v.seq) as rn
            from (${mergedWalk(sectors, firstSector, cols, lower, below, limitParam)}) v`;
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
 * THE START. From LO, at most readScanEntries entries below the gate, merged over the sectors, are
 * examined, and the walk stops at the first seen at or after `since`; the start is just before it: exact.
 * If none of them is, and that many were there, the start is after the last one examined (all were seen
 * before `since`); some seen just before `since` may then still come. If the window ends at the gate, the
 * start is the gate (or LO, if higher: any transaction below LO got its id before the clock row, so it was
 * seen before `since`). The window never looks at or past the gate: an entry still uncommitted there may
 * have been seen after `since`, and a start past a committed entry above it would skip that one for ever.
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
): Promise<{ position: ChangePosition; tooOld: string[]; newestMove: string | null; gate: string }> {
  const generation = await currentGeneration(q);
  if (!generation) throw new Error("change record: no generation yet (the start-up check has not run)");
  const scan = CHANGE_BOUNDS.readScanEntries;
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
  if (sectors.length === 0) return { position: fallback, tooOld, newestMove: facts.newest_move, gate: facts.gate };

  // $1 user, $2 $3 lower bound (LO, 0), $4 gate, $5 window, $6 since, $7.. sectors.
  const params: unknown[] = [userId, facts.lo, "0", facts.gate, scan, since];
  const first = params.length + 1;
  for (const s of sectors) params.push(s);
  // The first entry seen at or after `since`, or else the last of a full window: one walk, which stops at
  // whichever comes first.
  const row = (
    await q.query<{ txid: string; seq: string; hit: boolean }>(
      `select w.txid::text as txid, w.seq::text as seq, w.seen_at >= $6::timestamptz as hit
         from (${numberedWalk(sectors, first, "l.txid, l.seq, l.seen_at", ["$2", "$3"], "$4::xid8", "$5")}) w
        where w.seen_at >= $6::timestamptz or w.rn = $5
        order by w.txid, w.seq
        limit 1`,
      params,
    )
  ).rows[0];
  let position: ChangePosition;
  if (row?.hit) position = justBefore(generation, row.txid, row.seq);
  else if (row) position = { generation, txid: row.txid, seq: row.seq }; // all examined were seen before since
  else position = fallback;
  return { position, tooOld, newestMove: facts.newest_move, gate: facts.gate };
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
  /** Ask again now: more matched than a page held, or the examined window filled before the gate. */
  more: boolean;
  /** Committed entries exist behind an open write transaction: ask again LATER, not now. */
  heldBack: boolean;
  /**
   * With heldBack: since when. The start of the transaction that holds the gate when Postgres shows it
   * to this role (pg_stat_activity, or pg_prepared_xacts for a prepared one); otherwise the time the first
   * waiting entry was seen. Null when nothing is held back.
   */
  heldSince: Date | null;
}

/**
 * One page of entries after `from`, in (txid, seq) order, for one user and the given sectors, never past
 * the gate. Sectors and kinds are values (parameters); one index walk per sector, merged in order.
 *
 * At most `limit` entries come back; one more is read, so a page that is exactly the last one says
 * `more: false`. Without kinds, the walk stops there. With kinds, at most readScanEntries entries (merged)
 * are examined; the walk stops as soon as the page is full, and a filter that matches little returns a
 * short page that continues from the last entry examined. Either way one call reads a bounded part of the
 * index, whatever the size of the record.
 */
export async function readChangesAfter(
  q: Queryable,
  userId: string,
  sectors: string[],
  from: ChangePosition,
  limit: number,
  opts: { kinds?: readonly string[]; gate?: string | null } = {},
): Promise<ChangePage> {
  if (sectors.length === 0) return { entries: [], next: from, more: false, heldBack: false, heldSince: null };
  const kinds = opts.kinds && opts.kinds.length > 0 ? [...opts.kinds] : null;
  const scan = CHANGE_BOUNDS.readScanEntries;
  const window = kinds ? Math.max(limit + 1, scan) : limit + 1;
  // The gate first, as a value: the caller's, when it read it in this snapshot (`opts.gate`), or read here.
  // In the read's REPEATABLE READ transaction every statement sees the same snapshot, so this is the gate of
  // the page below. On a plain pool a later statement may see a later gate; an earlier gate is the safe
  // side (it reads less, and skips nothing).
  const gate =
    opts.gate ??
    (await q.query<{ gate: string }>(`select pg_snapshot_xmin(pg_current_snapshot())::text as gate`)).rows[0].gate;

  // $1 user, $2 $3 from, $4 gate, $5 kinds, $6 page + 1, $7 window, $8.. sectors.
  const params: unknown[] = [userId, from.txid, from.seq, gate, kinds, limit + 1, window];
  const first = params.length + 1;
  for (const s of sectors) params.push(s);
  // Without kinds the walk is the page (limit + 1 rows), so it carries the whole entry. With kinds it may
  // examine readScanEntries entries, so it carries only what the filter and the merge need, and the page's
  // entries are fetched by their key afterwards: wide rows through the merge cost about a third more.
  const wide = `l.seq, l.txid, l.change_id, l.connection_id, l.sector, l.object, l.row_id,
                l.source_object_id, l.kind, l.fields, l.seen_at`;
  const narrow = "l.txid, l.seq, l.sector, l.kind";
  // The matching rows, and the last row of a full window whether it matches or not (`at_end`): one walk,
  // which stops at a full page or at the window's end. At most `limit` matches come before the end row, so
  // `limit + 1` rows always hold both.
  const rows = (
    await q.query<RawEntry & { matched: boolean; at_end: boolean }>(
      `select ${kinds ? "w.sector, w.kind" : "w.change_id, w.connection_id, w.sector, w.object, w.row_id, w.source_object_id, w.kind, w.fields, w.seen_at"},
              w.seq::text as seq, w.txid::text as txid,
              ($5::text[] is null or w.kind = any($5::text[])) as matched,
              (w.rn = $7) as at_end
         from (${numberedWalk(sectors, first, kinds ? narrow : wide, ["$2", "$3"], "$4::xid8", "$7")}) w
        where ($5::text[] is null or w.kind = any($5::text[])) or w.rn = $7
        order by w.txid, w.seq
        limit $6`,
      params,
    )
  ).rows;
  const matched = rows.filter((e) => e.matched);
  const endRow = rows.find((e) => e.at_end) ?? null;
  let full: RawEntry[] = matched.slice(0, limit);
  if (kinds && full.length > 0) {
    // The page's entries, by key, in the same snapshot as the walk (the read's one transaction).
    full = (
      await q.query<RawEntry>(
        `select l.seq::text as seq, l.txid::text as txid, l.change_id, l.connection_id, l.sector, l.object,
                l.row_id, l.source_object_id, l.kind, l.fields, l.seen_at
           from unnest($2::text[], $3::text[], $4::text[]) as k(sector, txid, seq)
           join change_log l
             on l.user_id = $1 and l.sector = k.sector and l.txid = k.txid::xid8 and l.seq = k.seq::bigint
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
  } else if (kinds && endRow) {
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

  // Held back: an entry after `from` at or above the gate that this read would give. ONE lower bound, the
  // later of `from` and (gate, -1), ordered like the index (two bounds made the planner scan the record).
  // With kinds, at most readScanEntries entries above the gate are examined; if that many are there and
  // none matches, the answer still says held back (what lies beyond is not known; "ask again later" is the
  // safe side).
  const atGate = BigInt(from.txid) >= BigInt(gate);
  const heldFrom = atGate ? { txid: from.txid, seq: from.seq } : { txid: gate, seq: "-1" };
  const heldWindow = kinds ? scan : 1;
  const heldParams: unknown[] = [userId, heldFrom.txid, heldFrom.seq, kinds, heldWindow];
  const heldFirst = heldParams.length + 1;
  for (const s of sectors) heldParams.push(s);
  // A matching entry, or the end of a full window of non-matching ones: either says held back.
  const heldRow = (
    await q.query<{ seen_at: Date }>(
      `select w.seen_at
         from (${numberedWalk(sectors, heldFirst, "l.txid, l.seq, l.kind, l.seen_at", ["$2", "$3"], null, "$5")}) w
        where ($4::text[] is null or w.kind = any($4::text[])) or w.rn = $5
        order by w.txid, w.seq
        limit 1`,
      heldParams,
    )
  ).rows[0];
  const heldBack = heldRow !== undefined;
  const heldSince = heldBack ? await holdStart(q, gate, heldRow.seen_at) : null;
  return { entries, next, more, heldBack, heldSince };
}

/**
 * Since when the gate has been held. The gate is the oldest transaction id still running anywhere on the
 * Postgres server, so it belongs to a session (pg_stat_activity.backend_xid) or to a prepared transaction
 * (pg_prepared_xacts). Postgres hides another role's xact_start from a role without pg_read_all_stats;
 * then, or if the holder ended in between, the time the first waiting entry was seen stands in for it.
 */
async function holdStart(q: Queryable, gate: string, firstWaiting: Date | null): Promise<Date | null> {
  const r = await q.query<{ backend: Date | null; prepared: Date | null }>(
    `select (select min(a.xact_start) from pg_stat_activity a where a.backend_xid = $1::xid8::xid) as backend,
            (select min(p.prepared) from pg_prepared_xacts p where p.transaction = $1::xid8::xid) as prepared`,
    [gate],
  );
  return r.rows[0].backend ?? r.rows[0].prepared ?? firstWaiting;
}
