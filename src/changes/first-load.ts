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
//   history_before — an appearance dated before this is loaded history, see `finishFullRead`.
//   history_loading_until — the source said more of its history is still arriving (Plaid, until it
//     reports its history complete); believed until this instant, see `finishFullRead`.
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
//   * stream (Home Assistant): its own snapshot, and only a non-empty one — a zero-state snapshot is a
//     known fault (HA still booting) and ends nothing. A live event never ends the first load.
//   * push (src/sync/runner.ts `ingestRecords`): the first push that wrote a live record. A push
//     carries no list, so an empty one ends nothing.
//
// The generated capture triggers (src/changes/capture.ts) read the row; finance staging does not (the
// publish step decides, see the design note).

import type { ClientBase, Pool } from "pg";
import { CHANGE_BOUNDS } from "./bounds.js";
import type { ForgetScope } from "./forget.js";

type Queryable = Pool | ClientBase;

/** What a reader holds between the start and the end of one full read. */
export interface FullRead {
  connectionId: string;
  /** The erase epoch the read started in (bigint, as decimal text — only ever compared by Postgres). */
  epoch: string;
  /** The first load was already over when the read started (`finishFullRead` can only end a loading state). */
  loaded: boolean;
  /** When the read started, on the database clock. */
  startedAt: Date;
  /**
   * When Postern began to watch this connection, if its first load is over (else null): the start of
   * the full read that ended it. A loaded row from before this was kept reads as the connection's
   * creation, which is earlier. Handed to the connector as `SyncContext.watchingSince`.
   */
  watchingSince: Date | null;
}

/** Call BEFORE the source is read. One indexed lookup; no write. */
export async function startFullRead(q: Queryable, connectionId: string): Promise<FullRead> {
  const r = await q.query<{ epoch: string; loaded: boolean; started_at: Date; watching_since: Date | null }>(
    `select coalesce(l.epoch, 0)::text as epoch, coalesce(l.loaded, false) as loaded, now() as started_at,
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
    watchingSince: row.watching_since ?? null,
  };
}

/**
 * Call when the full read that `read` started has completely landed. Ends the first load unless an
 * erase came in between (then the epoch moved, and this is a no-op). Writes nothing when the first load
 * was already over at the start and the source has nothing more to say about its history, so a routine
 * poll adds no write. Watching begins at the START of the read that ends the first load
 * (`read.startedAt`), the earlier of the two ends: a record the source changed while the read ran is then
 * news, not history, when a window brings it in later.
 *
 * `historyBefore` (push sources): appearances dated before this instant are loaded history from now on.
 * A push source sends its own past in its first export, and one export can arrive as several pushes;
 * only the first push is the first load, so without this the rest of the same export would be news. The
 * caller passes the moment its first push started. What it wrongly hides: a sample measured before the
 * first push that reaches Postern only later (a device that synced late, a metric added to the export
 * afterwards). Both are about the time before Postern heard from the source.
 *
 * `historyStillLoading` (a source that says more of its history is on the way: Plaid, until
 * HISTORICAL_UPDATE_COMPLETE). The first load still ends with this read: from now on a purchase, a
 * balance, a holding or a removal is news. Only an appearance dated before the day this first load
 * started is history, while the source keeps saying so, and for at most `historyLoadingDays`: the
 * capture trigger stops at that instant, and the first run after it, or after the source says its history
 * is complete, clears the state (the history-grace rule is then the only one). A source that never says
 * so keeps nothing quiet for ever. What it wrongly hides: a charge dated before the first load that the
 * bank posts late, while the history is still arriving. The deadline is Postern's own, set here; no
 * source or sync time stamp decides it.
 */
export async function finishFullRead(
  q: Queryable,
  read: FullRead,
  opts?: { historyBefore?: Date; historyStillLoading?: boolean },
): Promise<void> {
  const loading = opts?.historyStillLoading === true;
  if (read.loaded) {
    await q.query(
      `update change_log_load set history_before = null, history_loading_until = null
        where connection_id = $1 and epoch = $2::bigint and history_loading_until is not null
          and (not $3::boolean or history_loading_until <= now())`,
      [read.connectionId, read.epoch, loading],
    );
    return;
  }
  // While the history is arriving, the line is the start of the UTC day BEFORE the first load started: a
  // bank dates a purchase by its own calendar day (Plaid: a date, read as 00:00 UTC), and in every time
  // zone "today" is that day or one of its neighbours. So a purchase made today is never history; one made
  // the day before can be told too (more is told, never less).
  await q.query(
    `insert into change_log_load (connection_id, epoch, loaded, history_before, history_loading_until, watching_since)
     values ($1, $2::bigint, true,
             case when $4::boolean
                  then (date_trunc('day', $5::timestamptz at time zone 'UTC') - interval '1 day') at time zone 'UTC'
                  else $3::timestamptz end,
             case when $4::boolean then $5::timestamptz + make_interval(days => $6::int) end,
             $5::timestamptz)
     on conflict (connection_id) do update
       set loaded = true, history_before = excluded.history_before,
           history_loading_until = excluded.history_loading_until, watching_since = excluded.watching_since
     where change_log_load.epoch = excluded.epoch and not change_log_load.loaded`,
    [
      read.connectionId,
      read.epoch,
      opts?.historyBefore ?? null,
      loading,
      read.startedAt,
      CHANGE_BOUNDS.historyLoadingDays,
    ],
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
       set epoch = change_log_load.epoch + 1, loaded = false, history_before = null, history_loading_until = null,
           watching_since = null`,
    where.values,
  );
}
