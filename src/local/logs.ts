// THE LOGS ARE BOUNDED (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 5, acceptance 6). The
// container's logs went away when the container was made again; the two log files of the home
// (logs/postern.log, logs/postgres.log) were never made smaller and survived every upgrade.
//
// THE BOUND. 10 MB for each file and one older copy, `<file>.1`: at most about 40 MB in all. The most frequent
// line is one JSON line of about 150 bytes for each read and action of an agent, so 10 MB is more than a week
// of lines for a very busy agent. The supervisor applies it when `run` starts, before its first line, and
// every LOG_CHECK_MS while it runs (one lstat). A log that is already large (an install that ran for a year)
// is cut at the first start of this version: its last 10 MB is kept in `.1`, the rest is gone.
//
// HOW. Over the bound, the last part of the file, from the start of a line, is written to a new file under an
// exclusive name, mode 0600, and renamed onto `<file>.1` (a rename replaces a link there, it never writes
// through it). Then the file is truncated in place. Every writer has it open for append (`start` and the
// supervisor open it so, launchd opens StandardOutPath so, systemd's `append:` does), so its next line starts
// at the new end. A rename and a reopen cannot work here: Node cannot replace its own stdout and stderr, and
// launchd keeps its own descriptor. A line that the database writes between the copy and the truncate is lost.
// A log that is a link is left alone. Nothing is written to a log by this.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";

export const LOG_BOUND_BYTES = 10 * 1024 * 1024;
export const LOG_CHECK_MS = 10 * 60_000;

/** Keep one log within `bound` bytes (see above). True when it was cut. Never throws. */
export function boundLog(file: string, bound = LOG_BOUND_BYTES): boolean {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size <= bound) return false;
    const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      const tail = Buffer.alloc(bound);
      const n = readSync(fd, tail, 0, bound, st.size - bound);
      const read = tail.subarray(0, n);
      const nl = read.indexOf(0x0a);
      const kept = nl >= 0 ? read.subarray(nl + 1) : read; // from the start of a line
      const older = `${file}.1`;
      const tmp = `${older}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, kept, { flag: "wx", mode: 0o600 });
      renameSync(tmp, older);
      ftruncateSync(fd, 0);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false; // a log that cannot be cut now is tried again at the next check
  }
}

/** Keep every log of these files within the bound. */
export function boundLogs(files: string[], bound = LOG_BOUND_BYTES): void {
  for (const f of files) boundLog(f, bound);
}
