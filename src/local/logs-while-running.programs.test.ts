// The logs stay within their bound while the install runs, not only at its start
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 5, acceptance 6; review S2). A child process
// runs the real supervisor on the pinned database programs, with a stand-in for the gateway's main() and the
// check every 300 ms instead of every ten minutes; the test grows the log past its bound while it serves.
//
// MUTATION: make the supervisor's periodic check a no-op (`setInterval(() => {}, …)`) → red.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  throw new Error(`${PKG} is not installed: in CI the log case must run, not skip (npm ci installs it).`);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const TSX = import.meta.resolve("tsx");
const mod = (name: string) => JSON.stringify(pathToFileURL(path.join(HERE, name)).href);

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

describe.skipIf(!present || isRoot)("the logs while the install runs", () => {
  let base: string;
  let home: string;
  let guard: ReturnType<typeof segmentGuard> | null = null;

  beforeAll(async () => {
    guard = segmentGuard();
    const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
    mkdirSync(parent, { recursive: true });
    base = realpathSync(mkdtempSync(path.join(parent, "owch-logrun-")));
    home = path.join(base, "h");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(
      path.join(home, "settings.env"),
      `REST_PORT=${await freePort()}\nMCP_HTTP_PORT=${await freePort()}\n`,
      {
        mode: 0o600,
      },
    );
  });

  afterAll(async () => {
    await guard?.finish();
    if (base) rmSync(base, { recursive: true, force: true });
  }, 120_000);

  it("are cut while it serves, by the periodic check", () => {
    const code = [
      `const { runSupervisor } = await import(${mod("supervisor.ts")});`,
      `const { resolveHome } = await import(${mod("home.ts")});`,
      `const { LOG_BOUND_BYTES } = await import(${mod("logs.ts")});`,
      `const fs = await import("node:fs");`,
      `const path = await import("node:path");`,
      `const home = resolveHome({ home: ${JSON.stringify(home)} });`,
      `let exit;`,
      `const done = runSupervisor({`,
      `  home, version: "0.0.0-test", logCheckMs: 300, log: () => {},`,
      `  importGateway: async () => ({ main: async (o) => { exit = o.onExit; } }),`,
      `});`,
      `const state = path.join(home.socketDir, "state.json");`,
      `for (let i = 0; i < 600; i++) {`,
      `  try { if (JSON.parse(fs.readFileSync(state, "utf8")).phase === "serving") break; } catch {}`,
      `  await new Promise((r) => setTimeout(r, 200));`,
      `}`,
      `const log = path.join(home.logDir, "postern.log");`,
      `fs.appendFileSync(log, "an invented line of a busy day.............................................\\n".repeat(Math.ceil((LOG_BOUND_BYTES + 1024 * 1024) / 80)));`,
      `const grown = fs.statSync(log).size;`,
      `await new Promise((r) => setTimeout(r, 1500));`,
      `const after = fs.statSync(log).size;`,
      `exit(0);`,
      `await done;`,
      `console.log(JSON.stringify({ grown, after, bound: LOG_BOUND_BYTES }));`,
      `process.exit(0);`,
    ].join("\n");
    const r = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "-e", code], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
      encoding: "utf8",
      timeout: 240_000,
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const got = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as {
      grown: number;
      after: number;
      bound: number;
    };
    expect(got.grown).toBeGreaterThan(got.bound); // guard: the log was past its bound
    expect(got.after).toBeLessThan(1024 * 1024);
  }, 300_000);
});
