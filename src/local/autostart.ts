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

import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { PosternHome } from "./seams.js";
import { LocalRefusal, hasControlCharacter, homeInternals } from "./home.js";

export const LAUNCHD_LABEL = "com.getpostern.postern";
export const SYSTEMD_UNIT = "postern.service";

/**
 * A STOP BY THE SERVICE MANAGER IS AS ORDERLY AS `postern stop` (docs/specs/the-npm-install-behaves-as-the-
 * container-did.md, item 7). systemd's default KillMode signals every process of the unit at once: the database
 * then refuses new connections, and each of its backends ends its session, while the gateway still drains. So
 * the unit has `KillMode=mixed`: SIGTERM to the supervisor only, which drains the gateway and then stops the
 * database; SIGKILL only to what is left after it. Both managers wait this long before a SIGKILL: more than the
 * supervisor's own worst case, the gateway's bound and then the server's fast and immediate shutdown
 * (src/index.ts SHUTDOWN_TIMEOUT_MS, cluster.ts SERVER_STOP_WAITS_MS; a test holds them together). launchd's
 * own default is about 20 s.
 */
export const SERVICE_STOP_TIMEOUT_S = 60;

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
  <key>ExitTimeOut</key>
  <integer>${SERVICE_STOP_TIMEOUT_S}</integer>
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
KillMode=mixed
TimeoutStopSec=${SERVICE_STOP_TIMEOUT_S}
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

/**
 * Bring this home's login entry up to date, when an older Postern made it (item 7): a unit of 0.3.0 has no
 * KillMode and no TimeoutStopSec, a plist of 0.3.0 no ExitTimeOut. Only the missing lines are added, where `on`
 * writes them now; every other line stays as it is (its command, its paths, a line the person added). Run by a
 * `run` that the service manager started, once it serves (after every refusal: commands.ts run), so the entry
 * keeps working through the update. systemd is told to read the unit again (`daemon-reload`), which applies the
 * new lines to the running service. A plist file is only rewritten, never loaded: launchd reads it at the next
 * login, and to load it now it would have to stop the job.
 * Returns the file when it was changed, else null. Never throws for a missing or foreign entry.
 */
export function refreshLoginEntry(home: PosternHome, deps: AutostartDeps): string | null {
  if (deps.platform !== "darwin" && deps.platform !== "linux") return null;
  const file = entryFile(home, deps);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const words = entryWords(text, deps.platform);
  const homeAt = words.indexOf("--home");
  if (homeAt < 0 || words[homeAt + 1] !== home.root) return null; // not this home's entry
  const next = deps.platform === "darwin" ? refreshedPlist(text) : refreshedUnit(text);
  if (next === text) return null;
  // A new name of its own, created exclusively (never through a link put there), then renamed into place.
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, next, { flag: "wx", mode: 0o644 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true }); // nothing of the update is left behind
    throw e;
  }
  if (deps.platform === "linux") deps.run("systemctl", ["--user", "daemon-reload"]);
  return file;
}

/** Insert `lines` after the first line that matches one of `anchors` (in order of preference). */
function insertAfter(text: string, anchors: RegExp[], lines: string[]): string {
  for (const anchor of anchors) {
    const m = anchor.exec(text);
    if (m) {
      const at = m.index + m[0].length;
      return `${text.slice(0, at)}\n${lines.join("\n")}${text.slice(at)}`;
    }
  }
  return `${text.replace(/\n*$/, "\n")}${lines.join("\n")}\n`;
}

function refreshedUnit(text: string): string {
  const add: string[] = [];
  if (!/^KillMode=/m.test(text)) add.push("KillMode=mixed");
  if (!/^TimeoutStopSec=/m.test(text)) add.push(`TimeoutStopSec=${SERVICE_STOP_TIMEOUT_S}`);
  if (add.length === 0) return text;
  return insertAfter(text, [/^RestartSec=.*$/m, /^Restart=.*$/m, /^\[Service\]$/m], add);
}

function refreshedPlist(text: string): string {
  if (text.includes("<key>ExitTimeOut</key>")) return text;
  const add = `  <key>ExitTimeOut</key>\n  <integer>${SERVICE_STOP_TIMEOUT_S}</integer>\n`;
  const before = text.indexOf("  <key>StandardOutPath</key>");
  const at = before >= 0 ? before : text.lastIndexOf("</dict>");
  return at < 0 ? text : `${text.slice(0, at)}${add}${text.slice(at)}`;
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
