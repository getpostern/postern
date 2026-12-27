// Status, start and stop agree about a running Postern, whatever bytes the paths hold and whatever language
// the calling shell has (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 2, acceptance 3).
//
// `ps` prints a byte outside ASCII as an escape when no language is set, and the login system sets none. So a
// supervisor started at login recorded one text and a terminal read another: `status` said "not running" and
// `stop` took over a live lock. Here real processes with an "ö" in their command line are read by children
// with the login entry's environment (no language) and with a UTF-8 language.
//
// MUTATIONS (each turns a case red):
//   * proc.ts: run `ps` with the caller's environment instead of PS_ENV → "one reading" and "the lock" (macOS).
//   * lock.ts: drop the 0.3.0 form (`return legacy && …` → `return false`) → "a lock of Postern 0.3.0".
//   * lock.ts: take a ProcessUnreadable as stale (catch it in holdsHome, return false) → "cannot tell".

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LocalRefusal, ensureHome, homeInternals, resolveHome } from "./home.js";
import { CMDLINE_FORM, acquireLock, holdsHome, lockHolder, type LockInfo } from "./lock.js";
import { ProcessUnreadable, type ProcDeps } from "./proc.js";
import { platformFacts } from "./preflight.js";
import type { PosternHome } from "./seams.js";
import * as cmd from "../cli/commands.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const TSX = import.meta.resolve("tsx");
const mod = (name: string) => JSON.stringify(pathToFileURL(path.join(HERE, name)).href);

/** The environment of the login entry (autostart.ts servicePath): no language. */
const LOGIN_ENV: NodeJS.ProcessEnv = {
  PATH: [path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
  HOME: tmpdir(),
  POSTERN_SERVICE: "1",
};
/** A terminal's environment: a UTF-8 language. */
const TERMINAL_ENV: NodeJS.ProcessEnv = { ...LOGIN_ENV, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" };
delete TERMINAL_ENV.POSTERN_SERVICE;

let base: string;
const children: ChildProcess[] = [];
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "owch-cmdline-"));
});
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** Start a long-lived child that runs `code` with `args`, and wait until it prints its first line. */
function longLived(
  code: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ pid: number; line: string }> {
  const c = spawn(process.execPath, ["--import", TSX, "--input-type=module", "-e", code, ...args], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(c);
  return new Promise((resolve, reject) => {
    let err = "";
    c.stderr!.on("data", (d) => (err += String(d)));
    c.once("exit", (code) => reject(new Error(`the child ended (${code}): ${err}`)));
    c.stdout!.once("data", (d) => resolve({ pid: c.pid as number, line: String(d).trim() }));
  });
}

/** Run `code` in a short child with `env` and return its last line of output. */
function once(code: string, env: NodeJS.ProcessEnv): string {
  const r = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "-e", code], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (r.status !== 0) throw new Error(`the child failed (${r.status}): ${r.stderr}`);
  return r.stdout.trim().split("\n").at(-1) ?? "";
}

describe("one reading of a command line, whatever the caller's language", () => {
  it("reads the same bytes from a process without a language and from a terminal", async () => {
    const arg = path.join(base, "hömé-arg");
    const { pid } = await longLived(`console.log("up"); setInterval(() => {}, 1000);`, [arg], LOGIN_ENV);
    const read = `const { commandLine } = await import(${mod("proc.ts")}); console.log(JSON.stringify(commandLine(${pid})));`;
    const fromLogin = JSON.parse(once(read, LOGIN_ENV)) as string;
    const fromTerminal = JSON.parse(once(read, TERMINAL_ENV)) as string;
    expect(fromLogin).toContain("hömé-arg");
    expect(fromTerminal).toBe(fromLogin);
  }, 120_000);

  it("the guard: `ps` with no language really escapes these bytes here (so the case above can fail)", async () => {
    if (process.platform !== "darwin") return; // Linux reads /proc; the escape is a macOS `ps` behaviour
    const arg = path.join(base, "hömé-guard");
    const { pid } = await longLived(`console.log("up"); setInterval(() => {}, 1000);`, [arg], LOGIN_ENV);
    const plain = execFileSync("/bin/ps", ["-ww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(plain).not.toContain("hömé");
  }, 120_000);
});

describe("the lock is found held across languages, with a home whose path holds an 'é'", () => {
  for (const [writer, reader] of [
    ["the login entry", "a terminal"],
    ["a terminal", "the login entry"],
  ] as const) {
    it(`taken by a supervisor started from ${writer}, read by a command from ${reader}`, async () => {
      const dir = mkdtempSync(path.join(base, "hömé-"));
      const homeArg = path.join(dir, "h");
      const take = [
        `const { resolveHome, ensureHome } = await import(${mod("home.ts")});`,
        `const { acquireLock } = await import(${mod("lock.ts")});`,
        `const home = resolveHome({ home: process.argv[1] }); ensureHome(home);`,
        `const got = acquireLock(home, "run", "0.0.0-test");`,
        `console.log("lock" in got ? "held" : "busy"); setInterval(() => {}, 1000);`,
      ].join("\n");
      const env = (who: string) => (who === "a terminal" ? TERMINAL_ENV : LOGIN_ENV);
      const { pid, line } = await longLived(take, [homeArg], env(writer));
      expect(line).toBe("held");
      const look = [
        `const { resolveHome } = await import(${mod("home.ts")});`,
        `const { lockHolder } = await import(${mod("lock.ts")});`,
        `console.log(String(lockHolder(resolveHome({ home: ${JSON.stringify(homeArg)} }))?.pid ?? null));`,
      ].join("\n");
      expect(once(look, env(reader))).toBe(String(pid));
    }, 120_000);
  }
});

describe("a lock of Postern 0.3.0 still matches its live supervisor", () => {
  it("in the form that `ps` printed with no language (a start at login), and as the bytes are (a terminal)", async () => {
    const arg = path.join(base, "hömé-legacy");
    const { pid } = await longLived(`console.log("up"); setInterval(() => {}, 1000);`, [arg], LOGIN_ENV);
    const home = resolveHome({ home: path.join(base, "legacy-home") });
    const noLanguage = execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    }).trim();
    const lock = (cmdline: string, form?: number): LockInfo => ({
      pid,
      role: "run",
      home: home.root,
      startedAt: 1,
      version: "0.3.0",
      cmdline,
      bootId: null,
      ...(form === undefined ? {} : { form }),
    });
    const bytes = String(
      JSON.parse(
        once(
          `const { commandLine } = await import(${mod("proc.ts")}); console.log(JSON.stringify(commandLine(${pid})));`,
          LOGIN_ENV,
        ),
      ),
    );
    expect(holdsHome(lock(noLanguage), home)).toBe(true);
    expect(holdsHome(lock(bytes), home)).toBe(true);
    // A lock of this build's form is read one way only.
    if (noLanguage !== bytes) expect(holdsHome(lock(noLanguage, CMDLINE_FORM), home)).toBe(false);
  }, 120_000);
});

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

describe("where the system cannot tell, the command says so and changes nothing", () => {
  const BOOT = "boot-1";
  /** A machine on which pid 4242 is alive and its command line cannot be read. */
  const blind: ProcDeps = {
    isAlive: (p) => p === 4242,
    commandLine: (p) => {
      if (p === 4242) throw new ProcessUnreadable(p, "an invented machine without ps");
      return null;
    },
    bootId: () => BOOT,
  };
  let home: PosternHome;
  let lockText: string;
  let ctx: cmd.Context;

  beforeAll(async () => {
    home = resolveHome({ home: path.join(base, "blind-home") });
    ensureHome(home);
    writeFileSync(home.settingsFile, `REST_PORT=${await freePort()}\nMCP_HTTP_PORT=${await freePort()}\n`, {
      mode: 0o600,
    });
    const info: LockInfo = {
      pid: 4242,
      role: "run",
      home: home.root,
      startedAt: 1,
      version: "0.0.1",
      cmdline: `node /opt/p/dist/cli/main.js run --home ${home.root}`,
      bootId: BOOT,
      form: CMDLINE_FORM,
    };
    lockText = JSON.stringify(info);
    ctx = {
      home,
      version: "0.0.1",
      // Never run: a start that took this lock as stale would start this missing file, and fail, not refuse.
      cliEntry: path.join(base, "no-such-entry.js"),
      out: () => {},
      err: () => {},
      facts: platformFacts(),
      stdoutIsTTY: false,
      proc: blind,
    };
  });

  const plantLock = () => writeFileSync(homeInternals(home).lockFile, lockText, { mode: 0o600 });
  const lockUnchanged = () => {
    expect(existsSync(homeInternals(home).lockFile)).toBe(true);
    expect(readFileSync(homeInternals(home).lockFile, "utf8")).toBe(lockText);
  };

  it("the lock functions refuse, and leave the lock as it is", () => {
    plantLock();
    expect(() => lockHolder(home, blind)).toThrow(ProcessUnreadable);
    expect(() => acquireLock(home, "stop", "0.0.1", blind)).toThrow(ProcessUnreadable);
    lockUnchanged();
  });

  for (const name of ["status", "stop", "start"] as const) {
    it(`postern ${name} refuses (exit 2) and changes nothing`, async () => {
      plantLock();
      const run =
        name === "status" ? cmd.status(ctx, false) : name === "stop" ? cmd.stop(ctx) : cmd.start(ctx);
      const err = await run.then(
        (code) => new Error(`it ran and returned ${code}`),
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(LocalRefusal); // the command line maps a refusal to exit 2
      expect((err as Error).message).toContain("cannot tell what process 4242 is");
      lockUnchanged();
    }, 60_000);
  }

  it("a lock of Postern 0.3.0 written without its command line, on a live pid, is not taken as stale", () => {
    const sees: ProcDeps = { isAlive: (p) => p === 4243, commandLine: () => "node x", bootId: () => null };
    const info: LockInfo = {
      pid: 4243,
      role: "run",
      home: home.root,
      startedAt: 1,
      version: "0.3.0",
      cmdline: "",
      bootId: null,
    };
    expect(() => holdsHome(info, home, sees)).toThrow(ProcessUnreadable);
    expect(holdsHome({ ...info, form: CMDLINE_FORM }, home, sees)).toBe(false);
  });
});
