// `postern run`: the supervisor of one install (design note §2, "Who owns the database process").
//
// ONE PROCESS. It takes the home's lock, starts `postgres` directly as its child (so that it sees the child
// exit), waits until it answers, takes the database's instance lock, sets the gateway's environment and calls
// the gateway's own main() in this same process: the same server as the image, never a second
// implementation. When the gateway's shutdown ends, the supervisor stops the database AFTER the pool has
// closed (the onExit seam of src/index.ts), then the command exits.
//
// WHEN THE DATABASE DIES ALONE, the gateway is not left answering as healthy (plan, acceptance 7): /healthz
// answers 503 while the database is away (it runs `select 1`), the supervisor starts the server again on the
// same socket, and the pool heals itself. A server that keeps dying (more than MAX_RESTARTS in a window), or
// that cannot be started again, stops the whole process loudly, with a non-zero exit.

import pg from "pg";
import type { MainOptions } from "../index.js";
import type { PosternHome } from "./seams.js";
import { LocalRefusal, ensureHome, homeInternals } from "./home.js";
import { acquireLock } from "./lock.js";
import { platformFacts, preflight, type PlatformFacts } from "./preflight.js";
import { locatePrograms, type ProgramsImporter } from "./programs.js";
import {
  inheritedEnv,
  readSettings,
  writeSettingsTemplate,
  gatewayEnv,
  restPort,
  mcpPort,
} from "./settings.js";
import {
  BundledServer,
  bundledUrl,
  checkDataDirMajor,
  checkSocketPath,
  clearLeftOver,
  clearRestoreLeftOver,
  createDataDir,
  postmasterShmId,
  ensureDatabase,
  ensurePassword,
} from "./cluster.js";
import { checkPorts } from "./ports.js";
import { checkVaultKeyAvailable, holdsLiveCredentials } from "./vault-check.js";
import { clearRunState, writeRunState, type Phase, type RunState } from "./runstate.js";
import { LOG_CHECK_MS, boundLogs } from "./logs.js";
import { realProc, sharedMemoryAttached, sleep, type ProcDeps } from "./proc.js";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** One gateway per database, whatever homes or machines point at it. Distinct from the migrator's key. */
export const INSTANCE_LOCK_KEY = 4_242_042_101;
export const MAX_RESTARTS = 3;
/** Attempts to start the server again after one death, with a doubling pause (1 s, 2 s). */
export const START_ATTEMPTS = 3;
const BACKENDS_WAIT_MS = 10 * 60_000;
const LOCK_WATCH_MS = 5_000;
export const RESTART_WINDOW_MS = 5 * 60_000;

export interface SupervisorOptions {
  home: PosternHome;
  version: string;
  facts?: PlatformFacts;
  proc?: ProcDeps;
  importer?: ProgramsImporter;
  importGateway?: () => Promise<{ main(opts: MainOptions): Promise<void> }>;
  log?: (line: string) => void;
  /** Run by a service manager (the login entry sets POSTERN_SERVICE=1): a stop asked for exits 0. */
  service?: boolean;
  /**
   * Called once, when the install serves: after every refusal, so that a refusal's "Nothing was changed" stays
   * true. The login entry's update runs here (commands.ts run). A fault in it never stops the install.
   */
  onServing?: () => void;
  /** How often the logs' bound is checked while the install runs (LOG_CHECK_MS). A test seam. */
  logCheckMs?: number;
}

const defaultLog = (line: string): void => {
  process.stderr.write(`[postern] ${line}\n`);
};

/**
 * Take the instance lock on a session of its own. `onLost` is called when that session ends or fails: the lock
 * ends with it (a database that ended every session, a person's own Postgres that restarted), and the watch in
 * runSupervisor takes it again, or stops loudly.
 */
async function takeInstanceLock(url: string, onLost: () => void = () => {}): Promise<pg.Client | null> {
  // A bound on every statement of this session: a half-open session to a person's own Postgres elsewhere would
  // otherwise stall the watch's `select 1` (and with it the watch) until TCP gives up.
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000, query_timeout: 5_000 });
  c.on("error", onLost);
  c.on("end", onLost);
  await c.connect();
  const r = await c.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [INSTANCE_LOCK_KEY]);
  if (r.rows[0]?.ok) return c;
  await c.end().catch(() => {});
  return null;
}

/** Wait for a person's own Postgres to accept a connection, as the gateway itself waits (src/db.ts). */
async function waitForDatabase(url: string, log: (line: string) => void): Promise<void> {
  let where = "the database";
  try {
    const u = new URL(url);
    where = `the database at ${u.hostname || "?"}:${u.port || "5432"}`;
  } catch {
    // an address that does not parse fails at the connect below, with the driver's own words
  }
  for (let attempt = 0; ; attempt++) {
    const c = new pg.Client({ connectionString: url });
    c.on("error", () => {});
    try {
      await c.connect();
      await c.end();
      return;
    } catch (err) {
      await c.end().catch(() => {});
      if (attempt === 29) throw err;
      if (attempt === 0 || (attempt + 1) % 5 === 0) {
        const why = (err instanceof Error ? err.message : String(err)).replace(
          /\/\/[^/@\s]*:[^/@\s]*@/g,
          "//***:***@",
        );
        log(`waiting for ${where} (attempt ${attempt + 1}/30): ${why}`);
      }
      await sleep(Math.min(250 * 2 ** attempt, 5_000));
    }
  }
}

let streamsQuiet = false;
/**
 * After a hangup the terminal is gone, and a write to it fails (EIO, EPIPE). An `error` of stdout or stderr that
 * nobody listens to ends the process, half way through its drain, with the database still running. A lost log
 * line is the lesser harm, so a write that fails is dropped. Once per process.
 */
function quietWhenTheTerminalGoes(): void {
  if (streamsQuiet) return;
  streamsQuiet = true;
  const drop = (): void => {};
  process.stdout.on("error", drop);
  process.stderr.on("error", drop);
}

/** Where a start that a service manager made, and that was refused, leaves its reason for `status`. */
export function refusalFile(home: PosternHome): string {
  return path.join(home.socketDir, "refused.txt");
}

export function recordRefusal(home: PosternHome, message: string): void {
  try {
    if (existsSync(home.socketDir))
      writeFileSync(refusalFile(home), `${new Date().toISOString()}\n${message}\n`, { mode: 0o600 });
  } catch {
    // the reason is in the log as well
  }
}

function clearRefusal(home: PosternHome): void {
  rmSync(refusalFile(home), { force: true });
}

/** Run the install in the foreground until it stops. Resolves with the process's exit code. */
export async function runSupervisor(opts: SupervisorOptions): Promise<number> {
  const { home, version } = opts;
  const facts = opts.facts ?? platformFacts();
  const proc = opts.proc ?? realProc;
  const log = opts.log ?? defaultLog;

  // A process loaded with the shell's NODE_OPTIONS already runs code that nobody asked for; refuse to go on.
  // `start` never passes it (settings.ts, INHERITED_KEYS); a person who types `postern run` with it set is told.
  if (process.env.NODE_OPTIONS) {
    throw new LocalRefusal(
      "postern run does not run with NODE_OPTIONS set: it would load code into the gateway. Unset it, or use " +
        "postern start. Nothing was changed.",
    );
  }
  process.umask(0o077);
  // Only what a process needs to run, before the first database client (the PG variables) and long before
  // the gateway (settings.ts, INHERITED_KEYS).
  const kept = inheritedEnv(process.env);
  for (const k of Object.keys(process.env)) if (!(k in kept)) delete process.env[k];

  // Refusals first, before anything is created (acceptance 19).
  const firstSettings = readSettings(home);
  const bundled = firstSettings.databaseUrl === null;
  preflight(facts, { bundled });
  if (bundled) checkSocketPath(home);

  ensureHome(home);
  writeSettingsTemplate(home);
  const settings = readSettings(home);

  const got = acquireLock(home, "run", version, proc);
  if ("heldBy" in got) {
    log(
      `Postern already runs on ${home.root} (pid ${got.heldBy.pid}, ${got.heldBy.role}). Nothing was changed.`,
    );
    return 0;
  }
  const lock = got.lock;
  // The home's two logs stay within their bound (logs.ts): now, before this run's first line, and while it runs.
  const logs = [homeInternals(home).supervisorLog, homeInternals(home).serverLog];
  boundLogs(logs);
  const logWatch = setInterval(() => boundLogs(logs), opts.logCheckMs ?? LOG_CHECK_MS);
  logWatch.unref();
  const state: RunState = {
    pid: process.pid,
    version,
    phase: "preparing",
    restPort: restPort(settings),
    mcpPort: mcpPort(settings),
    database: bundled ? "bundled" : "own",
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  const setPhase = (phase: Phase): void => {
    state.phase = phase;
    state.updatedAt = Date.now();
    writeRunState(home, state);
  };

  let server: BundledServer | null = null;
  let instance: pg.Client | null = null;
  let gatewayReady = false;
  let stopRequested = false;
  let shuttingDown = false;
  let failing = false;

  // Until the gateway's main() has returned, the gateway has no signal handler of its own (src/index.ts
  // installs it last): a SIGTERM or SIGINT here is kept, and raised again the moment main() returns, so that
  // no signal is lost in the boot. After that the gateway's handler runs the shutdown and this one is idle.
  const early = (): void => {
    if (!gatewayReady) stopRequested = true;
  };
  process.on("SIGTERM", early);
  process.on("SIGINT", early);
  // A HANGUP IS A STOP (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 3). A foreground run
  // whose terminal closes gets SIGHUP, and Node's default for it ends the process at once, with no exit
  // handler: the gateway did not drain, and the database, in its own process group, kept running. So it is
  // kept as a SIGTERM is before the boot ends, and is a SIGTERM to this process after it: the one shutdown path.
  process.on("SIGHUP", () => {
    if (!gatewayReady) stopRequested = true;
    else process.kill(process.pid, "SIGTERM");
  });
  quietWhenTheTerminalGoes();
  // The last resort for an exit that skips the shutdown (an uncaught error): the server is told to stop, the
  // lock goes. A kill -9 of this process skips even this; the next start handles what is left (cluster.ts).
  const atExit = (): void => {
    server?.stopNow();
    lock.release();
    clearRunState(home, process.pid);
  };
  process.on("exit", atExit);

  let lockWatch: NodeJS.Timeout | null = null;
  const cleanUp = async (): Promise<void> => {
    if (lockWatch) clearInterval(lockWatch);
    clearInterval(logWatch);
    await instance?.end().catch(() => {});
    instance = null;
    if (server) {
      await server.stop();
      log("the database server is stopped");
    }
    lock.release();
    clearRunState(home, process.pid);
  };

  try {
    setPhase("preparing");
    await checkPorts(
      [
        { name: "the Console and admin routes", setting: "REST_PORT", port: state.restPort },
        { name: "the agent edge", setting: "MCP_HTTP_PORT", port: state.mcpPort },
      ],
      home.settingsFile,
    );

    let url: string;
    if (bundled) {
      const programs = await locatePrograms(facts, home, opts.importer);
      const password = ensurePassword(home);
      if (await clearRestoreLeftOver(home, proc))
        log("a restore that did not finish had left its staging folder; it was removed");
      if (existsSync(home.dataDir)) {
        checkDataDirMajor(home.dataDir);
        const left = await clearLeftOver(home, home.dataDir, password, proc);
        if (left !== "none") log(`a database server left by an earlier run was handled (${left})`);
      } else {
        setPhase("creating-database");
        await createDataDir(programs, home, home.dataDir);
      }
      if (stopRequested) return (await cleanUp(), 0);
      setPhase("starting-database");
      server = new BundledServer(programs, home, home.dataDir, password);
      await server.start();
      await ensureDatabase(home, password);
      url = bundledUrl(home, password);
    } else {
      url = settings.databaseUrl as string;
      await waitForDatabase(url, log); // as the gateway waits for its database (src/db.ts awaitDbReady)
    }
    if (stopRequested) return (await cleanUp(), 0);

    // Never a key that opens nothing (vault-check.ts): checked before the gateway can make one.
    checkVaultKeyAvailable(home, settings, await holdsLiveCredentials(url));

    // ONE GATEWAY PER DATABASE STAYS TRUE (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 6).
    // The lock lives in one session. When that session ends while the database stays up (a backend that crashed
    // makes the server end every session; a person's own Postgres restarts), the lock is gone, and nothing used
    // to notice. Now its loss is marked, and the watch below takes it again or stops loudly.
    let instanceLost = false;
    const takeInstance = async (): Promise<pg.Client | null> => {
      const taken: { c: pg.Client | null } = { c: null };
      taken.c = await takeInstanceLock(url, () => {
        if (taken.c !== null && instance === taken.c) instanceLost = true;
      });
      return taken.c;
    };
    instance = await takeInstance();
    if (!instance) {
      throw new LocalRefusal(
        "Another Postern gateway already serves this database (it holds the database's instance lock). Two " +
          "would poll every source twice. Nothing was changed.",
      );
    }

    // The gateway's environment: settings.env only, never the shell (settings.ts).
    const env = gatewayEnv(process.env, settings, { databaseUrl: url, vaultKeyFile: home.vaultKeyFile });
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);

    // Fail closed if the gateway's configuration was read before this point: src/config.ts reads the
    // environment once, when it is first imported, and a stale read would point the gateway at the shell's
    // database or a vault key in the working folder. Nothing has connected yet.
    const { config } = await import("../config.js");
    if (config.databaseUrl !== url || config.secretsKeyPath !== home.vaultKeyFile) {
      throw new Error(
        "internal: the gateway's configuration was loaded before the command set it; refusing to start it",
      );
    }

    setPhase("starting-gateway");
    let resolveDone!: (code: number) => void;
    const done = new Promise<number>((r) => (resolveDone = r));
    const onExit = (code: number): void => {
      shuttingDown = true;
      setPhase("stopping");
      // Under a service manager, a stop that was asked for ends in a state it does not restart, also when the
      // shutdown ran out of time; only a failure (the database gave up) is a failure.
      void cleanUp().then(() => resolveDone(failing ? 1 : opts.service ? 0 : code));
    };
    const { main } = await (opts.importGateway ?? (() => import("../index.js")))();
    await main({ onExit });
    gatewayReady = true;

    const stopLoudly = (why: string): void => {
      if (shuttingDown) return;
      failing = true;
      log(`stopping Postern: ${why}`);
      process.kill(process.pid, "SIGTERM");
    };
    let restarting = false;
    // The instance lock's watch (see "ONE GATEWAY PER DATABASE" above), on the home lock's tick: a session that
    // is lost, or that no longer answers, is replaced, and the lock taken again on the new one. Held by another
    // session meanwhile: another gateway serves this database, so this one stops loudly. The database away: it
    // tries again at the next tick, and does not stop (/healthz answers 503 meanwhile).
    let retaking = false;
    let saidLost = false;
    const keepInstance = async (): Promise<void> => {
      if (shuttingDown || restarting || retaking) return;
      retaking = true;
      try {
        if (instance && !instanceLost) {
          try {
            await instance.query("select 1");
            return;
          } catch {
            instanceLost = true;
          }
        }
        if (!saidLost) {
          log("the database ended the session that holds its instance lock; taking the lock again");
          saidLost = true;
        }
        const old = instance;
        instance = null;
        void old?.end().catch(() => {}); // not awaited: a half-open session may never answer its end
        let next: pg.Client | null;
        try {
          next = await takeInstance();
        } catch {
          return; // the database is away: the next tick tries again
        }
        if (shuttingDown || restarting) {
          await next?.end().catch(() => {});
          return;
        }
        if (!next) return stopLoudly("another Postern gateway took this database's instance lock");
        instance = next;
        instanceLost = false;
        saidLost = false;
        log("the database's instance lock is held again");
      } finally {
        retaking = false;
      }
    };
    if (server) {
      const deaths: number[] = [];
      const srv = server;
      // ONE restart at a time. A death is a server that was serving and stopped; a start that fails is an
      // attempt of the same restart, never a new death (BundledServer reports deaths of a serving server only).
      srv.onUnexpectedExit = (code, signal) => {
        if (shuttingDown || restarting) return;
        restarting = true;
        void bringBack(code, signal).finally(() => (restarting = false));
      };
      const bringBack = async (code: number | null, signal: NodeJS.Signals | null): Promise<void> => {
        log(`the database server stopped by itself (${signal ?? `code ${code}`}); starting it again`);
        setPhase("database-restarting");
        const now = Date.now();
        deaths.push(now);
        while (deaths.length > 0 && deaths[0] < now - RESTART_WINDOW_MS) deaths.shift();
        if (deaths.length > MAX_RESTARTS) {
          return stopLoudly(`the database server stopped ${deaths.length} times in five minutes`);
        }
        await instance?.end().catch(() => {});
        instance = null;
        // The killed server's own processes keep its shared memory attached until they notice and exit (a
        // backend in a long query can take as long as its query), and a new server refuses to start before.
        // So: wait for them, by what the system says, not by a guessed time.
        const shm = postmasterShmId(home.dataDir);
        if (shm !== null) {
          const until = Date.now() + BACKENDS_WAIT_MS;
          let said = Date.now();
          while (!shuttingDown && (sharedMemoryAttached(shm) ?? 0) > 0) {
            if (Date.now() > until)
              return stopLoudly("the old database processes did not end within ten minutes");
            if (Date.now() - said > 30_000) {
              log("waiting for the old database processes to end");
              said = Date.now();
            }
            await sleep(200);
          }
        }
        let lastErr = "";
        for (let attempt = 0; attempt < START_ATTEMPTS && !shuttingDown; attempt++) {
          if (attempt > 0) await sleep(1_000 * 2 ** (attempt - 1));
          try {
            await clearLeftOver(home, home.dataDir, ensurePassword(home), proc);
            await srv.start();
            lastErr = "";
            break;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
        if (shuttingDown) return;
        if (lastErr) return stopLoudly(`the database server could not be started again: ${lastErr}`);
        instance = await takeInstance().catch(() => null);
        instanceLost = false;
        if (!instance) return stopLoudly("the database's instance lock could not be taken again");
        setPhase("serving");
        log("the database server runs again");
      };
    }

    // The lock is this supervisor's for its whole life; if it is not any more, two could serve one home.
    lockWatch = setInterval(() => {
      if (!lock.stillHeld()) return stopLoudly("the home's lock is no longer this supervisor's");
      void keepInstance();
    }, LOCK_WATCH_MS);
    lockWatch.unref();

    setPhase("serving");
    clearRefusal(home);
    log(`serving from ${home.root}`);
    try {
      opts.onServing?.();
    } catch {
      // the caller says what failed; the install serves all the same
    }
    if (stopRequested) process.kill(process.pid, "SIGTERM");
    return await done;
  } catch (err) {
    await cleanUp();
    process.removeListener("exit", atExit);
    if (err instanceof LocalRefusal) throw err;
    log(`Postern did not start: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
