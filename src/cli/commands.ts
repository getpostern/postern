// The commands of `postern` (design note §2 "The command"; the surface is frozen in §5).

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import type { PosternHome } from "../local/seams.js";
import { LocalRefusal, ensureHome, homeInternals } from "../local/home.js";
import { acquireLock, holdsHome, lockHolder } from "../local/lock.js";
import { preflight, type PlatformFacts } from "../local/preflight.js";
import { inheritedEnv, readSettings, writeSettingsTemplate, restPort, mcpPort } from "../local/settings.js";
import { checkPorts } from "../local/ports.js";
import { checkSocketPath, clearLeftOver, ensurePassword } from "../local/cluster.js";
import { readRunState, type Phase } from "../local/runstate.js";
import { healthz, statusLines, statusReport } from "../local/status.js";
import { isAlive, realProc, signalUntilGone, sleep, waitGone, type ProcDeps } from "../local/proc.js";
import {
  autostartOff,
  autostartOn,
  autostartState,
  defaultAutostartDeps,
  entryText,
  isNpxCache,
  refreshLoginEntry,
  type AutostartDeps,
  type RunResult,
} from "../local/autostart.js";
import { recordRefusal, refusalFile, runSupervisor } from "../local/supervisor.js";
import { localRuntime } from "../local/runtime.js";

export interface Context {
  home: PosternHome;
  version: string;
  /** This command's entry script, as it was started (process.argv[1]). */
  cliEntry: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** The machine, for the refusals made before anything is written. */
  facts: PlatformFacts;
  /** Is stdout a terminal? A backup is never written to one. */
  stdoutIsTTY: boolean;
  /**
   * " --home <the home as the person gave it>" when the home is not the default one, else "". Every hint
   * that names a command carries it: without it, the hint would act on the default home.
   */
  homeHint?: string;
  /** What the commands learn about other processes (the lock's holder); a test injects its own. */
  proc?: ProcDeps;
  /** The login entry's folders and runner; a test injects its own, so it never touches this machine's. */
  autostart?: AutostartDeps;
}

/** A command for a hint, on this home. */
function hint(ctx: Context, command: string): string {
  return `postern ${command}${ctx.homeHint ?? ""}`;
}

/**
 * The refusals every command that writes makes FIRST, before it creates or writes anything (plan,
 * acceptance 19): the platform, Node, and, for the database that Postern brings, the C library and root.
 */
function preflightFor(ctx: Context): void {
  preflight(ctx.facts, { bundled: readSettings(ctx.home).databaseUrl === null });
}

/** A command run as root on a home that belongs to another user would leave files of root's in it. */
export function checkHomeOwner(home: PosternHome, facts: PlatformFacts): void {
  if (facts.uid !== 0 || !existsSync(home.root)) return;
  if (statSync(home.root).uid !== 0) {
    throw new LocalRefusal(
      `${home.root} belongs to another user. Run postern as that user, not as root. Nothing was changed.`,
    );
  }
}

/** How long a start may take before the command gives up waiting (a first start on a slow disk included). */
const START_WAIT_MS = 300_000;

const PHASE_WORDS: Partial<Record<Phase, string>> = {
  "creating-database":
    "Creating the database. This is the first start: about 3 s on a Mac, under 1 s on Linux.",
  "starting-database": "Starting the database (under a second).",
  "starting-gateway": "Starting Postern and applying its migrations (a few seconds).",
};

function runCommand(cmd: string, args: string[]): RunResult {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? (r.error ? String(r.error) : ""),
  };
}

function autostartDeps(ctx: Context): AutostartDeps {
  return {
    ...(ctx.autostart ?? defaultAutostartDeps(ctx.cliEntry, runCommand)),
    homeHint: ctx.homeHint ?? "",
  };
}

/**
 * This process's Node options, made independent of the working folder: the supervisor starts in the home
 * folder, where a bare `--import <name>` (a loader such as tsx, in development) would not resolve.
 */
function portableExecArgv(): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const a = process.execArgv[i];
    out.push(a);
    if ((a === "--import" || a === "--loader") && i + 1 < process.execArgv.length) {
      const v = process.execArgv[++i];
      out.push(/^[./]|^file:/.test(v) ? v : import.meta.resolve(v));
    }
  }
  return out;
}

function logTail(file: string, lines = 15): string[] {
  try {
    return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines);
  } catch {
    return [];
  }
}

async function report(ctx: Context) {
  return statusReport(ctx.home, ctx.version, () => autostartState(ctx.home, autostartDeps(ctx)), procOf(ctx));
}

function procOf(ctx: Context): ProcDeps {
  return ctx.proc ?? realProc;
}

/**
 * What brings Postern back after a crash or a restart of the computer, and what does not
 * (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 4). The container install was restarted by
 * its compose file; here only the login entry does that, and only for the run that it started itself: a start
 * by hand is not its job, also when the entry is on. `start` says so, and names the command.
 */
export function comebackLines(autostart: "on" | "off" | "broken", homeHint: string): string[] {
  const on = `postern autostart on${homeHint}`;
  if (autostart === "on") {
    return [
      "It starts again when you log in. This start was made by hand, so until then nothing restarts it after a crash.",
    ];
  }
  if (autostart === "broken") {
    return [
      `Its login entry is broken, so nothing starts it at login or after a crash. Make it again: ${on}`,
    ];
  }
  return [
    "Nothing starts it again after a crash or a restart of this computer.",
    `To start it at login and after a crash: ${on}`,
  ];
}

export async function start(ctx: Context): Promise<number> {
  const { home } = ctx;
  const settings = readSettings(home);
  const bundled = settings.databaseUrl === null;
  preflight(ctx.facts, { bundled });
  if (bundled) checkSocketPath(home);

  const proc = procOf(ctx);
  let holder = lockHolder(home, proc);
  if (holder?.role === "run" && readRunState(home)?.phase === "stopping") {
    ctx.out("Postern is stopping; waiting for it to end, then starting it.");
    await waitGone(holder.pid, 60_000);
    holder = lockHolder(home, proc);
  }
  if (holder) {
    if (holder.role !== "run") {
      ctx.err(`Another Postern command (${holder.role}) works on ${home.root} now. Try again when it ends.`);
      return 2;
    }
    ctx.out("Postern already runs. Nothing was changed.");
    for (const l of statusLines(await report(ctx))) ctx.out(l);
    return 0;
  }
  if (isNpxCache(ctx.cliEntry)) {
    ctx.out("This copy runs from npx's temporary cache. To keep Postern, install it: npm install -g postern");
  }
  // The ports before anything is written: a refusal changes nothing.
  try {
    await checkPorts(
      [
        { name: "the Console and admin routes", setting: "REST_PORT", port: restPort(settings) },
        { name: "the agent edge", setting: "MCP_HTTP_PORT", port: mcpPort(settings) },
      ],
      home.settingsFile,
    );
  } catch (e) {
    // Two starts at the same instant: the ports are the other start's, which holds the home by now.
    const other = lockHolder(home, proc);
    if (other?.role === "run") {
      ctx.out("Postern already runs (another start began it a moment ago). Nothing was changed.");
      return 0;
    }
    throw e;
  }
  ensureHome(home);
  writeSettingsTemplate(home);

  ctx.out(`Starting Postern in ${home.root}.`);
  const logFile = homeInternals(home).supervisorLog;
  const fd = openSync(logFile, "a", 0o600);
  const child = spawn(process.execPath, [...portableExecArgv(), ctx.cliEntry, "run", "--home", home.root], {
    detached: true,
    stdio: ["ignore", fd, fd],
    cwd: home.root,
    // Only what a process needs to run (settings.ts, INHERITED_KEYS): never the shell's NODE_OPTIONS, TLS or
    // database driver variables. A start at login has none of them, and a start by hand must be the same.
    env: inheritedEnv(process.env),
  });
  closeSync(fd);
  let exited: number | null = null;
  child.once("exit", (code) => (exited = code ?? 1));
  child.unref();

  let said: Phase | null = null;
  const until = Date.now() + START_WAIT_MS;
  while (Date.now() < until) {
    const state = readRunState(home);
    if (state && state.pid === child.pid) {
      if (state.phase !== said) {
        said = state.phase;
        const words = PHASE_WORDS[state.phase];
        if (words) ctx.out(words);
      }
      if (state.phase === "serving" && (state.restPort === 0 || (await healthz(state.restPort)))) {
        const r = await report(ctx);
        ctx.out("Postern is running.");
        if (r.console) ctx.out(`  Console: ${r.console}`);
        if (r.agent)
          ctx.out(`  Agent:   ${r.agent}  (an agent needs a key: mint one in the Console, Agents & keys)`);
        ctx.out(`  Home:    ${home.root}`);
        ctx.out(`  Stop it with: ${hint(ctx, "stop")}    Status: ${hint(ctx, "status")}`);
        for (const l of comebackLines(r.autostart, ctx.homeHint ?? "")) ctx.out(l);
        return 0;
      }
    }
    if (exited !== null) {
      if (exited === 0 && lockHolder(home, proc)?.role === "run") {
        ctx.out("Postern already runs. Nothing was changed.");
        return 0;
      }
      ctx.err("Postern did not start. The end of its log:");
      for (const l of logTail(logFile)) ctx.err(`  ${l}`);
      return exited === 2 ? 2 : 1; // a refusal made before anything changed keeps its code
    }
    await sleep(200);
  }
  ctx.err(`Postern is still starting after ${START_WAIT_MS / 1000} s. Its log: ${logFile}`);
  return 1;
}

export async function stop(ctx: Context): Promise<number> {
  const { home } = ctx;
  preflightFor(ctx);
  const proc = procOf(ctx);
  const holder = lockHolder(home, proc);
  if (holder && holder.role !== "run") {
    ctx.err(`Another Postern command (${holder.role}) works on ${home.root} now. Try again when it ends.`);
    return 2;
  }
  if (holder) {
    ctx.out("Stopping Postern.");
    // Before each signal the lock's process is checked again: its number must still name that supervisor.
    const gone = await signalUntilGone(
      holder.pid,
      [
        { signal: "SIGTERM", waitMs: 45_000 },
        { signal: "SIGKILL", waitMs: 5_000 },
      ],
      () => holdsHome(holder, home, proc),
    );
    if (!gone) ctx.err("It did not stop.");
  }
  // A database server whose supervisor is gone (a hard kill) is stopped too: stop leaves nothing running.
  let leftOver = false;
  if (existsSync(path.join(home.dataDir, "postmaster.pid"))) {
    const got = acquireLock(home, "stop", ctx.version, proc);
    if ("lock" in got) {
      try {
        leftOver =
          (await clearLeftOver(home, home.dataDir, ensurePassword(home), proc)) === "left-over-stopped";
      } finally {
        got.lock.release();
      }
    }
  }
  // The run state of a supervisor that was killed hard describes nothing any more.
  const state = readRunState(home);
  if (state && !isAlive(state.pid)) rmSync(homeInternals(home).stateFile, { force: true });
  if (holder) ctx.out("Postern is stopped.");
  else if (leftOver) ctx.out("Postern was not running; a database server left by an earlier run is stopped.");
  else ctx.out("Postern was not running.");
  return 0;
}

export async function status(ctx: Context, json: boolean): Promise<number> {
  const r = await report(ctx);
  if (json) ctx.out(JSON.stringify(r));
  else {
    for (const l of statusLines(
      r,
      r.running ? readRunState(ctx.home)?.phase : undefined,
      ctx.homeHint ?? "",
    )) {
      ctx.out(l);
    }
    if (!r.running && r.database === "bundled" && !existsSync(ctx.home.dataDir)) {
      ctx.out(`No install is in this home yet: ${hint(ctx, "start")} makes one.`);
    }
    if (!r.running && existsSync(refusalFile(ctx.home))) {
      const [when, ...why] = readFileSync(refusalFile(ctx.home), "utf8").trim().split("\n");
      ctx.out(`The last start at login was refused (${when}): ${why.join(" ")}`);
    }
  }
  return r.running ? 0 : 3;
}

/**
 * `run`. Under a service manager (the login entry sets POSTERN_SERVICE=1) a refusal must not be restarted for
 * ever: it is written to the log and to the home's run folder for `status`, and the process ends with 0.
 */
export async function run(ctx: Context): Promise<number> {
  const service = process.env.POSTERN_SERVICE === "1";
  // A login entry that an older Postern made is brought up to date by the run it started (autostart.ts,
  // refreshLoginEntry), once that run serves: after every refusal, whose "Nothing was changed" then stays true.
  // It keeps working through an update and ends as `autostart on` writes it now. Never a reason not to serve.
  const onServing = service
    ? (): void => {
        try {
          const file = refreshLoginEntry(ctx.home, autostartDeps(ctx));
          if (file)
            ctx.err(`The login entry was made by an older Postern; it is brought up to date (${file}).`);
        } catch (e) {
          ctx.err(
            `The login entry could not be brought up to date: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    : undefined;
  try {
    return await runSupervisor({ home: ctx.home, version: ctx.version, service, onServing });
  } catch (e) {
    if (service && e instanceof LocalRefusal) {
      ctx.err(e.message);
      recordRefusal(ctx.home, e.message);
      return 0;
    }
    throw e;
  }
}

export function autostart(ctx: Context, mode: string | undefined, platform?: string): number {
  if (mode === "print") {
    // Not in the usage text: for the release proof and the tests, which check the entry without installing it.
    const deps = { ...autostartDeps(ctx), platform: (platform ?? process.platform) as NodeJS.Platform };
    ctx.out(entryText(ctx.home, deps));
    return 0;
  }
  if (mode !== "on" && mode !== "off") {
    ctx.err(`Say which: ${hint(ctx, "autostart on")}, or ${hint(ctx, "autostart off")}.`);
    return 2;
  }
  preflightFor(ctx);
  const outcome =
    mode === "on" ? autostartOn(ctx.home, autostartDeps(ctx)) : autostartOff(ctx.home, autostartDeps(ctx));
  for (const l of outcome.lines) ctx.out(l);
  return 0;
}

function stamp(d = new Date()): string {
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/**
 * The backup part, loaded only when a backup or a restore runs. It loads the gateway's configuration
 * (src/config.ts reads the environment once, when it is first imported): imported at the top, it would fix
 * the configuration of `run` from the shell before the supervisor sets it.
 */
async function backupPart() {
  return import("../local/backup/index.js");
}

export async function backup(
  ctx: Context,
  opts: { out?: string; stdout: boolean; env: boolean },
): Promise<number> {
  // A file that the shell made for --stdout (`> file`) is this user's alone before anything else happens,
  // so that even an empty one left by a refusal is not readable by others.
  const stdoutFile = opts.stdout && stdoutIsRegularFile();
  if (stdoutFile) fchmodSync(1, 0o600);
  try {
    return await backupInner(ctx, opts);
  } catch (e) {
    if (stdoutFile && (e instanceof LocalRefusal || (e instanceof Error && e.name === "BackupRefused"))) {
      ctx.err(
        "Nothing was written to the file your shell made for the backup: it is empty and can be deleted.",
      );
    }
    throw e;
  }
}

function stdoutIsRegularFile(): boolean {
  try {
    return fstatSync(1).isFile();
  } catch {
    return false;
  }
}

async function backupInner(
  ctx: Context,
  opts: { out?: string; stdout: boolean; env: boolean },
): Promise<number> {
  if (opts.env && process.env.POSTERN_INSTALL !== "image") {
    throw new LocalRefusal(
      "--env is for the container image: it backs up the database of DATABASE_URL with the vault key of that " +
        "process. Here it would read whatever the shell holds. On an install made with npm, run: " +
        "postern backup. Nothing was written.",
    );
  }
  const out = opts.stdout
    ? "-"
    : (opts.out ?? (opts.env ? "-" : path.join(ctx.home.backupDir, `postern-backup-${stamp()}.tar.gz`)));
  if (out === "-" && ctx.stdoutIsTTY) {
    throw new LocalRefusal(
      "A backup is not written to a terminal. Send it to a file: postern backup --stdout > postern-backup.tar.gz. " +
        "Nothing was written.",
    );
  }
  if (!opts.env) preflightFor(ctx);
  const part = await backupPart();
  const r = await stoppable(ctx, (signal) =>
    part.backup(localRuntime, { home: opts.env ? null : ctx.home, out, fromEnvironment: opts.env, signal }),
  );
  // Never on stdout: with --stdout, stdout is the archive.
  ctx.err(
    `Backup written: ${r.file === "-" ? "to stdout" : r.file} (${r.bytes} bytes, ${r.tables} tables, ${r.rows} rows).`,
  );
  for (const line of part.closingLines(r)) ctx.err(line); // the key line is last
  return 0;
}

export async function restore(ctx: Context, file: string | undefined): Promise<number> {
  if (!file) {
    ctx.err(`Say which backup: postern restore <file>${ctx.homeHint ?? ""}`);
    return 2;
  }
  preflightFor(ctx); // before the backup part creates the home
  const part = await backupPart();
  const r = await stoppable(ctx, (signal) =>
    part.restore(localRuntime, { home: ctx.home, file: path.resolve(file), signal }),
  );
  const report = part.restoreReport(r);
  ctx.err(
    `Restored ${r.tables} tables, ${r.rows} rows` +
      (report ? `, from a backup that Postern ${report.madeBy} made on ${report.madeAt}.` : "."),
  );
  ctx.err(`Start it with: ${hint(ctx, "start")}`);
  for (const line of part.closingLines(r)) ctx.err(line); // what the install now holds, the trust line; the key line last
  return 0;
}

/**
 * Run a backup or a restore that a Ctrl-C, a SIGTERM or a hangup stops cleanly: the signal aborts it, the
 * backup part removes what it wrote, and the command waits for that before it exits (an exit right away
 * would leave half an archive or half a home). The abort rejects with the signal's reason.
 */
async function stoppable<T>(ctx: Context, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handlers = signals.map((sig) => {
    const h = (): void => {
      if (!ac.signal.aborted) ctx.err(`Stopping (${sig}): removing what was written so far.`);
      ac.abort(new DOMException(`stopped by ${sig}`, "AbortError"));
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  try {
    return await work(ac.signal);
  } finally {
    for (const [sig, h] of handlers) process.removeListener(sig, h);
  }
}

export { LocalRefusal };
