// The home folder of an install made with the one command (install-with-one-command, ADR 0048 §6).
//
// ONE FOLDER HOLDS EVERYTHING THAT MUST SURVIVE: the database, the vault key and the settings. It is the same
// folder wherever the command is started from: `--home`, else POSTERN_HOME, else ~/.postern. A relative
// path is refused rather than resolved, because resolving it would make the working folder decide which
// install a start belongs to: the defect this folder exists to end (a second vault key made without a word).

import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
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

/** Does `s` hold a control character (U+0000 to U+001F, or U+007F)? */
export function hasControlCharacter(s: string): boolean {
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * The home every command works on: its REAL path, settled once, at the start of the command, and used for
 * everything after it (the socket the pool connects to included), so that a home given through a link cannot
 * be swapped under a running install. Refused, before anything is created:
 *  - a path with a control character (a newline would break a login entry, and no person types one);
 *  - a home inside a folder that another user could change: every folder above the real home must be owned
 *    by root or by this user, and not writable by group or others unless it has the sticky bit (as /tmp has,
 *    where only the owner of an entry may rename or remove it). The home itself must then be this user's and
 *    0700, which ensureHome checks and makes.
 */
export function settleHome(
  home: PosternHome,
  uid: number = typeof process.getuid === "function" ? process.getuid() : -1,
): PosternHome {
  if (hasControlCharacter(home.root)) {
    throw new LocalRefusal(
      "The home folder path holds a control character. Choose another path. Nothing was changed.",
    );
  }
  let existing = home.root;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(path.basename(existing));
    const up = path.dirname(existing);
    if (up === existing) break;
    existing = up;
  }
  const realExisting = realpathSync(existing);
  const real = path.join(realExisting, ...rest);
  // The folders above the home that exist: the home's parent, or, for a home not made yet, the deepest
  // folder of its path that exists, and every folder above it.
  for (let dir = rest.length > 0 ? realExisting : path.dirname(realExisting); ; dir = path.dirname(dir)) {
    const st = statSync(dir);
    const foreign = st.uid !== 0 && st.uid !== uid;
    const openToOthers = (st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0;
    if (foreign || openToOthers) {
      throw new LocalRefusal(
        `The home folder ${real} is inside ${dir}, which ${foreign ? "belongs to another user" : "others can write"}: ` +
          `they could replace the home under a running install. Choose a home in a folder of your own. ` +
          `Nothing was changed.`,
      );
    }
    if (path.dirname(dir) === dir) break;
  }
  return real === home.root ? home : resolveHome({ home: real });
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
export function ensureHome(
  home: PosternHome,
  uid: number | null = typeof process.getuid === "function" ? process.getuid() : null,
): void {
  if (existsSync(home.root)) {
    const st = lstatSync(home.root);
    const target = st.isSymbolicLink() ? statSync(home.root) : st;
    if (!target.isDirectory()) {
      throw new LocalRefusal(`${home.root} exists and is not a folder. Nothing was changed.`);
    }
    if (uid !== null && target.uid !== uid) {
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
    homeInternals(home).runtimeDir,
  ];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700); // mkdir's mode does not tighten a folder that already exists
  }
  for (const file of [home.settingsFile, home.vaultKeyFile, homeInternals(home).passwordFile]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
}
