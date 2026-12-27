// One install, one supervisor. The lock is a file in the home's run folder; it names the process that holds
// it. A second start on a held home says so and changes nothing (plan, acceptance 6).
//
// A LOCK IS STALE, never trusted on its pid alone, when ANY of these holds:
//   * the machine booted since it was written: its boot id differs (a boot id, never the wall clock, which
//     can step in either direction);
//   * its pid is not alive;
//   * its pid is alive but its command line is not, exactly, the one the holder had when it took the lock:
//     after a reboot the number can belong to another program, which must never block a start (acceptance 7),
//     and a match by part of the line would take the supervisor of another home for this one's.
// The lock file is found inside the home, so it is this home's whatever the spelling of the home's path.
//
// NO CHECK-THEN-DELETE ON A LIVE LOCK. A lock is created only where there is none (a link, which never
// replaces a file). A stale lock is removed only by the one command that holds the takeover file (created
// exclusively beside it), and only if it is still the very file that was judged stale; while the takeover
// file is held nobody else removes the lock, and nobody can create one over it, so a live owner's lock is
// never removed. A takeover file is held for milliseconds; one left by a command that died while taking over
// is removed when it is older than TAKEOVER_STALE_MS. The supervisor also checks every few seconds that its
// lock is still its own (stillHeld) and stops loudly if it is not.

import { linkSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { PosternHome } from "./seams.js";
import { homeInternals } from "./home.js";
import { realProc, type ProcDeps } from "./proc.js";

export type LockRole = "run" | "stop" | "backup" | "restore";

export interface LockInfo {
  pid: number;
  role: LockRole;
  home: string;
  startedAt: number;
  version: string;
  /** The holder's own command line, as `ps` printed it when it took the lock. Compared exactly. */
  cmdline: string;
  /** The machine's boot id when the lock was taken; null where the system has none to read. */
  bootId: string | null;
}

const TAKEOVER_STALE_MS = 10_000;

export function readLock(home: PosternHome): LockInfo | null {
  try {
    const v = JSON.parse(readFileSync(homeInternals(home).lockFile, "utf8")) as Partial<LockInfo>;
    if (typeof v.pid !== "number" || typeof v.startedAt !== "number" || typeof v.role !== "string")
      return null;
    return v as LockInfo;
  } catch {
    return null;
  }
}

/** Does this lock name a live Postern command for this home? (See the rules at the top.) */
export function holdsHome(info: LockInfo, _home: PosternHome, proc: ProcDeps = realProc): boolean {
  const boot = proc.bootId();
  if (info.bootId && boot && info.bootId !== boot) return false;
  if (!proc.isAlive(info.pid)) return false;
  if (typeof info.cmdline !== "string" || info.cmdline === "") return false;
  return proc.commandLine(info.pid) === info.cmdline;
}

/** The valid holder of the home's lock, or null when the home is free (a stale lock counts as free). */
export function lockHolder(home: PosternHome, proc: ProcDeps = realProc): LockInfo | null {
  const info = readLock(home);
  return info && holdsHome(info, home, proc) ? info : null;
}

export interface HeldLock {
  readonly info: LockInfo;
  /** Is the lock file still this holder's own? */
  stillHeld(): boolean;
  release(): void;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Create `file` with `text` only where there is no file: write a private file, then link it into place. */
function createExclusive(file: string, text: string): boolean {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  try {
    linkSync(tmp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // gone
    }
  }
}

function parse(text: string | null): LockInfo | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as Partial<LockInfo>;
    return typeof v.pid === "number" && typeof v.role === "string" ? (v as LockInfo) : null;
  } catch {
    return null;
  }
}

/**
 * Remove the stale lock whose content is `judged`, holding the takeover file while it does. False when the
 * takeover is someone else's now, or when the lock is no longer the file that was judged.
 */
function takeOver(file: string, judged: string, own: string): boolean {
  const takeover = `${file}.takeover`;
  if (!createExclusive(takeover, own)) {
    try {
      if (Date.now() - statSync(takeover).mtimeMs > TAKEOVER_STALE_MS) unlinkSync(takeover); // its taker died
    } catch {
      // gone
    }
    return false;
  }
  try {
    if (readText(file) !== judged) return false;
    unlinkSync(file);
    return true;
  } finally {
    if (readText(takeover) === own) unlinkSync(takeover);
  }
}

/** Take the home's lock for `role`, or learn who holds it. The home's run folder must exist. */
export function acquireLock(
  home: PosternHome,
  role: LockRole,
  version: string,
  proc: ProcDeps = realProc,
): { lock: HeldLock } | { heldBy: LockInfo } {
  const file = homeInternals(home).lockFile;
  const info: LockInfo = {
    pid: process.pid,
    role,
    home: home.root,
    startedAt: Date.now(),
    version,
    cmdline: proc.commandLine(process.pid) ?? "",
    bootId: proc.bootId(),
  };
  const text = JSON.stringify(info);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (createExclusive(file, text)) {
      let released = false;
      const stillHeld = (): boolean => readText(file) === text;
      return {
        lock: {
          info,
          stillHeld,
          release(): void {
            if (released) return;
            released = true;
            if (stillHeld()) unlinkSync(file); // only the owner's own file; nobody removes a live owner's
          },
        },
      };
    }
    const seen = readText(file);
    if (seen === null) continue; // released meanwhile
    const holder = parse(seen);
    if (holder && holdsHome(holder, home, proc)) return { heldBy: holder };
    takeOver(file, seen, text);
    // Another command may be taking over right now: give it a moment before the next try.
    const until = Date.now() + 20;
    while (Date.now() < until) {
      // a short spin: this is a one-off at the start of a command
    }
  }
  const holder = parse(readText(file));
  if (holder) return { heldBy: holder };
  throw new Error(`could not take the lock ${file}`);
}
