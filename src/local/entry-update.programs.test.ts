// A login entry that 0.3.0 made is brought up to date by the run it starts, once that run serves
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 7; review point 5). Run for real: `postern run`
// as the login entry starts it (POSTERN_SERVICE=1), the pinned database programs, the gateway, on a throwaway
// home with high ports. The login folders are in a FAKE user home folder (HOME and XDG_CONFIG_HOME point there):
// nothing of this machine's login items is read or written. On macOS the update only rewrites the file (no
// launchctl); on Linux it also asks the user's systemd to read units again, which changes nothing there.
//
// MUTATION: drop the onServing call in runSupervisor (or pass no onServing from commands.ts run) → red.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { segmentGuard } from "./segments.fixtures.js";
import { resolveHome } from "./home.js";
import { entryNames, entryText, type AutostartDeps } from "./autostart.js";

const PKG = `@embedded-postgres/${process.platform}-${process.arch}`;
let present = true;
try {
  await import(PKG);
} catch {
  present = false;
}
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!present && process.env.CI) {
  throw new Error(`${PKG} is not installed: in CI the entry case must run, not skip (npm ci installs it).`);
}
const SUPPORTED = process.platform === "darwin" || process.platform === "linux";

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

async function until(what: string, ms: number, fn: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

describe.skipIf(!present || isRoot || !SUPPORTED)(
  "a service run updates a 0.3.0 login entry when it serves",
  () => {
    let base: string;
    let root: string;
    let userHome: string;
    let child: ChildProcess | null = null;
    let guard: ReturnType<typeof segmentGuard> | null = null;

    beforeAll(async () => {
      guard = segmentGuard();
      const parent = process.env.POSTERN_TEST_HOME_BASE || tmpdir();
      mkdirSync(parent, { recursive: true });
      base = realpathSync(mkdtempSync(path.join(parent, "owch-entry-")));
      root = path.join(base, "h");
      userHome = path.join(base, "user");
      mkdirSync(root, { mode: 0o700 });
      mkdirSync(userHome, { mode: 0o700 });
      writeFileSync(
        path.join(root, "settings.env"),
        `REST_PORT=${await freePort()}\nMCP_HTTP_PORT=${await freePort()}\n`,
        { mode: 0o600 },
      );
    });

    afterAll(async () => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 2_000));
      if (root)
        spawnSync(process.execPath, ["--import", TSX, MAIN, "stop", "--home", root], { encoding: "utf8" });
      await guard?.finish();
      if (base) rmSync(base, { recursive: true, force: true });
    }, 120_000);

    it("rewrites the entry to the new text, after it serves", async () => {
      const home = resolveHome({ home: root });
      const deps: AutostartDeps = {
        platform: process.platform,
        launchAgentsDir: path.join(userHome, "Library", "LaunchAgents"),
        systemdUserDir: path.join(userHome, ".config", "systemd", "user"),
        uid: typeof process.getuid === "function" ? process.getuid() : -1,
        user: "someone",
        pathEnv: process.env.PATH ?? "",
        execPath: process.execPath,
        cliEntry: MAIN,
        defaultHomeRoot: path.join(userHome, ".postern"),
        run: () => ({ code: 0, stdout: "", stderr: "" }),
      };
      const names = entryNames(home, deps);
      const file =
        process.platform === "darwin"
          ? path.join(deps.launchAgentsDir, `${names.label}.plist`)
          : path.join(deps.systemdUserDir, names.unit);
      const now = entryText(home, deps);
      const of030 =
        process.platform === "darwin"
          ? now.replace(/ {2}<key>ExitTimeOut<\/key>\n {2}<integer>\d+<\/integer>\n/, "")
          : now.replace(/^KillMode=mixed\n/m, "").replace(/^TimeoutStopSec=\d+\n/m, "");
      expect(of030).not.toBe(now); // guard: the 0.3.0 entry lacks the new lines
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, of030, { mode: 0o644 });

      let said = "";
      child = spawn(process.execPath, ["--import", TSX, MAIN, "run", "--home", root], {
        env: {
          ...process.env,
          HOME: userHome,
          XDG_CONFIG_HOME: path.join(userHome, ".config"),
          POSTERN_SERVICE: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const c = child;
      c.stdout!.on("data", (d) => (said += String(d)));
      c.stderr!.on("data", (d) => (said += String(d)));
      await until("the run to serve", 180_000, () => {
        if (c.exitCode !== null) throw new Error(`the run ended early (${c.exitCode}):\n${said}`);
        return said.includes("serving from");
      });
      await until("the entry to be brought up to date", 30_000, () => readFileSync(file, "utf8") === now);
      expect(said.indexOf("brought up to date")).toBeGreaterThan(said.indexOf("serving from"));
      const exited = new Promise((r) => c.once("exit", r));
      c.kill("SIGTERM");
      await exited;
    }, 300_000);
  },
);
