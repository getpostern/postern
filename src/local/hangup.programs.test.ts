// A foreground run that loses its terminal ends as a stop does: the gateway drains and the database stops
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 3, acceptance 4). Run for real: the
// `postern run` command, the pinned database programs, the gateway, on a throwaway home with high ports.
//
// A closed terminal is two things at once: a SIGHUP, and writes that fail from then on. The test closes the
// read ends of the run's stdout and stderr (a write then fails with EPIPE, as one to a lost terminal fails
// with EIO), and sends SIGHUP.
//
// MUTATIONS: remove the SIGHUP handler in supervisor.ts → the process dies of the signal and its database
// keeps running (red); remove quietWhenTheTerminalGoes() → a failed write ends the process before its drain
// ends (red: not a clean exit).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { segmentGuard } from "./segments.fixtures.js";

const PKG = `@embedded-postgres/${process.platform}-${process.arch}`;
let present = true;
try {
  await import(PKG);
} catch {
  present = false;
}
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!present && process.env.CI) {
  throw new Error(`${PKG} is not installed: in CI the hangup case must run, not skip (npm ci installs it).`);
}
const SKIP = !present || isRoot;

const MAIN = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
const TSX = import.meta.resolve("tsx");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, ms: number, fn: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

describe.skipIf(SKIP)("a foreground run whose terminal closes", () => {
  let base: string;
  let root: string;
  let guard: ReturnType<typeof segmentGuard> | null = null;
  let child: ChildProcess | null = null;

  beforeAll(async () => {
    guard = segmentGuard();
    const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
    mkdirSync(parent, { recursive: true });
    base = realpathSync(mkdtempSync(path.join(parent, "owch-hup-")));
    root = path.join(base, "h");
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(
      path.join(root, "settings.env"),
      `REST_PORT=${await freePort()}\nMCP_HTTP_PORT=${await freePort()}\n`,
      { mode: 0o600 },
    );
  });

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (root) {
      // Whatever a broken build left running is stopped by the command itself.
      spawnSync(process.execPath, ["--import", TSX, MAIN, "stop", "--home", root], { encoding: "utf8" });
    }
    await guard?.finish();
    if (base) rmSync(base, { recursive: true, force: true });
  }, 120_000); // a stop and the shared memory guard: longer than the default hook bound on a busy machine

  it("drains, stops the database, and leaves no lock", async () => {
    child = spawn(process.execPath, ["--import", TSX, MAIN, "run", "--home", root], {
      env: { ...process.env, POSTERN_HOME: root },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const c = child;
    let said = "";
    c.stdout!.on("data", (d) => (said += String(d)));
    c.stderr!.on("data", (d) => (said += String(d)));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      c.once("exit", (code, signal) => resolve({ code, signal })),
    );
    const stateFile = path.join(root, "run", "state.json");
    await until("the run to serve", 180_000, () => {
      if (c.exitCode !== null) throw new Error(`the run ended early (${c.exitCode}):\n${said}`);
      try {
        return (JSON.parse(readFileSync(stateFile, "utf8")) as { phase: string }).phase === "serving";
      } catch {
        return false;
      }
    });
    const postmaster = Number(
      readFileSync(path.join(root, "pg", "data", "postmaster.pid"), "utf8").split("\n")[0],
    );
    expect(alive(postmaster)).toBe(true);

    // The terminal goes: its writes fail from now on, and the process gets SIGHUP.
    c.stdout!.destroy();
    c.stderr!.destroy();
    c.kill("SIGHUP");
    const end = await exited;

    expect(end).toEqual({ code: 0, signal: null });
    await until("the database server to end", 30_000, () => !alive(postmaster));
    expect(existsSync(path.join(root, "pg", "data", "postmaster.pid"))).toBe(false);
    expect(existsSync(path.join(root, "run", "postern.lock"))).toBe(false);
    const servers = execFileSync("ps", ["-ww", "-A", "-o", "args="], { encoding: "utf8" })
      .split("\n")
      .filter((l) => l.includes(`-D ${path.join(root, "pg", "data")}`));
    expect(servers).toEqual([]);
  }, 300_000);
  // Review point 3: the case above holds also when the process simply exits on the signal (its exit handler stops
  // the database and frees the lock). This one keeps the lines: stdout is lost as before, stderr goes to a file,
  // and the gateway's drain must end BEFORE the database is stopped. MUTATION: make the SIGHUP handler
  // `process.exit(0)` → red (no drain line).
  it("drains the gateway first, and only then stops the database", async () => {
    const logFile = path.join(base, "hangup-stderr.log");
    const fd = openSync(logFile, "a", 0o600);
    child = spawn(process.execPath, ["--import", TSX, MAIN, "run", "--home", root], {
      env: { ...process.env, POSTERN_HOME: root },
      stdio: ["ignore", "pipe", fd],
    });
    closeSync(fd);
    const c = child;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      c.once("exit", (code, signal) => resolve({ code, signal })),
    );
    const stateFile = path.join(root, "run", "state.json");
    await until("the run to serve", 180_000, () => {
      if (c.exitCode !== null)
        throw new Error(`the run ended early (${c.exitCode}):\n${readFileSync(logFile, "utf8")}`);
      try {
        const s = JSON.parse(readFileSync(stateFile, "utf8")) as { phase: string; pid: number };
        return s.phase === "serving" && s.pid === c.pid;
      } catch {
        return false;
      }
    });
    c.stdout!.destroy();
    c.kill("SIGHUP");
    expect(await exited).toEqual({ code: 0, signal: null });
    const text = readFileSync(logFile, "utf8");
    const drained = text.indexOf("graceful shutdown complete");
    const stopped = text.indexOf("the database server is stopped");
    expect(drained, text).toBeGreaterThanOrEqual(0);
    expect(stopped, text).toBeGreaterThan(drained);
  }, 300_000);
});
