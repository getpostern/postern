// The backup's read of a store: one snapshot, written as one text-format COPY file per table (the data
// format pg_dump writes), plus what the restore needs to rebuild the same schema and check it got the
// same rows back. No program but the Postgres server is needed: the platform packages ship no pg_dump.
//
// CONSISTENT OR REFUSED. Three things hold the read together:
//   1. The migrator's advisory lock, taken SHARED for the whole read. A migration and the start-up
//      change-record step (which truncates the record after a restore) run under that lock EXCLUSIVE, so
//      neither can run during a backup, and a backup started during one is refused, not delayed.
//   2. One REPEATABLE READ READ ONLY transaction: every table, the ledger of migrations and the vault check
//      see the same snapshot.
//   3. An ACCESS SHARE lock on every table, taken BEFORE the snapshot. A TRUNCATE or a table rewrite that
//      commits after a snapshot is not MVCC-safe: the snapshot would then see the table empty. With the
//      locks held, such a statement waits for the backup to end. A lock that cannot be had in time is a
//      refusal.
// Sequences are read last. They are not transactional, so a value read after the snapshot can be higher
// than the rows need, never lower: a restored sequence never hands out a number a restored row holds.
//
// BOUNDED ON THE SERVER. The read holds the migrator's lock, so a backup that hangs (a suspended process,
// a stuck disk) would delay every start of the gateway. The session therefore carries server-side bounds
// (SNAPSHOT_BOUNDS): one statement may run 10 minutes (the COPY of the largest table of a large personal
// install is seconds to a minute on a slow disk), and the session may sit idle 60 seconds, in a transaction
// or out of one. Measured: a COPY whose reader stopped is cancelled by the first bound and the session then
// idles in its aborted transaction, still holding its locks, until the second bound ends it. So a hung
// backup loses its session and every lock within 11 minutes at most, and within 60 seconds when it hung
// between statements.

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ClientBase } from "pg";
import { to as copyTo } from "pg-copy-streams";
import { ADVISORY_LOCK_KEY } from "../../db/migrate.js";
import { BackupRefused } from "./errors.js";
import type { MigrationManifest, SequenceManifest, TableManifest } from "./manifest.js";
import { sortedMigrations } from "./manifest.js";
import {
  listRelations,
  posternSchema,
  qi,
  setPortableSession,
  setSessionBounds,
  tableColumns,
} from "./session.js";
import { checkVault, vaultRefusal, type VaultKeys } from "./vault.js";

/** Test seams only. */
export interface SnapshotHooks {
  /** After the tables are listed, before the transaction begins. */
  beforeLocks?: () => Promise<void>;
  /** After the locks and the snapshot are taken, before any table is read; on the backup's own client. */
  afterSnapshot?: (client: ClientBase) => Promise<void>;
  /** After one table's file is complete. */
  afterTable?: (table: string) => Promise<void>;
}

/** The server-side bounds of the backup's session (see the header). */
export const SNAPSHOT_BOUNDS = { statementMs: 10 * 60_000, idleMs: 60_000 } as const;

export interface SnapshotOptions {
  /** A folder of the caller's, mode 0700. The table files are written into it as t-<n>.copy. */
  readonly stagingDir: string;
  readonly keys: VaultKeys;
  /** How long to wait for the table locks before refusing. */
  readonly lockTimeoutMs: number;
  readonly bounds?: { statementMs: number; idleMs: number };
  readonly signal?: AbortSignal;
  readonly hooks?: SnapshotHooks;
}

export interface Snapshot {
  readonly server: { version: string; encoding: "UTF8" };
  readonly migrations: MigrationManifest[];
  readonly tables: (TableManifest & { file: string })[];
  readonly sequences: SequenceManifest[];
  readonly vault: { sealedRows: number; keyIds: string[] };
}

/** Counts the bytes and the lines of what passes, and hashes it. In text COPY one line is one row. */
class Meter extends Transform {
  bytes = 0;
  lines = 0;
  private readonly hash = createHash("sha256");
  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    this.bytes += chunk.length;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) this.lines++;
    this.hash.update(chunk);
    done(null, chunk);
  }
  digest(): string {
    return this.hash.digest("hex");
  }
}

const BUSY_MIGRATING =
  "backup refused: Postern is applying its migrations or starting up right now. Run the backup again in a " +
  "moment. Nothing was written.";

export async function takeSnapshot(client: ClientBase, opts: SnapshotOptions): Promise<Snapshot> {
  await setPortableSession(client);
  await setSessionBounds(client, opts.bounds ?? SNAPSHOT_BOUNDS);
  const got = await client.query<{ ok: boolean }>("select pg_try_advisory_lock_shared($1) as ok", [
    ADVISORY_LOCK_KEY,
  ]);
  if (!got.rows[0]?.ok) throw new BackupRefused(BUSY_MIGRATING);
  try {
    const schema = await posternSchema(client);
    if (!schema) {
      throw new BackupRefused("backup refused: this database holds no Postern schema. Nothing was written.");
    }
    const before = await listRelations(client, schema);
    if (before.unsupported.length > 0) {
      throw new BackupRefused(
        `backup refused: this format does not carry partitioned, materialized or foreign tables ` +
          `(${before.unsupported.join(", ")}). Nothing was written.`,
      );
    }

    await opts.hooks?.beforeLocks?.();
    await client.query("begin isolation level repeatable read read only");
    try {
      const ms = Math.max(1, Math.floor(opts.lockTimeoutMs));
      await client.query(`set local lock_timeout = ${ms}`);
      const all = [...before.tables, "schema_migrations"].map((t) => `${qi(schema)}.${qi(t)}`).join(", ");
      try {
        // LOCK takes no snapshot: the first query below does, after every lock is held.
        await client.query(`lock table ${all} in access share mode`);
      } catch (e) {
        if ((e as { code?: string }).code === "55P03") {
          throw new BackupRefused(
            "backup refused: a table of Postern's database stayed locked by another session for too long. " +
              "Run the backup again in a moment. Nothing was written.",
          );
        }
        throw e;
      }

      // The snapshot starts here.
      const now = await listRelations(client, schema);
      if (now.tables.join(",") !== before.tables.join(",") || now.unsupported.length > 0) {
        throw new BackupRefused(
          "backup refused: the tables of the database changed while the backup began. Run it again. " +
            "Nothing was written.",
        );
      }
      await opts.hooks?.afterSnapshot?.(client);

      const server = (
        await client.query<{ version: string; encoding: string }>(
          "select current_setting('server_version') as version, current_setting('server_encoding') as encoding",
        )
      ).rows[0];
      if (server.encoding !== "UTF8") {
        throw new BackupRefused(
          `backup refused: the database's encoding is ${server.encoding}, and a backup carries UTF-8 text only. ` +
            "For your own Postgres, use pg_dump. Nothing was written.",
        );
      }

      const migrations = sortedMigrations(
        (
          await client.query<{ version: string; name: string | null; checksum: string | null }>(
            `select version, name, checksum from ${qi(schema)}.schema_migrations`,
          )
        ).rows.map((r) => ({ version: r.version, name: r.name ?? "", checksum: r.checksum ?? "" })),
      );

      const tables: (TableManifest & { file: string })[] = [];
      for (const [i, name] of before.tables.entries()) {
        const cols = await tableColumns(client, schema, name);
        const columns = cols.filter((c) => !c.generated).map((c) => ({ name: c.name, type: c.type }));
        const generated = cols.filter((c) => c.generated).map((c) => ({ name: c.name, type: c.type }));
        const file = path.join(opts.stagingDir, `t-${i}.copy`);
        const copy = client.query(
          copyTo(`copy ${qi(schema)}.${qi(name)} (${columns.map((c) => qi(c.name)).join(", ")}) to stdout`),
        );
        const meter = new Meter();
        opts.signal?.throwIfAborted();
        await pipeline(copy, meter, createWriteStream(file, { flags: "wx", mode: 0o600 }), {
          signal: opts.signal,
        });
        tables.push({
          name,
          columns,
          generated,
          rows: meter.lines,
          bytes: meter.bytes,
          sha256: meter.digest(),
          file,
        });
        await opts.hooks?.afterTable?.(name);
      }

      const sequences: SequenceManifest[] = [];
      for (const name of now.sequences) {
        const v = (
          await client.query<{ last_value: string; is_called: boolean }>(
            `select last_value::text as last_value, is_called from ${qi(schema)}.${qi(name)}`,
          )
        ).rows[0];
        sequences.push({ name, lastValue: v.last_value, isCalled: v.is_called });
      }

      const vault = await checkVault(client, opts.keys);
      if (vault.failures.length > 0) throw vaultRefusal(vault);

      await client.query("commit");
      return {
        server: { version: server.version, encoding: "UTF8" },
        migrations,
        tables,
        sequences,
        vault: { sealedRows: vault.sealedRows, keyIds: vault.keyIds },
      };
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw e;
    }
  } finally {
    await client.query("select pg_advisory_unlock_shared($1)", [ADVISORY_LOCK_KEY]).catch(() => {});
  }
}
