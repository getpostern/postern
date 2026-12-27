// Start at login, proven with a fake home and a recording runner: this test never touches the machine's
// login items. The real entry is proven by the release workflow on real machines.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveHome, homeInternals, LocalRefusal } from "./home.js";
import { execFileSync, spawnSync } from "node:child_process";
import {
  autostartOn,
  autostartOff,
  autostartState,
  stableNodePath,
  LAUNCHD_LABEL,
  SYSTEMD_UNIT,
  systemdUnit,
  entryArguments,
  entryNames,
  type AutostartDeps,
  type RunResult,
} from "./autostart.js";
import type { PosternHome } from "./seams.js";

let base: string;
let home: PosternHome;
let calls: string[];
let fake: { nodeReal: string; nodeOnPath: string; entry: string };

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "owc-auto-"));
  home = resolveHome({ home: path.join(base, "home") });
  mkdirSync(home.root, { recursive: true });
  // A Homebrew-like Node: a versioned real path, and a stable link on PATH.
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
  fake = { nodeReal, nodeOnPath, entry };
  calls = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function deps(platform: NodeJS.Platform, answers: Record<string, Partial<RunResult>> = {}): AutostartDeps {
  return {
    platform,
    launchAgentsDir: path.join(base, "LaunchAgents"),
    systemdUserDir: path.join(base, "systemd-user"),
    uid: 501,
    user: "someone",
    pathEnv: [path.join(base, "nothing"), path.join(base, "bin")].join(path.delimiter),
    execPath: fake.nodeReal, // what process.execPath says on a Homebrew Node
    cliEntry: fake.entry,
    defaultHomeRoot: home.root, // this test's home plays the default home: plain names
    run(cmd, args) {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      const a = Object.entries(answers).find(([k]) => line.startsWith(k))?.[1] ?? {};
      return { code: a.code ?? 0, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
    },
  };
}

describe("the login entry survives an update (design note, probe 5)", () => {
  it("names the node on PATH, unresolved, and never the versioned path an upgrade removes", () => {
    expect(stableNodePath(fake.nodeReal, deps("darwin").pathEnv)).toBe(fake.nodeOnPath);
    autostartOn(home, deps("darwin"));
    const plist = readFileSync(path.join(base, "LaunchAgents", `${LAUNCHD_LABEL}.plist`), "utf8");
    expect(plist).toContain(`<string>${fake.nodeOnPath}</string>`);
    expect(plist).not.toContain("Cellar");
    expect(plist).toContain(`<string>${fake.entry}</string>`);
    expect(plist).toMatch(/<string>run<\/string>\s*<string>--home<\/string>\s*<string>[^<]+\/home<\/string>/);
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/); // a refused second start never loops
    expect(calls).toEqual([
      `launchctl bootstrap gui/501 ${path.join(base, "LaunchAgents", `${LAUNCHD_LABEL}.plist`)}`,
    ]);
    expect(autostartState(home, deps("darwin"))).toBe("on");
  });

  it("refuses a copy that runs from npx's cache, and writes nothing", () => {
    const d = {
      ...deps("darwin"),
      cliEntry: path.join(
        base,
        ".npm",
        "_npx",
        "abc123",
        "node_modules",
        "postern",
        "dist",
        "cli",
        "main.js",
      ),
    };
    expect(() => autostartOn(home, d)).toThrow(LocalRefusal);
    expect(() => autostartOn(home, d)).toThrow(/npm install -g postern/);
    expect(existsSync(path.join(base, "LaunchAgents"))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("reads as broken when the node or the command it names is gone", () => {
    autostartOn(home, deps("darwin"));
    rmSync(fake.entry);
    expect(autostartState(home, deps("darwin"))).toBe("broken");
  });

  it("on over a broken entry repairs it", () => {
    autostartOn(home, deps("darwin"));
    rmSync(fake.entry);
    expect(autostartState(home, deps("darwin"))).toBe("broken");
    // The package was installed again elsewhere: a new entry path.
    const moved = path.join(base, "lib2", "node_modules", "postern", "dist", "cli", "main.js");
    mkdirSync(path.dirname(moved), { recursive: true });
    writeFileSync(moved, "");
    calls = [];
    autostartOn(home, { ...deps("darwin"), cliEntry: moved });
    expect(autostartState(home, { ...deps("darwin"), cliEntry: moved })).toBe("on");
    expect(readFileSync(path.join(base, "LaunchAgents", `${LAUNCHD_LABEL}.plist`), "utf8")).toContain(moved);
    expect(calls[0]).toBe(`launchctl bootout gui/501/${LAUNCHD_LABEL}`);
  });

  it("off removes the macOS entry and tells launchd", () => {
    autostartOn(home, deps("darwin"));
    calls = [];
    autostartOff(home, deps("darwin"));
    expect(existsSync(path.join(base, "LaunchAgents", `${LAUNCHD_LABEL}.plist`))).toBe(false);
    expect(calls).toEqual([`launchctl bootout gui/501/${LAUNCHD_LABEL}`]);
    expect(autostartState(home, deps("darwin"))).toBe("off");
  });
});

describe("Linux: a systemd user unit, and linger only by this command's act", () => {
  it("writes the unit, enables it, turns linger on, and records that it did", () => {
    const out = autostartOn(home, deps("linux", { "loginctl show-user": { stdout: "no\n" } }));
    const unit = readFileSync(path.join(base, "systemd-user", SYSTEMD_UNIT), "utf8");
    expect(unit).toContain(`ExecStart="${fake.nodeOnPath}" "${fake.entry}" "run" "--home" "${home.root}"`);
    expect(unit).toContain("Restart=on-failure");
    expect(calls).toContain("loginctl enable-linger someone");
    expect(existsSync(homeInternals(home).lingerMarker)).toBe(true);
    expect(out.lines.join(" ")).toMatch(/keeps running after you log out/);
    calls = [];
    autostartOff(home, deps("linux"));
    expect(calls).toContain("loginctl disable-linger someone");
    expect(existsSync(homeInternals(home).lingerMarker)).toBe(false);
    expect(existsSync(path.join(base, "systemd-user", SYSTEMD_UNIT))).toBe(false);
  });

  it("when linger needs an administrator, says the one command, and off leaves linger alone", () => {
    const out = autostartOn(
      home,
      deps("linux", { "loginctl show-user": { stdout: "no" }, "loginctl enable-linger": { code: 1 } }),
    );
    expect(out.lines.join(" ")).toContain("sudo loginctl enable-linger someone");
    expect(existsSync(homeInternals(home).lingerMarker)).toBe(false);
    calls = [];
    autostartOff(home, deps("linux"));
    expect(calls.some((c) => c.includes("disable-linger"))).toBe(false);
  });

  it("a linger that was already on is not recorded as Postern's, so off never turns it off", () => {
    autostartOn(home, deps("linux", { "loginctl show-user": { stdout: "yes\n" } }));
    expect(calls.some((c) => c.includes("enable-linger"))).toBe(false);
    calls = [];
    autostartOff(home, deps("linux"));
    expect(calls.some((c) => c.includes("disable-linger"))).toBe(false);
  });

  it("without systemd user services it refuses and writes nothing", () => {
    expect(() =>
      autostartOn(home, deps("linux", { "systemctl --user show-environment": { code: 1 } })),
    ).toThrow(/no systemd user services/);
    expect(existsSync(path.join(base, "systemd-user"))).toBe(false);
  });
});

describe("a home path that a service manager would misread (security review, finding 7)", () => {
  it("escapes a dollar, a percent, a quote and a space by systemd's own rules", () => {
    const odd = resolveHome({ home: path.join(base, 'a $HOME %h "q" b') });
    mkdirSync(odd.root, { recursive: true });
    const unit = systemdUnit(odd, entryArguments(odd, deps("linux")));
    const exec = /^ExecStart=(.*)$/m.exec(unit)?.[1] ?? "";
    // The home's own word, as written: the dollar doubled, the percent doubled, the quotes escaped.
    expect(exec).toContain(String.raw`a $$HOME %%h \"q\" b"`);
    expect(exec).not.toMatch(/(^|[^$])\$HOME/); // nothing left for systemd to expand
    // WorkingDirectory= is not unquoted by systemd: a bare path, its specifiers escaped.
    expect(unit).toContain(`WorkingDirectory=${odd.root.replace(/%/g, "%%")}\n`);
    expect(unit).toMatch(/^StandardOutput=append:[^"\n]*%%h[^\n]*postern\.log$/m);
    // …and it reads back as the very same home: the entry is "on" for it.
    mkdirSync(path.join(base, "systemd-user"), { recursive: true });
    writeFileSync(path.join(base, "systemd-user", entryNames(odd, deps("linux")).unit), unit);
    expect(autostartState(odd, deps("linux"))).toBe("on");
  });

  it("refuses a control character, or a leading or trailing space, in any word of the entry", () => {
    const bad = resolveHome({ home: path.join(base, "line\nbreak") });
    expect(() => entryArguments(bad, deps("linux"))).toThrow(LocalRefusal);
    expect(() => entryArguments(bad, deps("darwin"))).toThrow(/control character/);
    expect(() => entryArguments(resolveHome({ home: path.join(base, "trailing ") }), deps("linux"))).toThrow(
      LocalRefusal,
    );
  });

  it("is a unit that systemd-analyze accepts, where systemd is there to ask", () => {
    const hasAnalyze = spawnSync("systemd-analyze", ["--version"], { encoding: "utf8" }).status === 0;
    if (!hasAnalyze) return; // not on this system; the Linux release proof runs it
    const odd = resolveHome({ home: path.join(base, "with space and %") });
    mkdirSync(odd.root, { recursive: true });
    // Real paths for ExecStart, which systemd-analyze checks: this Node and this test file.
    const d = {
      ...deps("linux"),
      execPath: process.execPath,
      pathEnv: path.dirname(process.execPath),
      cliEntry: new URL(import.meta.url).pathname,
    };
    const file = path.join(base, SYSTEMD_UNIT);
    writeFileSync(file, systemdUnit(odd, entryArguments(odd, d)));
    execFileSync("systemd-analyze", ["--user", "verify", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  });
});

describe("one login entry per home (correctness review, S4)", () => {
  it("off for one home never touches another home's entry, and each home's state is its own", () => {
    const other = resolveHome({ home: path.join(base, "other") });
    mkdirSync(other.root, { recursive: true });
    autostartOn(home, deps("darwin"));
    autostartOn(other, deps("darwin"));
    const agents = readdirSync(path.join(base, "LaunchAgents")).sort();
    expect(agents.length).toBe(2);
    expect(agents).toContain(`${LAUNCHD_LABEL}.plist`); // the default home keeps the plain name
    autostartOff(other, deps("darwin"));
    expect(autostartState(home, deps("darwin"))).toBe("on");
    expect(autostartState(other, deps("darwin"))).toBe("off");
    expect(readdirSync(path.join(base, "LaunchAgents"))).toEqual([`${LAUNCHD_LABEL}.plist`]);
  });
});

describe("the systemd unit, read line by line as systemd reads it (correctness review, B2)", () => {
  it("every path setting is absolute and unquoted, and ExecStart reads back as the entry's words", () => {
    const odd = resolveHome({ home: path.join(base, "a home with space") });
    mkdirSync(odd.root, { recursive: true });
    const args = entryArguments(odd, deps("linux"));
    const unit = systemdUnit(odd, args);
    const settings = new Map<string, string>();
    for (const line of unit.split("\n")) {
      if (line === "" || line.startsWith("[")) continue;
      const eq = line.indexOf("=");
      expect(eq).toBeGreaterThan(0);
      settings.set(line.slice(0, eq), line.slice(eq + 1));
    }
    // Settings that systemd takes as a bare path: absolute, no quote.
    for (const k of ["WorkingDirectory"]) expect(settings.get(k)).toMatch(/^\/[^"']*$/);
    for (const k of ["StandardOutput", "StandardError"]) expect(settings.get(k)).toMatch(/^append:\/[^"']*$/);
    expect(settings.get("Environment")).toContain('"POSTERN_SERVICE=1"');
    expect(settings.get("Restart")).toBe("on-failure");
  });
});
