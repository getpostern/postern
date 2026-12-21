// Moving a sector's horizon (ADR 0042 decision 4): what the record does when it loses an entry, or a
// staged change, that a reader may still be owed. A reader whose position is behind the horizon is told
// "too old"; it never gets a short answer that looks complete.
//
// Used by the prune (entries and staged rows past a bound, src/changes/prune.ts), by erase and disconnect
// (entries about data that stays, src/changes/forget.ts), by the quiet finance reconcile (staged changes it
// drops, src/changes/publish.ts), and by the finance migration (0022).
//
// EVERY MOVE IS SERIALIZED. The read (src/core/changes.ts, src/changes/position.ts) tells a cursor about a
// move once: the cursor carries the newest `moved_by` it was told about, and a later move must carry a
// higher one. A move's `moved_by` is its transaction's id, and an id is assigned at the transaction's
// first write, not at its commit. Two moves from unrelated transactions could then commit in the other
// order: a reader told about the higher id first would never be told about the lower one. So every
// transaction that moves a horizon takes `lockHorizons` BEFORE its first write, and holds it to its end:
// ids of moves then rise in the order they commit.

import type { ClientBase, Pool } from "pg";

type Queryable = Pool | ClientBase;

/** The lock's keys, as SQL (the migration takes the same lock). */
export const HORIZON_LOCK_SQL = "hashtext('postern'), hashtext('change horizon')";

/**
 * Take the horizon lock for the rest of this transaction. Call it before the transaction's first write
 * (before anything gives it an id), in every transaction that moves a horizon. The two-key form keeps it
 * apart from every one-key advisory lock (the per-user finance lock, the prune's, the migrator's).
 */
export async function lockHorizons(q: Queryable): Promise<void> {
  await q.query(`select pg_advisory_xact_lock(${HORIZON_LOCK_SQL})`);
}

/**
 * Move the horizon of each (user, sector) pair to a position after every one a reader can hold now,
 * forward only. The position is this transaction's own id with sequence 1: an entry's transaction id is
 * below it, and a reader's "now" is (xmin, 0) with xmin at most this id. (xmin, 0) itself would not do:
 * a reader can hold exactly that, and it is not behind it. Readers that start after this commits may be
 * told "too old" too, which is the safe side. `seen_at` is the present: what was lost would have been
 * seen no earlier, so a read that starts from any time up to now is told "too old" too. Call it in the
 * transaction that dropped the rows, after `lockHorizons`.
 */
export async function moveHorizonToNow(q: Queryable, users: string[], sectors: string[]): Promise<void> {
  if (users.length !== sectors.length) throw new Error("change horizon: users and sectors differ in length");
  if (users.length === 0) return;
  await q.query(
    `insert into change_log_horizon (user_id, sector, txid, seq, pruned_at, seen_at, moved_by)
     select d.user_id, d.sector, pg_current_xact_id(), 1, now(), now(), pg_current_xact_id()
       from (select distinct * from unnest($1::uuid[], $2::text[]) as x(user_id, sector)) d
     ${HORIZON_FORWARD_ONLY}`,
    [users, sectors],
  );
}

/**
 * The tail of an `insert into change_log_horizon (user_id, sector, txid, seq, pruned_at, seen_at,
 * moved_by)` that keeps a horizon moving forward only, as the prune moves it. For a statement that must
 * move it in the same statement as a delete (src/changes/forget.ts).
 */
export const HORIZON_FORWARD_ONLY = `on conflict (user_id, sector) do update
       set txid = excluded.txid, seq = excluded.seq, pruned_at = excluded.pruned_at,
           seen_at = greatest(change_log_horizon.seen_at, excluded.seen_at), moved_by = excluded.moved_by
       where (change_log_horizon.txid, change_log_horizon.seq) < (excluded.txid, excluded.seq)`;
