// The logs are bounded (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 5, acceptance 6).
// src/local/logs.programs.test.ts shows a real start cutting logs that are already large.
//
// MUTATIONS (each turns a case red): no truncate; write `.1` with a wider mode; write `.1` straight to its
// path (through a link put there); keep the whole file instead of its tail.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { boundLog } from "./logs.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "owch-logs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const BOUND = 4_000;
const lines = (from: number, n: number) =>
  Array.from({ length: n }, (_, i) => `line ${String(from + i).padStart(6, "0")} of an invented log\n`).join(
    "",
  );

describe("a log over its bound", () => {
  it("keeps its last part, from a line start, in .1 (mode 0600), and its writer goes on at the start", () => {
    const file = path.join(dir, "postern.log");
    // The writer opens it for append, as `start` and the supervisor do.
    const fd = openSync(file, "a", 0o600);
    try {
      writeSync(fd, lines(0, 1_000));
      const before = readFileSync(file, "utf8");
      expect(boundLog(file, BOUND)).toBe(true);

      expect(statSync(file).size).toBe(0);
      const older = readFileSync(`${file}.1`, "utf8");
      expect(older.length).toBeLessThanOrEqual(BOUND);
      expect(older.length).toBeGreaterThan(BOUND - 100);
      expect(older.startsWith("line ")).toBe(true); // from a line start
      expect(before.endsWith(older)).toBe(true); // the newest lines
      expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600);

      writeSync(fd, "the next line\n");
      expect(readFileSync(file, "utf8")).toBe("the next line\n"); // at the start, not at the old end
    } finally {
      closeSync(fd);
    }
  });

  it("a second cut replaces the older copy", () => {
    const file = path.join(dir, "postgres.log");
    writeFileSync(file, lines(0, 1_000));
    boundLog(file, BOUND);
    writeFileSync(file, lines(5_000, 1_000));
    boundLog(file, BOUND);
    expect(readFileSync(`${file}.1`, "utf8")).toContain("line 005999");
    expect(readFileSync(`${file}.1`, "utf8")).not.toContain("line 000999");
  });

  it("never writes through a link put at .1", () => {
    const file = path.join(dir, "postern.log");
    const victim = path.join(dir, "victim");
    writeFileSync(victim, "untouched\n");
    symlinkSync(victim, `${file}.1`);
    writeFileSync(file, lines(0, 1_000));
    expect(boundLog(file, BOUND)).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("untouched\n");
    expect(lstatSync(`${file}.1`).isFile()).toBe(true);
  });
});

describe("a log within its bound, or not a plain file", () => {
  it("is left as it is", () => {
    const file = path.join(dir, "postern.log");
    writeFileSync(file, lines(0, 10));
    expect(boundLog(file, BOUND)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(lines(0, 10));
    expect(existsSync(`${file}.1`)).toBe(false);
  });

  it("a log that is a link is not cut", () => {
    const target = path.join(dir, "elsewhere.log");
    writeFileSync(target, lines(0, 1_000));
    const file = path.join(dir, "postern.log");
    symlinkSync(target, file);
    // A bound below the link's own size, so that only the refusal of a link keeps it whole.
    expect(lstatSync(file).size).toBeGreaterThan(8);
    expect(boundLog(file, 8)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(lines(0, 1_000));
  });

  it("a log with a second name (a hard link) is not cut: it may be another file too", () => {
    const other = path.join(dir, "elsewhere.log");
    writeFileSync(other, lines(0, 1_000));
    const file = path.join(dir, "postern.log");
    linkSync(other, file);
    expect(boundLog(file, BOUND)).toBe(false);
    expect(readFileSync(other, "utf8")).toBe(lines(0, 1_000));
  });
});

// Review S1: on a full disk the copy fails before anything is freed. A cut that cannot keep its older copy must
// still bound the log, and leave nothing behind. A folder in the way of `.1` makes the copy fail here.
// MUTATIONS: no truncate when the copy fails → red; leave the temporary file → red.
describe("a cut whose older copy cannot be kept", () => {
  it("still empties the log, and leaves no file of its own, again and again", () => {
    const file = path.join(dir, "postern.log");
    mkdirSync(`${file}.1`); // a name in the way
    for (let i = 0; i < 3; i++) {
      writeFileSync(file, lines(i * 1_000, 1_000));
      expect(boundLog(file, BOUND)).toBe(true);
      expect(statSync(file).size).toBe(0);
    }
    expect(readdirSync(dir).sort()).toEqual(["postern.log", "postern.log.1"]);
  });
});

// Review N2: when the kept part starts exactly at a line start, that whole line is kept.
// MUTATION: start the kept part at the first newline of the last `bound` bytes again → red.
describe("the line at the start of the kept part", () => {
  it("is kept whole when the cut falls exactly at its start", () => {
    const file = path.join(dir, "postern.log");
    const text = lines(0, 100);
    const line = lines(0, 1).length;
    const bound = 10 * line; // the last ten lines, exactly
    writeFileSync(file, text);
    expect(boundLog(file, bound)).toBe(true);
    expect(readFileSync(`${file}.1`, "utf8")).toBe(lines(90, 10));
  });
});
