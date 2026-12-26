// Backup and restore through the `postern` command, run for real: the pinned database programs, the gateway,
// throwaway homes on high ports. The join of the local runtime (src/local) and the backup part
// (src/local/backup). Skips with its reason where the platform package is absent, and fails instead in CI,
// as the lifecycle cases do.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  realpathSync,
  openSync,
  fchmodSync,
  closeSync,
} from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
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
  throw new Error(`${PKG} is not installed: in CI the backup cases must run, not skip (npm ci installs it).`);
}
const SKIP = !present || isRoot;
const why = !present ? `${PKG} is not installed` : "Postgres does not run as root";

const MAIN = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
const TSX = import.meta.resolve("tsx");
const SENTINEL = "device-push (no upstream credential — auth is the per-connection webhook secret)";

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

function processesWith(needle: string): number[] {
  return execFileSync("ps", ["-ww", "-A", "-o", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.includes(needle) && !l.includes("ps -ww"))
    .map((l) => Number(l.trim().split(/\s+/)[0]));
}

/** Every file under `dir` with its size and content hash: what "changes nothing" is checked against. */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile())
        out[path.relative(dir, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

interface Home {
  root: string;
  rest: number;
  mcp: number;
}

async function until(
  what: string,
  ms: number,
  fn: () => boolean | Promise<boolean>,
  every = 100,
): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, every));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

describe.skipIf(SKIP)(`backup and restore through the command (skipped when ${why})`, () => {
  let base: string;
  let cwd: string;
  const homes: Home[] = [];

  async function newHome(name: string, extra = "", writeSettings = true): Promise<Home> {
    const h: Home = { root: path.join(base, name), rest: await freePort(), mcp: await freePort() };
    if (writeSettings) settings(h, extra);
    homes.push(h);
    return h;
  }
  function settings(h: Home, extra = ""): void {
    mkdirSync(h.root, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(h.root, "settings.env"),
      `REST_PORT=${h.rest}\nMCP_HTTP_PORT=${h.mcp}\n${extra}`,
      {
        mode: 0o600,
      },
    );
  }

  function postern(args: string[], h: Home, encoding: "utf8" | "buffer" = "utf8") {
    const r = spawnSync(process.execPath, ["--import", TSX, MAIN, ...args, "--home", h.root], {
      cwd,
      env: process.env,
      encoding: encoding === "utf8" ? "utf8" : undefined,
      maxBuffer: 256 * 1024 * 1024,
      timeout: 180_000,
    });
    return {
      code: r.status,
      stdout: r.stdout as unknown as string | Buffer,
      stderr: String(r.stderr),
      out: `${String(r.stdout)}${String(r.stderr)}`,
    };
  }

  function call(
    h: Home,
    method: string,
    pathname: string,
    headers: Record<string, string> = {},
    body?: string,
  ) {
    return new Promise<{ status: number; body: string }>((resolve) => {
      const req = request(
        { host: "127.0.0.1", port: h.rest, method, path: pathname, headers, agent: false, timeout: 5_000 },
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
  const admin = (h: Home) => ({ Host: `localhost:${h.rest}`, "Content-Type": "application/json" });

  async function mintKey(h: Home, agentId: string): Promise<string> {
    const r = await call(
      h,
      "POST",
      "/api/agents",
      admin(h),
      JSON.stringify({ agentId, sectors: ["health"], expiresInDays: 1 }),
    );
    expect(r.status).toBe(201);
    return (JSON.parse(r.body) as { key: string }).key;
  }
  async function sealCredential(h: Home): Promise<void> {
    const cred = await call(
      h,
      "POST",
      "/api/credentials",
      admin(h),
      JSON.stringify({ provider: "apple_health", secret: SENTINEL }),
    );
    expect(cred.status).toBe(201);
    const credentialId = (JSON.parse(cred.body) as { credentialId: string }).credentialId;
    const conn = await call(
      h,
      "POST",
      "/api/connectors",
      admin(h),
      JSON.stringify({ credentialId, sector: "health" }),
    );
    expect(conn.status).toBe(201);
  }
  const read = async (h: Home, key: string) =>
    (await call(h, "GET", "/api/context", { Authorization: `Bearer ${key}` })).status;
  const servers = (h: Home) => processesWith(`-D ${path.join(h.root, "pg")}`);
  const status = (h: Home) =>
    JSON.parse(String(postern(["status", "--json"], h).stdout)) as Record<string, unknown>;

  let first: Home;
  let before = "";
  let after = "";
  let whileRunning = "";
  let whileStopped = "";

  // Shared memory of a hard-killed Postgres is taken back at the end (segments.fixtures.ts).
  let guard: ReturnType<typeof segmentGuard> | null = null;

  beforeAll(async () => {
    guard = segmentGuard();
    const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
    mkdirSync(parent, { recursive: true });
    // The real path: the command settles its home on it, and the processes show it (macOS: /var is a link).
    base = realpathSync(mkdtempSync(path.join(parent, "owc-bk-")));
    cwd = path.join(base, "cwd");
    mkdirSync(cwd);
  });

  afterAll(async () => {
    if (!base) return;
    for (const h of homes) postern(["stop"], h);
    for (const h of homes) for (const pid of servers(h)) process.kill(pid, "SIGKILL");
    try {
      await guard?.finish();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 120_000);

  it("backs up while Postern runs, and while it is stopped (the database runs for the call only)", async () => {
    first = await newHome("h1");
    expect(postern(["start"], first).code).toBe(0);
    before = await mintKey(first, "made-before-the-backup");
    await sealCredential(first);

    whileRunning = path.join(base, "while-running.tar.gz");
    const r1 = postern(["backup", "--out", whileRunning], first);
    expect(r1.code, r1.out).toBe(0);
    expect(r1.stdout).toBe(""); // every message goes to stderr
    expect(r1.stderr.trim().split("\n").at(-1)).toContain("This backup holds the vault key");
    expect(statSync(whileRunning).mode & 0o777).toBe(0o600);
    expect(status(first)).toMatchObject({ running: true, healthy: true }); // the backup left it serving

    after = await mintKey(first, "made-after-the-backup");
    expect(postern(["stop"], first).code).toBe(0);
    expect(servers(first)).toEqual([]);

    whileStopped = path.join(base, "while-stopped.tar.gz");
    const backup = spawn(
      process.execPath,
      ["--import", TSX, MAIN, "backup", "--out", whileStopped, "--home", first.root],
      {
        cwd,
        stdio: "ignore",
      },
    );
    const exited = new Promise<number>((r) => backup.once("exit", (c) => r(c ?? 1)));
    let done = false;
    void exited.then(() => (done = true));
    // While it runs, status never claims that Postern runs: only a backup does.
    while (!done) {
      expect(status(first)).toMatchObject({ running: false, pid: null, healthy: null });
      await new Promise((r) => setImmediate(r));
    }
    expect(await exited).toBe(0);
    expect(servers(first)).toEqual([]); // the database it started for the call is stopped again
    expect(existsSync(path.join(first.root, "run", "postern.lock"))).toBe(false);
    expect(statSync(whileStopped).size).toBeGreaterThan(0);
  }, 300_000);

  it("--stdout writes only the archive; a refused one writes nothing and exits 2", async () => {
    const r = postern(["backup", "--stdout"], first, "buffer");
    expect(r.code, r.out).toBe(0);
    const bytes = r.stdout as Buffer;
    expect(bytes.subarray(0, 2).toString("hex")).toBe("1f8b"); // gzip, from the first byte
    expect(r.stderr).toContain(`${bytes.length} bytes`); // the archive and nothing else
    expect(servers(first)).toEqual([]);

    const empty = await newHome("he");
    const refused = postern(["backup", "--stdout"], empty, "buffer");
    expect(refused.code, refused.out).toBe(2);
    expect((refused.stdout as Buffer).length).toBe(0);
    // Into a file that the shell made (`> file`): the refusal says it is empty and can go, and it is 0600.
    const shellFile = path.join(base, "made-by-the-shell.tar.gz");
    const fd = openSync(shellFile, "w", 0o644);
    fchmodSync(fd, 0o644);
    const r2 = spawnSync(
      process.execPath,
      ["--import", TSX, MAIN, "backup", "--stdout", "--home", empty.root],
      {
        cwd,
        stdio: ["ignore", fd, "pipe"],
        encoding: "utf8",
      },
    );
    closeSync(fd);
    expect(r2.status).toBe(2);
    expect(r2.stderr).toContain("it is empty and can be deleted");
    expect(statSync(shellFile).size).toBe(0);
    expect(statSync(shellFile).mode & 0o777).toBe(0o600);
  }, 180_000);

  it("restores into a second, empty home; there the sealed credential opens, the old row is back, the newer one is not", async () => {
    const second = await newHome("h2", "", false); // the home does not exist before the restore
    const r = postern(["restore", whileRunning], second);
    expect(r.code, r.out).toBe(0);
    expect(r.stderr.trim().split("\n").at(-1)).toContain("The vault key is restored at");
    // Which Postern made the backup, in words a person reads (not a migration number).
    const version = (
      JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
    ).version;
    expect(r.stderr).toContain(`from a backup that Postern ${version} made on `);
    expect(r.stderr).toContain(`Start it with: postern start --home ${second.root}`);
    expect(status(second)).toMatchObject({
      running: false,
      data: path.join(second.root, "pg", "data"),
      database: "bundled",
    });
    settings(second); // its own high ports; the restored data does not hold settings
    const started = postern(["start"], second);
    expect(started.out).toContain("Postern is running."); // the vault gate opened the sealed credential
    expect(started.code, started.out).toBe(0);
    expect(await read(second, before)).toBe(200);
    expect([401, 403]).toContain(await read(second, after));
    expect(readFileSync(path.join(second.root, "logs", "postern.log"), "utf8")).not.toMatch(
      /VaultKeyError|SecretAuth/,
    );
    expect(status(second)).toMatchObject({ running: true, healthy: true });
    expect(postern(["stop"], second).code).toBe(0);
  }, 300_000);

  it("a restore into a home that has data is refused (2) and changes nothing, also while Postern runs there", async () => {
    const was = snapshotTree(first.root);
    const r = postern(["restore", whileStopped], first);
    expect(r.code, r.out).toBe(2);
    expect(snapshotTree(first.root)).toEqual(was);

    expect(postern(["start"], first).code).toBe(0);
    const running = postern(["restore", whileStopped], first);
    expect(running.code, running.out).toBe(2);
    expect(await read(first, after)).toBe(200); // untouched
    expect(postern(["stop"], first).code).toBe(0);
  }, 300_000);

  it("a restore killed in the middle leaves the home startable as a new, empty install", async () => {
    const third = await newHome("h3");
    const staging = path.join(third.root, "pg", "data.restore");
    const child = spawn(
      process.execPath,
      ["--import", TSX, MAIN, "restore", whileRunning, "--home", third.root],
      {
        cwd,
        stdio: "ignore",
      },
    );
    const exited = new Promise<number | null>((r) => child.once("exit", (c) => r(c)));
    // Kill it hard while its staging database runs: the worst moment.
    await until(
      "the restore's staging database",
      120_000,
      () => existsSync(path.join(staging, "postmaster.pid")),
      10,
    );
    child.kill("SIGKILL");
    expect(await exited).toBeNull();
    expect(existsSync(path.join(third.root, "pg", "data"))).toBe(false); // nothing was committed

    const started = postern(["start"], third);
    expect(started.out).toContain("Postern is running.");
    expect(started.code, started.out).toBe(0);
    expect(processesWith(`-D ${staging}`)).toEqual([]); // the unfinished restore's server was stopped
    expect(existsSync(staging)).toBe(false);
    expect([401, 403]).toContain(await read(third, before)); // a new, empty install
    expect(postern(["stop"], third).code).toBe(0);
    expect(servers(third)).toEqual([]);
  }, 300_000);

  it("an archive without a key: a start without PCI_MASTER_KEY is refused and makes no key; with it, it starts", async () => {
    const key = `PCI_MASTER_KEY=${randomBytes(32).toString("base64")}\n`;
    const own = await newHome("k", key);
    expect(postern(["start"], own).code).toBe(0);
    await sealCredential(own);
    const ownKey = await mintKey(own, "own-key-agent");
    expect(postern(["stop"], own).code).toBe(0);
    const archive = path.join(base, "own-key.tar.gz");
    const b = postern(["backup", "--out", archive], own);
    expect(b.code, b.out).toBe(0);
    expect(b.stderr.trim().split("\n").at(-1)).toContain("PCI_MASTER_KEY");

    const target = await newHome("kr", "", false);
    const r = postern(["restore", archive], target);
    expect(r.code, r.out).toBe(0);
    expect(r.stderr.trim().split("\n").at(-1)).toContain("PCI_MASTER_KEY");
    settings(target);
    const refused = postern(["start"], target);
    expect(refused.out).toContain("there is no vault key");
    expect(refused.code, refused.out).toBe(2);
    expect(existsSync(path.join(target.root, "vault", "master.key"))).toBe(false);
    expect(servers(target)).toEqual([]);

    settings(target, key);
    expect(postern(["start"], target).code).toBe(0);
    expect(await read(target, ownKey)).toBe(200);
    expect(postern(["stop"], target).code).toBe(0);
  }, 300_000);

  it("a Ctrl-C during the snapshot, and during the archive write, leaves nothing in the output folder or the home", async () => {
    const h = await newHome("ab");
    expect(postern(["start"], h).code).toBe(0);
    const pw = readFileSync(path.join(h.root, "pg", "password"), "utf8").trim();
    const { default: pg } = await import("pg");
    const c = new pg.Client({
      host: path.join(h.root, "run"),
      port: 54321,
      user: "pci",
      password: pw,
      database: "pci",
    });
    await c.connect();
    // Enough rows that the snapshot and the archive each take a moment.
    await c.query(
      `insert into audit_log (tool, decision, args)
       select 'query', 'allow', jsonb_build_object('n', g, 'pad', repeat(md5(g::text), 8)) from generate_series(1, 400000) g`,
    );
    await c.end();
    expect(postern(["stop"], h).code).toBe(0);

    for (const moment of [/^\.postern-backup-\d+-/, /^\.postern-archive-\d+-[0-9a-f]{12}\.tmp$/]) {
      const outDir = mkdtempSync(path.join(base, "out-"));
      const child = spawn(
        process.execPath,
        ["--import", TSX, MAIN, "backup", "--out", path.join(outDir, "b.tar.gz"), "--home", h.root],
        {
          cwd,
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
      await until(`the moment ${moment}`, 120_000, () => readdirSync(outDir).some((f) => moment.test(f)), 5);
      child.kill("SIGINT");
      const code = await exited;
      expect(stderr).toContain("Stopping (SIGINT)");
      expect(code).toBe(1);
      expect(readdirSync(outDir)).toEqual([]); // no archive, no temporary file, no staging folder
      expect(readdirSync(h.root).filter((f) => f.startsWith(".postern-"))).toEqual([]);
      expect(servers(h)).toEqual([]); // the database it started for the call is stopped
      expect(existsSync(path.join(h.root, "run", "postern.lock"))).toBe(false);
    }
  }, 300_000);
});
