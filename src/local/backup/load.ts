// The restore's write into a fresh store: rebuild the backup's schema with the gateway's own migrator (up
// to the backup's last migration, not this package's), check that it is the schema the backup describes,
// then load every table in ONE transaction and check the rows against the manifest before it commits.
//
// The load runs with `session_replication_role = replica`, as pg_restore --disable-triggers does: no
// trigger fires and no foreign key is checked while rows arrive, so the rows come back exactly as they
// were, in any order of tables. Identity columns take the values in the file (COPY writes them as
// OVERRIDING SYSTEM VALUE would); generated columns are not in the file and are computed again;
// sequences are set to the values the backup read.
//
// The record of changes after a restore must behave as after a pg_dump restore today: at the next start
// the restore check (src/changes/capture.ts) sees that row 1 of change_log_meta no longer carries the
// transaction id that row 2 witnessed, empties the record and starts a new generation. A load gives row 1
// a new transaction id, but a fresh cluster counts transaction ids from the same start as the one that
// made the backup, so the new id CAN equal the old one by chance. `moveRecordWitness` removes that chance.

import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { ClientBase } from "pg";
import { from as copyFrom } from "pg-copy-streams";
import { applyMigrations } from "../../db/migrate.js";
import { BackupRefused } from "./errors.js";
import { migrationHead, sortedMigrations, type Manifest } from "./manifest.js";
import { listRelations, posternSchema, qi, setPortableSession, tableColumns } from "./session.js";

/** Test seams only. */
export interface LoadHooks {
  /** After one table is loaded, inside the load's transaction, on the load's own client. */
  afterTable?: (table: string, client: ClientBase) => Promise<void>;
}

export interface Loaded {
  readonly tables: number;
  readonly rows: number;
}

const list = (xs: readonly string[]): string => (xs.length ? xs.join(", ") : "none");

function differs(what: string, backup: readonly string[], here: readonly string[]): BackupRefused | null {
  const a = new Set(backup);
  const b = new Set(here);
  const missing = backup.filter((x) => !b.has(x));
  const extra = here.filter((x) => !a.has(x));
  if (missing.length === 0 && extra.length === 0 && backup.join(",") === here.join(",")) return null;
  return new BackupRefused(
    `restore refused: the ${what} of the schema that this Postern rebuilt are not the ones in the backup ` +
      `(only in the backup: ${list(missing)}; only here: ${list(extra)}). Nothing was restored.`,
  );
}

/**
 * Row 1 of change_log_meta must not carry the transaction id that row 2 witnessed, or the restore check
 * at the next start would take the restored record for its own. When it does, rewrite row 1 in a
 * SUBtransaction: its new version then carries the subtransaction's id, which differs from the one it
 * has. Must run inside a transaction. Returns whether it moved the witness.
 */
export async function moveRecordWitness(client: ClientBase, schema: string): Promise<boolean> {
  const meta = `${qi(schema)}.${qi("change_log_meta")}`;
  const exists = await client.query<{ r: string | null }>("select to_regclass($1)::text as r", [meta]);
  if (!exists.rows[0]?.r) return false;
  const r = await client.query<{ xmin: string | null; witness: string | null }>(
    `select (select xmin::text from ${meta} where id = 1) as xmin, (select witness from ${meta} where id = 2) as witness`,
  );
  const { xmin, witness } = r.rows[0];
  if (xmin === null || witness === null || xmin !== witness) return false;
  await client.query("savepoint postern_restore_witness");
  await client.query(`update ${meta} set generation = generation where id = 1`);
  await client.query("release savepoint postern_restore_witness");
  const after = await client.query<{ xmin: string }>(`select xmin::text as xmin from ${meta} where id = 1`);
  if (after.rows[0]?.xmin === witness) throw new Error("restore: the change record's witness did not move");
  return true;
}

export async function loadSnapshot(
  client: ClientBase,
  manifest: Manifest,
  files: readonly string[],
  opts: { migrationsDir: string; hooks?: LoadHooks },
): Promise<Loaded> {
  if (files.length !== manifest.tables.length)
    throw new Error("restore: one staged file per table is needed");
  await setPortableSession(client);

  // A fresh store holds nothing. Anything else is not the store this restore was promised.
  const used = await client.query<{ n: number }>(
    `select count(*)::int as n
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
        and n.nspname not in ('pg_catalog', 'information_schema')
        and n.nspname !~ '^pg_(toast|temp)'`,
  );
  if (used.rows[0].n !== 0) throw new Error("restore: the fresh database is not empty");

  // The schema: this package's migration files, up to the backup's last one.
  const head = migrationHead(manifest);
  await applyMigrations({ client, dir: opts.migrationsDir, through: head.version });
  const schema = await posternSchema(client);
  if (!schema) throw new Error("restore: the migrator made no schema_migrations table");

  const ledger = sortedMigrations(
    (
      await client.query<{ version: string; name: string; checksum: string }>(
        `select version, name, checksum from ${qi(schema)}.schema_migrations`,
      )
    ).rows,
  );
  const key = (m: { version: string; name: string; checksum: string }): string =>
    `${m.version}_${m.name}:${m.checksum}`;
  const ledgerRefusal = differs(
    "migrations",
    sortedMigrations(manifest.migrations).map(key),
    ledger.map(key),
  );
  if (ledgerRefusal) throw ledgerRefusal;

  const rel = await listRelations(client, schema);
  const tableRefusal =
    differs("tables", manifest.tables.map((t) => t.name).sort(), rel.tables) ??
    differs("sequences", manifest.sequences.map((s) => s.name).sort(), rel.sequences);
  if (tableRefusal) throw tableRefusal;
  for (const t of manifest.tables) {
    const cols = await tableColumns(client, schema, t.name);
    const spell = (c: { name: string; type: string }): string => `${c.name} ${c.type}`;
    const colRefusal =
      differs(`columns of ${t.name}`, t.columns.map(spell), cols.filter((c) => !c.generated).map(spell)) ??
      differs(
        `generated columns of ${t.name}`,
        t.generated.map(spell),
        cols.filter((c) => c.generated).map(spell),
      );
    if (colRefusal) throw colRefusal;
  }

  await client.query("begin");
  try {
    await client.query("set local session_replication_role = replica");
    // Rows a migration seeds (the default user, singletons) give way to the backup's own.
    if (manifest.tables.length > 0) {
      await client.query(`truncate ${manifest.tables.map((t) => `${qi(schema)}.${qi(t.name)}`).join(", ")}`);
    }
    let rows = 0;
    for (const [i, t] of manifest.tables.entries()) {
      const copy = client.query(
        copyFrom(
          `copy ${qi(schema)}.${qi(t.name)} (${t.columns.map((c) => qi(c.name)).join(", ")}) from stdin`,
        ),
      );
      await pipeline(createReadStream(files[i]), copy);
      if (copy.rowCount !== t.rows) {
        throw new BackupRefused(
          `restore refused: the backup is damaged: table ${t.name} loaded ${copy.rowCount} rows and its ` +
            `manifest says ${t.rows}. Nothing was restored.`,
        );
      }
      rows += copy.rowCount;
      await opts.hooks?.afterTable?.(t.name, client);
    }
    for (const s of manifest.sequences) {
      await client.query("select setval($1::regclass, $2::bigint, $3)", [
        `${qi(schema)}.${qi(s.name)}`,
        s.lastValue,
        s.isCalled,
      ]);
    }
    await moveRecordWitness(client, schema);
    await client.query("commit");
    return { tables: manifest.tables.length, rows };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  }
}
