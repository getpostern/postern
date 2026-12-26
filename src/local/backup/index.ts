// A placeholder until the backup part of install-with-one-command lands. The two names and their types are
// frozen in src/local/seams.ts; the command line imports them from here.
import type { RunBackup, RunRestore } from "../seams.js";

export const runBackup: RunBackup = async () => {
  throw new Error("backup is not built yet");
};

export const runRestore: RunRestore = async () => {
  throw new Error("restore is not built yet");
};
