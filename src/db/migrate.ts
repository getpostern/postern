// Forward-only migration runner (wave 9B).
//
// Replaces the apply-once `db/schema.sql` + hand-kept `alter` block with an ordered, recorded,
// transactional migrator: a `schema_migrations` table (version/checksum), immutable ordered
// `db/migrations/NNNN_*.sql` files applied one-transaction-each under a session advisory lock, with
// `0001_baseline.sql` = the current schema verbatim (a safe `if not exists` no-op that records
// existing DBs). Forward-only: an edited applied migration is a hard error; there are no down
// migrations. Fail-closed — any error throws so the caller (9A's boot/entrypoint) refuses to start.
//
// Wave 9A imports + calls `runMigrations()` at boot and runs `node dist/db/migrate.js` in the
// container entrypoint. The exported `runMigrations` / `migrationStatus` signatures are frozen
// (they match the mother-pre-staged stub). `db/schema.sql` stays as the raw `db:schema` escape hatch.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import type { ClientBase } from "pg";
import { config } from "../config.js";
import { ensureChangeCapture } from "../changes/capture.js";
import { quietThisTransaction } from "../changes/quiet.js";

// A single constant lock key shared by every replica/boot so concurrent runs serialize and never
// double-apply. Arbitrary but fixed (must fit in a signed 64-bit int for pg_advisory_lock(bigint)).
// Exported for the backup (src/local/backup), which takes it SHARED so that no migration and no start-up
// change-record step runs while it reads its snapshot.
export const ADVISORY_LOCK_KEY = 4_242_042_042;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Locate `db/migrations/` relative to THIS module so it resolves from src/ (tsx) and dist/ (node). */
export function migrationsDir(): string {
  return path.resolve(__dirname, "..", "..", "db", "migrations");
}

export type MigrationFile = { version: string; name: string; file: string; sql: string; checksum: string };

const sha256Hex = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** Read + parse `NNNN_<slug>.sql` files from `dir`, sorted ascending by numeric prefix. */
export function readMigrationFiles(dir: string): MigrationFile[] {
  return readdirSync(dir)
    .map((file): MigrationFile | null => {
      const m = /^(\d+)_(.+)\.sql$/.exec(file);
      if (!m) return null;
      const buf = readFileSync(path.join(dir, file));
      return { version: m[1], name: m[2], file, sql: buf.toString("utf8"), checksum: sha256Hex(buf) };
    })
    .filter((x): x is MigrationFile => x !== null)
    .sort((a, b) => Number(a.version) - Number(b.version));
}

/** Create the applied-state ledger if absent. Lives outside any tracked migration. */
async function ensureMigrationsTable(client: ClientBase): Promise<void> {
  await client.query(
    `create table if not exists schema_migrations (
       version    text primary key,
       name       text,
       checksum   text,
       applied_at timestamptz default now()
     )`,
  );
}

/**
 * Core runner over an already-connected client + a migrations dir. Exported for tests (the public
 * `runMigrations`/`migrationStatus` are thin wrappers that own the connection + the real dir).
 *
 * Algorithm: ensure ledger → advisory lock → read files → checksum-drift guard over applied files →
 * either `--mark-applied` (record one version WITHOUT executing) or apply each pending file in its
 * own BEGIN/exec/COMMIT (a failure rolls back THAT migration; earlier ones stay recorded) → unlock.
 */
export async function applyMigrations(opts: {
  client: ClientBase;
  dir: string;
  markApplied?: string;
  /**
   * Apply only the pending files whose version is in this set, in their usual order; every other file stays
   * pending for the next run. A SET, not a ceiling: what is applied is decided by versions, so a file added
   * later below the highest one (a reserved number filled in) must stay pending, exactly as for a store that
   * is upgraded in place. The restore (src/local/backup) rebuilds a backup's schema with the backup's own
   * set before it loads the rows. Every version must name a file in `dir`.
   */
  only?: readonly string[];
  /**
   * Runs after the pending files, on the same client and STILL UNDER the advisory lock, so whatever it
   * changes at start-up is serialized with the migrations and with every other process starting at the
   * same time. `runMigrations` passes the change-record step (src/changes/capture.ts).
   */
  afterApply?: (client: ClientBase) => Promise<void>;
}): Promise<{ applied: string[]; alreadyAt: string[] }> {
  const { client, dir, markApplied, only, afterApply } = opts;
  if (markApplied != null && only != null) {
    throw new Error("--mark-applied and only cannot be used together");
  }
  await ensureMigrationsTable(client);
  await client.query("select pg_advisory_lock($1)", [ADVISORY_LOCK_KEY]);
  try {
    const files = readMigrationFiles(dir);
    const { rows } = await client.query<{ version: string; checksum: string | null }>(
      "select version, checksum from schema_migrations",
    );
    const appliedChecksums = new Map(rows.map((r) => [r.version, r.checksum]));

    // Forward-only guard: an edited already-applied file (checksum drift) is a hard error.
    for (const f of files) {
      if (!appliedChecksums.has(f.version)) continue;
      const stored = appliedChecksums.get(f.version);
      if (stored != null && stored !== f.checksum) {
        throw new Error(
          `migration ${f.version}_${f.name} has changed since it was applied ` +
            `(checksum drift) — applied migrations are immutable; add a new migration instead`,
        );
      }
    }

    // Escape hatch: record a version WITHOUT executing it (e.g. a future non-idempotent baseline
    // an operator applied by hand). The version must correspond to a real migration file.
    if (markApplied != null) {
      const target = files.find((f) => f.version === markApplied);
      if (!target) {
        throw new Error(`--mark-applied: no migration with version "${markApplied}" found in ${dir}`);
      }
      if (appliedChecksums.has(target.version)) {
        return { applied: [], alreadyAt: [target.version] };
      }
      await client.query("insert into schema_migrations (version, name, checksum) values ($1, $2, $3)", [
        target.version,
        target.name,
        target.checksum,
      ]);
      return { applied: [target.version], alreadyAt: [] };
    }

    // Fail closed on a version that is not a file here: it must not quietly mean "skip it".
    const wanted = only != null ? new Set(only) : null;
    if (wanted) {
      const known = new Set(files.map((f) => f.version));
      const missing = [...wanted].filter((v) => !known.has(v));
      if (missing.length > 0) {
        throw new Error(`only: no migration with version "${missing.join('", "')}" found in ${dir}`);
      }
    }

    const applied: string[] = [];
    const alreadyAt: string[] = [];
    for (const f of files) {
      if (wanted && !wanted.has(f.version)) continue;
      if (appliedChecksums.has(f.version)) {
        alreadyAt.push(f.version);
        continue;
      }
      try {
        await client.query("begin");
        // A migration that rewrites domain rows is Postern changing its own representation, not the
        // source changing: it records nothing (ADR 0042; the quiet switch is bound to this transaction).
        await quietThisTransaction(client);
        await client.query(f.sql);
        await client.query("insert into schema_migrations (version, name, checksum) values ($1, $2, $3)", [
          f.version,
          f.name,
          f.checksum,
        ]);
        await client.query("commit");
        applied.push(f.version);
      } catch (e) {
        await client.query("rollback");
        throw e; // fail-closed; earlier migrations stay recorded
      }
    }
    if (afterApply) await afterApply(client);
    return { applied, alreadyAt };
  } finally {
    await client.query("select pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
  }
}

/**
 * Apply pending migrations against `config.databaseUrl`. Owns a dedicated short-lived connection
 * (not the app pool — runs before 9A's pool tuning matters) and the real `db/migrations/` dir.
 * Fail-closed: throws on any error. Signature is frozen (matches the pre-staged stub).
 */
export async function runMigrations(opts?: {
  markApplied?: string;
}): Promise<{ applied: string[]; alreadyAt: string[] }> {
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    // On UTC, as every session of the gateway (src/db.ts, SESSION_ON_UTC): a person's own Postgres may run on
    // another zone, and a migration or the restore check must give the same values as on the bundled one.
    await client.query("set time zone 'UTC'");
    return await applyMigrations({
      client,
      dir: migrationsDir(),
      markApplied: opts?.markApplied,
      // The record of changes: generate the capture triggers from the REGISTRY (a no-op when they already
      // match) and run the restore check. Same step, same lock as the migrations.
      afterApply: async (c) => {
        await ensureChangeCapture(c);
      },
    });
  } finally {
    await client.end();
  }
}

/** Applied-vs-pending list for every known migration file (no apply; ledger ensured). */
export async function migrationStatus(): Promise<{ version: string; name: string; applied: boolean }[]> {
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    await client.query("set time zone 'UTC'"); // as runMigrations
    await ensureMigrationsTable(client);
    const { rows } = await client.query<{ version: string }>("select version from schema_migrations");
    const appliedSet = new Set(rows.map((r) => r.version));
    return readMigrationFiles(migrationsDir()).map((f) => ({
      version: f.version,
      name: f.name,
      applied: appliedSet.has(f.version),
    }));
  } finally {
    await client.end();
  }
}

// CLI entry: `node dist/db/migrate.js` (or `tsx src/db/migrate.ts`) → run pending migrations, then
// exit(0|1). `status` lists known migrations; `--mark-applied <version>` is the record-only escape
// hatch. The guard is false on import, so 9A importing runMigrations does not trigger this.
// stderr-only logging; the connection string / secrets are never written to the log.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const main = async (): Promise<void> => {
    if (args[0] === "status") {
      const rows = await migrationStatus();
      for (const r of rows) {
        process.stderr.write(`  [${r.applied ? "applied" : "pending"}] ${r.version}_${r.name}\n`);
      }
      const appliedCount = rows.filter((r) => r.applied).length;
      process.stderr.write(`migrate: ${rows.length} migrations known, ${appliedCount} applied\n`);
      return;
    }
    const markIdx = args.indexOf("--mark-applied");
    let markApplied: string | undefined;
    if (markIdx >= 0) {
      markApplied = args[markIdx + 1];
      if (!markApplied) throw new Error("--mark-applied requires a <version> argument");
    }
    const r = await runMigrations(markApplied != null ? { markApplied } : undefined);
    process.stderr.write(
      `migrate: applied ${r.applied.length} [${r.applied.join(", ")}], already at ${r.alreadyAt.length}\n`,
    );
  };
  main()
    .then(() => process.exit(0))
    .catch((e) => {
      process.stderr.write(`migrate failed: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    });
}
