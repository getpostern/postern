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
// HOW, in one transaction:
//   1. Park. Every row of the folder that holds a key of the current namespace (`<prefix><digits>`) moves
//      to `<prefix><digits>@<old generation>`. No new key can be equal to a parked one.
//   2. Match. Each parked row of this generation whose identity names exactly one mail of the new
//      generation takes that mail's key. Of two parked rows with one identity: the live one, then the one
//      written last. The connector gives only identities that name one mail of the new generation.
//   3. Remove. A parked row of this generation that found no mail, is live, and is dated at or after
//      `removeFrom` (the span the run reads again) is marked removed, and that is recorded: its mail left
//      the folder, or it has no identity and the run writes it again as a new row (the side that records).
//      An older parked row is left as it is: the window bounds what is read, not what is kept (ADR 0017).
// Steps 1 and 2 change only `source_object_id`, which the record never compares, so they record nothing.
// The row's uuid never changes. The transaction is all or nothing, and a run that fails after it
// committed does the same again next time: the re-keyed rows are parked and matched again.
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

function scope(sector: string, object: string, prefix: string, generation: string) {
  if (!PREFIX.test(prefix)) throw new Error(`rekey: refusing key prefix ${JSON.stringify(prefix)}`);
  if (!GENERATION.test(generation)) throw new Error(`rekey: refusing generation ${JSON.stringify(generation)}`);
  const { key, table, fields } = tableForObject(sector, object); // fail-closed REGISTRY resolution
  if (!COLUMN.test(table)) throw new Error(`rekey: refusing table ${JSON.stringify(table)}`);
  return { table: `"${table}"`, fields, hasRaw: REGISTRY[key]?.jsonb?.includes("raw") === true };
}

/**
 * The rows Postern holds for one folder: those keyed in its current namespace, and those parked for
 * `generation` by a re-key that has not finished. `oldest` is the oldest `dateColumn` among them (null
 * when none has one). One indexed read.
 */
export async function heldInFolder(o: {
  connectionId: string;
  sector: string;
  object: string;
  prefix: string;
  generation: string;
  dateColumn: string;
}): Promise<{ rows: number; oldest: Date | null }> {
  const { table, fields } = scope(o.sector, o.object, o.prefix, o.generation);
  const date = checked(fields, o.dateColumn, "date");
  const r = await pool.query<{ rows: number; oldest: Date | null }>(
    `select count(*)::int as rows, min(${date}) as oldest from ${table}
      where connection_id = $1 and source_object_id ~ ('^' || $2 || '[0-9]+(@' || $3 || ')?$')`,
    [o.connectionId, o.prefix, o.generation],
  );
  return { rows: r.rows[0]?.rows ?? 0, oldest: r.rows[0]?.oldest ?? null };
}

export interface FolderRekey {
  connectionId: string;
  sector: string;
  object: string;
  /** The folder's key prefix, e.g. `inbox:`. Lower-case letters and a colon. */
  prefix: string;
  /** The generation being replaced (the stored UIDVALIDITY). Digits. */
  generation: string;
  /** How a row names its mail: a REGISTRY column, or a key of `raw`. */
  identity: { column: string } | { rawKey: string };
  /** The new generation: each identity that names exactly one of its mails, with that mail's key. */
  found: ReadonlyMap<string, string>;
  /** A parked row that found no mail and is dated (`dateColumn`) at or after this is marked removed. */
  removeFrom: Date;
  dateColumn: string;
}

/** Re-key one folder whose ids were reset (see the header). Returns what each step touched. */
export async function rekeyFolder(r: FolderRekey): Promise<{ parked: number; matched: number; removed: number }> {
  const { table, fields, hasRaw } = scope(r.sector, r.object, r.prefix, r.generation);
  const date = checked(fields, r.dateColumn, "date");
  let ident: string;
  const extra: unknown[] = [];
  if ("column" in r.identity) {
    ident = checked(fields, r.identity.column, "identity");
  } else {
    if (!RAW_KEY.test(r.identity.rawKey)) throw new Error(`rekey: refusing raw key ${JSON.stringify(r.identity.rawKey)}`);
    if (!hasRaw) throw new Error("rekey: the object has no raw column");
    extra.push(r.identity.rawKey);
    ident = `(raw ->> $6::text)`;
  }
  for (const key of r.found.values()) {
    if (!key.startsWith(r.prefix) || !GENERATION.test(key.slice(r.prefix.length))) {
      throw new Error(`rekey: a found key ${JSON.stringify(key)} is not in the folder's namespace`);
    }
  }
  // This run's records already accepted for the connection are written first, so the steps below see
  // every row the run has written so far (the same fence as reconcileObjectSnapshot).
  await flushPendingIngest(r.connectionId);
  const parkedHere = `source_object_id ~ ('^' || $2 || '[0-9]+@' || $3 || '$')`;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const parked = await client.query(
      `update ${table} set source_object_id = source_object_id || '@' || $3
        where connection_id = $1 and source_object_id ~ ('^' || $2 || '[0-9]+$')`,
      [r.connectionId, r.prefix, r.generation],
    );
    const matched = await client.query(
      `with held as (
         select id, ${ident} as ident,
                row_number() over (partition by ${ident} order by (deleted_at is null) desc, ingested_at desc, id) as rn
           from ${table}
          where connection_id = $1 and ${parkedHere} and ${ident} is not null
       )
       update ${table} t set source_object_id = f.key
         from held h
         join unnest($4::text[], $5::text[]) as f(ident, key) on f.ident = h.ident
        where t.id = h.id and t.connection_id = $1 and h.rn = 1`,
      [r.connectionId, r.prefix, r.generation, [...r.found.keys()], [...r.found.values()], ...extra],
    );
    const removed = await client.query(
      `update ${table} set deleted_at = now()
        where connection_id = $1 and ${parkedHere} and deleted_at is null and ${date} >= $4`,
      [r.connectionId, r.prefix, r.generation, r.removeFrom],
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
