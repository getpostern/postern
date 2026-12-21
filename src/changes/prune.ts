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
// Also bounded: the finance stage (rows the dedup has not published yet; src/changes/publish.ts). Rows
// whose connection is gone are swept (the stage has no foreign key, see migration 0018). Rows past the age
// bound, and the oldest beyond maxEntriesPerSector per user, are dropped too: then a change the agent was
// owed is lost, so the same transaction moves that user's finance HORIZON to the present, and every
// position from before is told "too old". A stage that is published normally holds one sync's news for
// seconds; it only reaches a bound when the dedup keeps failing.
//
// POSITIONS ARE NUMBERS. A position is (txid xid8, seq bigint), and every order and compare here is on
// those types. The keep-position is read back as text for the driver, so its ORDER BY names the TABLE's
// columns (`l.txid`): a bare `txid` would bind to the text output alias, and "100" sorts before "95".

import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { REGISTRY, allDomainTables } from "../core/schema.js";
import { CHANGE_BOUNDS } from "./bounds.js";
import { lockHorizons, moveHorizonToNow } from "./horizon.js";

// hashtext('postern change record prune'), fixed; distinct from the migrator's key.
const PRUNE_LOCK_NAME = "postern change record prune";

export interface PruneResult {
  ran: boolean;
  deleted: number;
  staged: number;
}

/**
 * `maxStagedPerUser` overrides the stage's size bound (default `maxEntriesPerSector`). Tests only: it
 * lets a test cross the bound with a thousand rows instead of half a million on a shared database.
 */
export async function pruneChangeLog(opts?: { now?: Date; maxStagedPerUser?: number }): Promise<PruneResult> {
  const now = opts?.now ?? new Date();
  const stagedCap = opts?.maxStagedPerUser ?? CHANGE_BOUNDS.maxEntriesPerSector;
  const client = await pool.connect();
  try {
    const got = await client.query<{ ok: boolean }>(
      "select pg_try_advisory_lock(hashtext($1)::bigint) as ok",
      [PRUNE_LOCK_NAME],
    );
    if (!got.rows[0].ok) return { ran: false, deleted: 0, staged: 0 };
    try {
      return await pruneLocked(client, now, stagedCap);
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1)::bigint)", [PRUNE_LOCK_NAME]);
    }
  } finally {
    client.release();
  }
}

async function pruneLocked(client: PoolClient, now: Date, stagedCap: number): Promise<PruneResult> {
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
  // Orphans: the connection is gone, and with it everything the record held about it.
  for (;;) {
    const r = await client.query(
      `delete from change_log_stage where ctid = any(array(
         select s.ctid from change_log_stage s
          where not exists (select 1 from connectors c where c.id = s.connection_id)
          limit $1))`,
      [CHANGE_BOUNDS.pruneBatchRows],
    );
    staged += r.rowCount ?? 0;
    if ((r.rowCount ?? 0) < CHANGE_BOUNDS.pruneBatchRows) break;
  }
  // Age: unpublished news that waited past the bound.
  staged += await dropStaged(client, `s.seen_at < $2`, [cutoff]);
  // Size: per user, keep the newest maxEntriesPerSector staged rows (seq order, as the bigint it is).
  const big = await client.query<{ user_id: string; keep_from: string }>(
    `select u.id as user_id, k.seq::text as keep_from
       from users u
       cross join lateral (
         select s.seq from change_log_stage s where s.user_id = u.id
          order by s.seq desc offset $1 - 1 limit 1
       ) k`,
    [stagedCap],
  );
  for (const b of big.rows) {
    staged += await dropStaged(client, `s.user_id = $2 and s.seq < $3::bigint`, [b.user_id, b.keep_from]);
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

/** The sectors whose rows are staged (the serveDeduped objects), by object name. */
function stagedSectorByObject(): Map<string, string> {
  const m = new Map<string, string>();
  for (const [key, s] of Object.entries(REGISTRY)) {
    if (s.serveDeduped !== true) continue;
    const dot = key.indexOf(".");
    m.set(s.object, dot === -1 ? key : key.slice(0, dot));
  }
  return m;
}

/**
 * Drop staged rows that match `where` (aliased `s`; $1 is the batch size, the rest are `values`), in
 * batches, each in its own transaction that also moves the horizon of every (user, sector) it dropped
 * from to the present: the position every reader that started before this prune holds is behind it.
 */
async function dropStaged(client: PoolClient, where: string, values: unknown[]): Promise<number> {
  const sectorByObject = stagedSectorByObject();
  let total = 0;
  for (;;) {
    await client.query("begin");
    let n = 0;
    try {
      await lockHorizons(client); // before the first write (src/changes/horizon.ts)
      const r = await client.query<{ user_id: string; object: string }>(
        `with gone as (
           delete from change_log_stage where ctid = any(array(
             select s.ctid from change_log_stage s
              where ${where} and exists (select 1 from connectors c where c.id = s.connection_id)
              order by s.seq
              limit $1))
           returning user_id, object)
         select user_id, object, count(*)::int as n from gone group by user_id, object`,
        [CHANGE_BOUNDS.pruneBatchRows, ...values],
      );
      const users: string[] = [];
      const sectors: string[] = [];
      for (const row of r.rows as Array<{ user_id: string; object: string; n: number }>) {
        n += row.n;
        const sector = sectorByObject.get(row.object);
        if (!sector) throw new Error(`change prune: staged object ${JSON.stringify(row.object)} is not in the REGISTRY`);
        users.push(row.user_id);
        sectors.push(sector);
      }
      if (n > 0) await moveHorizonToNow(client, users, sectors);
      await client.query("commit");
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw e;
    }
    total += n;
    if (n < CHANGE_BOUNDS.pruneBatchRows) return total;
  }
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
      // Before the first write: every move of a horizon is serialized (src/changes/horizon.ts), the
      // prune's with erase's and the finance reconcile's.
      await lockHorizons(client);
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
