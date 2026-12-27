// What a backup session and a restore session both set, so that the text that COPY writes on one machine
// reads back as the same values on another, whatever each server's own defaults are. These are the
// settings pg_dump fixes for the same reason. Without them a server set to `DateStyle = 'SQL, DMY'` or to
// `extra_float_digits = 0` writes dates and floats that another server reads as different values.

import type { ClientBase } from "pg";

// Three of these decide values, and the round trip shows each one red when it is dropped: datestyle (a
// day-month date read month-day), intervalstyle (sql_standard's one leading sign read field by field) and
// extra_float_digits (a float cut short). The others make the text the same from any machine (timezone,
// bytea_output: their inputs read any form back exactly), or turn a silent difference into an error
// (row_security), or name the encoding the archive is in (client_encoding, standard_conforming_strings).
const PORTABLE = [
  "set datestyle = 'ISO, YMD'",
  "set intervalstyle = 'postgres'",
  "set extra_float_digits = 3",
  "set timezone = 'UTC'",
  "set client_encoding = 'UTF8'",
  "set bytea_output = 'hex'",
  "set standard_conforming_strings = on",
  // A row-level security policy would hide rows from COPY without a word; with this off it is an error.
  "set row_security = off",
];

export async function setPortableSession(client: ClientBase): Promise<void> {
  for (const stmt of PORTABLE) await client.query(stmt);
}

/**
 * Server-side bounds of one session, in milliseconds; 0 is no bound. `statementMs` bounds one statement
 * (a COPY whose reader stopped reading is cancelled by it: measured, the session is then left idle in its
 * aborted transaction, still holding its locks); `idleMs` then bounds the time idle inside a transaction
 * AND outside one, after which the server ends the session and every lock it held goes with it.
 */
export async function setSessionBounds(
  client: ClientBase,
  bounds: { statementMs: number; idleMs: number },
): Promise<void> {
  const ms = (n: number): number => Math.max(0, Math.floor(n));
  await client.query(`set statement_timeout = ${ms(bounds.statementMs)}`);
  await client.query(`set idle_in_transaction_session_timeout = ${ms(bounds.idleMs)}`);
  await client.query(`set idle_session_timeout = ${ms(bounds.idleMs)}`);
}

/** A quoted SQL identifier. Only names read from the catalog, or checked against it, are ever quoted. */
export function qi(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** The schema that holds Postern's tables: the one `schema_migrations` lives in. Null when there is none. */
export async function posternSchema(client: ClientBase): Promise<string | null> {
  const r = await client.query<{ schema: string | null }>(
    `select n.nspname as schema
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.oid = to_regclass('schema_migrations')`,
  );
  return r.rows[0]?.schema ?? null;
}

export interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly generated: boolean;
}

/** Every live column of a table, in its order, with its type as SQL spells it. */
export async function tableColumns(client: ClientBase, schema: string, table: string): Promise<ColumnInfo[]> {
  const r = await client.query<{ name: string; type: string; generated: boolean }>(
    `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attgenerated <> '' as generated
       from pg_attribute a
      where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
      order by a.attnum`,
    [`${qi(schema)}.${qi(table)}`],
  );
  return r.rows;
}

export interface Relations {
  /** Ordinary tables, by name, without the migrator's own ledger. */
  readonly tables: string[];
  /** Sequences, by name. */
  readonly sequences: string[];
  /** Relations that hold data but that this format does not carry: partitioned, materialized, foreign. */
  readonly unsupported: string[];
}

export async function listRelations(client: ClientBase, schema: string): Promise<Relations> {
  const r = await client.query<{ name: string; kind: string }>(
    `select c.relname as name, c.relkind::text as kind
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relkind in ('r', 'p', 'm', 'f', 'S')
      order by c.relname`,
    [schema],
  );
  const tables: string[] = [];
  const sequences: string[] = [];
  const unsupported: string[] = [];
  for (const row of r.rows) {
    if (row.kind === "r") {
      if (row.name !== "schema_migrations") tables.push(row.name);
    } else if (row.kind === "S") sequences.push(row.name);
    else unsupported.push(row.name);
  }
  return { tables, sequences, unsupported };
}
