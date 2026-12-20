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
 */
export async function examinePosition(
  q: Queryable,
  userId: string,
  sectors: string[],
  pos: ChangePosition,
  told = "0",
): Promise<{ reset: ResetReason | null; tooOld: string[]; newestMove: string | null }> {
  const generation = await currentGeneration(q);
  if (generation !== pos.generation) return { reset: "generation", tooOld: [], newestMove: null };
  const res = await q.query<{ ahead_cluster: boolean; ahead_seq: boolean; pruned: string[] | null; newest_move: string | null }>(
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
              where h.user_id = $1 and h.sector = any($4::text[])) as newest_move`,
    [userId, pos.txid, pos.seq, sectors, told],
  );
  const r = res.rows[0];
  if (r.ahead_cluster) return { reset: "ahead-of-cluster", tooOld: [], newestMove: null };
  if (r.ahead_seq) return { reset: "ahead-of-sequence", tooOld: [], newestMove: null };
  return { reset: null, tooOld: r.pruned ?? [], newestMove: r.newest_move };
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
 * Where a read that starts from a TIME begins, and which sectors that time is not covered for.
 *
 * THE BOUND. `seen_at` is the writer's transaction START, and a transaction gets its id at its first write,
 * so every entry seen at or after `since` has an id at or above the cluster's next id at `since`. The clock
 * (src/changes/clock.ts) holds that id about once a minute; the newest clock row at or before `since` is a
 * lower bound LO for every entry seen at or after it. That holds only while every writer of the record
 * stamps `seen_at` no later than its transaction got its id (the default `now()` does), and while the
 * database clock does not step backward.
 *
 * THE START. From LO, the first readScanEntries entries below the gate, merged over the sectors, are
 * examined. The start is just before the first of them seen at or after `since`: exact. If none of them is,
 * and the window is full, the start is after the last one examined (all were seen before `since`); some
 * seen just before `since` may then still come. If the window ends at the gate, the start is the gate (or
 * LO, if higher: any transaction below LO got its id before the clock row, so it was seen before `since`).
 * The window never looks at or past the gate: an entry still uncommitted there may have been seen after
 * `since`, and a start past a committed entry above it would skip that uncommitted one for ever.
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
): Promise<{ position: ChangePosition; tooOld: string[]; newestMove: string | null }> {
  const generation = await currentGeneration(q);
  if (!generation) throw new Error("change record: no generation yet (the start-up check has not run)");
  const scan = CHANGE_BOUNDS.readScanEntries;
  const params: unknown[] = [userId, since, scan, sectors, generation];
  const first = params.length + 1;
  for (const s of sectors) params.push(s);
  const branches = sectors.map(
    (_s, i) => `(select l.txid, l.seq, l.seen_at from change_log l
                  where l.user_id = $1 and l.sector = $${first + i}
                    and (l.txid, l.seq) > ((select txid from lo), 0::bigint)
                    and l.txid < (select xmin from gate)
                  order by l.txid, l.seq
                  limit $3)`,
  );
  const winSql =
    branches.length > 0
      ? `select u.txid, u.seq, u.seen_at from (${branches.join(" union all ")}) u order by u.txid, u.seq limit $3`
      : `select null::xid8 as txid, null::bigint as seq, null::timestamptz as seen_at where false`;
  const res = await q.query<{
    hit_txid: string | null;
    hit_seq: string | null;
    n_win: number;
    tail_txid: string | null;
    tail_seq: string | null;
    lo_txid: string;
    gate: string;
    started: boolean | null;
    pruned: string[] | null;
    newest_move: string | null;
  }>(
    `with gate as materialized (select pg_snapshot_xmin(pg_current_snapshot()) as xmin),
          lo as materialized (
            select coalesce(
              (select c.txid from change_log_clock c
                where c.generation = $5::uuid and c.at <= $2::timestamptz
                order by c.at desc limit 1),
              '0'::xid8) as txid),
          win as materialized (${winSql}),
          hit as (select w.txid, w.seq from win w where w.seen_at >= $2::timestamptz order by w.txid, w.seq limit 1),
          tail as (select w.txid, w.seq from win w order by w.txid desc, w.seq desc limit 1)
     select (select h.txid::text from hit h) as hit_txid,
            (select h.seq::text from hit h) as hit_seq,
            (select count(*)::int from win) as n_win,
            (select t.txid::text from tail t) as tail_txid,
            (select t.seq::text from tail t) as tail_seq,
            (select txid::text from lo) as lo_txid,
            (select xmin::text from gate) as gate,
            (select started_at <= $2::timestamptz from change_log_meta where id = 1) as started,
            (select array_agg(h.sector order by h.sector) from change_log_horizon h
              where h.user_id = $1 and h.sector = any($4::text[]) and h.seen_at >= $2::timestamptz) as pruned,
            (select max(h.moved_by)::text from change_log_horizon h
              where h.user_id = $1 and h.sector = any($4::text[])) as newest_move`,
    params,
  );
  const r = res.rows[0];
  let position: ChangePosition;
  if (r.hit_txid !== null && r.hit_seq !== null) {
    position = justBefore(generation, r.hit_txid, r.hit_seq);
  } else if (r.n_win >= scan && r.tail_txid !== null && r.tail_seq !== null) {
    position = { generation, txid: r.tail_txid, seq: r.tail_seq };
  } else {
    const lo: ChangePosition = { generation, txid: r.lo_txid, seq: "0" };
    const gate: ChangePosition = { generation, txid: r.gate, seq: "0" };
    position = comparePositions(lo, gate) > 0 ? lo : gate;
  }
  const tooOld = r.started === true ? (r.pruned ?? []) : [...sectors].sort();
  return { position, tooOld, newestMove: r.newest_move };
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
   * to this role (pg_stat_activity, or pg_prepared_xacts for a prepared one); otherwise the time the oldest
   * waiting entry was seen. Null when nothing is held back.
   */
  heldSince: Date | null;
}

/**
 * One page of entries after `from`, in (txid, seq) order, for one user and the given sectors, never past
 * the gate. Sectors and kinds are values (parameters); one index branch per sector, merged in order.
 *
 * At most `limit` entries come back. Without kinds, one more than a page is read, so a page that is
 * exactly the last one says `more: false`. With kinds, the first readScanEntries entries (merged) are
 * examined and filtered; a filter that matches little returns a short page that continues from the last
 * entry examined. Either way one call reads a bounded part of the index, whatever the size of the record.
 */
export async function readChangesAfter(
  q: Queryable,
  userId: string,
  sectors: string[],
  from: ChangePosition,
  limit: number,
  opts: { kinds?: readonly string[] } = {},
): Promise<ChangePage> {
  if (sectors.length === 0) return { entries: [], next: from, more: false, heldBack: false, heldSince: null };
  const kinds = opts.kinds && opts.kinds.length > 0 ? [...opts.kinds] : null;
  const scan = CHANGE_BOUNDS.readScanEntries;
  const window = kinds ? Math.max(limit + 1, scan) : limit + 1;
  const heldWindow = kinds ? scan : 1;
  // $1 user, $2 $3 from, $4 page, $5 kinds, $6 page + 1, $7 window, $8 held window, $9.. sectors.
  const params: unknown[] = [userId, from.txid, from.seq, limit, kinds, limit + 1, window, heldWindow];
  const first = params.length + 1;
  for (const s of sectors) params.push(s);
  const kindMatch = (alias: string) => `($5::text[] is null or ${alias}.kind = any($5::text[]))`;
  const branches = sectors.map(
    (_s, i) => `(select l.seq, l.txid, l.change_id, l.connection_id, l.sector, l.object, l.row_id,
                        l.source_object_id, l.kind, l.fields, l.seen_at
                   from change_log l
                  where l.user_id = $1 and l.sector = $${first + i}
                    and (l.txid, l.seq) > ($2::xid8, $3::bigint)
                    and l.txid < (select xmin from gate)
                  order by l.txid, l.seq
                  limit $7)`,
  );
  // Held back: an entry after `from` at or above the gate. ONE lower bound, the later of `from` and
  // (gate, -1), ordered like the index, so the check reads a few index pages. Written as two bounds
  // (`> from` and `txid >= gate`), the planner took a sequential scan of the whole record for it (it expects
  // an early match; there is none when nothing is held back). With kinds, at most readScanEntries entries
  // above the gate are examined; if that many are there and none matches, the answer still says held back
  // (what lies beyond is not known, and "ask again later" is the safe side).
  const heldStart = `(greatest($2::xid8, (select xmin from gate)),
                      case when $2::xid8 >= (select xmin from gate) then $3::bigint else -1::bigint end)`;
  const heldBranches = sectors.map(
    (_s, i) => `(select l.txid, l.seq, l.kind, l.seen_at from change_log l
                  where l.user_id = $1 and l.sector = $${first + i}
                    and (l.txid, l.seq) > ${heldStart}
                  order by l.txid, l.seq
                  limit $8)`,
  );
  const res = await q.query<{
    entries: RawEntry[];
    n_page: number;
    n_win: number;
    win_txid: string | null;
    win_seq: string | null;
    held_back: boolean;
    held_seen: Date | null;
    gate: string;
  }>(
    `with gate as materialized (select pg_snapshot_xmin(pg_current_snapshot()) as xmin),
          win as materialized (select u.* from (${branches.join(" union all ")}) u order by u.txid, u.seq limit $7),
          page as materialized (select w.* from win w where ${kindMatch("w")} order by w.txid, w.seq limit $6),
          held as materialized (select u.* from (${heldBranches.join(" union all ")}) u order by u.txid, u.seq limit $8),
          tail as (select w.txid, w.seq from win w order by w.txid desc, w.seq desc limit 1)
     select coalesce(
              (select json_agg(json_build_object(
                        'seq', p.seq::text, 'txid', p.txid::text, 'change_id', p.change_id,
                        'connection_id', p.connection_id, 'sector', p.sector, 'object', p.object,
                        'row_id', p.row_id, 'source_object_id', p.source_object_id, 'kind', p.kind,
                        'fields', p.fields, 'seen_at', p.seen_at)
                      order by p.txid, p.seq)
                 from (select pg.* from page pg order by pg.txid, pg.seq limit $4) p),
              '[]'::json) as entries,
            (select count(*)::int from page) as n_page,
            (select count(*)::int from win) as n_win,
            (select t.txid::text from tail t) as win_txid,
            (select t.seq::text from tail t) as win_seq,
            (exists (select 1 from held h where ${kindMatch("h")})
              or ($5::text[] is not null and (select count(*) from held) >= $8)) as held_back,
            (select min(h.seen_at) from held h) as held_seen,
            (select xmin::text from gate) as gate`,
    params,
  );
  const r = res.rows[0];
  const entries: ChangeEntry[] = r.entries.map((e) => ({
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
  if (r.n_page > limit) {
    const last = entries[entries.length - 1];
    next = { generation: from.generation, txid: last.txid, seq: last.seq };
    more = true;
  } else if (kinds && r.n_win >= window && r.win_txid !== null && r.win_seq !== null) {
    next = { generation: from.generation, txid: r.win_txid, seq: r.win_seq };
    more = true;
  } else {
    // Nothing more below the gate: the gate itself is a safe place to continue from. (txid, seq) >
    // (gate, 0) is every entry whose transaction id is at or above the gate, and nothing below it is left.
    const gate: ChangePosition = { generation: from.generation, txid: r.gate, seq: "0" };
    next = comparePositions(gate, from) > 0 ? gate : from;
    more = false;
  }
  const heldBack = r.held_back === true;
  const heldSince = heldBack ? await holdStart(q, r.gate, r.held_seen) : null;
  return { entries, next, more, heldBack, heldSince };
}

/**
 * Since when the gate has been held. The gate is the oldest transaction id still running anywhere on the
 * Postgres server, so it belongs to a session (pg_stat_activity.backend_xid) or to a prepared transaction
 * (pg_prepared_xacts). Postgres hides another role's xact_start from a role without pg_read_all_stats;
 * then, or if the holder ended in between, the oldest waiting entry's time stands in for it.
 */
async function holdStart(q: Queryable, gate: string, oldestWaiting: Date | null): Promise<Date | null> {
  const r = await q.query<{ backend: Date | null; prepared: Date | null }>(
    `select (select min(a.xact_start) from pg_stat_activity a where a.backend_xid = $1::xid8::xid) as backend,
            (select min(p.prepared) from pg_prepared_xacts p where p.transaction = $1::xid8::xid) as prepared`,
    [gate],
  );
  return r.rows[0].backend ?? r.rows[0].prepared ?? oldestWaiting;
}
