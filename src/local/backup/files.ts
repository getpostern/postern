// The two files a backup command writes into a person's folders, each written whole or not at all and
// never over an existing file: the backup archive, and (on a restore) the vault key.
//
// Both are written to a temporary name in the same folder, flushed, and then hard-linked to their name. A
// link never replaces a file that exists, so two writers cannot both win and no reader ever sees half a
// file. On a file system with no hard links, an exclusive create stands in (as src/secrets/key.ts does).

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { BackupRefused } from "./errors.js";

/** A name beside `target` that nothing else uses. */
export function tempNameFor(target: string): string {
  return path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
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
  const tmp = tempNameFor(keyFile);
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
