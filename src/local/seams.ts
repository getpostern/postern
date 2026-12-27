// src/local/seams.ts: frozen for the parallel build of install-with-one-command.
import type pg from "pg";

/** Every path of one install, absolute. From --home, else POSTERN_HOME, else ~/.postern. Never the working folder. */
export interface PosternHome {
  readonly root: string;
  readonly settingsFile: string;
  readonly vaultKeyFile: string;
  readonly dataDir: string;
  readonly socketDir: string;
  readonly logDir: string;
  readonly backupDir: string;
}

export interface Settings {
  /** The allow-listed pairs of settings.env. Never read from the shell's environment. */
  readonly values: Readonly<Record<string, string>>;
  /** DATABASE_URL from settings.env: the person's own Postgres. Null: the bundled one. */
  readonly databaseUrl: string | null;
}

/** A connection to an install's database for a maintenance command. */
export interface MaintenanceStore {
  readonly kind: "bundled" | "own";
  /** A new client on the install's database. The caller ends it. */
  connect(): Promise<pg.Client>;
  /** Releases the install lock; stops the bundled server if this store started it. Idempotent. */
  close(): Promise<void>;
}

export interface FreshStore extends MaintenanceStore {
  /** Makes the staging data folder the install's data folder. Before this, a failure leaves the home as it was. */
  commit(): Promise<void>;
}

/** Implemented by part A. */
export interface LocalRuntime {
  resolveHome(opts?: { home?: string }): PosternHome;
  readSettings(home: PosternHome): Settings;
  /** Works whether or not Postern runs; when it does not, starts the bundled server for the call and holds the lock. */
  openForBackup(home: PosternHome): Promise<MaintenanceStore>;
  /** An empty bundled database in a staging folder. Refuses while Postern runs, when a data folder exists, or for an own Postgres. */
  createFreshForRestore(home: PosternHome): Promise<FreshStore>;
}

export interface BackupResult {
  readonly file: string;
  readonly bytes: number;
  readonly tables: number;
  readonly rows: number;
  readonly holdsVaultKey: boolean;
}

export interface RestoreResult {
  readonly tables: number;
  readonly rows: number;
  readonly backupMigrationHead: string;
}

/** Implemented by part B in src/local/backup/index.ts. `home: null` with `fromEnvironment: true` is the image's use, inside the container. */
export type RunBackup = (
  rt: LocalRuntime,
  opts: { home: PosternHome | null; out: string | "-"; fromEnvironment: boolean },
) => Promise<BackupResult>;
export type RunRestore = (
  rt: LocalRuntime,
  opts: { home: PosternHome; file: string },
) => Promise<RestoreResult>;

/** What `postern status --json` prints. Read by the release proof and by the agent contract. */
export interface StatusReport {
  readonly running: boolean;
  readonly pid: number | null;
  /** The installed package's version. */
  readonly version: string;
  /** The version of the running process, when it differs after an update. */
  readonly runningVersion: string | null;
  /** For example "http://localhost:8787". */
  readonly console: string | null;
  /** For example "http://127.0.0.1:8788/mcp". */
  readonly agent: string | null;
  readonly home: string;
  /** The data folder of the bundled database; null for an own Postgres. */
  readonly data: string | null;
  readonly database: "bundled" | "own";
  /** True when /healthz answered ok; null when not running. */
  readonly healthy: boolean | null;
  readonly autostart: "on" | "off" | "broken";
}
