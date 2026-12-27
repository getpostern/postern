// One gateway per database stays true after the database dropped its sessions
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 6, acceptance 7). Run for real: the
// `postern run` command, the pinned database programs, the gateway, on a throwaway home with high ports.
//
//   1. A backend killed hard makes the server end EVERY session and stay up (it does not exit, so the restart
//      path never runs). The supervisor takes its instance lock again on a new session.
//   2. When the lock's session ends and another session takes the lock first, another gateway could serve this
//      database: the supervisor stops loudly, with a non-zero exit.
//
// MUTATIONS: remove `void keepInstance()` from the watch → case 1 goes red (the lock is never held again);
// replace its `stopLoudly(…)` for a lock held elsewhere with a plain return → case 2 goes red (it keeps running).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { segmentGuard } from "./segments.fixtures.js";
import { INSTANCE_LOCK_KEY } from "./supervisor.js";
import { SOCKET_PORT } from "./cluster.js";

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
    `${PKG} is not installed: in CI the instance lock cases must run, not skip (npm ci installs it).`,
  );
}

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

async function until<T>(what: string, ms: number, fn: () => Promise<T | null> | T | null): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let got: T | null = null;
    try {
      got = await fn();
    } catch {
      got = null; // the database may be recovering: ask again
    }
    if (got !== null) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

describe.skipIf(!present || isRoot)("the instance lock after the database dropped its sessions", () => {
  let base: string;
  let root: string;
  let guard: ReturnType<typeof segmentGuard> | null = null;
  let child: ChildProcess | null = null;
  let said = "";
  let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  const db = async (): Promise<pg.Client> => {
    const c = new pg.Client({
      host: path.join(root, "run"),
      port: SOCKET_PORT,
      user: "pci",
      database: "pci",
      password: readFileSync(path.join(root, "pg", "password"), "utf8").trim(),
      connectionTimeoutMillis: 3_000,
    });
    c.on("error", () => {});
    await c.connect();
    return c;
  };
  /** The pid of the backend that holds the instance lock; null when nobody holds it. */
  const holder = async (): Promise<number | null> => {
    const c = await db();
    try {
      const r = await c.query<{ pid: number }>(
        `select pid from pg_locks where locktype = 'advisory' and granted and objsubid = 1
            and ((classid::bigint << 32) | objid::bigint) = $1`,
        [INSTANCE_LOCK_KEY],
      );
      return r.rows[0]?.pid ?? null;
    } finally {
      await c.end().catch(() => {});
    }
  };

  beforeAll(async () => {
    guard = segmentGuard();
    const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
    mkdirSync(parent, { recursive: true });
    base = realpathSync(mkdtempSync(path.join(parent, "owch-inst-")));
    root = path.join(base, "h");
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(
      path.join(root, "settings.env"),
      `REST_PORT=${await freePort()}\nMCP_HTTP_PORT=${await freePort()}\n`,
      { mode: 0o600 },
    );
    child = spawn(process.execPath, ["--import", TSX, MAIN, "run", "--home", root], {
      env: { ...process.env, POSTERN_HOME: root },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const c = child;
    c.stdout!.on("data", (d) => (said += String(d)));
    c.stderr!.on("data", (d) => (said += String(d)));
    exited = new Promise((resolve) => c.once("exit", (code, signal) => resolve({ code, signal })));
    await until("the run to serve", 180_000, () => {
      if (c.exitCode !== null) throw new Error(`the run ended early (${c.exitCode}):\n${said}`);
      const s = JSON.parse(readFileSync(path.join(root, "run", "state.json"), "utf8")) as { phase: string };
      return s.phase === "serving" ? true : null;
    });
  }, 240_000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 30_000))]);
    if (root)
      spawnSync(process.execPath, ["--import", TSX, MAIN, "stop", "--home", root], { encoding: "utf8" });
    await guard?.finish();
    if (base) rmSync(base, { recursive: true, force: true });
  }, 120_000);

  it("a backend killed hard makes the server end every session: the supervisor holds the lock again", async () => {
    const first = await until("the lock to be held", 30_000, holder);
    process.kill(first, "SIGKILL"); // the server then ends every session, and stays up
    const again = await until("the lock to be held again", 60_000, async () => {
      const p = await holder();
      return p !== null && p !== first ? p : null;
    });
    expect(again).not.toBe(first);
    expect(child!.exitCode).toBeNull(); // still running
    expect(said).toContain("the database's instance lock is held again");
  }, 120_000);

  it("when another session takes the lock first, the supervisor stops loudly", async () => {
    const pid = await until("the lock to be held", 30_000, holder);
    const thief = await db();
    try {
      // End the lock's session and take the lock at once, before the supervisor's next watch.
      await thief.query("select pg_terminate_backend($1)", [pid]);
      const got = await until("the lock to be free for another session", 10_000, async () => {
        const r = await thief.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [
          INSTANCE_LOCK_KEY,
        ]);
        return r.rows[0].ok ? true : null;
      });
      expect(got).toBe(true);
      const end = await Promise.race([exited, new Promise<null>((r) => setTimeout(() => r(null), 60_000))]);
      expect(end).not.toBeNull();
      expect(end!.code).not.toBe(0);
      expect(said).toContain("stopping Postern: another Postern gateway took this database's instance lock");
    } finally {
      await thief.end().catch(() => {});
    }
  }, 120_000);
});
