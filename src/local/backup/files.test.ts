// What backup and restore leave behind, and where an archive on stdout may go.

import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  fchmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackupRefused } from "./errors.js";
import { makeStaging, prepareStdout, sweepStale, tempName } from "./files.js";

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "postern-files-test-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A pid that belonged to a process that has ended. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  return Number(r.stdout);
}

describe("what an interrupted backup or restore left", () => {
  // Mutations: ignore the pid (a live run loses its folder); follow or remove links; match a looser name.
  it("is removed when its process is gone, and only its own names, never a link, never a live run's", () => {
    const dir = scratch();
    const dead = deadPid();
    const live = process.ppid;
    const outside = path.join(scratch(), "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep.txt"), "x");

    mkdirSync(path.join(dir, `.postern-backup-${dead}-AbC123`));
    writeFileSync(path.join(dir, `.postern-backup-${dead}-AbC123`, "t-0.copy"), "rows");
    writeFileSync(path.join(dir, `.postern-archive-${dead}-0123456789ab.tmp`), "key and rows");
    mkdirSync(path.join(dir, `.postern-restore-${dead}-zZ9zZ9`));
    writeFileSync(path.join(dir, `.postern-restore-key-${dead}-ffffffffffff.tmp`), "key");
    // Kept: a live run's folder, a link with an own name, a file where a folder is expected, other names.
    mkdirSync(path.join(dir, `.postern-backup-${live}-LiVe00`));
    symlinkSync(outside, path.join(dir, `.postern-backup-${dead}-LiNk00`));
    writeFileSync(path.join(dir, `.postern-restore-${dead}-NotDir`), "a file");
    writeFileSync(path.join(dir, `.postern-archive-${dead}-0123456789ab.tmp.bak`), "not ours");
    writeFileSync(path.join(dir, `postern-archive-${dead}-0123456789ab.tmp`), "no dot");
    writeFileSync(path.join(dir, `.master.key.${dead}.0123456789ab.tmp`), "the gateway's own");

    const removed = sweepStale(dir, ["backupStaging", "archiveTemp", "restoreStaging", "keyTemp"]).sort();
    expect(removed).toEqual(
      [
        `.postern-archive-${dead}-0123456789ab.tmp`,
        `.postern-backup-${dead}-AbC123`,
        `.postern-restore-${dead}-zZ9zZ9`,
        `.postern-restore-key-${dead}-ffffffffffff.tmp`,
      ].sort(),
    );
    expect(readdirSync(dir).sort()).toEqual(
      [
        `.postern-backup-${live}-LiVe00`,
        `.postern-backup-${dead}-LiNk00`,
        `.postern-restore-${dead}-NotDir`,
        `.postern-archive-${dead}-0123456789ab.tmp.bak`,
        `postern-archive-${dead}-0123456789ab.tmp`,
        `.master.key.${dead}.0123456789ab.tmp`,
      ].sort(),
    );
    expect(existsSync(path.join(outside, "keep.txt"))).toBe(true);
    // Only the kinds asked for.
    mkdirSync(path.join(dir, `.postern-backup-${dead}-OnlyMe`));
    expect(sweepStale(dir, ["keyTemp"])).toEqual([]);
  });

  it("the names it makes are the names it sweeps", () => {
    const dir = scratch();
    const staging = makeStaging(dir, "backupStaging");
    const tmp = tempName(dir, "archiveTemp");
    writeFileSync(tmp, "x");
    // Our own pid: never swept while we run.
    expect(sweepStale(dir, ["backupStaging", "archiveTemp"])).toEqual([]);
    expect(path.basename(staging)).toMatch(new RegExp(`^\\.postern-backup-${process.pid}-[A-Za-z0-9]{6}$`));
    expect(path.basename(tmp)).toMatch(new RegExp(`^\\.postern-archive-${process.pid}-[0-9a-f]{12}\\.tmp$`));
    expect(path.basename(tempName(dir, "keyTemp"))).toMatch(/^\.postern-restore-key-\d+-[0-9a-f]{12}\.tmp$/);
    expect(path.basename(makeStaging(dir, "restoreStaging"))).toMatch(
      /^\.postern-restore-\d+-[A-Za-z0-9]{6}$/,
    );
  });
});

describe("an archive on stdout", () => {
  // Mutation: drop the terminal check.
  it("never goes to a terminal", () => {
    const fd = openSync(path.join(scratch(), "x"), "w");
    try {
      expect(() => prepareStdout(fd, () => true)).toThrow(BackupRefused);
      expect(() => prepareStdout(fd, () => true)).toThrow(/stdout is a terminal/);
    } finally {
      closeSync(fd);
    }
  });

  // Mutation: drop the fchmod (the file keeps the shell's 0644).
  it("a regular file the shell opened is made 0600 before the first byte", () => {
    const file = path.join(scratch(), "backup.tar.gz");
    const fd = openSync(file, "w", 0o644);
    fchmodSync(fd, 0o644); // as the shell makes it, whatever the umask of the test run
    try {
      expect(fstatSync(fd).mode & 0o777).toBe(0o644);
      expect(prepareStdout(fd, () => false)).toBe("file");
      expect(fstatSync(fd).mode & 0o777).toBe(0o600);
    } finally {
      closeSync(fd);
    }
  });

  it("a pipe is written to, and said to be one", () => {
    const fifo = path.join(scratch(), "fifo");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const fd = openSync(fifo, "r+"); // both ends: opening does not wait for a reader
    try {
      expect(prepareStdout(fd, () => false)).toBe("pipe");
    } finally {
      closeSync(fd);
    }
  });
});
