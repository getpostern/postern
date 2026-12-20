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
// THE COST. A write transaction that stays open holds every reader at its id. The read then says so with
// `heldBack` — a separate signal from "there is more", because "there is more" means "ask again now" and
// a held-back read must not be retried in a loop.

import type { ClientBase, Pool } from "pg";

type Queryable = Pool | ClientBase;

export interface ChangePosition {
  generation: string;
  /** xid8, as decimal text. */
  txid: string;
  /** bigint, as decimal text. */
  seq: string;
}

const PREFIX = "c1";
const DIGITS = /^\d{1,20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Opaque to an agent; stable for us: `c1.<generation>.<txid>.<seq>`. */
export function encodePosition(p: ChangePosition): string {
  return `${PREFIX}.${p.generation}.${p.txid}.${p.seq}`;
}

/** null for anything that is not a well-formed position (the caller answers that like a reset). */
export function decodePosition(s: string): ChangePosition | null {
  const parts = s.split(".");
  if (parts.length !== 4 || parts[0] !== PREFIX) return null;
  const [, generation, txid, seq] = parts;
  if (!UUID.test(generation) || !DIGITS.test(txid) || !DIGITS.test(seq)) return null;
  return { generation, txid, seq };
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
 */
export async function examinePosition(
  q: Queryable,
  userId: string,
  sectors: string[],
  pos: ChangePosition,
): Promise<{ reset: ResetReason | null; tooOld: string[] }> {
  const generation = await currentGeneration(q);
  if (generation !== pos.generation) return { reset: "generation", tooOld: [] };
  const res = await q.query<{ ahead_cluster: boolean; ahead_seq: boolean; pruned: string[] | null }>(
    // Ahead of the cluster: past xmax. A "now" position IS the gate (xmin), and on an idle database xmin
    // equals xmax, so `>=` here would refuse every fresh cursor that is used before the next write.
    `select $2::xid8 > pg_snapshot_xmax(pg_current_snapshot()) as ahead_cluster,
            $3::bigint > coalesce(pg_sequence_last_value(pg_get_serial_sequence('change_log', 'seq')::regclass), 0)
              as ahead_seq,
            (select array_agg(h.sector order by h.sector) from change_log_horizon h
              where h.user_id = $1 and h.sector = any($4::text[])
                and ($2::xid8, $3::bigint) < (h.txid, h.seq)) as pruned`,
    [userId, pos.txid, pos.seq, sectors],
  );
  const r = res.rows[0];
  if (r.ahead_cluster) return { reset: "ahead-of-cluster", tooOld: [] };
  if (r.ahead_seq) return { reset: "ahead-of-sequence", tooOld: [] };
  return { reset: null, tooOld: r.pruned ?? [] };
}

/** The PR 1 form of `examinePosition`: the first reason only. */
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
 * The start is just before the first entry, in position order, that was seen at or after `since`, over the
 * given sectors, and never after the gate, because an entry that is still uncommitted gets an id at or
 * above it. So every entry seen at or after `since` is at or after the start. A few seen just before it may
 * come too: seen_at is the writer's transaction start, which is not ordered exactly like positions.
 *
 * Not covered (too old): every sector, when `since` is before the record's current generation began
 * (nothing was recorded then); a sector whose pruning removed an entry seen at or after `since`.
 */
export async function positionAtTime(
  q: Queryable,
  userId: string,
  sectors: string[],
  since: Date,
): Promise<{ position: ChangePosition; tooOld: string[] }> {
  const generation = await currentGeneration(q);
  if (!generation) throw new Error("change record: no generation yet (the start-up check has not run)");
  const params: unknown[] = [userId, since];
  const firsts = sectors.map((sector) => {
    params.push(sector);
    return `(select l.txid, l.seq from change_log l
              where l.user_id = $1 and l.sector = $${params.length} and l.seen_at >= $2
              order by l.txid, l.seq limit 1)`;
  });
  params.push(sectors);
  const firstsSql = firsts.length > 0 ? firsts.join(" union all ") : "select null::xid8 as txid, null::bigint as seq where false";
  const res = await q.query<{ txid: string | null; seq: string | null; xmin: string; started: boolean | null; pruned: string[] | null }>(
    `with firsts as (${firstsSql}),
          first as (select txid, seq from firsts order by txid, seq limit 1)
     select (select txid::text from first) as txid,
            (select seq::text from first) as seq,
            pg_snapshot_xmin(pg_current_snapshot())::text as xmin,
            (select started_at <= $2 from change_log_meta where id = 1) as started,
            (select array_agg(h.sector order by h.sector) from change_log_horizon h
              where h.user_id = $1 and h.sector = any($${params.length}::text[]) and h.seen_at >= $2) as pruned`,
    params,
  );
  const r = res.rows[0];
  const gate: ChangePosition = { generation, txid: r.xmin, seq: "0" };
  let position = gate;
  if (r.txid !== null && r.seq !== null) {
    // Exclusive start: just before the first entry. seq is an identity starting at 1, so seq - 1 >= 0.
    const before: ChangePosition = { generation, txid: r.txid, seq: (BigInt(r.seq) - 1n).toString() };
    if (comparePositions(before, gate) < 0) position = before;
  }
  const tooOld = r.started === true ? (r.pruned ?? []) : [...sectors].sort();
  return { position, tooOld };
}

export interface ChangeEntry {
  changeId: string;
  position: string;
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
   * Continue from here. A full page: the last entry returned. Otherwise the gate (or `from`, if that is
   * later): every entry below the gate was looked at, so a read with nothing new does not rescan it.
   */
  next: ChangePosition;
  /** A full page came back: ask again now. */
  more: boolean;
  /** Committed entries exist behind an open write transaction: ask again LATER, not now. */
  heldBack: boolean;
}

/**
 * One page of entries after `from`, in (txid, seq) order, for one user and the given sectors, never past
 * the gate. Sectors and kinds are values (parameters); one index branch per sector, merged in order.
 */
export async function readChangesAfter(
  q: Queryable,
  userId: string,
  sectors: string[],
  from: ChangePosition,
  limit: number,
  opts: { kinds?: readonly string[] } = {},
): Promise<ChangePage> {
  if (sectors.length === 0) return { entries: [], next: from, more: false, heldBack: false };
  const params: unknown[] = [userId, from.txid, from.seq, limit, opts.kinds ? [...opts.kinds] : null];
  const kindClause = `and ($5::text[] is null or l.kind = any($5::text[]))`;
  const branches = sectors.map((sector) => {
    params.push(sector);
    return `(select l.seq, l.txid, l.change_id, l.connection_id, l.sector, l.object, l.row_id,
                    l.source_object_id, l.kind, l.fields, l.seen_at
               from change_log l
              where l.user_id = $1 and l.sector = $${params.length}
                and (l.txid, l.seq) > ($2::xid8, $3::bigint)
                and l.txid < (select xmin from gate)
                ${kindClause}
              order by l.txid, l.seq
              limit $4)`;
  });
  // Held back: an entry after `from` at or above the gate. ONE lower bound, the later of `from` and
  // (gate, -1), ordered like the index with limit 1, so the check reads a few index pages. Written as two
  // bounds (`> from` and `txid >= gate`), the planner took a sequential scan of the whole record for this
  // `exists` (it expects an early match; there is none when nothing is held back).
  const heldStart = `(greatest($2::xid8, (select xmin from gate)),
                      case when $2::xid8 >= (select xmin from gate) then $3::bigint else -1::bigint end)`;
  const held = sectors
    .map(
      (_s, i) => `exists (select 1 from (select l.txid from change_log l
                     where l.user_id = $1 and l.sector = $${6 + i}
                       and (l.txid, l.seq) > ${heldStart}
                       ${kindClause}
                     order by l.txid, l.seq limit 1) h)`,
    )
    .join(" or ");
  const res = await q.query<{ entries: RawEntry[]; held_back: boolean; gate: string }>(
    `with gate as materialized (select pg_snapshot_xmin(pg_current_snapshot()) as xmin),
          page as (select u.* from (${branches.join(" union all ")}) u order by u.txid, u.seq limit $4)
     select coalesce(
              (select json_agg(json_build_object(
                        'seq', p.seq::text, 'txid', p.txid::text, 'change_id', p.change_id,
                        'connection_id', p.connection_id, 'sector', p.sector, 'object', p.object,
                        'row_id', p.row_id, 'source_object_id', p.source_object_id, 'kind', p.kind,
                        'fields', p.fields, 'seen_at', p.seen_at)
                      order by p.txid, p.seq)
                 from page p),
              '[]'::json) as entries,
            (${held}) as held_back,
            (select xmin::text from gate) as gate`,
    params,
  );
  const rows = res.rows[0].entries;
  const heldBack = res.rows[0].held_back === true;
  const entries: ChangeEntry[] = rows.map((r) => ({
    changeId: r.change_id,
    position: encodePosition({ generation: from.generation, txid: r.txid, seq: r.seq }),
    connectionId: r.connection_id,
    sector: r.sector,
    object: r.object,
    rowId: r.row_id,
    sourceObjectId: r.source_object_id,
    kind: r.kind,
    fields: r.fields,
    seenAt: new Date(r.seen_at),
  }));
  const more = rows.length === limit;
  let next: ChangePosition;
  if (more) {
    const last = rows[rows.length - 1];
    next = { generation: from.generation, txid: last.txid, seq: last.seq };
  } else {
    // Nothing more below the gate: the gate itself is a safe place to continue from. (txid, seq) >
    // (gate, 0) is every entry whose transaction id is at or above the gate, and nothing below it is left.
    const gate: ChangePosition = { generation: from.generation, txid: res.rows[0].gate, seq: "0" };
    next = comparePositions(gate, from) > 0 ? gate : from;
  }
  return { entries, next, more, heldBack };
}
