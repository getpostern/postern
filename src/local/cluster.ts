// The database that Postern starts (ADR 0048 §4, §5; design note §2 "The cluster" and "Who owns the database
// process"). It listens on no network address, also not on loopback: a socket in the home's run folder, mode
// 0700, and a random password. It runs on UTC, as the image's Postgres does: initdb otherwise copies the
// machine's time zone, and the same SQL then answered one hour off across a change of daylight saving
// (design note, probe 1). On Linux its dynamic shared memory is a file in the data folder, so that systemd's
// RemoveIPC has nothing of it to remove at logout.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  statSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import pg from "pg";
import type { PosternHome } from "./seams.js";
import { LocalRefusal, homeInternals } from "./home.js";
import type { DbPrograms } from "./programs.js";
import { parentPid, realProc, signalUntilGone, sleep, type ProcDeps } from "./proc.js";

/** The number in the socket's name. There is no TCP port: listen_addresses is empty. */
export const SOCKET_PORT = 54321;
export const DB_NAME = "pci";
export const DB_ROLE = "pci";
/** The Postgres major of the pinned programs, and of the image's `postgres:16`. */
export const PG_MAJOR = "16";
/** Unix socket paths longer than this are refused by the kernel (107 bytes on Linux, 103 on macOS). */
const SOCKET_PATH_MAX = 103;

export function socketFile(home: PosternHome): string {
  return path.join(home.socketDir, `.s.PGSQL.${SOCKET_PORT}`);
}

/** Refuse, before anything is created, a home whose socket path the kernel would not take. */
export function checkSocketPath(home: PosternHome): void {
  const bytes = Buffer.byteLength(socketFile(home));
  if (bytes > SOCKET_PATH_MAX) {
    throw new LocalRefusal(
      `The home folder ${home.root} is too deep: the database's socket would be ${bytes} bytes long, and ` +
        `the system takes at most ${SOCKET_PATH_MAX}. Choose a shorter home with --home or POSTERN_HOME. ` +
        `Nothing was changed.`,
    );
  }
  if (/[",]/.test(home.socketDir)) {
    throw new LocalRefusal(
      `The home folder path may not hold a comma or a double quote. Nothing was changed.`,
    );
  }
}

/** The database password, made once (32 random bytes, hex) and kept 0600 in the home. Never printed. */
export function ensurePassword(home: PosternHome): string {
  const file = homeInternals(home).passwordFile;
  if (!existsSync(file)) {
    try {
      writeFileSync(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  return readFileSync(file, "utf8").trim();
}

/** The address the gateway is given. The password is hex, so it needs no escaping in a URL. */
export function bundledUrl(home: PosternHome, password: string): string {
  return `postgres://${DB_ROLE}:${password}@localhost:${SOCKET_PORT}/${DB_NAME}?host=${encodeURIComponent(home.socketDir)}`;
}

export function clientFor(home: PosternHome, password: string, database = DB_NAME): pg.Client {
  return new pg.Client({
    host: home.socketDir,
    port: SOCKET_PORT,
    user: DB_ROLE,
    password,
    database,
    connectionTimeoutMillis: 3_000,
    ssl: false, // a Unix socket; and an inherited PGSSLMODE must not change that
  });
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }, (err, _stdout, stderr) => {
      if (err)
        reject(
          new Error(
            `${path.basename(file)} failed: ${String(stderr).trim().split("\n").slice(-3).join(" ")}`,
          ),
        );
      else resolve();
    });
  });
}

/**
 * Create a new data folder at `target`, which must not exist: initdb writes into a staging folder beside it,
 * which is renamed into place only when complete. A crash leaves a staging folder, never a half data folder,
 * and the staging folder is removed at the next try. An existing data folder is never touched.
 */
export async function createDataDir(programs: DbPrograms, home: PosternHome, target: string): Promise<void> {
  if (existsSync(target)) throw new Error(`refusing to create a data folder over ${target}`);
  const staging = `${target}.initdb`;
  rmSync(staging, { recursive: true, force: true });
  ensurePassword(home);
  await run(
    programs.initdb,
    [
      "-D",
      staging,
      "-U",
      DB_ROLE,
      "--auth=scram-sha-256",
      `--pwfile=${homeInternals(home).passwordFile}`,
      "-E",
      "UTF8",
      "--locale-provider=icu",
      "--icu-locale=und",
      "--locale=C",
    ],
    programs.env,
  );
  renameSync(staging, target);
}

/** The data folder of an existing install must be of this Postgres major; it is never changed if not. */
export function checkDataDirMajor(dataDir: string): void {
  const file = path.join(dataDir, "PG_VERSION");
  const major = existsSync(file) ? readFileSync(file, "utf8").trim() : null;
  if (major !== PG_MAJOR) {
    throw new LocalRefusal(
      major === null
        ? `${dataDir} exists but is not a Postgres data folder (it has no PG_VERSION). Postern does not touch ` +
            `it. Move it away, or restore a backup into a new home. Nothing was changed.`
        : `${dataDir} was made by Postgres ${major}, and this Postern brings Postgres ${PG_MAJOR}. A data folder ` +
            `belongs to one Postgres major, so Postern does not touch it. Use the Postern version that made it, ` +
            `or move with a backup. Nothing was changed.`,
    );
  }
}

type Answer =
  | { kind: "postmaster"; pid: number }
  | { kind: "starting" }
  | { kind: "none" }
  | { kind: "other"; why: string };

/**
 * Ask whatever answers on this home's socket which postmaster it is. A server that answers there with this
 * home's password is the postmaster that forked the backend serving the question: the backend's parent.
 */
async function askSocket(home: PosternHome, password: string): Promise<Answer> {
  if (!existsSync(socketFile(home))) return { kind: "none" };
  const c = clientFor(home, password, "postgres");
  c.on("error", () => {});
  try {
    await c.connect();
  } catch (err) {
    const e = err as { code?: string; message?: string };
    if (e.code === "57P03") return { kind: "starting" };
    if (e.code === "ECONNREFUSED" || e.code === "ENOENT") return { kind: "none" };
    return { kind: "other", why: e.message ?? String(err) };
  }
  try {
    const r = await c.query<{ pid: number }>("select pg_backend_pid() as pid");
    const parent = parentPid(r.rows[0].pid);
    return parent === null
      ? { kind: "other", why: "its process could not be read" }
      : { kind: "postmaster", pid: parent };
  } finally {
    await c.end().catch(() => {});
  }
}

function lockFilePid(file: string): number | null {
  try {
    const n = Number(readFileSync(file, "utf8").split("\n")[0].trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Two paths that name the same folder (one inode), whatever their spelling (a link, another case). */
function sameFolder(a: string, b: string): boolean {
  try {
    const x = statSync(a);
    const y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/**
 * Is this the command line of a Postgres server of `dataDir`? Our servers are started as
 * `postgres -D <data folder> -p …` (BundledServer.args), so the folder is what stands between "-D " and
 * " -p "; it is compared by identity, not by spelling.
 */
function isServerOf(cmd: string | null, dataDir: string): boolean {
  if (cmd === null || !/(^|\/)postgres\s+-D\s/.test(cmd)) return false;
  const m = /\s-D\s(.+?)\s-p\s/.exec(cmd);
  return m !== null && sameFolder(m[1], dataDir);
}

/** The pid of a live Postern supervisor that is the parent of `pid`, if there is one. */
function supervisingParent(pid: number, proc: ProcDeps): number | null {
  const parent = parentPid(pid);
  if (parent === null || parent <= 1 || !proc.isAlive(parent)) return null;
  const cmd = proc.commandLine(parent);
  return cmd !== null && /(^|\s)run(\s|$)/.test(cmd) ? parent : null;
}

/** A server that a live supervisor runs is never a left-over: it is never signalled from here. */
function refuseIfSupervised(pid: number, proc: ProcDeps): void {
  const parent = supervisingParent(pid, proc);
  if (parent !== null) {
    throw new LocalRefusal(
      `This home's database server (pid ${pid}) is run by a live Postern supervisor (pid ${parent}). Postern ` +
        `does not stop it from here: use postern stop. Nothing was changed.`,
    );
  }
}

/** Stop a server of `dataDir`: fast shutdown, then immediate. Its command line is checked before each signal. */
function stopVerified(
  pid: number,
  dataDir: string,
  proc: ProcDeps = realProc,
  waits = { fast: 30_000, immediate: 10_000 },
): Promise<boolean> {
  return signalUntilGone(
    pid,
    [
      { signal: "SIGINT", waitMs: waits.fast }, // fast shutdown
      { signal: "SIGQUIT", waitMs: waits.immediate }, // immediate shutdown; the next start recovers
    ],
    () => isServerOf(proc.commandLine(pid), dataDir),
  );
}

export type LeftOver = "none" | "stale-removed" | "left-over-stopped";

/**
 * Make the data folder startable after a hard kill or a reboot (plan, acceptance 7). Called only while this
 * home's lock is held, so no supervisor of this home owns a server now.
 *
 *  - A server that answers on this home's socket and whose backend's parent is the pid of postmaster.pid is a
 *    left-over of this install: it is stopped (SIGINT to that verified pid).
 *  - A server of this data folder that does not answer yet (by its command line) is waited for, then stopped.
 *  - Otherwise postmaster.pid is stale (its pid is dead, or now belongs to another program) and is removed,
 *    with the socket's lock file. Postgres itself would refuse to start over a lock whose pid is alive.
 *  A pid is never signalled until it is verified.
 */
export async function clearLeftOver(
  home: PosternHome,
  dataDir: string,
  password: string,
  proc: ProcDeps = realProc,
): Promise<LeftOver> {
  const pidFile = path.join(dataDir, "postmaster.pid");
  const socketLock = `${socketFile(home)}.lock`;
  const removeStaleSocketLock = (): void => {
    const pid = lockFilePid(socketLock);
    if (pid !== null && isServerOf(proc.commandLine(pid), dataDir)) return;
    rmSync(socketLock, { force: true });
  };
  const filePid = lockFilePid(pidFile);
  if (filePid === null) {
    if (existsSync(pidFile)) {
      // A lock file that cannot be read says nothing; whatever answers on the socket does.
      const answer = await askSocket(home, password);
      if (answer.kind !== "none") {
        throw new LocalRefusal(
          `The data folder's lock file cannot be read, and a database server answers on this home's socket. ` +
            `Postern does not guess what it is. Nothing was changed.`,
        );
      }
      unlinkSync(pidFile);
    }
    removeStaleSocketLock();
    return "none";
  }
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    const answer = await askSocket(home, password);
    if (answer.kind === "postmaster") {
      if (answer.pid !== filePid) {
        throw new LocalRefusal(
          `A database server answers on this home's socket (pid ${answer.pid}), but the data folder's lock names ` +
            `pid ${filePid}. Postern does not guess which to stop. Nothing was changed.`,
        );
      }
      refuseIfSupervised(filePid, proc);
      if (!(await stopVerified(filePid, dataDir, proc))) {
        throw new LocalRefusal(
          `The database server left over by an earlier run (pid ${filePid}) does not stop.`,
        );
      }
      return "left-over-stopped";
    }
    if (answer.kind === "other") {
      throw new LocalRefusal(
        `Something answers on this home's database socket and could not be verified (${answer.why}). ` +
          `Nothing was changed.`,
      );
    }
    const ours = proc.isAlive(filePid) && isServerOf(proc.commandLine(filePid), dataDir);
    if (!ours) {
      rmSync(pidFile, { force: true });
      removeStaleSocketLock();
      return "stale-removed";
    }
    await sleep(250); // ours, starting or recovering: wait for it to answer
  }
  // A server of this data folder (verified by its command line) that never answered.
  refuseIfSupervised(filePid, proc);
  if (!(await stopVerified(filePid, dataDir, proc))) {
    throw new LocalRefusal(`The database server left over by an earlier run (pid ${filePid}) does not stop.`);
  }
  rmSync(pidFile, { force: true });
  removeStaleSocketLock();
  return "left-over-stopped";
}

/**
 * A restore killed hard leaves its staging data folder (homeInternals.restoreDataDir), and may leave its
 * server running on this home's socket. Called only while this home's lock is held, so no restore runs now:
 * the server is stopped once its command line shows that data folder, and the folder goes. True when there
 * was one.
 */
export async function clearRestoreLeftOver(home: PosternHome, proc: ProcDeps = realProc): Promise<boolean> {
  const staging = homeInternals(home).restoreDataDir;
  const dirs = [staging, `${staging}.initdb`].filter((d) => existsSync(d));
  for (const dir of dirs) {
    const pid = lockFilePid(path.join(dir, "postmaster.pid"));
    if (pid !== null && proc.isAlive(pid) && isServerOf(proc.commandLine(pid), dir)) {
      if (!(await stopVerified(pid, dir, proc))) {
        throw new LocalRefusal(`The database server of an unfinished restore (pid ${pid}) does not stop.`);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return dirs.length > 0;
}

/** The System V shared memory id that a postmaster wrote on line 7 of postmaster.pid; null when there is none. */
export function postmasterShmId(dataDir: string): number | null {
  try {
    const line = readFileSync(path.join(dataDir, "postmaster.pid"), "utf8").split("\n")[6] ?? "";
    const id = Number(line.trim().split(/\s+/)[1]);
    return Number.isInteger(id) && id >= 0 ? id : null;
  } catch {
    return null;
  }
}

/** How long a stop waits for a fast shutdown, then for an immediate one, before it kills the server. */
export const SERVER_STOP_WAITS_MS = { fast: 20_000, immediate: 5_000 } as const;

/** The database server of one data folder, as a child of this process. */
export class BundledServer {
  private child: ChildProcess | null = null;
  private stopping = false;
  /** Called when the server exits while nobody asked it to stop. */
  onUnexpectedExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;

  constructor(
    readonly programs: DbPrograms,
    readonly home: PosternHome,
    readonly dataDir: string,
    readonly password: string,
  ) {}

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  args(): string[] {
    const a = [
      "-D",
      this.dataDir,
      "-p",
      String(SOCKET_PORT),
      "-c",
      "listen_addresses=",
      "-c",
      `unix_socket_directories="${this.home.socketDir}"`,
      "-c",
      "unix_socket_permissions=0700",
      "-c",
      "timezone=UTC",
      "-c",
      "log_timezone=UTC",
    ];
    if (process.platform === "linux") a.push("-c", "dynamic_shared_memory_type=mmap");
    // A COMMIT THAT WAS ACKNOWLEDGED SURVIVES A POWER CUT (docs/specs/the-npm-install-behaves-as-the-container-
    // did.md, item 10). On macOS the default (`open_datasync`) and `fsync` do not empty the drive's cache; only
    // F_FULLFSYNC does, and Postgres uses it for the write-ahead log and for the data files at a checkpoint when
    // this is set. Measured on the bundled server: a commit takes about 4.4 ms instead of 0.05 ms (which never
    // waited for the disk), and 50,000 rows in batches of 200, as the sync runner writes them, take about 2.3 s
    // instead of 0.6 s. On Linux `fdatasync` already empties the cache, so nothing changes there.
    if (process.platform === "darwin") a.push("-c", "wal_sync_method=fsync_writethrough");
    return a;
  }

  /** Start the server and wait until it answers. Rejects (and leaves nothing running) when it does not. */
  async start(timeoutMs = 60_000): Promise<void> {
    if (this.child) return;
    this.stopping = false;
    const out = openSync(homeInternals(this.home).serverLog, "a", 0o600);
    let exited: string | null = null;
    // Its own process group: a Ctrl-C at a terminal reaches this supervisor, which stops the gateway first
    // and the server after it, never the server under a gateway that still writes.
    const child = spawn(this.programs.postgres, this.args(), {
      env: this.programs.env,
      stdio: ["ignore", out, out],
      detached: true,
    });
    closeSync(out);
    this.child = child;
    let ready = false;
    child.once("exit", (code, signal) => {
      exited = `code ${code ?? "none"}, signal ${signal ?? "none"}`;
      if (this.child === child) this.child = null;
      // Only a server that was serving can die. One that fails while it starts is a failed start: start()
      // rejects for it, and the caller decides; it is never a new death (it once fed a second restart loop).
      if (ready && !this.stopping) this.onUnexpectedExit?.(code, signal);
    });
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (exited !== null)
        throw new Error(
          `the database server stopped while starting (${exited}); see ${homeInternals(this.home).serverLog}`,
        );
      const c = clientFor(this.home, this.password, "postgres");
      c.on("error", () => {});
      try {
        await c.connect();
        await c.end();
        ready = true;
        return;
      } catch {
        await c.end().catch(() => {});
      }
      if (Date.now() > until) {
        await this.stop();
        throw new Error(
          `the database server did not answer within ${timeoutMs / 1000} s; see ${homeInternals(this.home).serverLog}`,
        );
      }
      await sleep(100);
    }
  }

  /** Stop the server: fast shutdown, then immediate, then a kill. Idempotent. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      return;
    }
    this.stopping = true;
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const within = (ms: number) => Promise.race([gone.then(() => true), sleep(ms).then(() => false)]);
    child.kill("SIGINT");
    if (!(await within(SERVER_STOP_WAITS_MS.fast))) {
      child.kill("SIGQUIT");
      if (!(await within(SERVER_STOP_WAITS_MS.immediate))) {
        child.kill("SIGKILL");
        await gone;
      }
    }
    this.child = null;
  }

  /** Signal the server to stop, synchronously: for the last moment of a process that is exiting. */
  stopNow(): void {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      this.stopping = true;
      try {
        this.child.kill("SIGINT");
      } catch {
        // gone
      }
    }
  }
}

/** Create the install's database when it does not exist. Never over an existing one. */
export async function ensureDatabase(home: PosternHome, password: string): Promise<boolean> {
  const c = clientFor(home, password, "postgres");
  await c.connect();
  try {
    const r = await c.query("select 1 from pg_database where datname = $1", [DB_NAME]);
    if (r.rowCount) return false;
    await c.query(`create database ${DB_NAME} owner ${DB_ROLE}`);
    return true;
  } finally {
    await c.end();
  }
}
