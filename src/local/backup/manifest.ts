// The manifest of a Postern backup: what the archive holds, and everything the restore checks before and
// after it loads a row. It is the first entry of the archive (`manifest.json`), so a restore can refuse a
// backup it cannot read before it unpacks any data.
//
// The schema is strict: an unknown field, a name that is not a plain lower-case identifier or a count that
// is not a whole number is refused. The backup checks its own manifest against the same schema before it
// writes, so a backup that its own restore would refuse is never made.

import { z } from "zod";

export const FORMAT = "postern-backup";
export const FORMAT_VERSION = 1;

/** A table, column or sequence name as Postern's migrations make them. Also the only names that reach SQL. */
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

const column = z.strictObject({
  name: z.string().regex(IDENT),
  type: z.string().min(1).max(200),
});

const table = z.strictObject({
  name: z.string().regex(IDENT),
  /** The columns in the data file, in its order. Generated columns are not in the file. */
  columns: z.array(column).min(1).max(1600),
  /** Generated columns: the target must have exactly these, and computes their values itself. */
  generated: z.array(column).max(1600),
  rows: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const sequence = z.strictObject({
  name: z.string().regex(IDENT),
  lastValue: z.string().regex(/^-?\d{1,20}$/),
  isCalled: z.boolean(),
});

const migration = z.strictObject({
  version: z.string().regex(/^\d{1,10}$/),
  name: z.string().min(1).max(200),
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
});

const unique = <T>(items: T[], key: (t: T) => string): boolean =>
  new Set(items.map(key)).size === items.length;

export const manifestSchema = z
  .strictObject({
    format: z.literal(FORMAT),
    formatVersion: z.literal(FORMAT_VERSION),
    createdAt: z.iso.datetime(),
    /** The version of the Postern that made the backup. */
    postern: z.string().min(1).max(100),
    /** What the file is, in words, for a person who opens it. */
    notice: z.string().min(1).max(2000),
    /** True when `vault/master.key` is in the archive. */
    holdsVaultKey: z.boolean(),
    vaultKey: z.strictObject({
      /** Where the install's sealing key came from: its key file, or PCI_MASTER_KEY (never in the archive). */
      custody: z.enum(["file", "env"]),
      /** PCI_MASTER_KEY_ID when custody is "env" and it was set; a label, never key material. */
      envKeyId: z.string().max(200).nullable(),
      /** The key ids of the sealed rows that the backup checked (ADR 0033's scope). */
      keyIds: z.array(z.string().max(200)).max(1000),
      sealedRows: z.number().int().nonnegative(),
    }),
    server: z.strictObject({ version: z.string().max(200), encoding: z.literal("UTF8") }),
    migrations: z.array(migration).min(1).max(10_000),
    tables: z.array(table).max(1000),
    sequences: z.array(sequence).max(1000),
  })
  .refine((m) => unique(m.tables, (t) => t.name), { message: "a table is listed twice" })
  .refine((m) => unique(m.sequences, (s) => s.name), { message: "a sequence is listed twice" })
  .refine((m) => unique(m.migrations, (x) => x.version), { message: "a migration is listed twice" })
  .refine((m) => m.tables.every((t) => unique([...t.columns, ...t.generated], (c) => c.name)), {
    message: "a column is listed twice",
  });

export type Manifest = z.infer<typeof manifestSchema>;
export type TableManifest = Manifest["tables"][number];
export type SequenceManifest = Manifest["sequences"][number];
export type MigrationManifest = Manifest["migrations"][number];

/** The migrations in numeric order of their version. */
export function sortedMigrations<T extends { version: string }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => Number(a.version) - Number(b.version));
}

/** The last migration of a manifest: the schema the backup was made at. */
export function migrationHead(m: Manifest): MigrationManifest {
  const sorted = sortedMigrations(m.migrations);
  return sorted[sorted.length - 1];
}

/** A short, safe account of why a manifest failed the schema: the path and the rule, never the value. */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.length ? i.path.join(".") : "(manifest)"}: ${i.message}`)
    .join("; ");
}
