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
import { LocalRefusal, ensureHome } from "./home.js";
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
  ensureDatabase,
  ensurePassword,
} from "./cluster.js";
import { checkPorts } from "./ports.js";
import { checkVaultKeyAvailable, holdsLiveCredentials } from "./vault-check.js";
import { clearRunState, writeRunState, type Phase, type RunState } from "./runstate.js";
import { realProc, sleep, type ProcDeps } from "./proc.js";
import { existsSync } from "node:fs";

/** One gateway per database, whatever homes or machines point at it. Distinct from the migrator's key. */
export const INSTANCE_LOCK_KEY = 4_242_042_101;
export const MAX_RESTARTS = 3;
export const RESTART_WINDOW_MS = 5 * 60_000;

export interface SupervisorOptions {
  home: PosternHome;
  version: string;
  facts?: PlatformFacts;
  proc?: ProcDeps;
  importer?: ProgramsImporter;
  importGateway?: () => Promise<{ main(opts: MainOptions): Promise<void> }>;
  log?: (line: string) => void;
}

const defaultLog = (line: string): void => {
  process.stderr.write(`[postern] ${line}\n`);
};

async function takeInstanceLock(url: string): Promise<pg.Client | null> {
  const c = new pg.Client({ connectionString: url });
  c.on("error", () => {}); // a database that dies takes this connection with it; the restart path handles that
  await c.connect();
  const r = await c.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [INSTANCE_LOCK_KEY]);
  if (r.rows[0]?.ok) return c;
  await c.end().catch(() => {});
  return null;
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
  let gatewayStarted = false;
  let stopRequested = false;
  let shuttingDown = false;
  let failing = false;

  const early = (): void => {
    if (!gatewayStarted) stopRequested = true; // after main() is up, the gateway's own handler runs the shutdown
  };
  process.on("SIGTERM", early);
  process.on("SIGINT", early);
  // The last resort for an exit that skips the shutdown (an uncaught error): the server is told to stop, the
  // lock goes. A kill -9 of this process skips even this; the next start handles what is left (cluster.ts).
  const atExit = (): void => {
    server?.stopNow();
    lock.release();
    clearRunState(home, process.pid);
  };
  process.on("exit", atExit);

  const cleanUp = async (): Promise<void> => {
    await instance?.end().catch(() => {});
    instance = null;
    await server?.stop();
    lock.release();
    clearRunState(home, process.pid);
  };

  try {
    setPhase("preparing");
    await checkPorts([
      { name: "the Console and admin routes", setting: "REST_PORT", port: state.restPort },
      { name: "the agent edge", setting: "MCP_HTTP_PORT", port: state.mcpPort },
    ]);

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
    }
    if (stopRequested) return (await cleanUp(), 0);

    // Never a key that opens nothing (vault-check.ts): checked before the gateway can make one.
    checkVaultKeyAvailable(home, settings, await holdsLiveCredentials(url));

    instance = await takeInstanceLock(url);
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
      void cleanUp().then(() => resolveDone(failing ? 1 : code));
    };
    gatewayStarted = true;
    const { main } = await (opts.importGateway ?? (() => import("../index.js")))();
    await main({ onExit });

    const stopLoudly = (why: string): void => {
      if (shuttingDown) return;
      failing = true;
      log(`stopping Postern: ${why}`);
      process.kill(process.pid, "SIGTERM");
    };
    if (server) {
      const restarts: number[] = [];
      const srv = server;
      srv.onUnexpectedExit = (code, signal) => {
        if (shuttingDown) return;
        void (async () => {
          log(`the database server stopped by itself (${signal ?? `code ${code}`}); starting it again`);
          setPhase("database-restarting");
          const now = Date.now();
          restarts.push(now);
          while (restarts.length > 0 && restarts[0] < now - RESTART_WINDOW_MS) restarts.shift();
          if (restarts.length > MAX_RESTARTS) {
            return stopLoudly(`the database server stopped ${restarts.length} times in five minutes`);
          }
          await instance?.end().catch(() => {});
          instance = null;
          let lastErr = "";
          for (let attempt = 1; attempt <= 10 && !shuttingDown; attempt++) {
            try {
              await clearLeftOver(home, home.dataDir, ensurePassword(home), proc);
              await srv.start();
              lastErr = "";
              break;
            } catch (err) {
              lastErr = err instanceof Error ? err.message : String(err);
              await sleep(1_000); // a killed server's backends hold its shared memory until they notice
            }
          }
          if (shuttingDown) return;
          if (lastErr) return stopLoudly(`the database server could not be started again: ${lastErr}`);
          instance = await takeInstanceLock(url).catch(() => null);
          if (!instance) return stopLoudly("the database's instance lock could not be taken again");
          setPhase("serving");
          log("the database server runs again");
        })();
      };
    }

    setPhase("serving");
    log(`serving from ${home.root}`);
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
