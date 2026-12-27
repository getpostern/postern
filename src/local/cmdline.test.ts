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
import { CMDLINE_FORM, acquireLock, holdsHome, isRunOf, lockHolder, type LockInfo } from "./lock.js";
import { ProcessUnreadable, commandLine, type ProcDeps } from "./proc.js";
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

  it("a lock of this build's form with no command line is nobody's", () => {
    const sees: ProcDeps = { isAlive: (p) => p === 4243, commandLine: () => "node x", bootId: () => null };
    const info: LockInfo = {
      pid: 4243,
      role: "run",
      home: home.root,
      startedAt: 1,
      version: "0.0.1",
      cmdline: "",
      bootId: null,
      form: CMDLINE_FORM,
    };
    expect(holdsHome(info, home, sees)).toBe(false);
  });
});

// Review point 1: Postern 0.3.0 on a Linux without `ps` wrote its lock with an EMPTY command line. While that
// supervisor runs, the upgraded commands must find it held (so `stop` stops it), and a lock whose pid now runs
// something else must not block them. MUTATIONS: throw "cannot tell" for it again → red ("is held"); hold it for
// any live pid → red ("not held").
describe("a lock that 0.3.0 wrote with no command line", () => {
  const legacyHome = () => resolveHome({ home: path.join(base, "legacy-empty-home") });
  const lockOf = (pid: number): LockInfo => ({
    pid,
    role: "run",
    home: legacyHome().root,
    startedAt: 1,
    version: "0.3.0",
    cmdline: "",
    bootId: null,
  });

  it("is held while its live process is a `run` of this home", async () => {
    const h = legacyHome();
    const { pid } = await longLived(
      `console.log("up"); setInterval(() => {}, 1000);`,
      ["run", "--home", h.root],
      LOGIN_ENV,
    );
    expect(holdsHome(lockOf(pid), h)).toBe(true);
  }, 120_000);

  it("what counts as a run of this home", () => {
    expect(isRunOf("node /opt/p/dist/cli/main.js run --home /h/a", "/h/a")).toBe(true);
    expect(isRunOf("node /opt/p/dist/cli/main.js run --home=/h/a", "/h/a")).toBe(true);
    expect(isRunOf("node /usr/local/bin/postern run", "/h/a")).toBe(true); // which home it serves: cannot tell
    expect(isRunOf("node /opt/p/dist/cli/main.js run --home /h/b", "/h/a")).toBe(false);
    expect(isRunOf("node /opt/p/dist/cli/main.js run --home /h/a/b", "/h/a")).toBe(false);
    expect(isRunOf("sleep 30", "/h/a")).toBe(false);
  });

  it("is not held when its pid runs something else, or a run of another home", async () => {
    const h = legacyHome();
    const other = await longLived(
      `console.log("up"); setInterval(() => {}, 1000);`,
      ["run", "--home", "/elsewhere/h"],
      LOGIN_ENV,
    );
    const plain = await longLived(`console.log("up"); setInterval(() => {}, 1000);`, [], LOGIN_ENV);
    expect(holdsHome(lockOf(other.pid), h)).toBe(false);
    expect(holdsHome(lockOf(plain.pid), h)).toBe(false);
  }, 120_000);
});

// Review point 2: a process of another user is never the holder, also with its command line copied into the
// lock. Pid 1 belongs to root, the test to a normal user. MUTATION: drop the owner check in commandLine → red.
describe.skipIf(typeof process.getuid !== "function" || process.getuid() === 0)(
  "a process of another user",
  () => {
    it("is never the holder of a lock, whatever line the lock holds", () => {
      const line =
        process.platform === "linux"
          ? readFileSync("/proc/1/cmdline").toString("utf8").split("\0").filter(Boolean).join(" ")
          : execFileSync("/bin/ps", ["-ww", "-o", "args=", "-p", "1"], {
              encoding: "utf8",
              env: { PATH: "/usr/bin:/bin", LC_CTYPE: "UTF-8" },
            }).trim();
      expect(line).not.toBe(""); // guard: the copied line is real
      const home = resolveHome({ home: path.join(base, "owner-home") });
      const copied: LockInfo = {
        pid: 1,
        role: "run",
        home: home.root,
        startedAt: 1,
        version: "0.0.1",
        cmdline: line,
        bootId: null,
        form: CMDLINE_FORM,
      };
      expect(commandLine(1)).toBeNull();
      expect(holdsHome(copied, home)).toBe(false);
    });
  },
);

// Review point 4: the REAL reader, where it cannot read a live process of this user (no /proc, no ps), says "cannot
// tell"; for a process that is gone it says there is none. MUTATION: return null instead of throwing → red.
describe("the real reader where the system cannot read a command line", () => {
  const nowhere = () => ({ ps: path.join(base, "no-ps-here"), proc: path.join(base, "no-proc-here") });

  it("throws ProcessUnreadable for a live process of this user, and answers null once it is gone", async () => {
    const { pid } = await longLived(`console.log("up"); setInterval(() => {}, 1000);`, [], LOGIN_ENV);
    expect(() => commandLine(pid, nowhere())).toThrow(ProcessUnreadable);
    const child = children.find((c) => c.pid === pid)!;
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.kill("SIGKILL");
    });
    expect(commandLine(pid, nowhere())).toBeNull();
  }, 120_000);
});
