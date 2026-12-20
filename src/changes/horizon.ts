// Moving a sector's horizon to the present (ADR 0042 decision 4): what the record does when it loses an
// entry, or a staged change, that a reader may still be owed. A reader whose position is behind the
// horizon is told "too old" and re-reads; it never gets a short answer that looks complete.
//
// Used by the prune (entries and staged rows past a bound), by erase and disconnect (entries about data
// that stays, src/changes/forget.ts) and by the quiet finance reconcile (staged changes it drops,
// src/changes/publish.ts).

import type { ClientBase, Pool } from "pg";

type Queryable = Pool | ClientBase;

/**
 * Move the horizon of each (user, sector) pair to a position after every one a reader can hold now,
 * forward only. The position is this transaction's own id with sequence 1: an entry's transaction id is
 * below it, and a reader's "now" is (xmin, 0) with xmin at most this id. (xmin, 0) itself would not do:
 * a reader can hold exactly that, and it is not behind it. Readers that start after this commits may be
 * told "too old" too, which is the safe side. Call it in, or after, the transaction that dropped the rows.
 */
export async function moveHorizonToNow(q: Queryable, users: string[], sectors: string[]): Promise<void> {
  if (users.length !== sectors.length) throw new Error("change horizon: users and sectors differ in length");
  if (users.length === 0) return;
  await q.query(
    `insert into change_log_horizon (user_id, sector, txid, seq, pruned_at)
     select d.user_id, d.sector, pg_current_xact_id(), 1, now()
       from (select distinct * from unnest($1::uuid[], $2::text[]) as x(user_id, sector)) d
     ${HORIZON_FORWARD_ONLY}`,
    [users, sectors],
  );
}

/**
 * The tail of an `insert into change_log_horizon (user_id, sector, txid, seq, pruned_at) select …,
 * pg_current_xact_id(), 1, now()` that keeps a horizon moving forward only. For a statement that must
 * move it in the same statement as a delete (src/changes/forget.ts).
 */
export const HORIZON_FORWARD_ONLY = `on conflict (user_id, sector) do update
       set txid = excluded.txid, seq = excluded.seq, pruned_at = excluded.pruned_at
       where (change_log_horizon.txid, change_log_horizon.seq) < (excluded.txid, excluded.seq)`;
