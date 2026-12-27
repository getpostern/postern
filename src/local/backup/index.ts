// `postern backup` and `postern restore`: one archive file, made by Postern's own code from one snapshot,
// that restores on another machine, another system or another chip (install-with-one-command, design
// note section 2; ADR 0048). It needs no program but the Postgres server: the platform packages ship no
// pg_dump, pg_restore or psql.
//
// A BACKUP is consistent or refused (snapshot.ts), holds the vault key when the key is a file, and says
// in its manifest that it is a secret. It reads the install's database through the LocalRuntime, or, in
// a container install (`home: null`, `fromEnvironment: true`, only inside the image), through that
// process's own DATABASE_URL and vault key settings: the same code makes both, so a person can move from a
// container install to this one. Every way out of a backup closes the store it opened.
//
// A RESTORE goes only into a home with no data folder, never over an existing key, and never leaves half
// of itself behind: until the fresh store is committed into place, a failure leaves no data folder and no
// key. The order is what makes that true:
//   1. cheap refusals (an own Postgres, a data folder already there);
//   2. the manifest read and judged (archive.ts): a backup of a newer schema asks to update Postern first,
//      and declared sizes beyond the free space are refused, before anything is created;
//   3. the fresh store, which holds the install's lock; under that lock, what an interrupted restore left
//      is swept and this restore's staging folder is made;
//   4. the backup's schema rebuilt and checked against the manifest BEFORE any table data is staged; then
//      the tables staged, the key read (it is the last entry), a different key already there refused;
//   5. the rows loaded, every count checked against the manifest (load.ts);
//   6. the key written (never over a key), then the store committed into place. If the commit fails, the
//      key this call wrote is removed again: it was written a moment ago and no data needs it.
// The next start then applies this package's other migrations, the restore check of the record of
// changes, and the vault gate, which refuses a wrong key loudly, as it does after any restore.
//
// INTERRUPTIONS. Both take an AbortSignal; when it fires they stop, end their database session and remove
// what they wrote, then reject with the signal's reason. A kill that runs no cleanup leaves files of this
// module's own naming, which the next backup or restore in the same folder removes (files.ts).
//
// WHAT THE COMMAND PRINTS. Nothing here writes to stdout or stderr: stdout may be the archive's only
// channel. The command prints, after a backup, SETTINGS_NOT_IN_BACKUP and then keyNotice(result) last;
// after a restore, restoreReport(result).lines, SETTINGS_NOT_IN_BACKUP, then keyNotice(result) last.
// closingLines(result) is that list. Text that came from an archive is sanitized before it reaches any of it.
// Nothing here prints, logs or returns key bytes.

import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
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
import { openArchive, writeArchive, type ArchiveLimits, type ArchiveReader } from "./archive.js";
import { BackupRefused, printable } from "./errors.js";
import {
  makeStaging,
  prepareStdout,
  publishNoClobber,
  sameBytes,
  sweepStale,
  tempName,
  writeVaultKey,
  type StdoutKind,
} from "./files.js";
import { loadTables, prepareSchema, type LoadHooks, type RestoredAccess } from "./load.js";
import {
  describeIssues,
  FORMAT,
  FORMAT_VERSION,
  manifestSchema,
  migrationHead,
  type Manifest,
} from "./manifest.js";
import { takeSnapshot, type SnapshotHooks } from "./snapshot.js";
import { resolveVaultKeys, type VaultKeys } from "./vault.js";

export { BackupRefused } from "./errors.js";

// ── what the command prints after a backup or a restore ─────────────────────────────────────────────────

/** Said after a backup that holds the vault key. */
export const BACKUP_HOLDS_KEY_WARNING =
  "This backup holds the vault key. Anyone who has the file can open every stored credential: keep it as " +
  "you keep a password, and delete copies you no longer need.";

/** Said after every backup and every restore: what the archive does not carry, on purpose. */
export const SETTINGS_NOT_IN_BACKUP =
  "The settings file (settings.env) is not part of the backup: copy it to the new home by hand. Without " +
  "the provider app secrets in it, the restored sign-ins cannot renew.";

/** Said once after every restore. */
export const RESTORE_TRUST =
  "A restore makes the backup file this whole install: its data, its stored credentials, its agent keys " +
  "and its published address. Restore only a backup that you made yourself.";

const PIPE_ADVICE =
  "The archive went into a pipe: make the file it ends in readable only by you (umask 077 before, or " +
  "chmod 600 after).";

/** "PCI_MASTER_KEY", or "PCI_MASTER_KEY and PCI_MASTER_KEY_ID=<id>" when the key has its own label. */
function envKeyWords(envKeyId: string | null): string {
  return envKeyId ? `PCI_MASTER_KEY and PCI_MASTER_KEY_ID=${printable(envKeyId)}` : "PCI_MASTER_KEY";
}

const keyLines = new WeakMap<object, string>();
const reports = new WeakMap<object, RestoreReport>();

/**
 * The line to print LAST after a backup or a restore: whether the vault key is in the backup, and, when
 * it is not, that PCI_MASTER_KEY must be in the new install's settings.env before its first start. Never
 * key material. Empty for a result this module did not make.
 */
export function keyNotice(result: BackupResult | RestoreResult): string {
  return keyLines.get(result) ?? "";
}

/** What a restored install holds that lets someone in, and the lines that say it. Sanitized. */
export interface RestoreReport extends RestoredAccess {
  /** The Postern version that made the backup, and when, from its manifest, sanitized. */
  readonly madeBy: string;
  readonly madeAt: string;
  readonly trust: string;
  readonly lines: readonly string[];
}

/** The report of a restore this module made; null for any other result. */
export function restoreReport(result: RestoreResult): RestoreReport | null {
  return reports.get(result) ?? null;
}

/** Every line the command prints after the result line, in order; the key line is last. */
export function closingLines(result: BackupResult | RestoreResult): string[] {
  const report = reports.get(result);
  return [...(report ? report.lines : []), SETTINGS_NOT_IN_BACKUP, keyNotice(result)].filter((l) => l !== "");
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function makeReport(access: RestoredAccess, manifest: Manifest): RestoreReport {
  return {
    ...access,
    madeBy: printable(manifest.postern),
    madeAt: printable(manifest.createdAt),
    trust: RESTORE_TRUST,
    lines: [
      RESTORE_TRUST,
      `The install now holds ${plural(access.agentKeys, "agent key", "agent keys")}, ` +
        `${plural(access.oauthClients, "OAuth client", "OAuth clients")} and ` +
        `${plural(access.wakeRequests, "wake-up request", "wake-up requests")}. Check that you know each of them.`,
      access.publishedAddress
        ? `It is published at ${access.publishedAddress}.`
        : "It is not published to the internet.",
    ],
  };
}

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

function backupKeyLine(holdsKey: boolean, keys: VaultKeys, stdout: StdoutKind | null): string {
  const env =
    `The vault key is NOT in this backup: this install takes it from PCI_MASTER_KEY. Before the first start ` +
    `of the new install, set the same ${envKeyWords(keys.envKeyId)} in its settings.env.`;
  let line: string;
  if (holdsKey)
    line = keys.custody === "env" ? `${BACKUP_HOLDS_KEY_WARNING} ${env}` : BACKUP_HOLDS_KEY_WARNING;
  else if (keys.custody === "env") line = env;
  else line = "This backup holds no vault key: none existed when it was made. The new install makes its own.";
  return stdout === "pipe" ? `${PIPE_ADVICE} ${line}` : line;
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

/** When the signal fired, its reason is the error, whatever the interrupted step threw. */
function abortedOr(signal: AbortSignal | undefined, e: unknown): unknown {
  return signal?.aborted ? (signal.reason ?? e) : e;
}

// ── backup ──────────────────────────────────────────────────────────────────────────────────────────────

/** The frozen options of RunBackup, plus a signal that stops the backup and removes what it wrote. */
export interface BackupOptions {
  readonly home: PosternHome | null;
  readonly out: string | "-";
  readonly fromEnvironment: boolean;
  readonly signal?: AbortSignal;
}

/** Test seams only; runBackup passes none. */
export interface BackupDeps {
  /** A stream to write `out: "-"` to instead of process.stdout, and its fd (none: a pipe). */
  readonly stdout?: Writable;
  readonly stdoutFd?: number;
  readonly isTerminal?: (fd: number) => boolean;
  readonly lockTimeoutMs?: number;
  readonly bounds?: { statementMs: number; idleMs: number };
  readonly hooks?: SnapshotHooks;
  readonly onArchiveProgress?: (bytes: number) => void;
  readonly now?: () => Date;
}

/** How long a backup waits for a table lock that another session holds, before it refuses. */
const LOCK_TIMEOUT_MS = 10_000;

/** The container install's own configuration: DATABASE_URL and the vault key settings of this process. */
function environmentKeys(): VaultKeys {
  // The command line refuses --env outside the image; this is the second guard. On an npm install the
  // process's environment is the shell's, and its key path is relative to the working folder.
  if (process.env.POSTERN_INSTALL !== "image") {
    throw new BackupRefused(
      "backup refused: --env is for a container install and runs only inside its image. On this install, " +
        "run postern backup without --env. Nothing was written.",
    );
  }
  if (!process.env.DATABASE_URL) {
    throw new BackupRefused(
      "backup refused: --env reads the database address from DATABASE_URL, and this process has none. " +
        "Run it inside the container of the install (docker compose exec app ...). Nothing was written.",
    );
  }
  return resolveVaultKeys({
    keyFile: path.resolve(config.secretsKeyPath),
    envKey: config.masterKey,
    envKeyId: config.masterKeyId,
  });
}

const environmentStore: MaintenanceStore = {
  kind: "own",
  async connect() {
    const c = new pg.Client({ connectionString: config.databaseUrl });
    await c.connect();
    return c;
  },
  async close() {},
};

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
  opts: BackupOptions,
  deps: BackupDeps = {},
): Promise<BackupResult> {
  const { signal } = opts;
  signal?.throwIfAborted();
  if (opts.fromEnvironment && opts.home) {
    throw new BackupRefused(
      "--env takes the database and the vault key from this process's environment, not from a home.",
    );
  }
  if (!opts.fromEnvironment && !opts.home) throw new BackupRefused("a backup needs the home of an install.");
  const when = (deps.now ?? (() => new Date()))();

  // Before anything starts: stdout made safe or refused, the output path, the keys.
  let stdoutKind: StdoutKind | null = null;
  if (opts.out === "-") {
    const fd = deps.stdoutFd ?? (deps.stdout ? null : 1);
    stdoutKind = fd === null ? "pipe" : prepareStdout(fd, deps.isTerminal);
  }
  const outFile = resolveOut(opts.out, opts.home);
  let keys: VaultKeys;
  let home: PosternHome | null = null;
  if (opts.fromEnvironment) keys = environmentKeys();
  else {
    home = opts.home as PosternHome;
    const settings = rt.readSettings(home);
    keys = resolveVaultKeys({
      keyFile: home.vaultKeyFile,
      envKey: settings.values.PCI_MASTER_KEY,
      envKeyId: settings.values.PCI_MASTER_KEY_ID,
    });
  }

  const store = home ? await rt.openForBackup(home) : environmentStore;
  let client: pg.Client | null = null;
  let staging: string | null = null;
  let tmp: string | null = null;
  const onAbort = (): void => void client?.end().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const stagingBase = outFile
      ? path.dirname(outFile)
      : home && existsSync(home.root)
        ? home.root
        : tmpdir();
    sweepStale(stagingBase, ["backupStaging", "archiveTemp"]);
    staging = makeStaging(stagingBase, "backupStaging");

    client = await store.connect();
    // A session the server ends (the idle bound, a restart) must fail the next query, not crash the
    // process from an unheard 'error' event before any cleanup runs.
    client.on("error", () => {});
    signal?.throwIfAborted();
    let snap;
    try {
      snap = await takeSnapshot(client, {
        stagingDir: staging,
        keys,
        lockTimeoutMs: deps.lockTimeoutMs ?? LOCK_TIMEOUT_MS,
        bounds: deps.bounds,
        signal,
        hooks: deps.hooks,
      });
    } finally {
      const c = client;
      client = null;
      await c.end().catch(() => {});
    }
    await store.close(); // the read is done: the server and the lock are not needed while the file is written

    const holdsVaultKey = keys.file !== null;
    const manifest: Manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: when.toISOString(),
      postern: packageVersion(),
      notice: notice(holdsVaultKey, keys),
      holdsVaultKey,
      vaultKey: {
        custody: keys.custody,
        envKeyId: keys.envKeyId,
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
      key: keys.file,
      tables: snap.tables.map((t) => ({ name: t.name, file: t.file, bytes: t.bytes })),
      mtimeSec: Math.floor(when.getTime() / 1000),
    };
    const rows = snap.tables.reduce((n, t) => n + t.rows, 0);
    const write = { signal, onProgress: deps.onArchiveProgress };

    let result: BackupResult;
    if (!outFile) {
      const out = deps.stdout ?? process.stdout;
      const bytes = await writeArchive(out, parts, { ...write, end: false });
      // Hand every byte to the pipe before returning, so that an exit right after cannot cut the archive.
      await new Promise<void>((resolve, reject) => out.write("", (e) => (e ? reject(e) : resolve())));
      result = { file: "-", bytes, tables: snap.tables.length, rows, holdsVaultKey };
    } else {
      tmp = tempName(path.dirname(outFile), "archiveTemp");
      await writeArchive(createWriteStream(tmp, { flags: "wx", mode: 0o600, flush: true }), parts, write);
      chmodSync(tmp, 0o600);
      signal?.throwIfAborted();
      if (!publishNoClobber(tmp, outFile)) {
        throw new BackupRefused(
          `backup refused: ${outFile} appeared while the backup ran. Nothing was written.`,
        );
      }
      tmp = null;
      result = {
        file: outFile,
        bytes: statSync(outFile).size,
        tables: snap.tables.length,
        rows,
        holdsVaultKey,
      };
    }
    keyLines.set(result, backupKeyLine(holdsVaultKey, keys, stdoutKind));
    return result;
  } catch (e) {
    throw abortedOr(signal, e);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (client) await (client as pg.Client).end().catch(() => {});
    if (tmp) rmSync(tmp, { force: true });
    if (staging) rmSync(staging, { recursive: true, force: true });
    await store.close().catch(() => {}); // idempotent: every way out closes what was opened
  }
}

// ── restore ─────────────────────────────────────────────────────────────────────────────────────────────

/** The frozen options of RunRestore, plus a signal that stops the restore and removes what it wrote. */
export interface RestoreOptions {
  readonly home: PosternHome;
  readonly file: string;
  readonly signal?: AbortSignal;
}

/** Test seams only; runRestore passes none. */
export interface RestoreDeps {
  readonly migrationsDir?: string;
  readonly limits?: ArchiveLimits;
  readonly hooks?: LoadHooks;
  /** Free bytes of the volume that holds `dir`. */
  readonly freeBytes?: (dir: string) => number;
}

const UPDATE_FIRST = "update Postern first";

/** Space a restore keeps free beyond twice the declared table data (staged once, loaded once). */
const SPACE_MARGIN = 256 * 1024 * 1024;

function volumeFree(dir: string): number {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** Every migration of the backup must be a migration of this package, byte for byte. */
function checkMigrations(m: Manifest, pkg: readonly MigrationFile[]): void {
  const here = new Map(pkg.map((f) => [f.version, f]));
  for (const mig of m.migrations) {
    const f = here.get(mig.version);
    const name = printable(`${mig.version}_${mig.name}`);
    if (!f) {
      throw new BackupRefused(
        `${UPDATE_FIRST}: this backup was made by Postern ${printable(m.postern)}, whose schema has migration ` +
          `${name}, and this Postern (${packageVersion()}) does not have it. Install a Postern at least as ` +
          `new as the one that made the backup, then restore again. Nothing was restored.`,
      );
    }
    if (f.checksum !== mig.checksum) {
      throw new BackupRefused(
        `${UPDATE_FIRST}: migration ${name} of this backup is not the one in this Postern ` +
          `(${packageVersion()}). Install the Postern that made the backup (${printable(m.postern)}) or a ` +
          `newer one, then restore again. Nothing was restored.`,
      );
    }
  }
}

/** The staged copy and the loaded database both need room; refuse before either starts. */
function checkSpace(home: PosternHome, m: Manifest, freeBytes: (dir: string) => number): void {
  const declared = m.tables.reduce((n, t) => n + t.bytes, 0);
  const need = 2 * declared + SPACE_MARGIN;
  let dir = home.root;
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const free = freeBytes(dir);
  if (free < need) {
    throw new BackupRefused(
      `restore refused: the backup declares ${declared} bytes of tables, and a restore needs about ${need} ` +
        `bytes free where ${home.root} is (twice the data, and a margin); there are ${free}. Nothing was ` +
        `restored.`,
    );
  }
}

export async function restore(
  rt: LocalRuntime,
  opts: RestoreOptions,
  deps: RestoreDeps = {},
): Promise<RestoreResult> {
  const { home, signal } = opts;
  signal?.throwIfAborted();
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

  const reader: ArchiveReader = await openArchive(file, { limits: deps.limits, signal });
  let fresh: FreshStore | null = null;
  let client: pg.Client | null = null;
  let staging: string | null = null;
  let wroteKey = false;
  let vaultDirExisted = true;
  const onAbort = (): void => void client?.end().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const manifest = reader.manifest;
    checkMigrations(manifest, pkg);
    checkSpace(home, manifest, deps.freeBytes ?? volumeFree);

    fresh = await rt.createFreshForRestore(home);
    if (fresh.kind !== "bundled") throw new Error("restore: the fresh store is not a bundled database");
    // Under the install's lock now: what an interrupted restore of this home left, then our own staging.
    sweepStale(home.root, ["restoreStaging"]);
    sweepStale(path.dirname(home.vaultKeyFile), ["keyTemp"]);
    mkdirSync(home.root, { recursive: true, mode: 0o700 }); // the runtime made it; do not depend on that
    staging = makeStaging(home.root, "restoreStaging");

    client = await fresh.connect();
    client.on("error", () => {}); // as in the backup: a lost session fails the next query
    signal?.throwIfAborted();
    const schema = await prepareSchema(client, manifest, dir);
    const { key, files } = await reader.readRest(staging);

    const existingKey = existsSync(home.vaultKeyFile) ? readFileSync(home.vaultKeyFile) : null;
    if (key && existingKey && !sameBytes(existingKey, key)) {
      throw new BackupRefused(
        `restore refused: a vault key already exists at ${home.vaultKeyFile}, and it is not the key in this ` +
          `backup. A restore never replaces a key. If no data of yours needs that key, move the file away ` +
          `yourself and restore again. Nothing was restored.`,
      );
    }

    const loaded = await loadTables(client, schema, manifest, files, { hooks: deps.hooks, signal });
    const c = client;
    client = null;
    await c.end().catch(() => {});

    // The key goes in place BEFORE the data: a crash between the two then leaves a key and no data (a
    // restore again finds the same key and goes on), never data whose key is missing.
    vaultDirExisted = existsSync(path.dirname(home.vaultKeyFile));
    if (key && !existingKey) wroteKey = writeVaultKey(home.vaultKeyFile, key);
    signal?.throwIfAborted();
    await fresh.commit();
    wroteKey = false; // committed: the key now belongs to the restored data
    await fresh.close();

    const result: RestoreResult = {
      tables: loaded.tables,
      rows: loaded.rows,
      backupMigrationHead: migrationHead(manifest).version,
    };
    keyLines.set(result, restoreKeyLine(manifest, home));
    reports.set(result, makeReport(loaded.access, manifest));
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
    if (client) await (client as pg.Client).end().catch(() => {});
    if (fresh) await fresh.close().catch(() => {});
    throw abortedOr(signal, e);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await reader.close();
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}

export const runBackup: RunBackup = (rt, opts) => backup(rt, opts);
export const runRestore: RunRestore = (rt, opts) => restore(rt, opts);
