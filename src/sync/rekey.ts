// A folder whose ids were reset keeps its rows (ADR 0042; design note
// docs/specs/know-what-changed.windows.design.md, section 11).
//
// WHY. An IMAP key is `folder:uid`, and a UID means something only inside one UIDVALIDITY of one folder.
// When a server resets a folder, every mail in it gets a new UID. Writing the new generation under its new
// keys records every mail as `appeared` and, later, every old row as `removed`: hundreds of entries for a
// mailbox in which nothing happened. Worse, a new UID equal to an old key writes another mail over that
// row, so the id an agent holds for one mail names another. So, before the new generation is written, the
// rows Postern holds for the folder move to the new keys of the same mails, in place. The write then finds
// each mail's own row, and the compare records only what really differs. This is not a claim: the false
// write does not happen.
//
// HOW, in ONE transaction (all or nothing):
//   1. Park. Every row of the folder that holds a key of the current namespace (`<prefix><digits>`) moves
//      to `<prefix><digits>@<old generation>.<this transaction's id>`. No new key can be equal to a parked
//      one, and no parked key can be equal to another: a transaction id is never used twice, so a re-key
//      that runs again (a run that failed after it, a run that stored no cursor) or a UIDVALIDITY that
//      comes back to an earlier value never meets a key it parked before.
//   2. Match. A row parked in step 1 takes the new key of its mail only when its identity is UNIQUE ON
//      BOTH SIDES: one row parked here has it (one live row; or, when none is live, one row: a removed mail
//      that came back), and one mail of the new generation has it (the connector gives only those).
//      Anything else is not matched (in doubt, record): two held rows with one Message-ID may be two
//      mails, and pairing one of them would put one mail's content in another's row. The pairing is made
//      here in TypeScript and applied by primary key, so its cost is linear whatever the statistics say.
//   3. Remove. A row parked in step 1 that found no mail, and is live, is marked removed (recorded) when
//      it is dated at or after `removeFrom` (the span the run reads again: its mail left the folder, or it
//      has no identity and comes back as a new row), or when its identity is known and is not among the
//      identities the connector saw in the folder at all (`present`, read over every date Postern holds
//      for the folder): its mail is provably gone. Any other parked row (older than the span, and with no
//      identity or one the folder shares between mails) is left live: its mail may still be there, and
//      Postern no longer knows its UID (the connector's fetch_live says so for a parked key).
// Steps 1 and 2 change only `source_object_id`, which the record never compares, so they record nothing.
// The row's uuid never changes. Re-keying rows that are already at their new keys (a second run) parks
// them and matches them back: nothing is recorded.
//
// Only REGISTRY table and column names reach SQL (checked); every value is a parameter.

import { pool } from "../db.js";
import { REGISTRY } from "../core/schema.js";
import { flushPendingIngest, tableForObject } from "./runner.js";

const PREFIX = /^[a-z]+:$/;
const GENERATION = /^[0-9]+$/;
const RAW_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COLUMN = /^[a-z_][a-z0-9_]*$/;

function checked(fields: string[], column: string, what: string): string {
  if (!COLUMN.test(column) || !fields.includes(column)) throw new Error(`rekey: unknown ${what} column '${column}'`);
  return `"${column}"`;
}

function scope(sector: string, object: string, prefix: string) {
  if (!PREFIX.test(prefix)) throw new Error(`rekey: refusing key prefix ${JSON.stringify(prefix)}`);
  const { key, table, fields } = tableForObject(sector, object); // fail-closed REGISTRY resolution
  if (!COLUMN.test(table)) throw new Error(`rekey: refusing table ${JSON.stringify(table)}`);
  return { table: `"${table}"`, fields, hasRaw: REGISTRY[key]?.jsonb?.includes("raw") === true };
}

/**
 * The rows Postern holds for one folder under its current namespace (`<prefix><digits>`). `oldest` is the
 * oldest `dateColumn` among them (null when none has one). One indexed read.
 */
export async function heldInFolder(o: {
  connectionId: string;
  sector: string;
  object: string;
  prefix: string;
  dateColumn: string;
}): Promise<{ rows: number; oldest: Date | null }> {
  const { table, fields } = scope(o.sector, o.object, o.prefix);
  const date = checked(fields, o.dateColumn, "date");
  const r = await pool.query<{ rows: number; oldest: Date | null }>(
    `select count(*)::int as rows, min(${date}) as oldest from ${table}
      where connection_id = $1 and source_object_id ~ ('^' || $2 || '[0-9]+$')`,
    [o.connectionId, o.prefix],
  );
  return { rows: r.rows[0]?.rows ?? 0, oldest: r.rows[0]?.oldest ?? null };
}

export interface FolderRekey {
  connectionId: string;
  sector: string;
  object: string;
  /** The folder's key prefix, e.g. `inbox:`. Lower-case letters and a colon. */
  prefix: string;
  /** The generation being replaced (the stored UIDVALIDITY). Digits. Only a label in the parked key. */
  generation: string;
  /** How a row names its mail: a REGISTRY column, or a key of `raw`. */
  identity: { column: string } | { rawKey: string };
  /** The new generation: each identity that names exactly one of its mails, with that mail's key. */
  found: ReadonlyMap<string, string>;
  /**
   * Every identity seen in the folder, over every date Postern holds for it (shared ones included), or
   * null when the connector could not read them all: then no row is removed for being absent from it.
   */
  present: ReadonlySet<string> | null;
  /** A parked row that found no mail and is dated (`dateColumn`) at or after this is marked removed. */
  removeFrom: Date;
  dateColumn: string;
}

/** Re-key one folder whose ids were reset (see the header). Returns what each step touched. */
export async function rekeyFolder(r: FolderRekey): Promise<{ parked: number; matched: number; removed: number }> {
  const { table, fields, hasRaw } = scope(r.sector, r.object, r.prefix);
  if (!GENERATION.test(r.generation)) throw new Error(`rekey: refusing generation ${JSON.stringify(r.generation)}`);
  const date = checked(fields, r.dateColumn, "date");
  // How a row names its mail, as SQL; a raw key is a parameter, bound at position `n`.
  let ident: (n: number) => string;
  const extra: unknown[] = [];
  if ("column" in r.identity) {
    const col = checked(fields, r.identity.column, "identity");
    ident = () => col;
  } else {
    if (!RAW_KEY.test(r.identity.rawKey)) throw new Error(`rekey: refusing raw key ${JSON.stringify(r.identity.rawKey)}`);
    if (!hasRaw) throw new Error("rekey: the object has no raw column");
    extra.push(r.identity.rawKey);
    ident = (n) => `(raw ->> $${n}::text)`;
  }
  for (const key of r.found.values()) {
    if (!key.startsWith(r.prefix) || !GENERATION.test(key.slice(r.prefix.length))) {
      throw new Error(`rekey: a found key ${JSON.stringify(key)} is not in the folder's namespace`);
    }
  }
  if (new Set(r.found.values()).size !== r.found.size) throw new Error("rekey: two identities name one new key");
  // This run's records already accepted for the connection are written first, so the steps below see
  // every row the run has written so far (the same fence as reconcileObjectSnapshot).
  await flushPendingIngest(r.connectionId);
  const client = await pool.connect();
  try {
    await client.query("begin");
    // The parked keys of THIS transaction end in `@<generation>.<xid>` (see the header).
    const tag = (
      await client.query<{ tag: string }>(`select $1::text || '.' || pg_current_xact_id()::text as tag`, [r.generation])
    ).rows[0].tag;
    const parkedHere = `source_object_id ~ ('^' || $2 || '[0-9]+@' || $3 || '$')`;
    // 1. Park. It returns each parked row with its identity, so the pairing needs no join in SQL.
    const parked = await client.query<{ id: string; ident: string | null; live: boolean }>(
      `update ${table} set source_object_id = source_object_id || '@' || $3
        where connection_id = $1 and source_object_id ~ ('^' || $2 || '[0-9]+$')
        returning id::text as id, ${ident(4)} as ident, deleted_at is null as live`,
      [r.connectionId, r.prefix, tag, ...extra],
    );
    // 2. Match, here, in one pass each way: an identity one parked row has and one new mail has. (In SQL the
    // pairing is a join whose plan follows the table's statistics; on a freshly loaded table the planner
    // chose a nested loop over every row of the connection for every pair, about 650 ms for 2,000 mails.
    // This way each step is linear, whatever the statistics say.)
    // "One parked row has it": one LIVE row, or, when no live row has it, one row in all (a removed mail
    // that is back in the folder, which the write then records as `returned`). A row removed earlier does
    // not make a live one ambiguous: it is not served, and pairing the live one names the mail it holds.
    const count = new Map<string, { live: number; all: number }>();
    for (const row of parked.rows) {
      if (row.ident == null) continue;
      const c = count.get(row.ident) ?? { live: 0, all: 0 };
      c.all++;
      if (row.live) c.live++;
      count.set(row.ident, c);
    }
    const moves: Record<string, string> = {};
    let pairs = 0;
    for (const row of parked.rows) {
      if (row.ident == null) continue;
      const c = count.get(row.ident)!;
      const one = c.live > 0 ? c.live === 1 && row.live : c.all === 1;
      const key = one ? r.found.get(row.ident) : undefined;
      if (key !== undefined) {
        moves[row.id] = key;
        pairs++;
      }
    }
    // Each row is reached by its primary key; its new key is looked up in the one jsonb object.
    const matched =
      pairs === 0
        ? { rowCount: 0 }
        : await client.query(
            `update ${table} set source_object_id = $2::jsonb ->> id::text
              where id = any($3::uuid[]) and connection_id = $1`,
            [r.connectionId, JSON.stringify(moves), Object.keys(moves)],
          );
    // 3. Remove. `$5` null (the connector could not read every identity): no row is removed for being absent.
    const removed = await client.query(
      `update ${table} set deleted_at = now()
        where connection_id = $1 and ${parkedHere} and deleted_at is null
          and (${date} >= $4
               or ($5::text[] is not null and ${date} is not null and ${ident(6)} is not null
                   and not (${ident(6)} = any($5::text[]))))`,
      [r.connectionId, r.prefix, tag, r.removeFrom, r.present == null ? null : [...r.present], ...extra],
    );
    await client.query("commit");
    return { parked: parked.rowCount ?? 0, matched: matched.rowCount ?? 0, removed: removed.rowCount ?? 0 };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
