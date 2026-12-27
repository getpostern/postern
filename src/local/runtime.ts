// The LocalRuntime of the frozen seam (src/local/seams.ts): what the backup part needs from an install.

import { existsSync, renameSync, rmSync } from "node:fs";
import pg from "pg";
import type { FreshStore, LocalRuntime, MaintenanceStore, PosternHome } from "./seams.js";
import { LocalRefusal, ensureHome, homeInternals, resolveHome } from "./home.js";
import { acquireLock, lockHolder, type HeldLock } from "./lock.js";
import { platformFacts, preflight } from "./preflight.js";
import { locatePrograms } from "./programs.js";
import { readSettings } from "./settings.js";
import {
  BundledServer,
  checkDataDirMajor,
  checkSocketPath,
  clearLeftOver,
  clearRestoreLeftOver,
  clientFor,
  createDataDir,
  ensureDatabase,
  ensurePassword,
} from "./cluster.js";
import { packageVersion } from "./version.js";

function busy(home: PosternHome, role: string): LocalRefusal {
  return new LocalRefusal(
    role === "run"
      ? `Postern runs on ${home.root}. Stop it first: postern stop. Nothing was changed.`
      : `Another Postern command (${role}) works on ${home.root} now. Try again when it ends. Nothing was changed.`,
  );
}

async function startMaintenanceServer(
  home: PosternHome,
  dataDir: string,
  password: string,
): Promise<BundledServer> {
  const programs = await locatePrograms(platformFacts(), home);
  await clearLeftOver(home, dataDir, password);
  const server = new BundledServer(programs, home, dataDir, password);
  await server.start();
  return server;
}

async function connected(c: pg.Client): Promise<pg.Client> {
  await c.connect();
  return c;
}

export const localRuntime: LocalRuntime = {
  resolveHome: (opts) => resolveHome(opts),
  readSettings: (home) => readSettings(home),

  async openForBackup(home: PosternHome): Promise<MaintenanceStore> {
    const settings = readSettings(home);
    if (settings.databaseUrl !== null) {
      const url = settings.databaseUrl;
      return {
        kind: "own",
        connect: () => connected(new pg.Client({ connectionString: url })),
        close: async () => {},
      };
    }
    if (!existsSync(home.dataDir)) {
      throw new LocalRefusal(`There is no Postern database in ${home.root}. Nothing was changed.`);
    }
    preflight(platformFacts(), { bundled: true });
    checkDataDirMajor(home.dataDir);
    const password = ensurePassword(home);
    const holder = lockHolder(home);
    if (holder?.role === "run") {
      // Postern runs: read through its own server, which stays up.
      return { kind: "bundled", connect: () => connected(clientFor(home, password)), close: async () => {} };
    }
    if (holder) throw busy(home, holder.role);
    const got = acquireLock(home, "backup", packageVersion());
    if ("heldBy" in got) throw busy(home, got.heldBy.role);
    const lock: HeldLock = got.lock;
    let server: BundledServer;
    try {
      await clearRestoreLeftOver(home); // its server would hold this home's socket
      server = await startMaintenanceServer(home, home.dataDir, password);
    } catch (err) {
      lock.release();
      throw err;
    }
    let closed = false;
    return {
      kind: "bundled",
      connect: () => connected(clientFor(home, password)),
      async close() {
        if (closed) return;
        closed = true;
        await server.stop();
        lock.release();
      },
    };
  },

  async createFreshForRestore(home: PosternHome): Promise<FreshStore> {
    const settings = readSettings(home);
    if (settings.databaseUrl !== null) {
      throw new LocalRefusal(
        "This install uses your own Postgres (DATABASE_URL in settings.env). Restore into it with pg_restore, " +
          "as the backup runbook says; `postern restore` fills the database that Postern brings. Nothing was changed.",
      );
    }
    preflight(platformFacts(), { bundled: true });
    checkSocketPath(home);
    const holder = lockHolder(home);
    if (holder) throw busy(home, holder.role);
    if (existsSync(home.dataDir)) {
      throw new LocalRefusal(
        `${home.root} already has a database. A restore never writes over one: restore into a new home ` +
          `(--home <a new folder>), or move this home away first. Nothing was changed.`,
      );
    }
    ensureHome(home);
    const got = acquireLock(home, "restore", packageVersion());
    if ("heldBy" in got) throw busy(home, got.heldBy.role);
    const lock = got.lock;
    const staging = homeInternals(home).restoreDataDir;
    let server: BundledServer | null = null;
    try {
      await clearRestoreLeftOver(home); // only ever an unfinished restore's leftover, stopped first
      const programs = await locatePrograms(platformFacts(), home);
      await createDataDir(programs, home, staging);
      const password = ensurePassword(home);
      server = new BundledServer(programs, home, staging, password);
      await server.start();
      await ensureDatabase(home, password);
      let committed = false;
      let closed = false;
      const srv = server;
      return {
        kind: "bundled",
        connect: () => connected(clientFor(home, password)),
        async commit() {
          await srv.stop();
          if (existsSync(home.dataDir))
            throw new Error(`${home.dataDir} appeared during the restore; nothing was moved`);
          renameSync(staging, home.dataDir);
          committed = true;
        },
        async close() {
          if (closed) return;
          closed = true;
          await srv.stop();
          if (!committed) rmSync(staging, { recursive: true, force: true });
          lock.release();
        },
      };
    } catch (err) {
      await server?.stop();
      rmSync(staging, { recursive: true, force: true });
      lock.release();
      throw err;
    }
  },
};
