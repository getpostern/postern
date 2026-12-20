// Claims: what a connector may say about its own write, and the only two things it may say (ADR 0042,
// docs/specs/know-what-changed.claims.design.md).
//
//   * `appeared` — "this appearance is not news". It silences only an `appeared` entry: the row was
//     inserted, and the connector has evidence, at write time, that the record existed at the source
//     before Postern last looked (a window that moved forward, a re-read of a record already reported).
//   * `removed` — "this removal is not news". It silences only a `removed` entry.
//
// No claim can silence `changed` or `returned`: the generated trigger (src/changes/capture.ts) reads a
// claim only for the kind it names, and only for a row it is about to record. So a claimed record that
// turns out to update a stored row with a real difference, or to bring a removed row back, is recorded.
//
// HOW IT IS BOUND. Like the quiet switch (src/changes/quiet.ts), a claim is a transaction-local setting
// whose value is the transaction's OWN id, and the trigger honours it only while `pg_current_xact_id()`
// still equals it. A value left on a pooled connection by mistake (a session-level `SET`, or
// `set_config(..., false)`) names a transaction that has ended, so it silences nothing later.
// src/changes/claim.db.test.ts goes red when this breaks.
//
// WHO MAY CLAIM. A connector declares, per object, each claim it may make and why (SyncPolicy.claims).
// `claimRefusal` is the one check: the runner calls it for every record that carries a claim, before
// the record enters a batch, and `withDeclaredClaim` calls it for a writer with its own SQL. An
// undeclared claim fails the run. A connector that declares nothing gets every write recorded: it can
// report too much, and it can never silence.
//
// The callers of `withClaimedTransaction` (it does NOT check the declaration; its callers did):
//   * src/sync/runner.ts (IngestBatcher.flush) — a claimed batch, after claimRefusal accepted each record.
//   * withDeclaredClaim, below.

import type { Pool, PoolClient } from "pg";
import type { ClaimKind, SyncPolicy } from "../connectors/types.js";
import { REGISTRY, type SectorSchema } from "../core/schema.js";

/** The custom setting each kind's stamp lives in. The generated triggers read these names. */
export const CLAIM_SETTINGS: Readonly<Record<ClaimKind, string>> = {
  appeared: "postern.changes_claim_appeared",
  removed: "postern.changes_claim_removed",
};

const KINDS: readonly ClaimKind[] = ["appeared", "removed"];

/**
 * Why a claim may NOT be made, or null when it may. `deleted` is the record's own kind when the caller
 * has one (the runner): a live record may claim only `appeared`, a deletion only `removed`, because an
 * upsert never removes and a tombstone never makes an appearance — a claim that cannot apply is a
 * connector bug, not a no-op. Values are checked at run time: a record can come from a decoded push.
 */
export function claimRefusal(
  policy: SyncPolicy,
  entry: SectorSchema,
  kind: unknown,
  deleted?: boolean,
): string | null {
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) {
    return `claim ${JSON.stringify(kind)} is not one of ${KINDS.join(", ")}`;
  }
  const k = kind as ClaimKind;
  if (deleted !== undefined && (deleted ? k !== "removed" : k !== "appeared")) {
    return `a ${deleted ? "deletion" : "live"} record of '${entry.object}' cannot claim '${k}'`;
  }
  // A staged (finance) table records into change_log_stage, which reads no claim: a claim there would
  // do nothing, in silence. Refused until the publish step decides how a claim applies to the served view.
  if (entry.serveDeduped === true) {
    return `claims are not honoured for the staged object '${entry.object}'`;
  }
  const declared = policy.claims != null && Object.hasOwn(policy.claims, entry.object) ? policy.claims[entry.object] : undefined;
  const reason = declared != null && Object.hasOwn(declared, k) ? declared[k] : undefined;
  if (typeof reason !== "string" || reason.trim() === "") {
    return `claim '${k}' on '${entry.object}' is not declared, with a reason, in the connector's policy.claims`;
  }
  return null;
}

/**
 * Run `fn` in its own transaction on a client of `pool`, with `kinds` claimed for that transaction
 * only. Commits on success, rolls back on error. Does NOT check any declaration: see the callers above.
 */
export async function withClaimedTransaction<T>(
  pool: Pool,
  kinds: readonly ClaimKind[],
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    for (const k of kinds) {
      await client.query(`select set_config($1, pg_current_xact_id()::text, true)`, [CLAIM_SETTINGS[k]]);
    }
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

/**
 * The helper for a writer that writes its own SQL (a connector that owns its writes, like Home
 * Assistant): check every claim against the connector's declaration for the REGISTRY entry `key`, then
 * run `fn` in its own claimed transaction. Throws, before anything is written, on a refused claim.
 * `fn` must write only that entry's table: the stamp is per transaction, not per table.
 */
export async function withDeclaredClaim<T>(
  pool: Pool,
  claim: { policy: SyncPolicy; key: string; kinds: readonly ClaimKind[] },
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const entry = Object.hasOwn(REGISTRY, claim.key) ? REGISTRY[claim.key] : undefined;
  if (!entry) throw new Error(`claim: no REGISTRY entry '${claim.key}'`);
  if (claim.kinds.length === 0) throw new Error("claim: no kind named");
  for (const k of claim.kinds) {
    const why = claimRefusal(claim.policy, entry, k);
    if (why) throw new Error(why);
  }
  return withClaimedTransaction(pool, claim.kinds, fn);
}
