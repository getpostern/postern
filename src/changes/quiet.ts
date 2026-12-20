// The quiet switch: "do not record the writes of THIS transaction" (ADR 0042).
//
// It is the most dangerous part of the record, because it is a way to lose real changes. Two properties
// make it safe, and src/changes/capture.db.test.ts goes red when either one breaks:
//
//   1. It is transaction-local: `set_config(..., true)` ends with the transaction.
//   2. It is bound to ONE transaction: the value is this transaction's own id, and the generated trigger
//      honours it only while `pg_current_xact_id()` still equals it. So even a value left on a pooled
//      connection by mistake (a session-level `SET`, or `set_config(..., false)`) names a transaction that
//      has ended and can never silence a later one.
//
// The callers, and why each one's writes are not news. Keep this list short; a new caller needs a reason
// as strong as these:
//   * src/db/migrate.ts — every migration's transaction. A migration that rewrites rows is Postern
//     changing its own representation, not the source changing.
//   * src/core/erase.ts — the per-table hard deletes and the finance reconcile that follows. Erased data
//     must leave no entry behind, and the merged finance rows that fall apart because of the erase are a
//     consequence of the person's act, not of the source.
//   * src/core/lifecycle.ts (disconnect) — the same, for a source the person removed.

import type { ClientBase, Pool, PoolClient } from "pg";

/** The custom setting the generated triggers read. */
export const QUIET_SETTING = "postern.changes_quiet";

/**
 * Silence the record for the transaction `client` is in. Call it right after `begin`. Outside a
 * transaction block it silences only that one statement's implicit transaction, which records nothing
 * anyway: harmless, never leaking.
 */
export async function quietThisTransaction(client: ClientBase): Promise<void> {
  await client.query(`select set_config($1, pg_current_xact_id()::text, true)`, [QUIET_SETTING]);
}

/**
 * Run `fn` in its own transaction on a client of `pool`, with the record silenced. Commits on success,
 * rolls back on error. Takes the pool as an argument so this module never opens the app pool by itself
 * (the migrator imports it and must stay on its own connection).
 */
export async function withQuietTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await quietThisTransaction(client);
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
