// What reaches the processes of an install, from a real start (security review, findings 1 and 2): the shell's
// Node, TLS and database driver variables never reach the supervisor, and every file it makes is this user's
// alone. Real database programs, a throwaway home, high ports; skips with its reason where the platform
// package is absent, and fails instead in CI.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { segmentGuard } from "./segments.fixtures.js";
import { fileURLToPath, pathToFileURL } from "node:url";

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

/** The environment a process started with: /proc on Linux, `ps -E` on macOS. */
function startEnvironment(pid: number): string {
  if (process.platform === "linux") return readFileSync(`/proc/${pid}/environ`, "utf8").replace(/\0/g, "\n");
  return execFileSync("ps", ["-wwE", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
}

describe.skipIf(SKIP)("what reaches the processes of an install", () => {
  let base: string;
  let root: string;
  let rest = 0;
  let debugDir: string;
  let marker: string;

  const postern = (args: string[], env: NodeJS.ProcessEnv = process.env) =>
    spawnSync(process.execPath, ["--import", TSX, MAIN, ...args, "--home", root], {
      cwd: base,
      env,
      encoding: "utf8",
      timeout: 180_000,
    });

  function call(method: string, pathname: string, headers: Record<string, string>, body?: string) {
    return new Promise<{ status: number; body: string }>((resolve) => {
      const req = request(
        { host: "127.0.0.1", port: rest, method, path: pathname, headers, agent: false },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        },
      );
      req.on("error", () => resolve({ status: 0, body: "" }));
      req.end(body);
    });
  }

  // Shared memory of a hard-killed Postgres is taken back at the end (segments.fixtures.ts).
  let guard: ReturnType<typeof segmentGuard> | null = null;

  beforeAll(async () => {
    guard = segmentGuard();
    const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
    mkdirSync(parent, { recursive: true });
    // The real path: the command settles its home on it, and the processes show it (macOS: /var is a link).
    base = realpathSync(mkdtempSync(path.join(parent, "owc-hd-")));
    root = path.join(base, "h");
    debugDir = path.join(base, "ingest-debug"); // outside the home: only the umask guards it
    marker = path.join(base, "loaded-by.txt");
    writeFileSync(
      path.join(base, "mark.mjs"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" ") + "\\n");\n`,
    );
    rest = await freePort();
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(
      path.join(root, "settings.env"),
      `REST_PORT=${rest}\nMCP_HTTP_PORT=${await freePort()}\nPCI_INGEST_DEBUG_DIR=${debugDir}\n`,
      { mode: 0o600 },
    );
  });

  afterAll(async () => {
    if (!root) return;
    postern(["stop"]);
    try {
      await guard?.finish();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 120_000);

  it("the shell's NODE_OPTIONS, TLS and database driver variables never reach the supervisor", () => {
    const hostile = {
      ...process.env,
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(base, "mark.mjs")).href}`,
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      NODE_EXTRA_CA_CERTS: "/dev/null",
      PGSSLMODE: "require", // made the supervisor's own database connections fail, before the allow-list
      POSTERN_PROBE_MARK: "reached",
    };
    const r = postern(["start"], hostile);
    expect(r.stdout + r.stderr).toContain("Postern is running.");
    expect(r.status).toBe(0);
    // The module was loaded into the `start` command the person ran, and into nothing it started.
    const loaded = readFileSync(marker, "utf8").trim().split("\n");
    expect(loaded.some((l) => l.startsWith("start"))).toBe(true);
    expect(loaded.some((l) => l.startsWith("run"))).toBe(false);
    const pid = (JSON.parse(readFileSync(path.join(root, "run", "state.json"), "utf8")) as { pid: number })
      .pid;
    const env = startEnvironment(pid);
    for (const k of [
      "NODE_OPTIONS",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "NODE_EXTRA_CA_CERTS",
      "PGSSLMODE",
      "POSTERN_PROBE_MARK",
    ]) {
      expect(env).not.toContain(`${k}=`);
    }
    expect(env).toContain("PATH=");
  }, 240_000);

  it("a file that the gateway makes outside the home is this user's alone (umask 077)", async () => {
    const admin = { Host: `localhost:${rest}`, "Content-Type": "application/json" };
    const cred = await call(
      "POST",
      "/api/credentials",
      admin,
      JSON.stringify({
        provider: "apple_health",
        secret: "device-push (no upstream credential — auth is the per-connection webhook secret)",
      }),
    );
    const credentialId = (JSON.parse(cred.body) as { credentialId: string }).credentialId;
    const conn = await call(
      "POST",
      "/api/connectors",
      admin,
      JSON.stringify({ credentialId, sector: "health" }),
    );
    const connectionId = (JSON.parse(conn.body) as { connectionId: string }).connectionId;
    const hook = await call("POST", `/api/connectors/${connectionId}/webhook`, admin, "{}");
    expect(hook.status).toBe(201);
    const { ingestUrl, secret } = JSON.parse(hook.body) as { ingestUrl: string; secret: string };
    await call(
      "POST",
      ingestUrl,
      { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      JSON.stringify({ data: { metrics: [] } }),
    );
    expect(existsSync(debugDir)).toBe(true);
    expect(statSync(debugDir).mode & 0o077).toBe(0);
    const files = readdirSync(debugDir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(statSync(path.join(debugDir, f)).mode & 0o077).toBe(0);
  }, 120_000);

  it("`run` started by a service manager with PGSSLMODE in its environment still starts; with NODE_OPTIONS it refuses", async () => {
    expect(postern(["stop"]).status).toBe(0);
    const child = spawn(process.execPath, ["--import", TSX, MAIN, "run", "--home", root], {
      cwd: base,
      env: { ...process.env, PGSSLMODE: "require" },
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((r) => child.once("exit", (c) => r(c)));
    const end = Date.now() + 60_000;
    let healthy = false;
    while (Date.now() < end && !healthy) {
      healthy = (await call("GET", "/healthz", {})).status === 200;
      if (!healthy) await new Promise((r) => setTimeout(r, 200));
    }
    expect(healthy).toBe(true);
    child.kill("SIGTERM");
    expect(await exited).toBe(0);

    const refused = spawnSync(process.execPath, ["--import", TSX, MAIN, "run", "--home", root], {
      cwd: base,
      env: { ...process.env, NODE_OPTIONS: "--no-warnings" },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(refused.stderr).toContain("does not run with NODE_OPTIONS set");
    expect(refused.status).toBe(2);
  }, 180_000);
});
