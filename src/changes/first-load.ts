// The first load of a connection, held as a FACT (ADR 0042; plan `know-what-changed`, "first load").
//
// While a connection's first load is not over, nothing it writes is news: it is history being loaded.
// The rule the plan sets: the first load is over only when a full read that STARTED after the source was
// connected, or after its data was last erased, has FINISHED. A time stamp that says "synced" is not that
// proof, and nothing here reads `connectors.last_synced_at` (freshness owns it). The first build did read
// it, and was wrong twice: Home Assistant stamps it on a single live event, so a reconnect then recorded
// every entity as new; and a run stamps it when it ENDS, so a run that started before an erase and ended
// after it ended the erase's quiet.
//
// HOW IT IS HELD. `change_log_load`, one row per connection; no row means epoch 0, not loaded.
//   epoch    — bumped by every erase of the connection's data, in the same transaction as the delete.
//   loaded   — a full read that started in the CURRENT epoch has finished.
//   history_before — push sources only, see `finishFullRead`.
//   watching_since — when Postern began to watch the connection: the start of the full read that ended
//                    the first load. Set with `loaded`, cleared with it by an erase (so after an erase,
//                    watching starts again). A connector's claim compares the SOURCE's own last-changed
//                    time with it (src/changes/claim.ts); nothing else reads it.
// A reader takes the epoch BEFORE it reads the source (`startFullRead`) and hands it back when the read
// is complete (`finishFullRead`). The finish is a compare-and-set on that epoch, so a read that an erase
// overtook can never end the quiet, however late it finishes. Nothing here compares a time.
//
// WHO SAYS "A FULL READ FINISHED" — each source kind once, never a live write:
//   * poll and on-demand (src/sync/runner.ts, a successful run). The runner cannot tell an empty source
//     from an empty answer, and a source that is really empty (a new card, a new calendar) must not
//     silence its first real record, so an empty successful run counts.
//   * stream (Home Assistant): its own snapshot, and only a non-empty one taken while Home Assistant
//     says it is RUNNING — a zero-state snapshot is a known fault and a snapshot taken while it starts
//     is not whole, so neither ends anything. A live event never ends the first load. A stream is not
//     told about an erase (it may run in another process), so it asks `firstLoadDone` on a short timer
//     and reads its full list when the answer is no.
//   * push (src/sync/runner.ts `ingestRecords`): the first push that wrote a live record. A push
//     carries no list, so an empty one ends nothing.
//
// The generated capture triggers (src/changes/capture.ts) read the row; finance staging does not (the
// publish step decides, see the design note).

import type { ClientBase, Pool } from "pg";
import type { ForgetScope } from "./forget.js";

type Queryable = Pool | ClientBase;

/** What a reader holds between the start and the end of one full read. */
export interface FullRead {
  connectionId: string;
  /** The erase epoch the read started in (bigint, as decimal text — only ever compared by Postgres). */
  epoch: string;
  /** The first load was already over when the read started: `finishFullRead` has nothing to do. */
  loaded: boolean;
  /** When the read started, on the database clock, to the millisecond (to read; SQL gets `startedAtExact`). */
  startedAt: Date;
  /**
   * The same instant as ISO 8601 text in UTC with microseconds (whatever the session's DateStyle or
   * TimeZone): what is bound back into SQL. A JavaScript Date keeps milliseconds: a start at .112356
   * came back as .112000, and a sample dated .112355 became news.
   */
  startedAtExact: string;
  /**
   * When Postern began to watch this connection, if its first load is over (else null): the start of
   * the full read that ended it. A loaded row from before this was kept reads as the connection's
   * creation, which is earlier. Handed to the connector as `SyncContext.watchingSince`.
   */
  watchingSince: Date | null;
}

/** Call BEFORE the source is read. One indexed lookup; no write. */
export async function startFullRead(q: Queryable, connectionId: string): Promise<FullRead> {
  const r = await q.query<{
    epoch: string;
    loaded: boolean;
    started_at: Date;
    started_exact: string;
    watching_since: Date | null;
  }>(
    `select coalesce(l.epoch, 0)::text as epoch, coalesce(l.loaded, false) as loaded, now() as started_at,
            to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as started_exact,
            case when l.loaded then coalesce(l.watching_since, k.created_at) end as watching_since
       from (select 1) one
       left join change_log_load l on l.connection_id = $1
       left join connectors k on k.id = $1`,
    [connectionId],
  );
  const row = r.rows[0];
  return {
    connectionId,
    epoch: row.epoch,
    loaded: row.loaded,
    startedAt: row.started_at,
    startedAtExact: row.started_exact,
    watchingSince: row.watching_since ?? null,
  };
}

/**
 * Is the first load of this connection over? `null` when the connection does not exist (deleted, or
 * never was). One indexed lookup; no write. A stream source polls it to learn, from any process, that
 * an erase made its first full list owed again (Home Assistant: its first-load check).
 */
export async function firstLoadDone(q: Queryable, connectionId: string): Promise<boolean | null> {
  const r = await q.query<{ loaded: boolean }>(
    `select coalesce(l.loaded, false) as loaded
       from connectors k left join change_log_load l on l.connection_id = k.id
      where k.id = $1`,
    [connectionId],
  );
  return r.rows[0] ? r.rows[0].loaded === true : null;
}

/**
 * Call when the full read that `read` started has completely landed. Ends the first load unless an
 * erase came in between (then the epoch moved, and this is a no-op). Writes nothing when the first load
 * was already over at the start, so a routine poll adds no write. Watching begins at the START of this
 * read (`read.startedAtExact`, to the microsecond), the earlier of the two ends: a record the source changed while the read ran is
 * then news, not history, when a window brings it in later.
 *
 * `historyBefore` (push sources): appearances dated before this instant are loaded history from now on.
 * A push source sends its own past in its first export, and one export can arrive as several pushes;
 * only the first push is the first load, so without this the rest of the same export would be news. The
 * caller passes the moment its first push started, as text (`read.startedAtExact`), never a Date. What it wrongly hides: a sample measured before the
 * first push that reaches Postern only later (a device that synced late, a metric added to the export
 * afterwards). Both are about the time before Postern heard from the source.
 */
export async function finishFullRead(
  q: Queryable,
  read: FullRead,
  opts?: { historyBefore?: string },
): Promise<void> {
  if (read.loaded) return;
  await q.query(
    `insert into change_log_load (connection_id, epoch, loaded, history_before, watching_since)
     values ($1, $2::bigint, true, $3::timestamptz, $4::timestamptz)
     on conflict (connection_id) do update
       set loaded = true, history_before = excluded.history_before, watching_since = excluded.watching_since
     where change_log_load.epoch = excluded.epoch and not change_log_load.loaded`,
    [read.connectionId, read.epoch, opts?.historyBefore ?? null, read.startedAtExact],
  );
}

/**
 * The erase side: every connection in `scope` starts a new epoch and is not loaded. Call it on the
 * SAME client and in the SAME transaction as the statement that deletes the rows, so the rows and the
 * fact can only change together: no read that started before the delete committed can end the quiet,
 * and no failure can leave the rows gone with the fact still "loaded". Idempotent in effect: a second
 * erase only moves the epoch again.
 */
export async function resetFirstLoad(q: Queryable, userId: string, scope: ForgetScope): Promise<void> {
  const where =
    scope.kind === "connection"
      ? { sql: "id = $2 and user_id = $1", values: [userId, scope.connectionId] }
      : scope.kind === "sector"
        ? { sql: "sector = $2 and user_id = $1", values: [userId, scope.sector] }
        : { sql: "user_id = $1", values: [userId] };
  await q.query(
    `insert into change_log_load (connection_id, epoch, loaded, history_before, watching_since)
     select id, 1, false, null, null from connectors where ${where.sql}
     on conflict (connection_id) do update
       set epoch = change_log_load.epoch + 1, loaded = false, history_before = null, watching_since = null`,
    where.values,
  );
}
