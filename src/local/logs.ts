// THE LOGS ARE BOUNDED (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 5, acceptance 6). The
// container's logs went away when the container was made again; the two log files of the home
// (logs/postern.log, logs/postgres.log) were never made smaller and survived every upgrade.
//
// THE BOUND. 10 MB for each file and one older copy, `<file>.1`: about 40 MB in all, plus what is written between
// two checks. The most frequent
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
// When the older copy cannot be kept (a full disk, a name that is in the way), the log is truncated all the same,
// and nothing of the copy is left. A log that is a link, or that has a second name (a hard link), is left alone:
// it may be another file too. In the home's 0700 folder only the person can make one. Nothing is written to a
// log by this.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";

export const LOG_BOUND_BYTES = 10 * 1024 * 1024;
export const LOG_CHECK_MS = 10 * 60_000;

/** Keep one log within `bound` bytes (see above). True when it was cut. Never throws. */
export function boundLog(file: string, bound = LOG_BOUND_BYTES): boolean {
  let fd: number;
  try {
    const st = lstatSync(file);
    // Only a plain file with one name: a link, or a second name of the same file, may be another file too.
    if (!st.isFile() || st.nlink > 1 || st.size <= bound) return false;
    fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
  } catch {
    return false; // a log that cannot be opened now is tried again at the next check
  }
  try {
    const st = fstatSync(fd);
    if (st.size <= bound) return false;
    // The last `bound` bytes, and the one before them: when that one ends a line, the kept part starts with a
    // whole line; otherwise the part of a line it starts with is dropped.
    const from = st.size - bound - 1;
    const tail = Buffer.alloc(bound + 1);
    const read = tail.subarray(0, readSync(fd, tail, 0, bound + 1, from));
    const kept = read.subarray(read.indexOf(0x0a) + 1);
    keepOlder(`${file}.1`, kept);
    // Bounded whether or not the older copy could be kept: on a full disk the copy fails, and this frees the space.
    ftruncateSync(fd, 0);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** Write `bytes` as `older`: a new file of its own (0600), renamed into place; nothing is left when it fails. */
function keepOlder(older: string, bytes: Buffer): void {
  const tmp = `${older}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
    renameSync(tmp, older);
  } catch {
    rmSync(tmp, { force: true });
  }
}

/** Keep every log of these files within the bound. */
export function boundLogs(files: string[], bound = LOG_BOUND_BYTES): void {
  for (const f of files) boundLog(f, bound);
}
