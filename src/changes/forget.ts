// Erase and disconnect, as the record of changes sees them (ADR 0042 decision 5).
//
// The record belongs to the data it describes: when the person erases data or removes a source, the
// entries about that data go too, and the erase itself records nothing (its hard deletes record nothing
// by rule, and erase/disconnect run them with the quiet switch so the foreign-key side effects on merged
// finance rows record nothing either).
//
// The order the callers follow, and why:
//   1. Each delete runs in its own quiet transaction, and an erase also resets the first load of every
//      connection in scope IN THAT SAME transaction (`resetFirstLoad`, src/changes/first-load.ts): the
//      next reload is history, not news, until a full read that started after the delete has finished.
//   2. The quiet finance reconcile.
//   3. `forgetChanges` AFTER the rows go, so an entry written by a sync racing the erase is caught too.
//      Every statement is idempotent: an erase that stops half way and runs again ends in the same state.
//
// Merged finance rows carry values from every connection in them. An entry that names a merged row lists
// those connections (`change_log.members`, written by src/changes/publish.ts), so erasing one connection
// forgets its own entries and every entry that lists it, and never another bank's. Those entries are about
// a record that stays (served again under the other connection's id), so when one goes the sector's horizon
// moves to the present: a reader from before is told "too old" and re-reads, never handed a short answer
// that looks complete. Staged rows of merged records are dropped by the quiet reconcile that erase and
// disconnect run (`discardStaged`, which moves the horizon too if it dropped anything).

import type { Pool, PoolClient } from "pg";
import { HORIZON_FORWARD_ONLY, lockHorizons } from "./horizon.js";

type Queryable = Pool | PoolClient;

/**
 * Run `fn` in a transaction of its own. Given the pool, it takes a client and its own transaction; given
 * a client, it is the caller's transaction, which must not have written yet (the horizon lock comes first).
 */
async function inOneTransaction(q: Queryable, fn: (c: PoolClient) => Promise<void>): Promise<void> {
  if ("release" in q) return fn(q);
  const c = await q.connect();
  try {
    await c.query("begin");
    await fn(c);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export type ForgetScope =
  | { kind: "connection"; connectionId: string; sector: string }
  | { kind: "sector"; sector: string }
  | { kind: "all" };

/**
 * Delete the wake-ups queued for this user that name the sector in scope (all of them for `all`), in a
 * statement of their own (ADR 0046 decision 4: erasing data removes what was waiting to be told about it).
 * Saved requests stay, and their positions stay valid: there is nothing left to count. A `terminated`
 * body names no data and stays.
 */
async function dropQueuedWakeUps(q: Queryable, userId: string, sector: string | null): Promise<void> {
  // The request whose wake-up went stays armed: the next tick counts again from its position, and so tells
  // what is left there (another sector's changes) and nothing of what was erased.
  await q.query(
    `with gone as (
       delete from wake_deliveries where user_id = $1 and kind = 'event' and ($2::text is null or $2::text = any(sectors))
       returning request_id, life)
     update wake_requests r set waiting_since = coalesce(r.waiting_since, now())
       from gone where r.id = gone.request_id and r.life = gone.life`,
    [userId, sector],
  );
}

/** Delete every entry and staged change about the data in scope, and the wake-ups queued about it. Idempotent. */
export async function forgetChanges(q: Queryable, userId: string, scope: ForgetScope): Promise<void> {
  await forgetEntries(q, userId, scope);
  await dropQueuedWakeUps(q, userId, scope.kind === "all" ? null : scope.sector);
}

async function forgetEntries(q: Queryable, userId: string, scope: ForgetScope): Promise<void> {
  switch (scope.kind) {
    case "connection": {
      // One statement: the entries go and, when one of them was about a merged record, the horizon
      // moves, together. An erase that stopped between the two and ran again would find nothing left to
      // delete, and the gap would have no sign. `seen_at` is the newest of those entries: a read that
      // starts from a time at or before it is told "too old" too. The horizon lock comes first, before
      // anything gives the transaction an id (src/changes/horizon.ts).
      await inOneTransaction(q, async (c) => {
        await lockHorizons(c);
        await c.query(
          `with gone as (
             delete from change_log
              where user_id = $1 and (connection_id = $2 or $2::uuid = any(members))
             returning members is not null as about_merged, seen_at)
           insert into change_log_horizon (user_id, sector, txid, seq, pruned_at, seen_at, moved_by)
           select $1, $3, pg_current_xact_id(), 1, now(),
                  (select max(g.seen_at) from gone g where g.about_merged), pg_current_xact_id()
            where exists (select 1 from gone where about_merged)
           ${HORIZON_FORWARD_ONLY}`,
          [userId, scope.connectionId, scope.sector],
        );
        await c.query(`delete from change_log_stage where user_id = $1 and connection_id = $2`, [
          userId,
          scope.connectionId,
        ]);
      });
      return;
    }
    case "sector":
      await q.query(`delete from change_log where user_id = $1 and sector = $2`, [userId, scope.sector]);
      if (scope.sector === "finance") await q.query(`delete from change_log_stage where user_id = $1`, [userId]);
      return;
    case "all":
      await q.query(`delete from change_log where user_id = $1`, [userId]);
      await q.query(`delete from change_log_stage where user_id = $1`, [userId]);
      return;
  }
}
