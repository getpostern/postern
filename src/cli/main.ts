#!/usr/bin/env node
// `postern`: the command of the one-command install (install-with-one-command, ADR 0048).
//
//   postern [start|stop|restart|status [--json]|run|autostart on|off|backup [--out <file>|--stdout] [--env]|
//            restore <file>|version] [--home <dir>]
//
// A bare `postern` is `postern start`. Exit codes: 0 done; 1 failed; 2 refused before anything changed;
// `status` exits 3 when Postern is not running.
//
// THIS FILE IMPORTS NOTHING OF THE GATEWAY at the top level. The gateway reads its configuration when its
// modules load (src/config.ts), so `run` sets the environment first and only then imports it.

// KEEP THIS THE FIRST IMPORT: it puts the process on UTC before any other module runs (src/utc.ts). A test
// (src/utc.test.ts) fails when another import, or an `export … from`, comes before it.
import "../utc.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { LocalRefusal, resolveHome, settleHome } from "../local/home.js";
import type { PosternHome } from "../local/seams.js";
import { platformFacts } from "../local/preflight.js";
import { packageVersion } from "../local/version.js";
import * as cmd from "./commands.js";

export interface ParsedArgs {
  command: string;
  positional: string[];
  home?: string;
  json: boolean;
  out?: string;
  stdout: boolean;
  env: boolean;
}

export const USAGE = `Usage: postern [command] [--home <dir>]

  start               start Postern (the default command)
  stop                stop Postern and its database
  restart             stop, then start
  status [--json]     say whether Postern runs, and where
  run                 run in the foreground (for a service manager)
  autostart on|off    start at login, or not
  backup [--out <file>|--stdout] [--env]
                      write a backup that holds the database and the vault key
  restore <file>      restore a backup into a home that has no database
  version             print the version

The home folder is --home, else POSTERN_HOME, else ~/.postern. Settings live in its settings.env.`;

export function parseArgs(argv: string[]): ParsedArgs {
  const p: ParsedArgs = { command: "start", positional: [], json: false, stdout: false, env: false };
  let commandSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (name: string): string => {
      const eq = a.indexOf("=");
      if (eq >= 0) return a.slice(eq + 1);
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new LocalRefusal(`${name} needs a value.\n\n${USAGE}`);
      return v;
    };
    if (a === "--home" || a.startsWith("--home=")) p.home = value("--home");
    else if (a === "--out" || a.startsWith("--out=")) p.out = value("--out");
    else if (a === "--json") p.json = true;
    else if (a === "--stdout") p.stdout = true;
    else if (a === "--env") p.env = true;
    else if (a === "--help" || a === "-h") p.command = "help";
    else if (a.startsWith("-")) throw new LocalRefusal(`Unknown option ${a}.\n\n${USAGE}`);
    else if (!commandSeen) {
      p.command = a;
      commandSeen = true;
    } else p.positional.push(a);
  }
  return p;
}

/**
 * " --home <given>" for the hints of a command whose home is not the default one; "" for the default home.
 * The home is repeated as the person gave it, quoted for a POSIX shell where it needs to be.
 */
export function homeHintFor(given: string | undefined, home: PosternHome, defaultRoot?: string): string {
  if (given === undefined) return "";
  let def = defaultRoot;
  if (def === undefined) {
    try {
      def = settleHome(resolveHome({ env: {} })).root;
    } catch {
      def = resolveHome({ env: {} }).root;
    }
  }
  if (home.root === def) return "";
  const word = /^[A-Za-z0-9_@%+=:,./-]+$/.test(given) ? given : `'${given.replace(/'/g, "'\\''")}'`;
  return ` --home ${word}`;
}

/**
 * A refusal made before anything changed, the command's own (LocalRefusal) or the backup part's
 * (BackupRefused, src/local/backup/errors.ts): exit 2. Every other error is a failure: exit 1. Checked by
 * name and code, not by class, so that the backup part is not loaded to check it.
 */
export function isRefusal(e: unknown): e is Error {
  if (e instanceof LocalRefusal) return true;
  return e instanceof Error && e.name === "BackupRefused" && (e as { code?: unknown }).code === 2;
}

export async function cli(argv: string[]): Promise<number> {
  const out = (l: string): void => void process.stdout.write(l + "\n");
  const err = (l: string): void => void process.stderr.write(l + "\n");
  // Every file this command or its children create is this user's alone (design note §2).
  process.umask(0o077);
  try {
    const args = parseArgs(argv);
    if (args.command === "help") return (out(USAGE), 0);
    if (args.command === "version") return (out(packageVersion()), 0);
    const facts = platformFacts();
    const home = settleHome(resolveHome({ home: args.home }));
    cmd.checkHomeOwner(home, facts);
    const ctx: cmd.Context = {
      homeHint: homeHintFor(args.home ?? (process.env.POSTERN_HOME || undefined), home),
      home,
      version: packageVersion(),
      cliEntry: process.argv[1] ?? "",
      out,
      err,
      facts,
      stdoutIsTTY: process.stdout.isTTY === true,
    };
    switch (args.command) {
      case "start":
        return await cmd.start(ctx);
      case "stop":
        return await cmd.stop(ctx);
      case "restart": {
        const stopped = await cmd.stop(ctx);
        return stopped === 0 ? await cmd.start(ctx) : stopped;
      }
      case "status":
        return await cmd.status(ctx, args.json);
      case "run":
        return await cmd.run(ctx);
      case "autostart":
        return cmd.autostart(ctx, args.positional[0], args.positional[1]);
      case "backup":
        return await cmd.backup(ctx, { out: args.out, stdout: args.stdout, env: args.env });
      case "restore":
        return await cmd.restore(ctx, args.positional[0]);
      default:
        err(`Unknown command "${args.command}".\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    if (isRefusal(e)) {
      err(e.message);
      return 2;
    }
    if (e instanceof Error && e.name === "AbortError") {
      err(`Stopped: ${e.message}. Nothing of it was left behind.`);
      return 1;
    }
    err(`postern: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

/** Run when this file is the program, also through npm's bin link (argv[1] is then the link, not this file). */
function isProgram(): boolean {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isProgram()) {
  void cli(process.argv.slice(2)).then((code) => process.exit(code));
}
