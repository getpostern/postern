// `postern status`: the truth about one install, in a form an agent reads without parsing a sentence (plan,
// acceptance 8). The lock says whether a supervisor runs; the run state says where it listens; /healthz says
// whether it answers and reaches its database. Nothing here changes anything.

import type { PosternHome, StatusReport } from "./seams.js";
import { lockHolder } from "./lock.js";
import { readRunState } from "./runstate.js";
import { readSettings } from "./settings.js";
import { LOOPBACK } from "./ports.js";
import { realProc, type ProcDeps } from "./proc.js";

export async function healthz(port: number, timeoutMs = 2_000): Promise<boolean> {
  try {
    const res = await fetch(`http://${LOOPBACK}:${port}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status !== 200) return false;
    return ((await res.json()) as { status?: string }).status === "ok";
  } catch {
    return false;
  }
}

export async function statusReport(
  home: PosternHome,
  version: string,
  autostart: () => StatusReport["autostart"],
  proc: ProcDeps = realProc,
): Promise<StatusReport> {
  const holder = lockHolder(home, proc);
  const running = holder?.role === "run";
  const state = running ? readRunState(home) : null;
  let database: StatusReport["database"] = state?.database ?? "bundled";
  if (!state) {
    try {
      database = readSettings(home).databaseUrl === null ? "bundled" : "own";
    } catch {
      // an unreadable settings file is reported by start, not by status
    }
  }
  const serving = running && state !== null && state.phase !== "stopping";
  const healthy = serving && state.restPort > 0 ? await healthz(state.restPort) : running ? false : null;
  return {
    running,
    pid: running ? holder.pid : null,
    version,
    runningVersion: running && state && state.version !== version ? state.version : null,
    console: serving && state.restPort > 0 ? `http://localhost:${state.restPort}` : null,
    agent: serving && state.mcpPort > 0 ? `http://${LOOPBACK}:${state.mcpPort}/mcp` : null,
    home: home.root,
    data: database === "bundled" ? home.dataDir : null,
    database,
    healthy,
    autostart: autostart(),
  };
}

/** The same report, in sentences, for a person. */
export function statusLines(s: StatusReport, phase?: string, homeHint = ""): string[] {
  const lines = [s.running ? `Postern is running (pid ${s.pid}).` : "Postern is not running."];
  if (s.running) {
    if (phase && phase !== "serving") lines.push(`It is ${phase.replace(/-/g, " ")}.`);
    if (s.healthy === false)
      lines.push("It does not answer as healthy right now: see the log in the home's logs folder.");
    if (s.console) lines.push(`Console: ${s.console}`);
    if (s.agent) lines.push(`Agent:   ${s.agent}`);
    if (s.runningVersion) {
      lines.push(
        `It runs version ${s.runningVersion}; version ${s.version} is installed. Run: postern restart${homeHint}`,
      );
    }
  }
  lines.push(`Home:    ${s.home}`);
  lines.push(s.data ? `Data:    ${s.data}` : "Data:    your own Postgres (DATABASE_URL in settings.env)");
  lines.push(`Start at login: ${s.autostart}`);
  return lines;
}
