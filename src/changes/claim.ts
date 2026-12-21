// Claims: what a connector may say about its own write, and the only two things it may say (ADR 0042,
// docs/specs/know-what-changed.claims.design.md).
//
//   * `appeared` — "this appearance is not news". It silences only an `appeared` entry.
//   * `removed` — "this removal is not news". It silences only a `removed` entry.
//
// No claim can silence `changed` or `returned`: the generated trigger (src/changes/capture.ts) reads a
// claim only for the kind it names, and only for a row it is about to record. So a claimed record that
// turns out to update a stored row with a real difference, or to bring a removed row back, is recorded.
//
// WHAT "NOT NEWS" MEANS. Only loaded history: the SOURCE says the record has not changed since before
// Postern began to watch the connection (SyncContext.watchingSince, src/changes/first-load.ts). Anything
// made or changed at the source while Postern watched is news, also when a window only now reaches it.
// In doubt (no source time, a time near the start of watching), the connector makes no claim.
//
// ONE WRITE OF ONE RECORD. A claim names its rows. The stamp, in a transaction-local setting per kind, is
//     <the transaction's own id> <table> <connection id> ,<sha256 of a claimed source_object_id>,…,
// and the trigger silences an entry only when the transaction id, the table, the connection AND the row's
// own source_object_id all match. Any other row the same transaction writes (another record, table,
// connection or user) is recorded. A value left on a pooled connection names a transaction that has
// ended, so it silences nothing later. `writeClaimed` is the only code that sets a stamp: it checks the
// declaration, then runs ONE statement, through the extended protocol (Postgres refuses a second command
// in it), in its own transaction. One statement writes a row at most once, so a claim covers exactly one
// write of each record it names. src/changes/claim.db.test.ts goes red when this breaks.
//
// THE 7-DAY HISTORY RULE. A stamp of `appeared` for a (table, connection), with or without rows in it,
// also turns off, for that table and connection in that transaction, the REGISTRY rule that an
// appearance dated long before the connection was made is history (`changes.historyTime`). The writer
// that declared `appeared` decides loaded history for that object itself; the rule only ever hid, so
// turning it off can only record more. The runner stamps every upsert batch of such a writer.
//
// WHO MAY CLAIM. A connector declares, per object, each claim it may make and why (SyncPolicy.claims).
// `claimRefusal` is the one check: the runner's write buffer calls it for every record that carries a
// claim, before the record enters a batch, and `writeClaimed` calls it again before it stamps anything.
// An undeclared claim fails the run. A connector that declares nothing gets every write recorded: it can
// report too much, and it can never silence.

import { createHash } from "node:crypto";
import type { Pool, QueryConfig, QueryResult } from "pg";
import type { ClaimKind, SyncPolicy } from "../connectors/types.js";
import { REGISTRY, type SectorSchema } from "../core/schema.js";

/** The custom setting each kind's stamp lives in. The generated triggers read these names. */
export const CLAIM_SETTINGS: Readonly<Record<ClaimKind, string>> = {
  appeared: "postern.changes_claim_appeared",
  removed: "postern.changes_claim_removed",
};

const KINDS: readonly ClaimKind[] = ["appeared", "removed"];

/** Who writes: the provider and its declared policy (a Connector is one). */
export interface ClaimWriter {
  readonly provider: string;
  readonly policy: SyncPolicy;
}

/**
 * Providers that never claim, with the reason. Home Assistant's over-report is a race between its own
 * writers, and the plan fixes it by their order, not by a claim: a claim there would hide what the
 * order fix must show.
 */
const NEVER_CLAIMS: Readonly<Record<string, string>> = {
  home_assistant: "Home Assistant's over-report is fixed by the order of its writes, not by claims",
};

const TABLE = /^[a-z_][a-z0-9_]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The REGISTRY entry whose table is `table`, if any. */
export function registryEntryOf(table: string): SectorSchema | undefined {
  for (const entry of Object.values(REGISTRY)) if (entry.table === table) return entry;
  return undefined;
}

/**
 * Why a claim may NOT be made, or null when it may. `deleted` is the record's own kind when the caller
 * has one (the runner): a live record may claim only `appeared`, a deletion only `removed`, because an
 * upsert never removes and a tombstone never makes an appearance — a claim that cannot apply is a
 * connector bug, not a no-op. Values are checked at run time: a record can come from a decoded push.
 */
export function claimRefusal(
  writer: ClaimWriter,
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
  if (Object.hasOwn(NEVER_CLAIMS, writer.provider)) {
    return `claims are refused for '${writer.provider}': ${NEVER_CLAIMS[writer.provider]}`;
  }
  // A staged (finance) table records into change_log_stage, which reads no claim: a claim there would
  // do nothing, in silence. Refused until the publish step decides how a claim applies to the served view.
  if (entry.serveDeduped === true) {
    return `claims are not honoured for the staged object '${entry.object}'`;
  }
  const policy = writer.policy;
  const declared = policy.claims != null && Object.hasOwn(policy.claims, entry.object) ? policy.claims[entry.object] : undefined;
  const reason = declared != null && Object.hasOwn(declared, k) ? declared[k] : undefined;
  if (typeof reason !== "string" || reason.trim() === "") {
    return `claim '${k}' on '${entry.object}' is not declared, with a reason, in the connector's policy.claims`;
  }
  return null;
}

/** True when `writer` may claim `appeared` on `entry`: it then decides that object's loaded history. */
export function declaresAppeared(writer: ClaimWriter | undefined, entry: SectorSchema): boolean {
  return writer !== undefined && claimRefusal(writer, entry, "appeared") === null;
}

/** How a claimed source_object_id is named in the stamp: the same bytes as the trigger's sha256(convert_to(…)). */
function claimName(sourceObjectId: string): string {
  return createHash("sha256").update(sourceObjectId, "utf8").digest("hex");
}

/**
 * The trigger's side of the stamp, as PL/pgSQL boolean expressions over NEW and a text variable `cl` that
 * holds the kind's setting: `head` = the stamp is this transaction's, for this table and this row's
 * connection; `listed` = the row's own source_object_id is one of those claimed. Test `head` first:
 * `listed` hashes the id, and only a stamped transaction should pay for that.
 */
export function claimMatchSql(table: string): { head: string; listed: string } {
  if (!TABLE.test(table)) throw new Error(`claim: refusing table name ${JSON.stringify(table)}`);
  return {
    head: `starts_with(cl, pg_current_xact_id()::text || ' ${table} ' || NEW.connection_id::text || ' ,')`,
    listed: `strpos(cl, ',' || encode(sha256(convert_to(NEW.source_object_id::text, 'UTF8')), 'hex') || ',') > 0`,
  };
}

/**
 * Run ONE statement in its own transaction, with `claim` stamped for exactly the rows it names: the
 * records `sourceObjectIds` of `connectionId` in `table`. Checks the writer's declaration first and
 * throws, before anything is written, on a refused claim. An empty `sourceObjectIds` claims no row; for
 * `appeared` it still takes the object's loaded history over from the 7-day rule (see the header).
 * The statement goes through the extended protocol, so Postgres refuses a second command in its text.
 */
export async function writeClaimed(
  pool: Pool,
  writer: ClaimWriter,
  claim: { kind: ClaimKind; table: string; connectionId: string; sourceObjectIds: Iterable<string> },
  statement: { sql: string; values: unknown[] },
): Promise<QueryResult> {
  const entry = registryEntryOf(claim.table);
  if (!entry) throw new Error(`claim: '${claim.table}' is not a REGISTRY table`);
  const why = claimRefusal(writer, entry, claim.kind);
  if (why) throw new Error(why);
  if (!UUID.test(claim.connectionId)) {
    throw new Error(`claim: connection id ${JSON.stringify(claim.connectionId)} is not a lower-case uuid`);
  }
  const names = [...new Set(claim.sourceObjectIds)].map(claimName);
  const tail = ` ${entry.table} ${claim.connectionId} ,${names.map((n) => `${n},`).join("")}`;
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(`select set_config($1, pg_current_xact_id()::text || $2, true)`, [CLAIM_SETTINGS[claim.kind], tail]);
    const out = await client.query({ text: statement.sql, values: statement.values, queryMode: "extended" } as QueryConfig);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
