// Facts about other processes, for the lock and for a database server left over by a hard kill. A process id
// is never signalled on a number alone: after a reboot the number may belong to another program (evidence
// page, trap 3). Each helper here answers one question and changes nothing.

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { LocalRefusal } from "./home.js";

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

/**
 * A live process whose command line cannot be read. Postern then cannot tell whether it is a Postern command
 * of this home, and it says so and changes nothing: a lock is never judged stale on a guess (acceptance 3 of
 * docs/specs/the-npm-install-behaves-as-the-container-did.md). A refusal, so a command exits 2.
 */
export class ProcessUnreadable extends LocalRefusal {
  constructor(
    readonly pid: number,
    why: string,
  ) {
    super(
      `Postern cannot tell what process ${pid} is: its command line cannot be read here (${why}). It may be ` +
        `a running Postern, so nothing was changed.`,
    );
    this.name = "ProcessUnreadable";
  }
}

/**
 * ONE READING OF A COMMAND LINE, WHATEVER THE CALLER'S LANGUAGE. The lock compares the command line that its
 * holder read when it took the lock with the one a later command reads, so both must be read the same way.
 * `ps` prints a byte outside ASCII as an escape (`M-C`) when no language is set, and the login system sets
 * none: a supervisor started at login once recorded another text than a terminal reads. So: on Linux the
 * kernel's own bytes (/proc/<pid>/cmdline, its arguments joined by spaces, as `ps` joins them), no `ps`
 * needed; elsewhere (macOS) `/bin/ps` with a fixed environment whose character set is UTF-8, which prints the
 * bytes as they are.
 */
const PS = process.platform === "darwin" ? "/bin/ps" : "ps";
const PS_PATH = "/usr/bin:/bin";
const PS_ENV: NodeJS.ProcessEnv =
  process.platform === "darwin" ? { PATH: PS_PATH, LC_CTYPE: "UTF-8" } : { PATH: PS_PATH, LC_ALL: "C.UTF-8" };

/** Where the reader looks: `ps` and the proc file system. A test points them at nothing. */
export interface ReadFrom {
  ps: string;
  proc: string;
}
const READ_FROM: ReadFrom = { ps: PS, proc: "/proc" };

function psArgs(pid: number, env: NodeJS.ProcessEnv, ps = PS): string | null {
  try {
    // -ww: never cut the line to a terminal width (the home path is at its end).
    return execFileSync(ps, ["-ww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null; // no such process, or no `ps`
  }
}

function procCmdline(pid: number, proc = "/proc"): string | null {
  try {
    const parts = readFileSync(`${proc}/${pid}/cmdline`).toString("utf8").split("\0");
    if (parts.at(-1) === "") parts.pop();
    return parts.join(" "); // "" for a process with no command line (a zombie): it is nobody's lock
  } catch {
    return null;
  }
}

/**
 * IS A LIVE PROCESS THIS USER'S? Every Postern process of a home runs as the home's own user (the home is
 * refused to anyone else, home.ts), so a process of another user is never one: not the lock's holder, not this
 * home's database server. This also keeps another user's process out of the reading below: with `hidepid` its
 * command line cannot be read, which would be "cannot tell" for as long as it lives; without `hidepid` another
 * user could copy a holder's command line onto a process with a reused pid.
 *
 * The portable answer is the kernel's own permission check: a signal 0 to a process of another user fails with
 * EPERM, on macOS and on Linux, with no `ps` and no /proc. Only root may signal anyone; for root the process's
 * owner is read (/proc/<pid> on Linux, `ps -o uid=` elsewhere). True: this user's; false: another user's, or
 * gone; null: root, and the owner cannot be read.
 */
export function ownedByThisUser(pid: number, from: ReadFrom = READ_FROM): boolean | null {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false; // EPERM: another user's; ESRCH: gone
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== 0) return true;
  if (process.platform === "linux") {
    try {
      return statSync(`${from.proc}/${pid}`).uid === uid;
    } catch {
      // fall back to ps
    }
  }
  try {
    const out = execFileSync(from.ps, ["-o", "uid=", "-p", String(pid)], {
      encoding: "utf8",
      env: PS_ENV,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? null : Number(out) === uid;
  } catch {
    return null;
  }
}

/**
 * The command line of a live process of this user (see above); null when there is no such process, or when it is
 * another user's. Throws ProcessUnreadable when the process is this user's (or may be) and its command line
 * cannot be read. macOS and Linux. `from` is for a test.
 */
export function commandLine(pid: number, from: ReadFrom = READ_FROM): string | null {
  if (!isAlive(pid)) return null;
  const mine = ownedByThisUser(pid, from);
  if (mine === false) return null; // another user's, or gone: never this install's
  if (mine === null) throw new ProcessUnreadable(pid, "its owner cannot be read");
  const fromProc = process.platform === "linux" ? procCmdline(pid, from.proc) : null;
  if (fromProc !== null) return fromProc;
  const fromPs = psArgs(pid, PS_ENV, from.ps);
  if (fromPs !== null && fromPs !== "") return fromPs;
  if (!isAlive(pid)) return null; // it ended meanwhile
  throw new ProcessUnreadable(
    pid,
    process.platform === "linux" ? "neither /proc nor ps answers" : `${from.ps} gives no answer`,
  );
}

/**
 * The command line as `ps` printed it with no language: what a lock of Postern 0.3.0 may hold, written by a
 * supervisor that the login system started. Null when it cannot be read. Only for a lock of that form.
 */
export function legacyCommandLine(pid: number): string | null {
  if (!isAlive(pid)) return null;
  const line = psArgs(pid, { PATH: PS_PATH });
  return line === null || line === "" ? null : line;
}

/** The parent of a live process; null when there is none. The kernel's own answer on Linux, `ps` elsewhere. */
export function parentPid(pid: number): number | null {
  if (process.platform === "linux") {
    try {
      // The fields after the command name, which is in parentheses and may hold any byte: state, then ppid.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const n = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      return Number.isInteger(n) && n > 0 ? n : null;
    } catch {
      // fall back to ps
    }
  }
  try {
    const out = execFileSync(PS, ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8",
      env: PS_ENV,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const n = Number(out.trim());
    return Number.isInteger(n) && n > 0 ? n : null;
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
  /** See commandLine: null when there is no such process; throws ProcessUnreadable when it cannot be read. */
  commandLine(pid: number): string | null;
  /** See legacyCommandLine; absent where the caller has none (a test's machine). */
  legacyCommandLine?(pid: number): string | null;
  bootId(): string | null;
}

export const realProc: ProcDeps = { isAlive, commandLine, legacyCommandLine, bootId };
