// Test support: the System V shared memory that a hard-killed Postgres leaves behind.
//
// WHY. A postmaster killed with SIGKILL leaves its shared memory segment. Postgres takes it back the next
// time it starts on the same data folder, so the product does not leak. A test that kills a postmaster and
// then deletes the data folder does: on macOS the machine has 32 segments in all (kern.sysv.shmmni), and
// about thirty such runs stop every Postgres on the machine, a real install included.
//
// SAFE BY CONSTRUCTION. A segment is removed only when it is this user's, nothing is attached to it, the
// process that created it is dead, and it did not exist when the test file began. Such a segment can be in
// use by nobody: a running server is attached to its own, and a starting one is its creator and alive.
// Every programs test file takes a guard in beforeAll and calls finish() in afterAll, after its servers are
// gone: finish() takes back what the file left, then fails if more orphans exist than at the start.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";

export interface Segment {
  id: number;
  attached: number;
  creator: number;
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** This user's System V shared memory segments. */
export function mySegments(): Segment[] {
  const out: Segment[] = [];
  if (process.platform === "linux") {
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    for (const line of readFileSync("/proc/sysvipc/shm", "utf8").split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      // key shmid perms size cpid lpid nattch uid gid cuid cgid …
      if (f.length > 8 && Number(f[7]) === uid)
        out.push({ id: Number(f[1]), attached: Number(f[6]), creator: Number(f[4]) });
    }
    return out;
  }
  const me = os.userInfo().username;
  const text = execFileSync("ipcs", ["-m", "-a"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    // T ID KEY MODE OWNER GROUP CREATOR CGROUP NATTCH SEGSZ CPID LPID …
    if (f[0] === "m" && f[4] === me)
      out.push({ id: Number(f[1]), attached: Number(f[8]), creator: Number(f[10]) });
  }
  return out;
}

/** Segments that nobody can be using: nothing attached, and their creator is dead. */
export function orphans(): Segment[] {
  return mySegments().filter((s) => s.attached === 0 && !alive(s.creator));
}

/** Remove the orphans whose id is not in `keep`. Returns how many went. */
export function releaseOrphans(keep: ReadonlySet<number> = new Set()): number {
  let n = 0;
  for (const s of orphans()) {
    if (keep.has(s.id)) continue;
    try {
      execFileSync("ipcrm", ["-m", String(s.id)], { stdio: "ignore" });
      n++;
    } catch {
      // gone meanwhile
    }
  }
  return n;
}

/**
 * Take at the start of a test file; call finish() at its end, after its servers are stopped or killed. A
 * killed server's backends hold its segment until they notice, so finish() waits for them a little.
 */
export function segmentGuard(): { finish(): Promise<void> } {
  const before = new Set(mySegments().map((s) => s.id));
  const orphansBefore = orphans().length;
  return {
    async finish(): Promise<void> {
      // A killed server's backends may still be attached for a moment: wait for new segments of a dead
      // creator to let go (up to 10 s; another file's busy backend may hold one longer, which is its own).
      const until = Date.now() + 10_000;
      while (
        Date.now() < until &&
        mySegments().some((s) => !before.has(s.id) && s.attached > 0 && !alive(s.creator))
      ) {
        await new Promise((r) => setTimeout(r, 200));
      }
      releaseOrphans(before);
      const now = orphans().length;
      if (now > orphansBefore) {
        throw new Error(
          `shared memory of a dead Postgres was left behind: ${now} orphan segment(s), ${orphansBefore} at the ` +
            `start of this file. On macOS the machine has 32 in all; when they are used up, no Postgres starts.`,
        );
      }
    },
  };
}
