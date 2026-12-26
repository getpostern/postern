// The command's refusals that come before anything is written (security review, findings 8, 10, 11). Each
// case runs the command's own function with the machine's facts given, so root is tested without root.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as cmd from "./commands.js";
import { LocalRefusal, resolveHome } from "../local/home.js";
import type { PlatformFacts } from "../local/preflight.js";

const me: PlatformFacts = {
  platform: process.platform,
  arch: process.arch,
  uid: 1000,
  glibc: "2.36",
  nodeVersion: "22.12.0",
};
const root: PlatformFacts = { ...me, uid: 0 };

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "owc-cmd-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  delete process.env.POSTERN_INSTALL;
});

function ctx(facts: PlatformFacts, home = path.join(base, "h"), stdoutIsTTY = false): cmd.Context {
  return {
    home: resolveHome({ home }),
    version: "0.0.1",
    cliEntry: "/x/main.js",
    out: () => {},
    err: () => {},
    facts,
    stdoutIsTTY,
  };
}

describe("as root, nothing is created before the refusal", () => {
  it("backup, restore, stop and autostart refuse root and leave no file (a home that did not exist stays absent)", async () => {
    const c = ctx(root);
    await expect(cmd.backup(c, { stdout: false, env: false })).rejects.toThrow(/root/);
    await expect(cmd.restore(c, path.join(base, "some.tar.gz"))).rejects.toThrow(/root/);
    await expect(cmd.stop(c)).rejects.toThrow(/root/);
    expect(() => cmd.autostart(c, "on")).toThrow(/root/);
    expect(existsSync(c.home.root)).toBe(false);
  });

  it("stop as root on an existing home writes no lock into it", async () => {
    const c = ctx(root);
    mkdirSync(path.join(c.home.root, "pg", "data"), { recursive: true });
    writeFileSync(path.join(c.home.root, "pg", "data", "postmaster.pid"), "4242\n");
    mkdirSync(c.home.socketDir, { recursive: true });
    await expect(cmd.stop(c)).rejects.toThrow(LocalRefusal);
    expect(readdirSync(c.home.socketDir)).toEqual([]);
  });

  it("any command as root on a home of another user is refused", () => {
    const home = resolveHome({ home: base }); // this test's own user owns it
    expect(() => cmd.checkHomeOwner(home, root)).toThrow(/belongs to another user/);
    expect(() => cmd.checkHomeOwner(home, me)).not.toThrow();
  });
});

describe("a backup goes only where it belongs", () => {
  it("--env refuses outside the container image, and says what to run instead", async () => {
    await expect(cmd.backup(ctx(me), { stdout: true, env: true })).rejects.toThrow(/postern backup/);
    process.env.POSTERN_INSTALL = "npm";
    await expect(cmd.backup(ctx(me), { stdout: true, env: true })).rejects.toThrow(LocalRefusal);
  });

  it("--stdout refuses a terminal", async () => {
    await expect(
      cmd.backup(ctx(me, path.join(base, "h"), true), { stdout: true, env: false }),
    ).rejects.toThrow(/terminal/);
  });
});

describe("under a service manager, a refusal does not loop (correctness review, S5)", () => {
  it("run refused with POSTERN_SERVICE=1 ends with 0, and status tells the reason", async () => {
    const c = ctx(me);
    mkdirSync(c.home.socketDir, { recursive: true });
    writeFileSync(c.home.settingsFile, "REST_HOST=0.0.0.0\n");
    const lines: string[] = [];
    process.env.POSTERN_SERVICE = "1";
    try {
      expect(await cmd.run({ ...c, err: () => {} })).toBe(0);
    } finally {
      delete process.env.POSTERN_SERVICE;
    }
    await expect(cmd.run(c)).rejects.toThrow(LocalRefusal); // by hand it is a refusal, exit 2
    writeFileSync(c.home.settingsFile, "");
    expect(await cmd.status({ ...c, out: (l) => lines.push(l) }, false)).toBe(3);
    expect(lines.join("\n")).toMatch(/last start at login was refused.*REST_HOST/s);
  });
});

describe("hints that name a command keep the home (documentation review)", () => {
  it("repeat --home as given when the home is not the default one, quoted where a shell needs it", async () => {
    const { homeHintFor } = await import("./main.js");
    const h = resolveHome({ home: "/srv/my home" });
    expect(homeHintFor("/srv/my home", h, "/u/.postern")).toBe(" --home '/srv/my home'");
    expect(homeHintFor("/srv/h", resolveHome({ home: "/srv/h" }), "/u/.postern")).toBe(" --home /srv/h");
    expect(homeHintFor("/u/.postern", resolveHome({ home: "/u/.postern" }), "/u/.postern")).toBe("");
    expect(homeHintFor(undefined, h, "/u/.postern")).toBe("");
  });

  it("status on a home with no install yet says so, with the hint for this home", async () => {
    const lines: string[] = [];
    const c = { ...ctx(me), homeHint: " --home /srv/h", out: (l: string) => lines.push(l) };
    expect(await cmd.status(c, false)).toBe(3);
    expect(lines.join("\n")).toContain(
      "No install is in this home yet: postern start --home /srv/h makes one.",
    );
  });
});
