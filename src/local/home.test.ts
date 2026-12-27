import { describe, it, expect, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { resolveHome, ensureHome, settleHome, LocalRefusal } from "./home.js";
import { gatewayEnv } from "./settings.js";

const cwd = process.cwd();
afterEach(() => process.chdir(cwd));

describe("the home folder never depends on the working folder (plan, acceptance 4)", () => {
  it("resolves to the same absolute paths from two working folders, by default and by POSTERN_HOME", () => {
    const a = mkdtempSync(path.join(tmpdir(), "owc-cwd-a-"));
    const b = mkdtempSync(path.join(tmpdir(), "owc-cwd-b-"));
    try {
      process.chdir(a);
      const fromA = resolveHome({ env: {} });
      const envA = resolveHome({ env: { POSTERN_HOME: "/srv/postern-home" } });
      process.chdir(b);
      const fromB = resolveHome({ env: {} });
      const envB = resolveHome({ env: { POSTERN_HOME: "/srv/postern-home" } });
      expect(fromB).toEqual(fromA);
      expect(envB).toEqual(envA);
      expect(fromA.root).toBe(path.join(homedir(), ".postern"));
      for (const p of Object.values(fromA)) expect(path.isAbsolute(p)).toBe(true);
      expect(envA.vaultKeyFile).toBe("/srv/postern-home/vault/master.key");
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  it("refuses a relative home rather than resolving it against the working folder", () => {
    expect(() => resolveHome({ home: "my-postern", env: {} })).toThrow(LocalRefusal);
    expect(() => resolveHome({ env: { POSTERN_HOME: "./here" } })).toThrow(/absolute/);
  });

  it("gives the gateway the home's absolute key path, never the code's relative default", () => {
    // The gateway's own default is `.pci/master.key`, resolved against the working folder (src/config.ts).
    // Inside an install made with the one command it must never be reached.
    const home = resolveHome({ home: "/srv/postern-home" });
    const env = gatewayEnv(
      { PCI_MASTER_KEY_PATH: ".pci/master.key" },
      { values: {}, databaseUrl: null },
      { databaseUrl: "postgres://x@localhost/pci", vaultKeyFile: home.vaultKeyFile },
    );
    expect(env.PCI_MASTER_KEY_PATH).toBe("/srv/postern-home/vault/master.key");
  });
});

describe("ensureHome: only this user can read the home", () => {
  it("creates every folder 0700 and tightens a folder or a secret file that was widened", () => {
    const root = path.join(mkdtempSync(path.join(tmpdir(), "owc-home-")), "h");
    const home = resolveHome({ home: root });
    try {
      ensureHome(home);
      for (const d of [root, path.dirname(home.vaultKeyFile), home.socketDir, home.logDir, home.backupDir]) {
        expect(statSync(d).mode & 0o777).toBe(0o700);
      }
      chmodSync(root, 0o755);
      writeFileSync(home.settingsFile, "REST_PORT=1\n", { mode: 0o644 });
      chmodSync(home.settingsFile, 0o644);
      ensureHome(home);
      expect(statSync(root).mode & 0o777).toBe(0o700);
      expect(statSync(home.settingsFile).mode & 0o777).toBe(0o600);
      expect(existsSync(home.dataDir)).toBe(false); // a home is not a database
    } finally {
      rmSync(path.dirname(root), { recursive: true, force: true });
    }
  });
});

describe("settleHome: the real path, in a place no other user can change (security review, finding 4)", () => {
  it("resolves a home given through a link to its real path, so the link cannot be swapped under it", () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "owc-settle-")));
    try {
      mkdirSync(path.join(base, "real"), { mode: 0o700 });
      symlinkSync(path.join(base, "real"), path.join(base, "link"));
      const settled = settleHome(resolveHome({ home: path.join(base, "link") }));
      expect(settled.root).toBe(path.join(base, "real"));
      expect(settled.socketDir).toBe(path.join(base, "real", "run"));
      // A home that does not exist yet settles through its deepest folder that does.
      expect(settleHome(resolveHome({ home: path.join(base, "link", "a", "b") })).root).toBe(
        path.join(base, "real", "a", "b"),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses a home in a folder that others can write, unless that folder is sticky", () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "owc-settle-")));
    try {
      mkdirSync(path.join(base, "open"));
      chmodSync(path.join(base, "open"), 0o777);
      expect(() => settleHome(resolveHome({ home: path.join(base, "open", "h") }))).toThrow(
        /others can write/,
      );
      chmodSync(path.join(base, "open"), 0o1777); // as /tmp: only an entry's owner may rename it
      expect(settleHome(resolveHome({ home: path.join(base, "open", "h") })).root).toBe(
        path.join(base, "open", "h"),
      );
      mkdirSync(path.join(base, "group"));
      chmodSync(path.join(base, "group"), 0o770);
      expect(() => settleHome(resolveHome({ home: path.join(base, "group", "h") }))).toThrow(LocalRefusal);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses a home in a folder that belongs to another user", () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "owc-settle-")));
    try {
      // As seen by a user whose uid owns nothing here.
      expect(() => settleHome(resolveHome({ home: path.join(base, "h") }), 4_000_000)).toThrow(
        /another user/,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses a control character anywhere in the path", () => {
    expect(() => settleHome(resolveHome({ home: "/srv/post\nern" }))).toThrow(/control character/);
  });
});

describe("a home of another user is refused (acceptance 11)", () => {
  it("ensureHome refuses a home whose owner is not this user, and changes nothing in it", () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "owc-owner-")));
    try {
      const home = resolveHome({ home: path.join(base, "h") });
      mkdirSync(home.root);
      chmodSync(home.root, 0o755); // whatever the umask of the test run
      expect(() => ensureHome(home, 4_000_000)).toThrow(/belongs to another user/);
      expect(statSync(home.root).mode & 0o777).toBe(0o755);
      expect(existsSync(home.socketDir)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
