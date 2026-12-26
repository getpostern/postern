// `postern backup` and `postern restore`: one archive file, made by Postern's own code from one snapshot,
// that restores on another machine, another system or another chip (install-with-one-command, design
// note section 2; ADR 0048). It needs no program but the Postgres server: the platform packages ship no
// pg_dump, pg_restore or psql.
//
// A BACKUP is consistent or refused (snapshot.ts), holds the vault key when the key is a file, and says
// in its manifest that it is a secret. It reads the install's database through the LocalRuntime, or, in
// a container install (`home: null`, `fromEnvironment: true`), through that process's own DATABASE_URL and
// vault key settings: the same code makes both, so a person can move from a container install to this one.
//
// A RESTORE goes only into a home with no data folder, never over an existing key, and never leaves half
// of itself behind: until the fresh store is committed into place, a failure leaves the home as it was.
// The order is what makes that true:
//   1. cheap refusals (an own Postgres, a data folder already there);
//   2. the archive read and checked into a staging folder inside the home (archive.ts), and its
//      migrations checked against this package's: a backup of a newer schema asks to update Postern first;
//   3. a different key already at the key path: refused, before anything is created;
//   4. the fresh store: the backup's schema, the rows, every count checked against the manifest (load.ts);
//   5. the key written (never over a key), then the store committed into place. If the commit fails, the
//      key this call wrote is removed again: it was written a moment ago and no data needs it.
// The next start then applies this package's newer migrations, the restore check of the record of
// changes, and the vault gate, which refuses a wrong key loudly, as it does after any restore.
//
// Nothing here prints, logs or returns key bytes. stdout is never written except with the archive itself
// (`out: "-"`): it may be the archive's only channel.

import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Writable } from "node:stream";
import pg from "pg";
import { config } from "../../config.js";
import { migrationsDir, readMigrationFiles, type MigrationFile } from "../../db/migrate.js";
import type {
  BackupResult,
  FreshStore,
  LocalRuntime,
  MaintenanceStore,
  PosternHome,
  RestoreResult,
  RunBackup,
  RunRestore,
} from "../seams.js";
import { readArchive, writeArchive, type ArchiveLimits } from "./archive.js";
import { BackupRefused } from "./errors.js";
import { publishNoClobber, sameBytes, tempNameFor, writeVaultKey } from "./files.js";
import {
  describeIssues,
  FORMAT,
  FORMAT_VERSION,
  manifestSchema,
  migrationHead,
  type Manifest,
} from "./manifest.js";
import { loadSnapshot, type LoadHooks } from "./load.js";
import { takeSnapshot, type SnapshotHooks } from "./snapshot.js";
import { resolveVaultKeys, type VaultKeys } from "./vault.js";

export { BackupRefused } from "./errors.js";

/** What the command line says after a backup that holds the vault key. */
export const BACKUP_HOLDS_KEY_WARNING =
  "This backup holds the vault key. Anyone who has the file can open every stored credential: keep it as " +
  "you keep a password, and delete copies you no longer need.";

/** "PCI_MASTER_KEY", or "PCI_MASTER_KEY and PCI_MASTER_KEY_ID=<id>" when the key has its own label. */
function envKeyWords(envKeyId: string | null): string {
  return envKeyId ? `PCI_MASTER_KEY and PCI_MASTER_KEY_ID=${envKeyId}` : "PCI_MASTER_KEY";
}

/** The last line the command prints after a backup or a restore: where the vault key is. */
const keyLines = new WeakMap<object, string>();

/**
 * The line to print LAST after runBackup or runRestore: whether the vault key is in the backup, and, when
 * it is not, that PCI_MASTER_KEY must be in the new install's settings.env before its first start. Never
 * key material. Empty for a result this module did not make.
 */
export function keyNotice(result: BackupResult | RestoreResult): string {
  return keyLines.get(result) ?? "";
}

/** How long a backup waits for a table lock that another session holds, before it refuses. */
const LOCK_TIMEOUT_MS = 10_000;

function packageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8"),
    );
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

function notice(holdsKey: boolean, keys: VaultKeys): string {
  const data = "the data of a Postern install: everything it holds from the sources a person connected";
  const envPart =
    keys.custody === "env"
      ? ` The key that PCI_MASTER_KEY gives is NOT in this file. Before the first start of the new install, ` +
        `set the same ${envKeyWords(keys.envKeyId)} in its settings.env.`
      : "";
  if (holdsKey) {
    return (
      `SECRET. This file holds ${data}, and the vault key file that opens stored credentials. Anyone who ` +
      `has it can read the data and use the credentials. Keep it as you keep a password.${envPart}`
    );
  }
  if (keys.custody === "env") return `PRIVATE. This file holds ${data}.${envPart}`;
  return `PRIVATE. This file holds ${data}. It holds no vault key: none existed when it was made.`;
}

function backupKeyLine(holdsKey: boolean, keys: VaultKeys): string {
  const env =
    `The vault key is NOT in this backup: this install takes it from PCI_MASTER_KEY. Before the first start ` +
    `of the new install, set the same ${envKeyWords(keys.envKeyId)} in its settings.env.`;
  if (holdsKey)
    return keys.custody === "env" ? `${BACKUP_HOLDS_KEY_WARNING} ${env}` : BACKUP_HOLDS_KEY_WARNING;
  if (keys.custody === "env") return env;
  return "This backup holds no vault key: none existed when it was made. The new install makes its own.";
}

function restoreKeyLine(m: Manifest, home: PosternHome): string {
  const env =
    `The vault key is NOT in this backup. Before the first start, set the same ` +
    `${envKeyWords(m.vaultKey.envKeyId)} that sealed its credentials in ${home.settingsFile}; until then ` +
    `Postern refuses to start.`;
  if (m.holdsVaultKey) {
    const restored = `The vault key is restored at ${home.vaultKeyFile}.`;
    return m.vaultKey.custody === "env" ? `${restored} ${env}` : restored;
  }
  if (m.vaultKey.custody === "env") return env;
  return "This backup holds no vault key: Postern makes one at its first start.";
}

// ── backup ──────────────────────────────────────────────────────────────────────────────────────────────

/** Test seams only; runBackup passes none. */
export interface BackupDeps {
  readonly stdout?: Writable;
  readonly lockTimeoutMs?: number;
  readonly hooks?: SnapshotHooks;
  readonly now?: () => Date;
}

interface Source {
  readonly keys: VaultKeys;
  readonly store: MaintenanceStore;
}

/** The container install's own configuration: DATABASE_URL and the vault key settings of this process. */
function environmentSource(): Source {
  if (!process.env.DATABASE_URL) {
    throw new BackupRefused(
      "backup refused: --env reads the database address from DATABASE_URL, and this process has none. " +
        "Run it inside the container of the install (docker compose exec app ...). Nothing was written.",
    );
  }
  const keys = resolveVaultKeys({
    keyFile: path.resolve(config.secretsKeyPath),
    envKey: config.masterKey,
    envKeyId: config.masterKeyId,
  });
  const store: MaintenanceStore = {
    kind: "own",
    async connect() {
      const c = new pg.Client({ connectionString: config.databaseUrl });
      await c.connect();
      return c;
    },
    async close() {},
  };
  return { keys, store };
}

/** The archive's path, exactly as given (the command line names the file). Null: stdout. */
function resolveOut(out: string, home: PosternHome | null): string | null {
  if (out === "-") return null;
  const target = path.resolve(out);
  const dir = path.dirname(target);
  // The home's own backups folder is made on first use; any other folder must exist.
  if (home && dir === path.resolve(home.backupDir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(target)) {
    throw new BackupRefused(
      `backup refused: ${target} already exists. A backup never replaces a file. Nothing was written.`,
    );
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new BackupRefused(`backup refused: the folder ${dir} does not exist. Nothing was written.`);
  }
  return target;
}

export async function backup(
  rt: LocalRuntime,
  opts: { home: PosternHome | null; out: string | "-"; fromEnvironment: boolean },
  deps: BackupDeps = {},
): Promise<BackupResult> {
  if (opts.fromEnvironment && opts.home) {
    throw new BackupRefused(
      "--env takes the database and the vault key from this process's environment, not from a home.",
    );
  }
  if (!opts.fromEnvironment && !opts.home) throw new BackupRefused("a backup needs the home of an install.");
  const when = (deps.now ?? (() => new Date()))();
  const outFile = resolveOut(opts.out, opts.home);

  let source: Source;
  if (opts.fromEnvironment) source = environmentSource();
  else {
    const home = opts.home as PosternHome;
    const settings = rt.readSettings(home);
    // Resolve the keys before anything starts: a malformed key refuses with nothing done.
    const keys = resolveVaultKeys({
      keyFile: home.vaultKeyFile,
      envKey: settings.values.PCI_MASTER_KEY,
      envKeyId: settings.values.PCI_MASTER_KEY_ID,
    });
    source = { keys, store: await rt.openForBackup(home) };
  }

  const stagingBase = outFile
    ? path.dirname(outFile)
    : opts.home && existsSync(opts.home.root)
      ? opts.home.root
      : tmpdir();
  const staging = mkdtempSync(path.join(stagingBase, ".postern-backup-"));
  try {
    let snap;
    try {
      const client = await source.store.connect();
      try {
        snap = await takeSnapshot(client, {
          stagingDir: staging,
          keys: source.keys,
          lockTimeoutMs: deps.lockTimeoutMs ?? LOCK_TIMEOUT_MS,
          hooks: deps.hooks,
        });
      } finally {
        await client.end().catch(() => {});
      }
    } finally {
      await source.store.close();
    }

    const holdsVaultKey = source.keys.file !== null;
    const manifest: Manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: when.toISOString(),
      postern: packageVersion(),
      notice: notice(holdsVaultKey, source.keys),
      holdsVaultKey,
      vaultKey: {
        custody: source.keys.custody,
        envKeyId: source.keys.envKeyId,
        keyIds: snap.vault.keyIds,
        sealedRows: snap.vault.sealedRows,
      },
      server: snap.server,
      migrations: snap.migrations,
      tables: snap.tables.map(({ file: _file, ...t }) => t),
      sequences: snap.sequences,
    };
    // The restore reads with this schema; a backup it would refuse is not written.
    const self = manifestSchema.safeParse(manifest);
    if (!self.success) {
      throw new BackupRefused(
        `backup refused: this store cannot be described by the backup format (${describeIssues(self.error)}). Nothing was written.`,
      );
    }
    const parts = {
      manifest: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
      key: source.keys.file,
      tables: snap.tables.map((t) => ({ name: t.name, file: t.file, bytes: t.bytes })),
      mtimeSec: Math.floor(when.getTime() / 1000),
    };
    const rows = snap.tables.reduce((n, t) => n + t.rows, 0);

    if (!outFile) {
      const out = deps.stdout ?? process.stdout;
      const bytes = await writeArchive(out, parts, { end: false });
      // Hand every byte to the pipe before returning, so that an exit right after cannot cut the archive.
      await new Promise<void>((resolve, reject) => out.write("", (e) => (e ? reject(e) : resolve())));
      const result: BackupResult = { file: "-", bytes, tables: snap.tables.length, rows, holdsVaultKey };
      keyLines.set(result, backupKeyLine(holdsVaultKey, source.keys));
      return result;
    }

    const tmp = tempNameFor(outFile);
    try {
      await writeArchive(createWriteStream(tmp, { flags: "wx", mode: 0o600, flush: true }), parts);
      chmodSync(tmp, 0o600);
      if (!publishNoClobber(tmp, outFile)) {
        throw new BackupRefused(
          `backup refused: ${outFile} appeared while the backup ran. Nothing was written.`,
        );
      }
    } finally {
      rmSync(tmp, { force: true });
    }
    const result: BackupResult = {
      file: outFile,
      bytes: statSync(outFile).size,
      tables: snap.tables.length,
      rows,
      holdsVaultKey,
    };
    keyLines.set(result, backupKeyLine(holdsVaultKey, source.keys));
    return result;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// ── restore ─────────────────────────────────────────────────────────────────────────────────────────────

/** Test seams only; runRestore passes none. */
export interface RestoreDeps {
  readonly migrationsDir?: string;
  readonly limits?: ArchiveLimits;
  readonly hooks?: LoadHooks;
}

const UPDATE_FIRST = "update Postern first";

/** Every migration of the backup must be a migration of this package, byte for byte. */
function checkMigrations(m: Manifest, pkg: readonly MigrationFile[]): void {
  const here = new Map(pkg.map((f) => [f.version, f]));
  for (const mig of m.migrations) {
    const f = here.get(mig.version);
    if (!f) {
      throw new BackupRefused(
        `${UPDATE_FIRST}: this backup was made by Postern ${m.postern}, whose schema has migration ` +
          `${mig.version}_${mig.name}, and this Postern (${packageVersion()}) does not have it. Install a ` +
          `Postern at least as new as the one that made the backup, then restore again. Nothing was restored.`,
      );
    }
    if (f.checksum !== mig.checksum) {
      throw new BackupRefused(
        `${UPDATE_FIRST}: migration ${mig.version}_${mig.name} of this backup is not the one in this Postern ` +
          `(${packageVersion()}). Install the Postern that made the backup (${m.postern}) or a newer one, then ` +
          `restore again. Nothing was restored.`,
      );
    }
  }
}

export async function restore(
  rt: LocalRuntime,
  opts: { home: PosternHome; file: string },
  deps: RestoreDeps = {},
): Promise<RestoreResult> {
  const { home } = opts;
  const file = path.resolve(opts.file);
  if (!existsSync(file) || !statSync(file).isFile()) {
    throw new BackupRefused(`restore refused: ${file} is not a backup file. Nothing was restored.`);
  }
  if (rt.readSettings(home).databaseUrl) {
    throw new BackupRefused(
      "restore refused: this home uses your own Postgres (DATABASE_URL in its settings). Restore into it with " +
        "pg_restore, as for any Postgres. Nothing was restored.",
    );
  }
  if (existsSync(home.dataDir)) {
    throw new BackupRefused(
      `restore refused: this home already has a data folder (${home.dataDir}). A restore goes only into a ` +
        `home with no data. Nothing was restored.`,
    );
  }
  const dir = deps.migrationsDir ?? migrationsDir();
  const pkg = readMigrationFiles(dir);

  const createdRoot = !existsSync(home.root);
  if (createdRoot) mkdirSync(home.root, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(path.join(home.root, ".restore-"));
  let fresh: FreshStore | null = null;
  let wroteKey = false;
  const vaultDirExisted = existsSync(path.dirname(home.vaultKeyFile));
  try {
    const archive = await readArchive(file, staging, {
      limits: deps.limits,
      onManifest: (m) => checkMigrations(m, pkg),
    });

    const existingKey = existsSync(home.vaultKeyFile) ? readFileSync(home.vaultKeyFile) : null;
    if (archive.key && existingKey && !sameBytes(existingKey, archive.key)) {
      throw new BackupRefused(
        `restore refused: a vault key already exists at ${home.vaultKeyFile}, and it is not the key in this ` +
          `backup. A restore never replaces a key. If no data of yours needs that key, move the file away ` +
          `yourself and restore again. Nothing was restored.`,
      );
    }

    fresh = await rt.createFreshForRestore(home);
    if (fresh.kind !== "bundled") throw new Error("restore: the fresh store is not a bundled database");
    const client = await fresh.connect();
    let loaded;
    try {
      loaded = await loadSnapshot(client, archive.manifest, archive.files, {
        migrationsDir: dir,
        hooks: deps.hooks,
      });
    } finally {
      await client.end().catch(() => {});
    }

    if (archive.key && !existingKey) wroteKey = writeVaultKey(home.vaultKeyFile, archive.key);
    await fresh.commit();
    wroteKey = false; // committed: the key now belongs to the restored data
    await fresh.close();

    const result: RestoreResult = {
      tables: loaded.tables,
      rows: loaded.rows,
      backupMigrationHead: migrationHead(archive.manifest).version,
    };
    keyLines.set(result, restoreKeyLine(archive.manifest, home));
    return result;
  } catch (e) {
    // Nothing half-restored: the key this call wrote goes again, and the fresh store is thrown away. Not
    // when the data folder is in place after all (a commit that failed after its rename): that data needs it.
    if (wroteKey && !existsSync(home.dataDir)) {
      try {
        unlinkSync(home.vaultKeyFile);
        if (!vaultDirExisted) rmdirSync(path.dirname(home.vaultKeyFile));
      } catch {
        // gone already, or no longer empty
      }
    }
    if (fresh) await fresh.close().catch(() => {});
    if (createdRoot) {
      try {
        rmSync(staging, { recursive: true, force: true });
        rmdirSync(home.root); // only when it is empty again
      } catch {
        // something else lives there now
      }
    }
    throw e;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export const runBackup: RunBackup = (rt, opts) => backup(rt, opts);
export const runRestore: RunRestore = (rt, opts) => restore(rt, opts);
