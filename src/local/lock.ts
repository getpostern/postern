// One install, one supervisor. The lock is a file created exclusively in the home's run folder; it names the
// process that holds it. A second start on a held home says so and changes nothing (plan, acceptance 6).
//
// A LOCK IS STALE, never trusted on its pid alone, when ANY of these holds:
//   * the machine booted after it was written (a reboot ended every process it could name);
//   * its pid is not alive;
//   * its pid is alive but is not a Postern command of this role for this home (its command line must hold
//     the script that took the lock, the role, and this home when it names one): after a reboot the number
//     can belong to another program, which must never block a start (acceptance 7).
// A stale lock is removed and the create is tried again. The holder of a valid lock is never signalled here.

import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
  /** The script path of the command that holds the lock, as it was started (it is in its command line). */
  argv1: string;
}

/** The slack allowed between the clock and the computed boot time. */
const BOOT_SLACK_MS = 5_000;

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
export function holdsHome(info: LockInfo, home: PosternHome, proc: ProcDeps = realProc): boolean {
  if (info.startedAt < proc.bootTimeMs() - BOOT_SLACK_MS) return false;
  if (!proc.isAlive(info.pid)) return false;
  const cmd = proc.commandLine(info.pid);
  if (cmd === null) return false;
  if (typeof info.argv1 !== "string" || info.argv1 === "" || !cmd.includes(info.argv1)) return false;
  if (!new RegExp(`(^|\\s)${info.role}(\\s|$)`).test(cmd)) return false;
  // A command given --home names its home; one without it took the home from POSTERN_HOME or the default.
  return !cmd.includes("--home ") || cmd.includes(`--home ${home.root}`);
}

/** The valid holder of the home's lock, or null when the home is free (a stale lock counts as free). */
export function lockHolder(home: PosternHome, proc: ProcDeps = realProc): LockInfo | null {
  const info = readLock(home);
  return info && holdsHome(info, home, proc) ? info : null;
}

export interface HeldLock {
  readonly info: LockInfo;
  release(): void;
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
    argv1: process.argv[1] ?? "",
  };
  const text = JSON.stringify(info);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let seen: string | null = null;
      try {
        seen = readFileSync(file, "utf8");
      } catch {
        continue; // removed meanwhile: try the create again
      }
      const holder = readLock(home);
      if (holder && holdsHome(holder, home, proc)) return { heldBy: holder };
      // Stale. Remove it only if it is still the file we judged, so that a lock another start has just
      // written is never removed on our judgement of the old one.
      try {
        if (readFileSync(file, "utf8") === seen) unlinkSync(file);
      } catch {
        // gone already
      }
      continue;
    }
    // Ours, unless another start removed it in a race and wrote its own: read it back to be sure.
    if (readFileSync(file, "utf8") !== text) {
      const holder = readLock(home);
      if (holder) return { heldBy: holder };
      continue;
    }
    let released = false;
    return {
      lock: {
        info,
        release(): void {
          if (released) return;
          released = true;
          try {
            if (readFileSync(file, "utf8") === text) unlinkSync(file);
          } catch {
            // already gone
          }
        },
      },
    };
  }
  const holder = readLock(home);
  if (holder) return { heldBy: holder };
  throw new Error(`could not take the lock ${file}`);
}
