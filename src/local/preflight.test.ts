import { describe, it, expect } from "vitest";
import { preflight, type PlatformFacts } from "./preflight.js";
import { LocalRefusal } from "./home.js";

const mac: PlatformFacts = {
  platform: "darwin",
  arch: "arm64",
  uid: 501,
  glibc: null,
  nodeVersion: "22.12.0",
};
const linux: PlatformFacts = {
  platform: "linux",
  arch: "x64",
  uid: 1000,
  glibc: "2.36",
  nodeVersion: "24.1.0",
};

describe("where it cannot work, it says so before it changes anything (plan, acceptance 19)", () => {
  it("passes the four supported platforms", () => {
    for (const f of [mac, { ...mac, arch: "x64" }, linux, { ...linux, arch: "arm64" }]) {
      expect(() => preflight(f, { bundled: true })).not.toThrow();
    }
  });

  it("refuses root, another C library, Windows, an unsupported chip and an old Node, naming what works", () => {
    const cases: [PlatformFacts, RegExp][] = [
      [{ ...linux, uid: 0 }, /root/],
      [{ ...linux, glibc: null }, /glibc/],
      [{ ...mac, platform: "win32", uid: null }, /Windows/],
      [{ ...linux, arch: "ppc64" }, /linux-ppc64/],
      [{ ...mac, nodeVersion: "20.18.0" }, /Node 22/],
    ];
    for (const [facts, why] of cases) {
      expect(() => preflight(facts, { bundled: true })).toThrow(LocalRefusal);
      expect(() => preflight(facts, { bundled: true })).toThrow(why);
    }
    expect(() => preflight({ ...linux, uid: 0 }, { bundled: true })).toThrow(
      /container image.*your own Postgres/,
    );
  });

  it("with the person's own Postgres, root and another C library are not this path's concern", () => {
    expect(() => preflight({ ...linux, uid: 0, glibc: null }, { bundled: false })).not.toThrow();
    expect(() => preflight({ ...mac, platform: "win32" }, { bundled: false })).toThrow(/Windows/);
  });
});
