import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LIVE_SECRET_REFS } from "../secrets/verify.js";
import { LIVE_SECRET_REFS_COPY, checkVaultKeyAvailable } from "./vault-check.js";
import { resolveHome, LocalRefusal } from "./home.js";
import type { PosternHome } from "./seams.js";

let base: string;
let home: PosternHome;
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "owc-vault-"));
  home = resolveHome({ home: path.join(base, "h") });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("a start never makes a vault key that opens nothing", () => {
  it("uses exactly the vault gate's scope (ADR 0033 D3), so a vault of orphans still boots", () => {
    expect(LIVE_SECRET_REFS_COPY).toBe(LIVE_SECRET_REFS);
  });

  it("refuses live credentials with no key file and no PCI_MASTER_KEY, and says what to set", () => {
    const none = { values: {}, databaseUrl: null };
    expect(() => checkVaultKeyAvailable(home, none, true)).toThrow(LocalRefusal);
    expect(() => checkVaultKeyAvailable(home, none, true)).toThrow(/PCI_MASTER_KEY/);
    expect(() => checkVaultKeyAvailable(home, none, false)).not.toThrow(); // a first start makes its key
    expect(() =>
      checkVaultKeyAvailable(home, { values: { PCI_MASTER_KEY: "x" }, databaseUrl: null }, true),
    ).not.toThrow();
    mkdirSync(path.dirname(home.vaultKeyFile), { recursive: true });
    writeFileSync(home.vaultKeyFile, Buffer.alloc(32));
    expect(() => checkVaultKeyAvailable(home, none, true)).not.toThrow();
  });
});
