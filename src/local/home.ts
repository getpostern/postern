// The home folder of an install made with the one command (install-with-one-command, ADR 0048 §6).
//
// ONE FOLDER HOLDS EVERYTHING THAT MUST SURVIVE: the database, the vault key and the settings. It is the same
// folder wherever the command is started from: `--home`, else POSTERN_HOME, else ~/.postern. A relative
// path is refused rather than resolved, because resolving it would make the working folder decide which
// install a start belongs to: the defect this folder exists to end (a second vault key made without a word).

import { chmodSync, existsSync, lstatSync, mkdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PosternHome } from "./seams.js";

/** A refusal made before anything was changed. The command prints the message and exits with `code`. */
export class LocalRefusal extends Error {
  override name = "LocalRefusal";
  constructor(
    message: string,
    readonly code: number = 2,
  ) {
    super(message);
  }
}

export const DEFAULT_HOME_NAME = ".postern";

/** Every path of one install, absolute. Pure: creates nothing. */
export function resolveHome(opts: { home?: string; env?: NodeJS.ProcessEnv } = {}): PosternHome {
  const env = opts.env ?? process.env;
  const given = opts.home ?? (env.POSTERN_HOME ? env.POSTERN_HOME : undefined);
  if (given !== undefined && !path.isAbsolute(given)) {
    throw new LocalRefusal(
      `The home folder must be an absolute path, and "${given}" is not. A relative one would make the ` +
        `working folder decide which install a start belongs to. Nothing was changed.`,
    );
  }
  const root = path.resolve(given ?? path.join(os.homedir(), DEFAULT_HOME_NAME));
  return {
    root,
    settingsFile: path.join(root, "settings.env"),
    vaultKeyFile: path.join(root, "vault", "master.key"),
    dataDir: path.join(root, "pg", "data"),
    socketDir: path.join(root, "run"),
    logDir: path.join(root, "logs"),
    backupDir: path.join(root, "backups"),
  };
}

/** The paths of a home that are this part's own business (not in the frozen seam). */
export function homeInternals(home: PosternHome) {
  const pg = path.dirname(home.dataDir);
  return {
    pgDir: pg,
    passwordFile: path.join(pg, "password"),
    stagingDataDir: path.join(pg, "data.partial"),
    restoreDataDir: path.join(pg, "data.restore"),
    lockFile: path.join(home.socketDir, "postern.lock"),
    stateFile: path.join(home.socketDir, "state.json"),
    runtimeDir: path.join(home.root, "runtime"),
    lingerMarker: path.join(home.root, "linger-enabled-by-postern"),
    serverLog: path.join(home.logDir, "postgres.log"),
    supervisorLog: path.join(home.logDir, "postern.log"),
  };
}

/**
 * Create the home folder, or check one that exists. Only this user may read it: a home owned by another user
 * is refused, and the folders are tightened to 0700 at every start (a mode widened by hand is put back).
 */
export function ensureHome(home: PosternHome): void {
  if (existsSync(home.root)) {
    const st = lstatSync(home.root);
    const target = st.isSymbolicLink() ? statSync(home.root) : st;
    if (!target.isDirectory()) {
      throw new LocalRefusal(`${home.root} exists and is not a folder. Nothing was changed.`);
    }
    if (typeof process.getuid === "function" && target.uid !== process.getuid()) {
      throw new LocalRefusal(
        `${home.root} belongs to another user. Postern keeps a home that only its own user can read. ` +
          `Nothing was changed.`,
      );
    }
  }
  const dirs = [
    home.root,
    path.dirname(home.vaultKeyFile),
    homeInternals(home).pgDir,
    home.socketDir,
    home.logDir,
    home.backupDir,
  ];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700); // mkdir's mode does not tighten a folder that already exists
  }
  for (const file of [home.settingsFile, home.vaultKeyFile, homeInternals(home).passwordFile]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
}
