// A log that is already large is cut at the first start of this version
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 5, acceptance 6). Run for real: the
// `postern` command, the pinned database programs, the gateway, on a throwaway home with high ports, whose two
// logs hold more than their bound before the start, as a year of an earlier version would leave them.
//
// MUTATION: remove the `boundLogs(logs)` call at the start of runSupervisor → red.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { segmentGuard } from "./segments.fixtures.js";
import { LOG_BOUND_BYTES } from "./logs.js";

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

describe.skipIf(!present || isRoot)("the logs of a home that an earlier version filled", () => {
  let base: string;
  let root: string;
  let guard: ReturnType<typeof segmentGuard> | null = null;
  const postern = (args: string[]) =>
    spawnSync(process.execPath, ["--import", TSX, MAIN, ...args, "--home", root], {
      encoding: "utf8",
      timeout: 240_000,
    });

  beforeAll(async () => {
    guard = segmentGuard();
    const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
    mkdirSync(parent, { recursive: true });
    base = realpathSync(mkdtempSync(path.join(parent, "owch-logs-")));
    root = path.join(base, "h");
    mkdirSync(path.join(root, "logs"), { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(root, "settings.env"),
      `REST_PORT=${await freePort()}\nMCP_HTTP_PORT=${await freePort()}\n`,
      { mode: 0o600 },
    );
    const year = "an invented line that an earlier version wrote, about eighty bytes long......\n".repeat(
      Math.ceil((LOG_BOUND_BYTES + 2 * 1024 * 1024) / 80),
    );
    for (const name of ["postern.log", "postgres.log"])
      writeFileSync(path.join(root, "logs", name), year, { mode: 0o600 });
  });

  afterAll(async () => {
    if (root) postern(["stop"]);
    await guard?.finish();
    if (base) rmSync(base, { recursive: true, force: true });
  }, 120_000);

  it("keeps the last part of each in .1 and starts each again", () => {
    const r = postern(["start"]);
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    for (const name of ["postern.log", "postgres.log"]) {
      const file = path.join(root, "logs", name);
      expect(statSync(file).size).toBeLessThan(1024 * 1024); // this run's lines only
      const older = statSync(`${file}.1`).size;
      expect(older).toBeLessThanOrEqual(LOG_BOUND_BYTES);
      expect(older).toBeGreaterThan(LOG_BOUND_BYTES - 200);
      expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600);
    }
    // The run's own lines are in the new file.
    expect(readFileSync(path.join(root, "logs", "postern.log"), "utf8")).toContain("serving from");
  }, 300_000);
});
