// The correctness review of the postern command, each finding run for real: the pinned database programs,
// throwaway homes on high ports. Skips with its reason where the platform package is absent, and fails
// instead in CI.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { segmentGuard } from "./segments.fixtures.js";
import { fileURLToPath } from "node:url";
import pg from "pg";

const PKG = `@embedded-postgres/${process.platform}-${process.arch}`;
let present = true;
try {
  await import(PKG);
} catch {
  present = false;
}
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!present && process.env.CI)
  throw new Error(`${PKG} is not installed: in CI these cases must run, not skip.`);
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

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function processesWith(needle: string): number[] {
  return execFileSync("ps", ["-ww", "-A", "-o", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.includes(needle) && !l.includes("ps -ww"))
    .map((l) => Number(l.trim().split(/\s+/)[0]));
}

async function until(what: string, ms: number, fn: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

interface Home {
  root: string;
  rest: number;
  mcp: number;
}

describe.skipIf(SKIP)("the correctness review, run for real", () => {
  let base: string;
  const homes: Home[] = [];
  const children: ChildProcess[] = [];

  async function newHome(name: string): Promise<Home> {
    const h = { root: path.join(base, name), rest: await freePort(), mcp: await freePort() };
    mkdirSync(h.root, { mode: 0o700 });
    writeFileSync(path.join(h.root, "settings.env"), `REST_PORT=${h.rest}\nMCP_HTTP_PORT=${h.mcp}\n`, {
      mode: 0o600,
    });
    homes.push(h);
    return h;
  }
  const postern = (args: string[], home: string) =>
    spawnSync(process.execPath, ["--import", TSX, MAIN, ...args, "--home", home], {
      cwd: base,
      env: process.env,
      encoding: "utf8",
      timeout: 180_000,
    });
  const out = (r: ReturnType<typeof postern>) => `${r.stdout}${r.stderr}`;
  const pm = (h: Home) =>
    Number(readFileSync(path.join(h.root, "pg", "data", "postmaster.pid"), "utf8").split("\n")[0]);
  const sup = (h: Home) =>
    (
      JSON.parse(readFileSync(path.join(h.root, "run", "state.json"), "utf8")) as {
        pid: number;
        phase: string;
      }
    ).pid;
  const servers = (h: Home) => processesWith(`-D ${path.join(h.root, "pg")}`);
  const healthz = (h: Home) =>
    new Promise<number>((resolve) => {
      const req = request(
        { host: "127.0.0.1", port: h.rest, path: "/healthz", agent: false, timeout: 2_000 },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(0));
      req.end();
    });
  const client = (h: Home) =>
    new pg.Client({
      host: path.join(h.root, "run"),
      port: 54321,
      user: "pci",
      password: readFileSync(path.join(h.root, "pg", "password"), "utf8").trim(),
      database: "pci",
    });

  // Shared memory of a hard-killed Postgres is taken back at the end (segments.fixtures.ts).
  let guard: ReturnType<typeof segmentGuard> | null = null;

  beforeAll(() => {
    guard = segmentGuard();
    const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
    mkdirSync(parent, { recursive: true });
    // The real path: the command settles its home on it, and the processes show it (macOS: /var is a link).
    base = realpathSync(mkdtempSync(path.join(parent, "owc-cr-")));
  });
  afterAll(async () => {
    if (!base) return;
    for (const c of children) c.kill("SIGKILL");
    for (const h of homes) postern(["stop"], h.root);
    for (const h of homes) for (const pid of servers(h)) process.kill(pid, "SIGKILL");
    try {
      await guard?.finish();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 120_000);

  it("the cluster is UTF8 with ICU, on UTC, its socket 0700, and round-trips non-ASCII text and a jsonb escape", async () => {
    const h = await newHome("enc");
    expect(postern(["start"], h.root).status).toBe(0);
    const c = client(h);
    await c.connect();
    try {
      const r = await c.query(
        `select pg_encoding_to_char(d.encoding) enc, d.datlocprovider prov, current_setting('TimeZone') tz,
                $1::text t, upper('héllo') up, ('{"a":"\\u00e9"}'::jsonb ->> 'a') j
           from pg_database d where d.datname = 'pci'`,
        ["Zoë Ångström 😀"],
      );
      expect(r.rows[0]).toEqual({
        enc: "UTF8",
        prov: "i",
        tz: "UTC",
        t: "Zoë Ångström 😀",
        up: "HÉLLO",
        j: "é",
      });
    } finally {
      await c.end();
    }
    expect(statSync(path.join(h.root, "run", ".s.PGSQL.54321")).mode & 0o777).toBe(0o700);

    // runningVersion tells the truth after an update (acceptance 8).
    const state = path.join(h.root, "run", "state.json");
    writeFileSync(
      state,
      JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), version: "0.0.0-old" }),
    );
    const report = JSON.parse(postern(["status", "--json"], h.root).stdout) as {
      runningVersion: string | null;
    };
    expect(report.runningVersion).toBe("0.0.0-old");
  }, 240_000);

  it("a stop through another spelling of the home stops it cleanly; a wrong lock verdict never kills a supervised server", async () => {
    const h = homes[0];
    symlinkSync(h.root, path.join(base, "enc-link"));
    const s = sup(h);
    const stopped = postern(["stop"], path.join(base, "enc-link"));
    expect(out(stopped)).toContain("Postern is stopped.");
    expect(alive(s)).toBe(false);
    expect(servers(h)).toEqual([]);

    expect(postern(["start"], h.root).status).toBe(0);
    const p = pm(h);
    // A lock judged wrong (here: removed): stop must not take the live, supervised server for a left-over.
    rmSync(path.join(h.root, "run", "postern.lock"));
    const r = postern(["stop"], h.root);
    expect(out(r)).toContain("run by a live Postern supervisor");
    expect(r.status).toBe(2);
    expect(alive(p)).toBe(true);
    expect(await healthz(h)).toBe(200);
    // The supervisor notices that its lock is gone and stops itself, taking its database with it.
    await until("the supervisor to stop", 30_000, () => servers(h).length === 0);
  }, 240_000);

  it("after a kill -9 of the database while a backend is busy, it waits for the old processes and comes back", async () => {
    const h = await newHome("busy");
    expect(postern(["start"], h.root).status).toBe(0);
    const c = client(h);
    c.on("error", () => {});
    await c.connect();
    const busy = c.query("select count(*) from generate_series(1, 150000000)").catch(() => null);
    await new Promise((r) => setTimeout(r, 500));
    const p = pm(h);
    const s = sup(h);
    process.kill(p, "SIGKILL");
    await until("a new database server that answers", 180_000, async () => {
      const now = existsSync(path.join(h.root, "pg", "data", "postmaster.pid")) ? pm(h) : p;
      const log = readFileSync(path.join(h.root, "logs", "postern.log"), "utf8");
      return (
        now !== p &&
        alive(now) &&
        (await healthz(h)) === 200 &&
        log.includes("the database server runs again")
      );
    });
    expect(alive(s)).toBe(true);
    await busy;
    await c.end().catch(() => {});
    expect(readFileSync(path.join(h.root, "logs", "postern.log"), "utf8")).toContain(
      "the database server runs again",
    );
  }, 240_000);

  it("a database that truly cannot start again ends in a loud stop that leaves nothing", async () => {
    const h = await newHome("broken");
    expect(postern(["start"], h.root).status).toBe(0);
    const s = sup(h);
    appendFileSync(path.join(h.root, "pg", "data", "postgresql.conf"), "\nthis is not a setting\n");
    process.kill(pm(h), "SIGKILL");
    await until("the supervisor to give up", 60_000, () => !alive(s));
    expect(servers(h)).toEqual([]);
    expect(existsSync(path.join(h.root, "run", "postern.lock"))).toBe(false);
    expect(readFileSync(path.join(h.root, "logs", "postern.log"), "utf8")).toContain(
      "could not be started again",
    );
  }, 120_000);

  it("a SIGTERM while the gateway boots is not lost: it stops soon, and leaves nothing", async () => {
    const h = await newHome("boot");
    const child = spawn(process.execPath, ["--import", TSX, MAIN, "run", "--home", h.root], {
      cwd: base,
      stdio: "ignore",
    });
    children.push(child);
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    await until("the gateway's boot", 60_000, () => {
      try {
        return (
          (JSON.parse(readFileSync(path.join(h.root, "run", "state.json"), "utf8")) as { phase: string })
            .phase === "starting-gateway"
        );
      } catch {
        return false;
      }
    });
    child.kill("SIGTERM");
    const t = Date.now();
    expect(await exited).toBe(0);
    expect(Date.now() - t).toBeLessThan(15_000);
    expect(servers(h)).toEqual([]);
    expect(readFileSync(path.join(h.root, "logs", "postgres.log"), "utf8").length).toBeGreaterThan(0);
  }, 120_000);

  it("a port taken on [::1] is refused before anything is written", async () => {
    const h = await newHome("v6");
    let v6: Server | null = createServer();
    const ok = await new Promise<boolean>((resolve) => {
      v6!.once("error", () => resolve(false));
      v6!.listen(h.rest, "::1", () => resolve(true));
    });
    if (!ok) v6 = null; // no IPv6 loopback on this machine: nothing to take
    try {
      if (!v6) return;
      const r = postern(["start"], h.root);
      expect(out(r)).toContain(`Port ${h.rest}`);
      expect(r.status).toBe(2);
      expect(readdirSync(h.root)).toEqual(["settings.env"]);
    } finally {
      v6?.close();
    }
  }, 120_000);

  it("two starts at the same instant end in one install, and both say it runs", async () => {
    const h = await newHome("twin");
    const one = () =>
      new Promise<{ code: number | null; text: string }>((resolve) => {
        const c = spawn(process.execPath, ["--import", TSX, MAIN, "start", "--home", h.root], { cwd: base });
        let text = "";
        c.stdout.on("data", (d) => (text += d));
        c.stderr.on("data", (d) => (text += d));
        c.once("exit", (code) => resolve({ code, text }));
      });
    const [a, b] = await Promise.all([one(), one()]);
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(`${a.text}${b.text}`).toMatch(/already runs/);
    expect(servers(h).length).toBe(1);
    expect(processesWith(`run --home ${h.root}`).length).toBe(1);
  }, 240_000);

  it("stop after a hard kill of the supervisor leaves nothing; the shutdown stops the database itself", async () => {
    const h = homes.find((x) => x.root.endsWith("twin")) as Home;
    process.kill(sup(h), "SIGKILL");
    await until("the orphan to be alone", 10_000, () => processesWith(`run --home ${h.root}`).length === 0);
    expect(servers(h).length).toBe(1);
    const r = postern(["stop"], h.root);
    expect(r.status).toBe(0);
    expect(servers(h)).toEqual([]);

    // The gateway's own shutdown hands back to the supervisor, which stops the database (the exit callback).
    expect(postern(["start"], h.root).status).toBe(0);
    process.kill(sup(h), "SIGTERM");
    await until(
      "the stop",
      60_000,
      () => servers(h).length === 0 && processesWith(`run --home ${h.root}`).length === 0,
    );
    expect(readFileSync(path.join(h.root, "logs", "postern.log"), "utf8")).toContain(
      "the database server is stopped",
    );
  }, 240_000);

  it("refuses, before anything is written, a data folder of another Postgres major and a home whose socket path is too long", async () => {
    const h = homes.find((x) => x.root.endsWith("twin")) as Home;
    const version = path.join(h.root, "pg", "data", "PG_VERSION");
    writeFileSync(version, "15\n");
    const r = postern(["start"], h.root);
    expect(out(r)).toContain("made by Postgres 15");
    expect(r.status).toBe(2);
    expect(readFileSync(version, "utf8")).toBe("15\n");
    writeFileSync(version, "16\n");

    const deep = path.join(base, "d".repeat(120));
    const r2 = postern(["start"], deep);
    expect(out(r2)).toContain("too deep");
    expect(r2.status).toBe(2);
    expect(existsSync(deep)).toBe(false);
  }, 120_000);
});
