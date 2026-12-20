// Positions in the record of changes, and the gated page read (ADR 0042).
//
// STORAGE LAYER, NOT A CORE PRIMITIVE. Nothing here takes an AuthContext and no adapter calls it. The read
// primitive (a later pull request) wraps these with AuthContext, assertSector and the current grants. Until
// then only the tests read the record, and they read it through here so that the gate they prove is the
// gate the product ships.
//
// THE LATE-COMMIT TRAP. A sequence gives its number at insert, not at commit: a transaction that inserted
// first and commits last would be skipped for ever by a reader that already passed its numbers. So an entry
// carries the id of the transaction that wrote it, and a read returns only entries whose transaction id is
// below the snapshot's xmin. Every transaction below xmin has finished, and every transaction that starts
// later gets a higher id, so nothing can still appear below the line. Order is (txid, seq).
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

/** null for anything that is not a well-formed position (the caller answers that like "too old"). */
export function decodePosition(s: string): ChangePosition | null {
  const parts = s.split(".");
  if (parts.length !== 4 || parts[0] !== PREFIX) return null;
  const [, generation, txid, seq] = parts;
  if (!UUID.test(generation) || !DIGITS.test(txid) || !DIGITS.test(seq)) return null;
  return { generation, txid, seq };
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

/**
 * Can a read continue from `pos` without skipping anything? Refuses (too old) a position from another
 * generation (a restore), one that is ahead of what this database ever handed out (an in-place restore of
 * an older dump: the transaction id or the entry sequence is behind it), and one behind a sector's prune
 * horizon.
 */
export async function checkPosition(
  q: Queryable,
  userId: string,
  sectors: string[],
  pos: ChangePosition,
): Promise<PositionCheck> {
  const generation = await currentGeneration(q);
  if (generation !== pos.generation) return { ok: false, reason: "generation" };
  const res = await q.query<{ ahead_cluster: boolean; ahead_seq: boolean; pruned: boolean }>(
    `select $2::xid8 >= pg_snapshot_xmax(pg_current_snapshot()) as ahead_cluster,
            $3::bigint > coalesce(pg_sequence_last_value(pg_get_serial_sequence('change_log', 'seq')::regclass), 0)
              as ahead_seq,
            exists (select 1 from change_log_horizon h
                     where h.user_id = $1 and h.sector = any($4::text[])
                       and ($2::xid8, $3::bigint) < (h.txid, h.seq)) as pruned`,
    [userId, pos.txid, pos.seq, sectors],
  );
  const r = res.rows[0];
  if (r.ahead_cluster) return { ok: false, reason: "ahead-of-cluster" };
  if (r.ahead_seq) return { ok: false, reason: "ahead-of-sequence" };
  if (r.pruned) return { ok: false, reason: "pruned" };
  return { ok: true };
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
  /** Continue from here (the last entry returned, or `from` when none was). */
  next: ChangePosition;
  /** A full page came back: ask again now. */
  more: boolean;
  /** Committed entries exist behind an open write transaction: ask again LATER, not now. */
  heldBack: boolean;
}

/**
 * One page of entries after `from`, in (txid, seq) order, for one user and the given sectors — never past
 * the gate. Sectors are values (parameters); one index branch per sector, merged in order.
 */
export async function readChangesAfter(
  q: Queryable,
  userId: string,
  sectors: string[],
  from: ChangePosition,
  limit: number,
): Promise<ChangePage> {
  if (sectors.length === 0) return { entries: [], next: from, more: false, heldBack: false };
  const params: unknown[] = [userId, from.txid, from.seq, limit];
  const branches = sectors.map((sector) => {
    params.push(sector);
    return `(select l.seq, l.txid, l.change_id, l.connection_id, l.sector, l.object, l.row_id,
                    l.source_object_id, l.kind, l.fields, l.seen_at
               from change_log l
              where l.user_id = $1 and l.sector = $${params.length}
                and (l.txid, l.seq) > ($2::xid8, $3::bigint)
                and l.txid < (select xmin from gate)
              order by l.txid, l.seq
              limit $4)`;
  });
  const held = sectors
    .map(
      (_s, i) => `exists (select 1 from change_log l
                     where l.user_id = $1 and l.sector = $${5 + i}
                       and (l.txid, l.seq) > ($2::xid8, $3::bigint)
                       and l.txid >= (select xmin from gate))`,
    )
    .join(" or ");
  const res = await q.query<{ entries: RawEntry[]; held_back: boolean }>(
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
            (${held}) as held_back`,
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
  const last = rows[rows.length - 1];
  return {
    entries,
    next: last ? { generation: from.generation, txid: last.txid, seq: last.seq } : from,
    more: rows.length === limit,
    heldBack,
  };
}
