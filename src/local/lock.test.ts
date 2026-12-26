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

const BOOT = "boot-1";
/** A machine where `pid` runs `cmd`, and nothing else runs. */
function machine(pid: number, cmd: string | null): ProcDeps {
  return {
    isAlive: (p) => p === pid && cmd !== null,
    commandLine: (p) => (p === pid ? cmd : null),
    bootId: () => BOOT,
  };
}
function plant(info: Partial<LockInfo>): void {
  const full: LockInfo = {
    pid: 4242,
    role: "run",
    home: home.root,
    startedAt: 1_000_000,
    bootId: BOOT,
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

  it("a lock from an earlier boot, or naming a dead pid, is stale; the wall clock plays no part", () => {
    plant({ bootId: "boot-0", startedAt: Date.now() + 86_400_000 }); // written "tomorrow", by a clock that stepped
    const stillLooksRight = machine(4242, `node /opt/p/dist/cli/main.js run --home ${home.root}`);
    expect(lockHolder(home, stillLooksRight)).toBeNull();
    plant({ startedAt: 0 }); // a clock that stepped back: still this boot, still held
    expect(lockHolder(home, stillLooksRight)?.pid).toBe(4242);
    plant({});
    expect(lockHolder(home, machine(9999, "anything"))).toBeNull();
  });

  it("is this home's lock whatever spelling of the home's path wrote it (a link, another case)", () => {
    plant({ home: "/Some/Other/Spelling/of/h" });
    expect(lockHolder(home, machine(4242, `node /opt/p/dist/cli/main.js run --home ${home.root}`))?.pid).toBe(
      4242,
    );
  });

  it("a live owner's lock is never removed, and a stale one is taken over by exactly one command", () => {
    plant({});
    const line = `node /opt/p/dist/cli/main.js run --home ${home.root}`;
    const before = readFileSync(homeInternals(home).lockFile, "utf8");
    expect("heldBy" in acquireLock(home, "run", "0.0.1", machine(4242, line))).toBe(true);
    expect(readFileSync(homeInternals(home).lockFile, "utf8")).toBe(before);
    // Stale now (pid 4242 is another program): one taker wins, the next sees it held.
    const me = `node /opt/p/dist/cli/main.js run --home ${home.root} --me`;
    const proc = {
      isAlive: (p: number) => p === process.pid,
      commandLine: (p: number) => (p === process.pid ? me : null),
      bootId: () => BOOT,
    };
    const first = acquireLock(home, "run", "0.0.1", proc);
    expect("lock" in first).toBe(true);
    const second = acquireLock(home, "run", "0.0.1", proc);
    expect("heldBy" in second).toBe(true);
    expect(existsSync(`${homeInternals(home).lockFile}.takeover`)).toBe(false);
    if ("lock" in first) {
      expect(first.lock.stillHeld()).toBe(true);
      first.lock.release();
    }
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
  });
});
