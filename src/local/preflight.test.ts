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
  });

  // No image is published any more (install-with-one-command, "npm only"): a refusal that sends a person to it
  // sends them to nothing. MUTATION: put the container image back into any of these refusals → red.
  it("where the bundled database cannot run, names the person's own Postgres, and no image", () => {
    for (const facts of [
      { ...linux, uid: 0 },
      { ...linux, glibc: null },
      { ...linux, arch: "ppc64" },
    ]) {
      let msg = "";
      try {
        preflight(facts, { bundled: true });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toMatch(/your own Postgres.*DATABASE_URL in settings\.env/);
      expect(msg).not.toMatch(/image|container|docker/i);
    }
  });

  // MUTATION: offer WSL as a way that works, or the image → red.
  it("on Windows, says plainly that Postern does not run there yet and that WSL is not tested", () => {
    for (const bundled of [true, false]) {
      expect(() => preflight({ ...mac, platform: "win32", uid: null }, { bundled })).toThrow(
        "Postern does not run on Windows yet. Linux under WSL is not tested. Nothing was changed.",
      );
    }
  });

  it("with the person's own Postgres, root and another C library are not this path's concern", () => {
    expect(() => preflight({ ...linux, uid: 0, glibc: null }, { bundled: false })).not.toThrow();
    expect(() => preflight({ ...mac, platform: "win32" }, { bundled: false })).toThrow(/Windows/);
  });
});
