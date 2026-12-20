// The record's CLOCK (ADR 0042; migration 0021): what lets a read start from a TIME in bounded cost.
//
// THE PROBLEM. An entry's `seen_at` is its writer's transaction start, and its position is the transaction
// id, which a transaction takes at its first write. The two are not ordered alike, so "the first position
// seen at or after T" cannot be found from the record alone without reading every entry from the oldest
// one on: 500,000 per sector at the cap, a quarter of a second per call at three sectors.
//
// THE FACT KEPT. About once a minute (on the sync scheduler's re-scan tick) the server writes one row: the database clock, and the cluster's next
// transaction id at a moment no later than that clock reading. Every transaction that starts after the
// row's time takes its id after it, so at or above the row's id. So for a start from T, the newest row at or
// before T is a lower bound for every entry seen at or after T; the read scans a bounded window from there
// (src/changes/position.ts `positionAtTime`). A missing row is never wrong, only coarser: the read falls
// back to an older row, or to the start of the record, and returns some changes seen before T.
//
// WHAT IT COSTS. One small row per minute, and nothing on an idle cluster: a row is written only when some
// transaction other than the previous row's own writer has taken an id since. Rows carry the generation,
// so a restore (a new generation) never uses a row from before it. The prune removes rows past the age
// bound and rows of other generations. No row is written on any write path.

import type { ClientBase, Pool } from "pg";
import { pool } from "../db.js";

type Queryable = Pool | ClientBase;

/**
 * Write one clock row, unless nothing took a transaction id since the newest one. Autocommit, one
 * statement: its snapshot is taken before `clock_timestamp()` is read, so the stored id (the snapshot's
 * xmax) is at or below every id taken after the stored time. True when a row was written.
 */
export async function markChangeClock(q: Queryable = pool): Promise<boolean> {
  // xid8 has no `+`; the idle test converts both ids to numeric (a number compare, never a text one).
  const r = await q.query(
    `insert into change_log_clock (generation, at, txid)
     select m.generation, clock_timestamp(), pg_snapshot_xmax(pg_current_snapshot())
       from change_log_meta m
      where m.id = 1 and m.generation is not null
        and coalesce(
              (select c.txid::text::numeric from change_log_clock c
                where c.generation = m.generation order by c.at desc limit 1) + 1
                < pg_snapshot_xmax(pg_current_snapshot())::text::numeric,
              true)`,
  );
  return (r.rowCount ?? 0) > 0;
}
