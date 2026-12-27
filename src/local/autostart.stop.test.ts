// A stop by the service manager is as orderly as `postern stop`
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 7, acceptance 8). Proven with a fake home,
// fake login folders and a recording runner: this test never touches the machine's login items.
//
// MUTATIONS (each turns a case red): drop `KillMode=mixed` from the unit; drop ExitTimeOut from the plist; set
// SERVICE_STOP_TIMEOUT_S below the supervisor's worst case; remove refreshLoginEntry's daemon-reload; update the
// entry before the supervisor's refusals. src/local/entry-update.programs.test.ts holds the update at serving.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveHome } from "./home.js";
import {
  SERVICE_STOP_TIMEOUT_S,
  autostartState,
  entryNames,
  entryText,
  refreshLoginEntry,
  type AutostartDeps,
} from "./autostart.js";
import { SERVER_STOP_WAITS_MS } from "./cluster.js";
import { SHUTDOWN_TIMEOUT_MS } from "../index.js";
import { platformFacts } from "./preflight.js";
import type { PosternHome } from "./seams.js";
import * as cmd from "../cli/commands.js";

let base: string;
let home: PosternHome;
let calls: string[];
let fake: { nodeOnPath: string; nodeReal: string; entry: string };

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "owch-stop-"));
  home = resolveHome({ home: path.join(base, "home") });
  mkdirSync(home.root, { recursive: true });
  const cellar = path.join(base, "Cellar", "node", "23.11.0", "bin");
  mkdirSync(cellar, { recursive: true });
  mkdirSync(path.join(base, "bin"));
  const nodeReal = path.join(cellar, "node");
  writeFileSync(nodeReal, "");
  chmodSync(nodeReal, 0o755);
  const nodeOnPath = path.join(base, "bin", "node");
  symlinkSync(nodeReal, nodeOnPath);
  const entry = path.join(base, "lib", "node_modules", "postern", "dist", "cli", "main.js");
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, "");
  fake = { nodeOnPath, nodeReal, entry };
  calls = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function deps(platform: NodeJS.Platform): AutostartDeps {
  return {
    platform,
    launchAgentsDir: path.join(base, "LaunchAgents"),
    systemdUserDir: path.join(base, "systemd-user"),
    uid: 501,
    user: "someone",
    pathEnv: [path.join(base, "nothing"), path.join(base, "bin")].join(path.delimiter),
    execPath: fake.nodeReal,
    cliEntry: fake.entry,
    defaultHomeRoot: home.root,
    run(c, args) {
      calls.push([c, ...args].join(" "));
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

function entryFile(platform: NodeJS.Platform): string {
  const n = entryNames(home, deps(platform));
  return platform === "darwin"
    ? path.join(base, "LaunchAgents", `${n.label}.plist`)
    : path.join(base, "systemd-user", n.unit);
}

/**
 * The entry as Postern 0.3.0 wrote it: today's text without the lines this change added (the template of
 * 0.3.0 is otherwise the same, src/local/autostart.ts at the 0.3.0 tag).
 */
function entryOf030(platform: NodeJS.Platform): string {
  const now = entryText(home, deps(platform));
  return platform === "darwin"
    ? now.replace(/ {2}<key>ExitTimeOut<\/key>\n {2}<integer>\d+<\/integer>\n/, "")
    : now.replace(/^KillMode=mixed\n/m, "").replace(/^TimeoutStopSec=\d+\n/m, "");
}

describe("the service manager signals the supervisor only, and waits for its whole stop", () => {
  const worstCaseMs = SHUTDOWN_TIMEOUT_MS + SERVER_STOP_WAITS_MS.fast + SERVER_STOP_WAITS_MS.immediate;

  it("a systemd unit: KillMode=mixed, and a stop timeout above the supervisor's worst case", () => {
    const unit = entryText(home, deps("linux"));
    expect(unit).toMatch(/^KillMode=mixed$/m);
    const t = Number(/^TimeoutStopSec=(\d+)$/m.exec(unit)?.[1]);
    expect(t * 1000).toBeGreaterThan(worstCaseMs);
  });

  it("a launchd plist: an ExitTimeOut above the same worst case (launchd's default is about 20 s)", () => {
    const plist = entryText(home, deps("darwin"));
    const t = Number(/<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(plist)?.[1]);
    expect(t * 1000).toBeGreaterThan(worstCaseMs);
  });

  it("the guard: the 0.3.0 entries of this test really lack those lines", () => {
    expect(entryOf030("linux")).not.toMatch(/KillMode|TimeoutStopSec/);
    expect(entryOf030("darwin")).not.toContain("ExitTimeOut");
    expect(entryOf030("linux")).not.toBe(entryText(home, deps("linux")));
  });
});

describe("a login entry made by 0.3.0 keeps working through the update and ends as the new entry", () => {
  /** A run as the service manager starts it, refused at once before it changes anything (NODE_OPTIONS). */
  async function refusedServiceRun(platform: NodeJS.Platform): Promise<{ code: number; said: string[] }> {
    const said: string[] = [];
    const ctx: cmd.Context = {
      home,
      version: "0.0.1",
      cliEntry: fake.entry,
      out: (l) => said.push(l),
      err: (l) => said.push(l),
      facts: platformFacts(),
      stdoutIsTTY: false,
      autostart: deps(platform),
    };
    const saved = { service: process.env.POSTERN_SERVICE, opts: process.env.NODE_OPTIONS };
    process.env.POSTERN_SERVICE = "1";
    process.env.NODE_OPTIONS = "--no-deprecation"; // the supervisor refuses this first, before it changes anything
    try {
      return { code: await cmd.run(ctx), said };
    } finally {
      for (const [k, v] of [
        ["POSTERN_SERVICE", saved.service],
        ["NODE_OPTIONS", saved.opts],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  function install030(platform: NodeJS.Platform, text = entryOf030(platform)): string {
    const file = entryFile(platform);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, { mode: 0o644 });
    return file;
  }

  for (const platform of ["linux", "darwin"] as const) {
    it(`${platform}: the update brings the entry to the new text, once, and it stays on`, () => {
      const file = install030(platform);
      expect(autostartState(home, deps(platform))).toBe("on");
      expect(refreshLoginEntry(home, deps(platform))).toBe(file);
      expect(readFileSync(file, "utf8")).toBe(entryText(home, deps(platform)));
      expect(autostartState(home, deps(platform))).toBe("on");
      // systemd reads the unit again, which applies it to the running service; launchd is not touched (to
      // load a plist now it would stop the job): it reads the file at the next login.
      expect(calls).toEqual(platform === "linux" ? ["systemctl --user daemon-reload"] : []);
      expect(refreshLoginEntry(home, deps(platform))).toBeNull();
      expect(calls.length).toBe(platform === "linux" ? 1 : 0);
    });

    // Review point 5: the update runs when the run serves (src/local/entry-update.programs.test.ts), after every
    // refusal, so a refusal's "Nothing was changed" is true. MUTATION: update before runSupervisor → red.
    it(`${platform}: a service run that is refused changes nothing, the entry included`, async () => {
      const file = install030(platform);
      const before = readFileSync(file, "utf8");
      const r = await refusedServiceRun(platform);
      expect(r.code).toBe(0); // a refusal under a service manager ends with 0, so it does not loop
      expect(r.said.join("\n")).toContain("Nothing was changed");
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(calls).toEqual([]);
    });
  }

  // Review N3: the update's new text goes to a name of its own, created exclusively, and nothing is left. A link
  // put at the name the update once used (the pid alone) is not written through. MUTATION: write to
  // `${file}.${process.pid}.tmp` with the flag "w" again → red.
  it("linux: the update never writes through a link put beside the entry, and leaves no file of its own", () => {
    const file = install030("linux");
    const victim = path.join(base, "victim");
    writeFileSync(victim, "untouched\n");
    symlinkSync(victim, `${file}.${process.pid}.tmp`);
    expect(refreshLoginEntry(home, deps("linux"))).toBe(file);
    expect(readFileSync(victim, "utf8")).toBe("untouched\n");
    expect(readFileSync(file, "utf8")).toBe(entryText(home, deps("linux")));
    expect(
      readdirSync(path.dirname(file)).filter(
        (n) => n.endsWith(".tmp") && !n.startsWith(`${path.basename(file)}.${process.pid}.tmp`),
      ),
    ).toEqual([]);
  });

  it("linux: a line that the person added to the unit stays", () => {
    const own = entryOf030("linux").replace(/^RestartSec=5$/m, 'RestartSec=5\nEnvironment="EXAMPLE=1"');
    const file = install030("linux", own);
    refreshLoginEntry(home, deps("linux"));
    const after = readFileSync(file, "utf8");
    expect(after).toContain('Environment="EXAMPLE=1"');
    expect(after).toMatch(/^KillMode=mixed$/m);
    expect(after).toMatch(new RegExp(`^TimeoutStopSec=${SERVICE_STOP_TIMEOUT_S}$`, "m"));
  });

  it("an entry of another home is not touched", () => {
    const other = entryOf030("linux").replace(`--home" "${home.root}"`, `--home" "${home.root}-other"`);
    expect(other).not.toBe(entryOf030("linux")); // guard: the home was replaced
    const file = install030("linux", other);
    expect(refreshLoginEntry(home, deps("linux"))).toBeNull();
    expect(readFileSync(file, "utf8")).toBe(other);
    expect(calls).toEqual([]);
  });
});
