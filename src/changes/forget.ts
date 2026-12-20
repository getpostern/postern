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
// Merged finance rows carry values from every provider in them, and an entry about one names only its
// anchor connection. So erasing ANY finance connection also forgets every entry and staged change about
// merged rows of that user. That over-deletes, deliberately: forgetting a little too much is the safe
// side of "nothing about erased data stays".

import type { Pool, PoolClient } from "pg";
import { UNION_SOID_PREFIX } from "../core/schema.js";

type Queryable = Pool | PoolClient;

export type ForgetScope =
  | { kind: "connection"; connectionId: string; sector: string }
  | { kind: "sector"; sector: string }
  | { kind: "all" };

const UNION_LIKE = `${UNION_SOID_PREFIX}%`;

/** Delete every entry and staged change about the data in scope. Idempotent. */
export async function forgetChanges(q: Queryable, userId: string, scope: ForgetScope): Promise<void> {
  switch (scope.kind) {
    case "connection":
      await q.query(`delete from change_log where user_id = $1 and connection_id = $2`, [userId, scope.connectionId]);
      await q.query(`delete from change_log_stage where user_id = $1 and connection_id = $2`, [
        userId,
        scope.connectionId,
      ]);
      if (scope.sector === "finance") await forgetMerged(q, userId);
      return;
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

async function forgetMerged(q: Queryable, userId: string): Promise<void> {
  await q.query(
    `delete from change_log where user_id = $1 and sector = 'finance' and source_object_id like $2`,
    [userId, UNION_LIKE],
  );
  await q.query(`delete from change_log_stage where user_id = $1 and source_object_id like $2`, [
    userId,
    UNION_LIKE,
  ]);
}
