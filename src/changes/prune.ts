// Pruning the record of changes to its bounds (ADR 0042 decision 4; numbers in ./bounds.ts).
//
// Per (user, sector): entries older than maxAgeDays go, and then the oldest beyond maxEntriesPerSector
// go. Every deletion moves that sector's HORIZON (the position of the newest entry pruned) in the same
// transaction, so a reader whose position is behind it is told "too old" — it never gets a short answer
// that looks complete. Only entries below the read gate are pruned, so nothing an open transaction is
// still writing can end up behind a horizon unseen.
//
// Each statement deletes at most pruneBatchRows rows in its own short transaction: a long prune would
// hold every reader's gate. One prune at a time across processes (a try-lock; a busy lock means another
// process is pruning, so this one skips).
//
// Also swept: staged finance rows past the age bound or whose connection is gone (the stage has no
// foreign key, see migration 0018).
//
// POSITIONS ARE NUMBERS. A position is (txid xid8, seq bigint), and every order and compare here is on
// those types. The keep-position is read back as text for the driver, so its ORDER BY names the TABLE's
// columns (`l.txid`): a bare `txid` would bind to the text output alias, and "100" sorts before "95".

import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { allDomainTables } from "../core/schema.js";
import { CHANGE_BOUNDS } from "./bounds.js";

// hashtext('postern change record prune'), fixed; distinct from the migrator's key.
const PRUNE_LOCK_NAME = "postern change record prune";

export interface PruneResult {
  ran: boolean;
  deleted: number;
  staged: number;
}

export async function pruneChangeLog(opts?: { now?: Date }): Promise<PruneResult> {
  const now = opts?.now ?? new Date();
  const client = await pool.connect();
  try {
    const got = await client.query<{ ok: boolean }>(
      "select pg_try_advisory_lock(hashtext($1)::bigint) as ok",
      [PRUNE_LOCK_NAME],
    );
    if (!got.rows[0].ok) return { ran: false, deleted: 0, staged: 0 };
    try {
      return await pruneLocked(client, now);
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1)::bigint)", [PRUNE_LOCK_NAME]);
    }
  } finally {
    client.release();
  }
}

async function pruneLocked(client: PoolClient, now: Date): Promise<PruneResult> {
  const cutoff = new Date(now.getTime() - CHANGE_BOUNDS.maxAgeDays * 86_400_000);
  const sectors = [...new Set(allDomainTables().map((t) => t.sector))];
  const users = (await client.query<{ id: string }>("select id from users")).rows.map((r) => r.id);
  // No shortcut on the planner's row estimate: it is a sample, and a sector just over its cap can read
  // as just under it, which would skip the size pass indefinitely. The exact check below walks the
  // index from the newest end and stops at the cap, so a small sector costs almost nothing.

  let deleted = 0;
  for (const userId of users) {
    for (const sector of sectors) {
      // Age: delete everything before the first entry that is still young enough.
      deleted += await deleteBefore(client, userId, sector, async () => {
        const r = await client.query<{ txid: string; seq: string }>(
          `select l.txid::text as txid, l.seq::text as seq from change_log l
            where l.user_id = $1 and l.sector = $2 and l.seen_at >= $3
            order by l.txid, l.seq limit 1`,
          [userId, sector, cutoff],
        );
        return r.rows[0] ?? null; // null: nothing is young enough, every entry may go
      });
      // Size: keep the newest maxEntriesPerSector; delete everything before the oldest kept one.
      deleted += await deleteBefore(client, userId, sector, async () => {
        const r = await client.query<{ txid: string; seq: string }>(
          `select l.txid::text as txid, l.seq::text as seq from change_log l
            where l.user_id = $1 and l.sector = $2
            order by l.txid desc, l.seq desc offset $3 - 1 limit 1`,
          [userId, sector, CHANGE_BOUNDS.maxEntriesPerSector],
        );
        return r.rows[0] ?? { txid: "0", seq: "0" }; // fewer than the cap: nothing to delete
      });
    }
  }

  let staged = 0;
  for (;;) {
    const r = await client.query(
      `delete from change_log_stage where ctid = any(array(
         select s.ctid from change_log_stage s
          where s.seen_at < $1 or not exists (select 1 from connectors c where c.id = s.connection_id)
          limit $2))`,
      [cutoff, CHANGE_BOUNDS.pruneBatchRows],
    );
    staged += r.rowCount ?? 0;
    if ((r.rowCount ?? 0) < CHANGE_BOUNDS.pruneBatchRows) break;
  }

  // The clock (src/changes/clock.ts): one row a minute, so this is small. A row older than the age bound
  // serves no start the record still covers; a row of another generation (a restore) must never be used.
  await client.query(
    `delete from change_log_clock
      where at < $1 or generation is distinct from (select generation from change_log_meta where id = 1)`,
    [cutoff],
  );
  return { ran: true, deleted, staged };
}

/**
 * Delete, in batches, the entries of (user, sector) strictly before the position `keepFrom()` returns
 * (null = all of them), below the read gate only, moving the horizon in the same transaction as each batch.
 */
async function deleteBefore(
  client: PoolClient,
  userId: string,
  sector: string,
  keepFrom: () => Promise<{ txid: string; seq: string } | null>,
): Promise<number> {
  const keep = await keepFrom();
  let total = 0;
  for (;;) {
    await client.query("begin");
    let n = 0;
    try {
      const r = await client.query<{ n: number; txid: string | null; seq: string | null; seen_at: Date | null }>(
        `with doomed as (
           select l.ctid from change_log l
            where l.user_id = $1 and l.sector = $2
              and ($3::xid8 is null or (l.txid, l.seq) < ($3::xid8, $4::bigint))
              and l.txid < pg_snapshot_xmin(pg_current_snapshot())
            order by l.txid, l.seq
            limit $5),
         gone as (delete from change_log where ctid in (select ctid from doomed) returning txid, seq, seen_at),
         newest as (select g.txid, g.seq from gone g order by g.txid desc, g.seq desc limit 1)
         select (select count(*)::int from gone) as n,
                (select txid::text from newest) as txid,
                (select seq::text from newest) as seq,
                (select max(seen_at) from gone) as seen_at`,
        [userId, sector, keep?.txid ?? null, keep?.seq ?? null, CHANGE_BOUNDS.pruneBatchRows],
      );
      n = r.rows[0].n;
      if (n > 0) {
        await client.query(
          // seen_at: the newest time anything pruned here was seen (seen_at is the writer's transaction
          // start, so it is not ordered like positions — hence max over the batch, and greatest() over
          // batches). A read that starts from a time at or before it is told that sector is too old.
          // moved_by: this batch's transaction id. Batches commit one after another (one prune at a time,
          // each batch commits before the next begins), so a later move always has a higher id: a cursor
          // that carries the newest move it was told about is told again only about a later one.
          `insert into change_log_horizon (user_id, sector, txid, seq, pruned_at, seen_at, moved_by)
           values ($1, $2, $3::xid8, $4::bigint, now(), $5, pg_current_xact_id())
           on conflict (user_id, sector) do update
             set txid = excluded.txid, seq = excluded.seq, pruned_at = excluded.pruned_at,
                 seen_at = greatest(change_log_horizon.seen_at, excluded.seen_at),
                 moved_by = excluded.moved_by
             where (change_log_horizon.txid, change_log_horizon.seq) < (excluded.txid, excluded.seq)`,
          [userId, sector, r.rows[0].txid, r.rows[0].seq, r.rows[0].seen_at],
        );
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw e;
    }
    total += n;
    if (n < CHANGE_BOUNDS.pruneBatchRows) return total;
  }
}
