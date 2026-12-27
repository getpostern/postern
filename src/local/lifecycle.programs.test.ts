// The life of one install, run for real: the `postern` command, the pinned database programs, the gateway.
// Each case below is a hard case of the plan (acceptance 4, 5, 6, 7) on a throwaway home with high ports.
//
// It needs the platform package of this machine (@embedded-postgres/<platform>-<arch>, an optional
// dependency). Where that is absent the cases skip and say why; in CI (CI=true) an absent package is a
// failure, never a silent skip. The home folder is made under POSTERN_TEST_HOME_BASE, else the system's temp
// folder; never the default ~/.postern.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  statSync,
  rmSync,
  readdirSync,
  renameSync,
  realpathSync,
} from "node:fs";
import { createServer } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { segmentGuard } from "./segments.fixtures.js";
import { fileURLToPath } from "node:url";

const PKG = `@embedded-postgres/${process.platform}-${process.arch}`;
let present = true;
try {
  await import(PKG);
} catch {
  present = false;
}
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!present && process.env.CI) {
  throw new Error(
    `${PKG} is not installed: in CI the lifecycle cases must run, not skip (npm ci installs it).`,
  );
}
const SKIP = !present || isRoot;
const why = !present ? `${PKG} is not installed` : "Postgres does not run as root";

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

function sha(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Every live process whose command line holds `needle`. */
function processesWith(needle: string): number[] {
  const out = execFileSync("ps", ["-ww", "-A", "-o", "pid=,args="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(needle) && !l.includes("ps -ww"))
    .map((l) => Number(l.trim().split(/\s+/)[0]));
}

/** The TCP addresses a process listens on, as "address:port", from lsof or (where it is absent) ss. */
function listening(pid: number): string[] {
  try {
    const out = execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return [
      ...new Set(
        out
          .split("\n")
          .filter((l) => l.startsWith("n"))
          .map((l) => l.slice(1)),
      ),
    ];
  } catch (err) {
    if ((err as { status?: number }).status === 1) return []; // lsof: nothing matched
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const out = execFileSync("ss", ["-ltnpH"], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(`pid=${pid},`))
    .map((l) => l.trim().split(/\s+/)[3]);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, ms: number, fn: () => Promise<boolean> | boolean): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

describe.skipIf(SKIP)(`the life of one install (skipped when ${why})`, () => {
  let base: string;
  let root: string;
  let rest: number;
  let mcp: number;
  let cwdA: string;
  let cwdB: string;
  let agentKey = "";
  const others: ChildProcess[] = [];

  const dataDir = () => path.join(root, "pg", "data");
  const keyFile = () => path.join(root, "vault", "master.key");
  const postmasterPid = () =>
    Number(readFileSync(path.join(dataDir(), "postmaster.pid"), "utf8").split("\n")[0]);
  const supervisorPid = () =>
    (JSON.parse(readFileSync(path.join(root, "run", "state.json"), "utf8")) as { pid: number }).pid;
  const servers = () => processesWith(`-D ${dataDir()}`);
  const supervisors = () => processesWith(`run --home ${root}`);

  function postern(args: string[], cwd: string) {
    // POSTERN_HOME, not --home: the home must come out the same from any working folder.
    const r = spawnSync(process.execPath, ["--import", TSX, MAIN, ...args], {
      cwd,
      env: { ...process.env, POSTERN_HOME: root },
      encoding: "utf8",
      timeout: 180_000,
    });
    if (process.env.POSTERN_TEST_KEEP)
      process.stderr.write(`$ postern ${args.join(" ")}\n${r.stdout}${r.stderr}\n`);
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  }

  /**
   * One request on its own connection. fetch() would reuse a pooled connection to this port from before a
   * restart, which the new server never saw, and read a reset that says nothing about the gateway.
   */
  function call(method: string, pathname: string, headers: Record<string, string> = {}, body?: string) {
    return new Promise<{ status: number; body: string }>((resolve) => {
      const req = request(
        { host: "127.0.0.1", port: rest, method, path: pathname, headers, agent: false, timeout: 5_000 },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve({ status: 0, body: "" }));
      req.end(body);
    });
  }

  const healthz = async (): Promise<number> => (await call("GET", "/healthz")).status;
  const agentRead = async (): Promise<number> =>
    (await call("GET", "/api/context", { Authorization: `Bearer ${agentKey}` })).status;

  // Shared memory of a hard-killed Postgres is taken back at the end (segments.fixtures.ts).
  let guard: ReturnType<typeof segmentGuard> | null = null;

  beforeAll(async () => {
    guard = segmentGuard();
    const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
    mkdirSync(parent, { recursive: true });
    // The real path: the command settles its home on it, and the processes show it (macOS: /var is a link).
    base = realpathSync(mkdtempSync(path.join(parent, "owc-life-")));
    root = path.join(base, "h");
    cwdA = path.join(base, "cwd-a");
    cwdB = path.join(base, "cwd-b");
    mkdirSync(cwdA);
    mkdirSync(cwdB);
    rest = await freePort();
    mcp = await freePort();
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(path.join(root, "settings.env"), `REST_PORT=${rest}\nMCP_HTTP_PORT=${mcp}\n`, {
      mode: 0o600,
    });
  });

  afterAll(async () => {
    if (!root) return;
    postern(["stop"], cwdA);
    for (const o of others) o.kill("SIGKILL");
    for (const pid of [...supervisors(), ...servers()]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    try {
      await guard?.finish();
    } finally {
      if (!process.env.POSTERN_TEST_KEEP) rmSync(base, { recursive: true, force: true });
    }
  }, 120_000);

  it("starts with one command, and a start from another working folder is the same install and changes nothing", async () => {
    const settingsBefore = readFileSync(path.join(root, "settings.env"), "utf8");
    const first = postern(["start"], cwdA);
    expect(first.out).toContain("Postern is running.");
    // What brings it back, and the command for it (the-npm-install-behaves-as-the-container-did.md, item 4).
    // MUTATION: drop the comebackLines output from start → red.
    expect(first.out).toContain("Nothing starts it again after a crash or a restart of this computer.");
    expect(first.out).toContain("To start it at login and after a crash: postern autostart on");
    expect(first.code).toBe(0);
    // Not the default home: every hint names it, or it would act on the default one.
    expect(first.out).toContain(`postern stop --home ${root}`);
    expect(await healthz()).toBe(200);
    // A settings file written before the first start is kept as it was.
    expect(readFileSync(path.join(root, "settings.env"), "utf8")).toBe(settingsBefore);
    // Both edges listen on this machine only, and the database on no address at all (acceptance 12, 13).
    expect(listening(supervisorPid()).sort()).toEqual([`127.0.0.1:${mcp}`, `127.0.0.1:${rest}`].sort());
    expect(listening(postmasterPid())).toEqual([]);
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    const key = { sha: sha(keyFile()), ino: statSync(keyFile()).ino };
    const s1 = supervisorPid();
    const p1 = postmasterPid();
    expect(servers()).toEqual([p1]);

    // An agent key, minted on the admin port: the data that a later start must still hold.
    const minted = await call(
      "POST",
      "/api/agents",
      { Host: `localhost:${rest}`, "Content-Type": "application/json" },
      JSON.stringify({ agentId: "lifecycle-test", sectors: ["contacts"], expiresInDays: 1 }),
    );
    expect(minted.status).toBe(201);
    agentKey = (JSON.parse(minted.body) as { key: string }).key;
    expect(await agentRead()).toBe(200);

    const second = postern(["start"], cwdB);
    expect(second.code).toBe(0);
    expect(second.out).toContain("already runs");
    expect(supervisorPid()).toBe(s1);
    expect(postmasterPid()).toBe(p1);
    expect(servers()).toEqual([p1]); // never two database servers on one data folder
    expect(supervisors()).toEqual([s1]);
    expect({ sha: sha(keyFile()), ino: statSync(keyFile()).ino }).toEqual(key);
    // Neither working folder got a key or a database of its own.
    expect(readdirSync(cwdA)).toEqual([]);
    expect(readdirSync(cwdB)).toEqual([]);

    const status = postern(["status", "--json"], cwdB);
    expect(status.code).toBe(0);
    const report = JSON.parse(status.out) as Record<string, unknown>;
    expect(report).toMatchObject({
      running: true,
      pid: s1,
      console: `http://localhost:${rest}`,
      agent: `http://127.0.0.1:${mcp}/mcp`,
      home: root,
      data: dataDir(),
      database: "bundled",
      healthy: true,
    });
  }, 240_000);

  it("stop leaves nothing running, and a start from another folder has the same key and the same data", async () => {
    const key = { sha: sha(keyFile()), ino: statSync(keyFile()).ino };
    const s = supervisorPid();
    // What launchd or systemd does to stop it: SIGTERM to the supervisor. The database goes with it, after
    // the gateway's shutdown, with no help from `postern stop`.
    process.kill(s, "SIGTERM");
    await until("the supervisor to stop", 60_000, () => !alive(s));
    expect(servers()).toEqual([]);
    expect(postern(["start"], cwdA).code).toBe(0);
    const s2 = supervisorPid();
    const stopped = postern(["stop"], cwdA);
    expect(stopped.code).toBe(0);
    expect(alive(s2)).toBe(false);
    expect(servers()).toEqual([]);
    expect(supervisors()).toEqual([]);
    expect(existsSync(path.join(root, "run", "postern.lock"))).toBe(false);
    expect(postern(["status", "--json"], cwdA).code).toBe(3);

    expect(postern(["start"], cwdB).code).toBe(0);
    expect({ sha: sha(keyFile()), ino: statSync(keyFile()).ino }).toEqual(key);
    expect(await agentRead()).toBe(200); // the same database: the key minted before still works
    expect(readdirSync(cwdB)).toEqual([]);
  }, 240_000);

  it("after a kill -9 of the supervisor, the next start works with no help", async () => {
    const s = supervisorPid();
    const p = postmasterPid();
    process.kill(s, "SIGKILL");
    await until("the supervisor to die", 10_000, () => !alive(s));
    expect(alive(p)).toBe(true); // the database server outlived its parent (evidence page, trap 3)

    const again = postern(["start"], cwdA);
    expect(again.out).toContain("Postern is running.");
    expect(again.code).toBe(0);
    expect(alive(p)).toBe(false); // the left-over was stopped, after it was verified
    expect(servers()).toEqual([postmasterPid()]);
    expect(await agentRead()).toBe(200);
  }, 240_000);

  it("after a kill -9 of the database, the gateway does not stay healthy: the database comes back", async () => {
    const p = postmasterPid();
    const s = supervisorPid();
    process.kill(p, "SIGKILL");
    await until("a new database server that answers", 60_000, async () => {
      const now = existsSync(path.join(dataDir(), "postmaster.pid")) ? postmasterPid() : p;
      return now !== p && alive(now) && (await healthz()) === 200;
    });
    expect(supervisorPid()).toBe(s);
    expect(await agentRead()).toBe(200);
    expect(readFileSync(path.join(root, "logs", "postern.log"), "utf8")).toContain("stopped by itself");
  }, 120_000);

  it("a second gateway on the same database is refused, from another home", async () => {
    const root2 = path.join(base, "h2");
    mkdirSync(root2, { mode: 0o700 });
    const password = readFileSync(path.join(root, "pg", "password"), "utf8").trim();
    const url = `postgres://pci:${password}@localhost:54321/pci?host=${encodeURIComponent(path.join(root, "run"))}`;
    writeFileSync(
      path.join(root2, "settings.env"),
      `DATABASE_URL=${url}\nREST_PORT=${await freePort()}\nMCP_HTTP_PORT=${await freePort()}\n`,
      { mode: 0o600 },
    );
    const r = spawnSync(process.execPath, ["--import", TSX, MAIN, "run", "--home", root2], {
      cwd: cwdA,
      env: process.env,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(`${r.stdout}${r.stderr}`).toContain("Another Postern gateway already serves this database");
    expect(r.status).not.toBe(0);
    expect(await healthz()).toBe(200); // the first one is untouched
  }, 180_000);

  it("a stale lock whose pid belongs to another live program does not block the start", async () => {
    expect(postern(["stop"], cwdA).code).toBe(0);
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
    others.push(other);
    await until("the other program", 5_000, () => other.pid !== undefined && alive(other.pid));
    const pid = other.pid as number;
    // What a reboot can leave: both lock files name a pid that is now another program's.
    writeFileSync(
      path.join(root, "run", "postern.lock"),
      JSON.stringify({
        pid,
        role: "run",
        home: root,
        startedAt: Date.now(),
        version: "0.0.1",
        cmdline: `node ${MAIN} run --home ${root}`,
      }),
    );
    writeFileSync(
      path.join(dataDir(), "postmaster.pid"),
      [
        pid,
        dataDir(),
        Math.floor(Date.now() / 1000),
        54321,
        path.join(root, "run"),
        "",
        "0 0",
        "ready   ",
        "",
      ].join("\n"),
    );
    const r = postern(["start"], cwdA);
    expect(r.out).toContain("Postern is running.");
    expect(r.code).toBe(0);
    expect(alive(pid)).toBe(true); // never signalled
    expect(await agentRead()).toBe(200);

    expect(postern(["stop"], cwdA).code).toBe(0);
    expect(servers()).toEqual([]);
    expect(supervisors()).toEqual([]);
  }, 240_000);

  it("a bind address in settings.env is refused before anything is made (acceptance 13)", () => {
    for (const key of ["REST_HOST", "MCP_HTTP_HOST"]) {
      const other = path.join(base, `bind-${key}`);
      mkdirSync(other, { mode: 0o700 });
      writeFileSync(path.join(other, "settings.env"), `${key}=0.0.0.0\nREST_PORT=1\nMCP_HTTP_PORT=2\n`, {
        mode: 0o600,
      });
      const r = spawnSync(process.execPath, ["--import", TSX, MAIN, "start", "--home", other], {
        cwd: cwdA,
        env: process.env,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(`${r.stdout}${r.stderr}`).toContain(`${key} is not a setting here`);
      expect(r.status).toBe(2);
      expect(readdirSync(other)).toEqual(["settings.env"]);
    }
  }, 120_000);

  it("a database with stored credentials and no vault key is refused before a new key is made", async () => {
    expect(postern(["start"], cwdA).code).toBe(0);
    const json = { Host: `localhost:${rest}`, "Content-Type": "application/json" };
    const cred = await call(
      "POST",
      "/api/credentials",
      json,
      JSON.stringify({
        provider: "apple_health",
        secret: "device-push (no upstream credential — auth is the per-connection webhook secret)",
      }),
    );
    expect(cred.status).toBe(201);
    const credentialId = (JSON.parse(cred.body) as { credentialId: string }).credentialId;
    const conn = await call(
      "POST",
      "/api/connectors",
      json,
      JSON.stringify({ credentialId, sector: "health" }),
    );
    expect(conn.status).toBe(201);
    expect(postern(["stop"], cwdA).code).toBe(0);

    // As after a restore of a backup whose key was given as PCI_MASTER_KEY: the home has no key file.
    const kept = `${keyFile()}.kept`;
    renameSync(keyFile(), kept);
    const r = postern(["start"], cwdA);
    expect(r.out).toContain("there is no vault key");
    expect(r.code).toBe(2);
    expect(existsSync(keyFile())).toBe(false); // no stray key in the way
    expect(servers()).toEqual([]);

    renameSync(kept, keyFile());
    expect(postern(["start"], cwdA).code).toBe(0); // the right key: it opens again
    expect(postern(["stop"], cwdA).code).toBe(0);
  }, 240_000);
});
