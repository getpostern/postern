import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveHome, ensureHome, homeInternals } from "./home.js";
import { acquireLock, lockHolder, type LockInfo } from "./lock.js";
import type { ProcDeps } from "./proc.js";
import type { PosternHome } from "./seams.js";

let base: string;
let home: PosternHome;
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "owc-lock-"));
  home = resolveHome({ home: path.join(base, "h") });
  ensureHome(home);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const BOOT = 1_000_000;
/** A machine where `pid` runs `cmd`, and nothing else runs. */
function machine(pid: number, cmd: string | null): ProcDeps {
  return {
    isAlive: (p) => p === pid && cmd !== null,
    commandLine: (p) => (p === pid ? cmd : null),
    bootTimeMs: () => BOOT,
  };
}
function plant(info: Partial<LockInfo>): void {
  const full: LockInfo = {
    pid: 4242,
    role: "run",
    home: home.root,
    startedAt: BOOT + 60_000,
    version: "0.0.1",
    cmdline: `node /opt/p/dist/cli/main.js run --home ${home.root}`,
    ...info,
  };
  writeFileSync(homeInternals(home).lockFile, JSON.stringify(full));
}

describe("one install, one supervisor (plan, acceptance 6)", () => {
  it("a second take of a held lock learns the holder and changes nothing", () => {
    const own = machine(process.pid, `node /opt/p/dist/cli/main.js run --home ${home.root}`);
    const first = acquireLock(home, "run", "0.0.1", own);
    expect("lock" in first).toBe(true);
    const second = acquireLock(home, "run", "0.0.1", own);
    expect("heldBy" in second && second.heldBy.pid).toBe(process.pid);
    expect(JSON.parse(readFileSync(homeInternals(home).lockFile, "utf8")).pid).toBe(process.pid);
    if ("lock" in first) first.lock.release();
    expect(existsSync(homeInternals(home).lockFile)).toBe(false);
  });

  it("a lock whose pid now belongs to another live program does not block (acceptance 7)", () => {
    plant({});
    const other = machine(4242, "/usr/sbin/some-daemon --foreground");
    expect(lockHolder(home, other)).toBeNull();
    const got = acquireLock(home, "run", "0.0.1", other);
    expect("lock" in got).toBe(true);
  });

  it("a lock written before the last boot, or naming a dead pid, is stale", () => {
    plant({ startedAt: BOOT - 3_600_000 });
    const stillLooksRight = machine(4242, `node /opt/p/dist/cli/main.js run --home ${home.root}`);
    expect(lockHolder(home, stillLooksRight)).toBeNull();
    plant({});
    expect(lockHolder(home, machine(9999, "anything"))).toBeNull();
  });

  it("only the exact command line that took the lock holds it: never a home whose path merely starts the same", () => {
    plant({});
    const line = `node /opt/p/dist/cli/main.js run --home ${home.root}`;
    expect(lockHolder(home, machine(4242, line))?.pid).toBe(4242);
    // The supervisor of another home whose path begins with this one's, and one with no --home at all.
    expect(lockHolder(home, machine(4242, `${line}-test`))).toBeNull();
    expect(
      lockHolder(home, machine(4242, `node /opt/p/dist/cli/main.js run --home ${home.root} --x`)),
    ).toBeNull();
    expect(lockHolder(home, machine(4242, "node /opt/p/dist/cli/main.js run"))).toBeNull();
    // The same command line, from the lock of another home, does not hold this one.
    plant({ home: `${home.root}-test` });
    expect(lockHolder(home, machine(4242, line))).toBeNull();
  });
});
