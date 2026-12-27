// Start at login (plan, acceptance 9; design note §2 "Start at login", probe 5).
//
// macOS: one LaunchAgent. Linux: one systemd user unit, plus systemd's linger so that it keeps running after
// the person logs out of a server: the one change outside the home folder that the plan allows, made only by
// this command, recorded in the home, and undone by `autostart off` only if this command made it.
//
// THE PATHS IN THE ENTRY must survive an update (probe 5):
//   * node: the `node` found on PATH that is the running Node, NOT resolved. process.execPath on a Homebrew
//     Node is a versioned path (…/Cellar/node/<version>/bin/node) that an upgrade removes.
//   * the command: the installed package's entry. `npm install -g` of a newer version replaces the folder at
//     the same path. A copy that runs from npx's cache (`/_npx/`) is refused: that path changes per version
//     and npm may clear it.
// Every effect goes through `deps`, so a test proves the entry with a fake home and a recording runner and
// never touches this machine's login items.

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { PosternHome } from "./seams.js";
import { LocalRefusal, hasControlCharacter, homeInternals } from "./home.js";

export const LAUNCHD_LABEL = "com.getpostern.postern";
export const SYSTEMD_UNIT = "postern.service";

/**
 * One login entry per home. The default home keeps the plain names; any other home's entry carries a short
 * hash of its real path, so that `on` and `off` for one home never touch another home's entry.
 */
export function entryNames(
  home: PosternHome,
  deps: Pick<AutostartDeps, "defaultHomeRoot">,
): { label: string; unit: string } {
  if (home.root === deps.defaultHomeRoot) return { label: LAUNCHD_LABEL, unit: SYSTEMD_UNIT };
  const tag = createHash("sha256").update(home.root).digest("hex").slice(0, 10);
  return { label: `${LAUNCHD_LABEL}.${tag}`, unit: `postern-${tag}.service` };
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface AutostartDeps {
  platform: NodeJS.Platform;
  /** ~/Library/LaunchAgents */
  launchAgentsDir: string;
  /** ~/.config/systemd/user */
  systemdUserDir: string;
  uid: number;
  user: string;
  pathEnv: string;
  execPath: string;
  /** The running command's entry script (dist/cli/main.js of the installed package). */
  cliEntry: string;
  /** The real path of the default home (~/.postern), whose entry keeps the plain names. */
  defaultHomeRoot: string;
  /** " --home <home>" when the home is not the default one, so that every hint acts on this home. */
  homeHint?: string;
  run(cmd: string, args: string[]): RunResult;
}

export function defaultAutostartDeps(cliEntry: string, run: AutostartDeps["run"]): AutostartDeps {
  const homeDir = os.homedir();
  return {
    platform: process.platform,
    launchAgentsDir: path.join(homeDir, "Library", "LaunchAgents"),
    systemdUserDir: path.join(
      process.env.XDG_CONFIG_HOME || path.join(homeDir, ".config"),
      "systemd",
      "user",
    ),
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    user: os.userInfo().username,
    pathEnv: process.env.PATH ?? "",
    execPath: process.execPath,
    cliEntry,
    defaultHomeRoot: path.join(realOrSelf(homeDir), ".postern"),
    run,
  };
}

/** Is this file inside npx's cache? */
export function isNpxCache(file: string): boolean {
  return file.split(path.sep).includes("_npx");
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** The `node` on PATH that is the running Node, as PATH names it (not resolved); else execPath. */
export function stableNodePath(execPath: string, pathEnv: string): string {
  const running = realOrSelf(execPath);
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "node");
    if (existsSync(candidate) && realOrSelf(candidate) === running) return candidate;
  }
  return execPath;
}

export function entryArguments(home: PosternHome, deps: AutostartDeps): string[] {
  if (isNpxCache(deps.cliEntry)) {
    throw new LocalRefusal(
      "This copy of Postern runs from npx's temporary cache, which changes with each version and which npm " +
        "may clear: a login entry would one day point at nothing. Install it first: npm install -g postern, " +
        `then run: postern autostart on${deps.homeHint ?? ""}. Nothing was changed.`,
    );
  }
  const args = [stableNodePath(deps.execPath, deps.pathEnv), deps.cliEntry, "run", "--home", home.root];
  for (const a of args) {
    if (hasControlCharacter(a) || a !== a.trim()) {
      throw new LocalRefusal(
        `A path of the login entry holds a control character or starts or ends with a space (${JSON.stringify(a)}); ` +
          `a service manager would read it as something else. Nothing was changed.`,
      );
    }
  }
  return args;
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function servicePath(nodePath: string): string {
  return [path.dirname(nodePath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
}

export function launchdPlist(home: PosternHome, args: string[], label = LAUNCHD_LABEL): string {
  const log = homeInternals(home).supervisorLog;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(servicePath(args[0]))}</string>
    <key>POSTERN_SERVICE</key>
    <string>1</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${xml(home.root)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** A word of ExecStart= in systemd's quoting: double quotes with C-style escapes, `%%` for a percent sign
 * (specifiers) and `$$` for a dollar sign (variable expansion). systemd.syntax(7), systemd.service(5). */
function sdWord(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

/** A path for a setting that systemd does not unquote (WorkingDirectory=, StandardOutput=append:): only its
 * specifiers are escaped. entryArguments refused control characters and surrounding spaces already. */
function sdPath(s: string): string {
  return s.replace(/%/g, "%%");
}

/** Environment= is unquoted like ExecStart= and takes specifiers, but expands no variables. */
function sdAssignment(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

export function systemdUnit(home: PosternHome, args: string[]): string {
  const log = homeInternals(home).supervisorLog;
  return `[Unit]
Description=Postern, the personal context gateway

[Service]
Type=simple
ExecStart=${args.map(sdWord).join(" ")}
WorkingDirectory=${sdPath(home.root)}
Environment=${sdAssignment(`PATH=${servicePath(args[0])}`)} "POSTERN_SERVICE=1"
Restart=on-failure
RestartSec=5
StandardOutput=append:${sdPath(log)}
StandardError=append:${sdPath(log)}

[Install]
WantedBy=default.target
`;
}

function entryFile(home: PosternHome, deps: AutostartDeps): string {
  const n = entryNames(home, deps);
  return deps.platform === "darwin"
    ? path.join(deps.launchAgentsDir, `${n.label}.plist`)
    : path.join(deps.systemdUserDir, n.unit);
}

/** The words of the entry's command, read back from the entry file. */
function entryWords(text: string, platform: NodeJS.Platform): string[] {
  if (platform === "darwin") {
    const arr = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? "";
    return [...arr.matchAll(/<string>([^<]*)<\/string>/g)].map((m) =>
      m[1]
        .replace(/&quot;/g, '"')
        .replace(/&gt;/g, ">")
        .replace(/&lt;/g, "<")
        .replace(/&amp;/g, "&"),
    );
  }
  const line = /^ExecStart=(.*)$/m.exec(text)?.[1] ?? "";
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    m[1]
      .replace(/\$\$/g, "$")
      .replace(/%%/g, "%")
      .replace(/\\(["\\])/g, "$1"),
  );
}

/** "on" when the entry exists and its node and command still exist; "broken" when one of them is gone. */
export function autostartState(home: PosternHome, deps: AutostartDeps): "on" | "off" | "broken" {
  const file = entryFile(home, deps);
  if (!existsSync(file)) return "off";
  const words = entryWords(readFileSync(file, "utf8"), deps.platform);
  const homeAt = words.indexOf("--home");
  if (homeAt >= 0 && words[homeAt + 1] !== home.root) return "off"; // an entry for another home
  return words.length >= 2 && existsSync(words[0]) && existsSync(words[1]) ? "on" : "broken";
}

/** The text of this home's login entry for `platform`, as `on` would write it; nothing is installed. */
export function entryText(home: PosternHome, deps: AutostartDeps): string {
  const args = entryArguments(home, deps);
  return deps.platform === "darwin"
    ? launchdPlist(home, args, entryNames(home, deps).label)
    : systemdUnit(home, args);
}

export interface AutostartOutcome {
  /** What to tell the person, one sentence a line. */
  lines: string[];
}

export function autostartOn(home: PosternHome, deps: AutostartDeps): AutostartOutcome {
  if (deps.platform !== "darwin" && deps.platform !== "linux") {
    throw new LocalRefusal(`Start at login is made for macOS and Linux only. Nothing was changed.`);
  }
  const args = entryArguments(home, deps);
  const file = entryFile(home, deps);
  const names = entryNames(home, deps);
  const lines: string[] = [];
  if (deps.platform === "darwin") {
    mkdirSync(deps.launchAgentsDir, { recursive: true });
    if (existsSync(file)) deps.run("launchctl", ["bootout", `gui/${deps.uid}/${names.label}`]);
    writeFileSync(file, launchdPlist(home, args, names.label), { mode: 0o644 });
    const r = deps.run("launchctl", ["bootstrap", `gui/${deps.uid}`, file]);
    if (r.code !== 0) {
      rmSync(file, { force: true });
      throw new LocalRefusal(
        `launchctl refused the login entry: ${r.stderr.trim() || `code ${r.code}`}. Nothing was left.`,
      );
    }
    lines.push(
      `Postern now starts when you log in (${file}).`,
      `Undo it with: postern autostart off${deps.homeHint ?? ""}`,
    );
    return { lines };
  }
  const probe = deps.run("systemctl", ["--user", "show-environment"]);
  if (probe.code !== 0) {
    throw new LocalRefusal(
      "This system has no systemd user services, so Postern cannot start at login here. Start it yourself " +
        `with: postern start${deps.homeHint ?? ""}. Nothing was changed.`,
    );
  }
  mkdirSync(deps.systemdUserDir, { recursive: true });
  writeFileSync(file, systemdUnit(home, args), { mode: 0o644 });
  deps.run("systemctl", ["--user", "daemon-reload"]);
  const en = deps.run("systemctl", ["--user", "enable", names.unit]);
  if (en.code !== 0) {
    rmSync(file, { force: true });
    deps.run("systemctl", ["--user", "daemon-reload"]);
    throw new LocalRefusal(
      `systemd refused the unit: ${en.stderr.trim() || `code ${en.code}`}. Nothing was left.`,
    );
  }
  lines.push(`Postern now starts when you log in (${file}).`);
  const linger = deps.run("loginctl", ["show-user", deps.user, "--property=Linger", "--value"]);
  if (linger.stdout.trim() === "yes") {
    lines.push("It keeps running after you log out: linger is already on for your user.");
  } else if (deps.run("loginctl", ["enable-linger", deps.user]).code === 0) {
    writeFileSync(homeInternals(home).lingerMarker, `${new Date().toISOString()}\n`, { mode: 0o600 });
    lines.push("It keeps running after you log out: Postern turned on systemd's linger for your user.");
  } else {
    lines.push(
      "Without systemd's linger it stops when you log out. Linger is a setting of this machine, outside your " +
        `home folder, and here it needs an administrator: sudo loginctl enable-linger ${deps.user}`,
    );
  }
  lines.push(`Undo it with: postern autostart off${deps.homeHint ?? ""}`);
  return { lines };
}

export function autostartOff(home: PosternHome, deps: AutostartDeps): AutostartOutcome {
  const file = entryFile(home, deps);
  const names = entryNames(home, deps);
  const lines: string[] = [];
  if (deps.platform === "darwin") {
    if (existsSync(file)) {
      deps.run("launchctl", ["bootout", `gui/${deps.uid}/${names.label}`]);
      rmSync(file, { force: true });
      lines.push("Postern no longer starts at login.");
    } else lines.push("Postern was not set to start at login.");
    return { lines };
  }
  if (existsSync(file)) {
    deps.run("systemctl", ["--user", "disable", names.unit]);
    rmSync(file, { force: true });
    deps.run("systemctl", ["--user", "daemon-reload"]);
    lines.push("Postern no longer starts at login.");
  } else lines.push("Postern was not set to start at login.");
  const marker = homeInternals(home).lingerMarker;
  if (existsSync(marker)) {
    if (deps.run("loginctl", ["disable-linger", deps.user]).code === 0) {
      rmSync(marker, { force: true });
      lines.push("The linger that Postern turned on is off again.");
    } else {
      lines.push(
        `Postern turned on linger and could not turn it off: sudo loginctl disable-linger ${deps.user}`,
      );
    }
  }
  return { lines };
}
