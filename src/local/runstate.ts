// What a running supervisor tells the other commands: its phase while it starts (so `start` can say what it
// is doing and how long that takes), then its addresses. Written atomically by the supervisor alone, removed
// when it stops. Only the lock says whether a supervisor runs; this file only describes one.

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { PosternHome } from "./seams.js";
import { homeInternals } from "./home.js";

export type Phase =
  | "preparing"
  | "creating-database"
  | "starting-database"
  | "starting-gateway"
  | "serving"
  | "database-restarting"
  | "stopping";

export interface RunState {
  pid: number;
  version: string;
  phase: Phase;
  restPort: number;
  mcpPort: number;
  database: "bundled" | "own";
  startedAt: number;
  updatedAt: number;
}

export function writeRunState(home: PosternHome, state: RunState): void {
  const file = homeInternals(home).stateFile;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}

export function readRunState(home: PosternHome): RunState | null {
  try {
    return JSON.parse(readFileSync(homeInternals(home).stateFile, "utf8")) as RunState;
  } catch {
    return null;
  }
}

export function clearRunState(home: PosternHome, pid: number): void {
  const s = readRunState(home);
  if (s && s.pid === pid) rmSync(homeInternals(home).stateFile, { force: true });
}
