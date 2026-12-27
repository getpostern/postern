// Facts about other processes, for the lock and for a database server left over by a hard kill. A process id
// is never signalled on a number alone: after a reboot the number may belong to another program (evidence
// page, trap 3). Each helper here answers one question and changes nothing.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Is a process with this id alive? A process of another user counts as alive (EPERM). */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The command line of a live process, as `ps` prints it; null when there is none. macOS and Linux. */
export function commandLine(pid: number): string | null {
  if (!isAlive(pid)) return null;
  try {
    // -ww: never cut the line to a terminal width (the home path is at its end).
    const out = execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

let bootIdCache: string | null | undefined;

/**
 * An id of this boot of the machine, which every boot changes and no clock step does: Linux's boot_id,
 * macOS's boot session uuid. Null where neither can be read.
 */
export function bootId(): string | null {
  if (bootIdCache !== undefined) return bootIdCache;
  try {
    bootIdCache =
      process.platform === "linux"
        ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
        : execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
  } catch {
    bootIdCache = null;
  }
  if (bootIdCache === "") bootIdCache = null;
  return bootIdCache;
}

/**
 * How many processes are attached to the System V shared memory segment `shmId` (the one a postmaster
 * names on line 7 of its postmaster.pid); null when the segment is gone or cannot be read. A killed
 * postmaster's backends keep it attached until they notice and exit; a new server refuses to start before.
 */
export function sharedMemoryAttached(shmId: number): number | null {
  try {
    if (process.platform === "linux") {
      for (const line of readFileSync("/proc/sysvipc/shm", "utf8").split("\n").slice(1)) {
        const f = line.trim().split(/\s+/);
        if (Number(f[1]) === shmId) return Number(f[6]);
      }
      return null;
    }
    const out = execFileSync("ipcs", ["-m", "-o"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    for (const line of out.split("\n")) {
      const f = line.trim().split(/\s+/);
      if (f[0] === "m" && Number(f[1]) === shmId) return Number(f.at(-1));
    }
    return null;
  } catch {
    return null;
  }
}

/** Wait until `pid` is gone, up to `ms`. True when it is gone. */
export async function waitGone(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!isAlive(pid)) return true;
    await sleep(100);
  }
  return !isAlive(pid);
}

/**
 * Signal `pid` step by step until it is gone, and before EVERY signal ask again whether the number still
 * names the process it named (`stillSame`): between two steps the process can exit and its number go to
 * another program, which must never get the next signal. True when the process is gone (or the number no
 * longer names it, which also means that it is gone).
 */
export async function signalUntilGone(
  pid: number,
  steps: { signal: NodeJS.Signals; waitMs: number }[],
  stillSame: () => boolean,
): Promise<boolean> {
  for (const step of steps) {
    if (!isAlive(pid) || !stillSame()) return true;
    try {
      process.kill(pid, step.signal);
    } catch {
      return !isAlive(pid);
    }
    if (await waitGone(pid, step.waitMs)) return true;
  }
  return !isAlive(pid) || !stillSame();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The seams the lock and the left-over check use, so a test can say what another process is. */
export interface ProcDeps {
  isAlive(pid: number): boolean;
  commandLine(pid: number): string | null;
  bootId(): string | null;
}

export const realProc: ProcDeps = { isAlive, commandLine, bootId };
