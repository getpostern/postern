import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  readdirSync,
  readlinkSync,
  lstatSync,
  chmodSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureLibraryLinks } from "./programs.js";

let base: string;
let pkg: string;
let runtime: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "owc-links-")));
  pkg = path.join(base, "pkg");
  mkdirSync(path.join(pkg, "native", "lib"), { recursive: true });
  for (const f of ["libicuuc.so.60.2", "libpq.so.5.16", "libz.so.1"])
    writeFileSync(path.join(pkg, "native", "lib", f), "");
  writeFileSync(
    path.join(pkg, "native", "pg-symlinks.json"),
    JSON.stringify([
      { source: "native/lib/libicuuc.so.60.2", target: "native/lib/libicuuc.so.60" },
      { source: "native/lib/libpq.so.5.16", target: "native/lib/libpq.so.5" },
    ]),
  );
  runtime = path.join(base, "home", "runtime");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function linksPointInto(dir: string, root: string): boolean {
  return readdirSync(dir).every((f) => {
    const p = path.join(dir, f);
    return lstatSync(p).isSymbolicLink() && path.resolve(dir, readlinkSync(p)).startsWith(root + path.sep);
  });
}

describe("the Linux library links are made from nothing at every start (security review, finding 3)", () => {
  it("makes a link for every library and every link of the install script, all into the package", () => {
    const dir = ensureLibraryLinks(pkg, runtime, "16.16.0-beta.19");
    expect(readdirSync(dir).sort()).toEqual([
      "libicuuc.so.60",
      "libicuuc.so.60.2",
      "libpq.so.5",
      "libpq.so.5.16",
      "libz.so.1",
    ]);
    expect(linksPointInto(dir, pkg)).toBe(true);
    expect(lstatSync(runtime).mode & 0o777).toBe(0o700);
  });

  it("never trusts what it finds there: a planted library and a widened folder are gone after the next start", () => {
    const dir = ensureLibraryLinks(pkg, runtime, "16.16.0-beta.19");
    const evil = path.join(base, "evil.so");
    writeFileSync(evil, "");
    rmSync(path.join(dir, "libz.so.1"));
    symlinkSync(evil, path.join(dir, "libz.so.1")); // what a user who once could write the home would leave
    writeFileSync(path.join(dir, "libextra.so"), "");
    writeFileSync(path.join(path.dirname(dir), "lib", ".complete"), "5");
    chmodSync(runtime, 0o777);
    const again = ensureLibraryLinks(pkg, runtime, "16.16.0-beta.19");
    expect(linksPointInto(again, pkg)).toBe(true);
    expect(readdirSync(again)).not.toContain("libextra.so");
    expect(lstatSync(runtime).mode & 0o777).toBe(0o700);
  });

  it("replaces a runtime folder that is a link to elsewhere", () => {
    const elsewhere = path.join(base, "elsewhere");
    mkdirSync(path.join(elsewhere, "16.16.0-beta.19", "lib"), { recursive: true });
    mkdirSync(path.dirname(runtime), { recursive: true });
    symlinkSync(elsewhere, runtime);
    const dir = ensureLibraryLinks(pkg, runtime, "16.16.0-beta.19");
    expect(lstatSync(runtime).isSymbolicLink()).toBe(false);
    expect(dir.startsWith(runtime)).toBe(true);
    expect(readdirSync(path.join(elsewhere, "16.16.0-beta.19", "lib"))).toEqual([]); // untouched, not used
  });
});
