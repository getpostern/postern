// The files a backup command writes into a person's folders, and how it cleans up after itself.
//
// WHOLE OR NOT AT ALL. The backup archive and the restored vault key are each written to a temporary name
// in the same folder, flushed, and then hard-linked to their name. A link never replaces a file that
// exists, so two writers cannot both win and no reader ever sees half a file. On a file system with no
// hard links, an exclusive create stands in (as src/secrets/key.ts does).
//
// ITS OWN NAMES ONLY. Every temporary file and staging folder has a name of this module's own making that
// carries the pid of the process that made it. An interruption that runs no cleanup (kill -9, a power
// cut) leaves such a name behind; the next backup or restore in the same folder removes it, and nothing
// else: only an exact match of a pattern below, only when its process is gone, only a regular file or a
// folder (never a link, which is not followed), and only when it belongs to this user.
//
// STDOUT. A backup to stdout never goes to a terminal, and a regular file the shell opened for it is made
// 0600 before the first byte, so that a shell's umask cannot leave the archive (and the key in it)
// readable by others. A pipe is written to; the command then says that the file at the end of it must be
// the person's alone.

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { isatty } from "node:tty";
import { BackupRefused } from "./errors.js";

/** The names this module makes. Group 1 is the pid of the process that made it. */
const OWN = {
  backupStaging: { prefix: "postern-backup", re: /^\.postern-backup-(\d+)-[A-Za-z0-9]{6}$/, dir: true },
  restoreStaging: { prefix: "postern-restore", re: /^\.postern-restore-(\d+)-[A-Za-z0-9]{6}$/, dir: true },
  archiveTemp: { prefix: "postern-archive", re: /^\.postern-archive-(\d+)-[0-9a-f]{12}\.tmp$/, dir: false },
  keyTemp: {
    prefix: "postern-restore-key",
    re: /^\.postern-restore-key-(\d+)-[0-9a-f]{12}\.tmp$/,
    dir: false,
  },
} as const;
export type OwnName = keyof typeof OWN;

/** A staging folder of this process in `dir`, mode 0700. */
export function makeStaging(dir: string, kind: "backupStaging" | "restoreStaging"): string {
  return mkdtempSync(path.join(dir, `.${OWN[kind].prefix}-${process.pid}-`));
}

/** A temporary file name of this process in `dir`. */
export function tempName(dir: string, kind: "archiveTemp" | "keyTemp"): string {
  return path.join(dir, `.${OWN[kind].prefix}-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // alive, and not ours: leave it
  }
}

/**
 * Remove what an interrupted backup or restore of this user left in `dir`: names of `kinds` whose process
 * is gone. Returns what it removed. Best effort: a folder it cannot read is left as it is.
 */
export function sweepStale(dir: string, kinds: readonly OwnName[]): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  for (const name of names) {
    for (const kind of kinds) {
      const own = OWN[kind];
      const m = own.re.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid || alive(pid)) continue;
      const full = path.join(dir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || (own.dir ? !st.isDirectory() : !st.isFile())) continue;
      if (uid !== null && st.uid !== uid) continue;
      try {
        rmSync(full, { recursive: own.dir, force: true });
        removed.push(name);
      } catch {
        // in use or not ours after all: leave it
      }
    }
  }
  return removed;
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Not every system lets a folder be flushed; the file itself is.
  }
}

const NO_LINKS = new Set(["EPERM", "ENOTSUP", "ENOSYS", "EOPNOTSUPP", "EXDEV"]);

/**
 * Give the complete file `tmp` the name `target`, unless `target` exists. Returns false when it exists.
 * `tmp` is removed either way.
 */
export function publishNoClobber(tmp: string, target: string): boolean {
  try {
    try {
      linkSync(tmp, target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") return false;
      if (!NO_LINKS.has(code)) throw err;
      if (existsSync(target)) return false;
      renameSync(tmp, target); // a file system without links: the check above and this rename can race
    }
    fsyncDir(path.dirname(target));
    return true;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // already renamed or gone
    }
  }
}

export function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Write `key` to `keyFile` (0600, folder 0700), never over a key that is there. Returns true when this
 * call wrote the file, false when the same key was already there. Refuses when another key is there.
 */
export function writeVaultKey(keyFile: string, key: Buffer): boolean {
  const dir = path.dirname(keyFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = tempName(dir, "keyTemp");
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, key);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  if (publishNoClobber(tmp, keyFile)) return true;
  if (sameBytes(readFileSync(keyFile), key)) return false;
  throw new BackupRefused(
    `restore refused: a different vault key appeared at ${keyFile} during the restore. A restore never ` +
      `replaces a key. Nothing was restored.`,
  );
}

export type StdoutKind = "file" | "pipe";

/**
 * Make stdout safe for an archive before the first byte, or refuse. A terminal is refused. A regular file is
 * made 0600 (one this user may not change is refused). Anything else (a pipe, a socket) is written to.
 * `isTerminal` is a test seam.
 */
export function prepareStdout(fd: number, isTerminal: (fd: number) => boolean = isatty): StdoutKind {
  if (isTerminal(fd)) {
    throw new BackupRefused(
      "backup refused: stdout is a terminal, and the archive (with the vault key in it) would be written to " +
        "the screen. Send it to a file: postern backup --stdout > backup.tar.gz. Nothing was written.",
    );
  }
  if (!fstatSync(fd).isFile()) return "pipe";
  try {
    fchmodSync(fd, 0o600);
  } catch {
    // judged below, by the mode the file has
  }
  if ((fstatSync(fd).mode & 0o077) !== 0) {
    throw new BackupRefused(
      "backup refused: the file stdout goes to could not be made readable only by you (mode 0600). " +
        "Nothing was written.",
    );
  }
  return "file";
}
