// The vault key's Console routes (docs/specs/after-an-erase-a-bank-is-told-truly.md, Part 2). DB-free: the key
// path is a temporary directory per test, and the audit writer is replaced. The routes are the ADR 0033 seam's
// only callers, so these cells pin what the banner's instruction now leads to: a person can acknowledge, the
// banner then stops, the acknowledgement is bound to the key on screen, and no answer carries the key.
// That the routes sit behind the loopback allowlist and the cross-site guard is proved by the table walk in
// src/rest/cross-site.test.ts, which covers every route registered without a bearer.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { RouteContext } from "./router.js";

const audited: Array<{ tool: unknown; args: unknown; outcome: unknown }> = [];
vi.mock("../audit/index.js", async (o) => ({
  ...(await o<typeof import("../audit/index.js")>()),
  audit: (e: { tool: unknown; args: unknown; outcome: unknown }) => {
    audited.push({ tool: e.tool, args: e.args, outcome: e.outcome });
  },
}));

const ENV_KEYS = ["PCI_MASTER_KEY", "PCI_MASTER_KEY_ID", "PCI_MASTER_KEY_PATH"] as const;
let tmp: string;
let keyPath: string;
let keyBytes: Buffer;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pci-vault-key-route-"));
  keyPath = join(tmp, "master.key");
  keyBytes = randomBytes(32);
  for (const k of ENV_KEYS) delete process.env[k];
  audited.length = 0;
});
afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  rmSync(tmp, { recursive: true, force: true });
});

/** A fresh module graph: config.ts reads the key path from the environment when it loads. */
async function fresh() {
  vi.resetModules();
  const routes = await import("./vault-key-routes.js");
  const key = await import("../secrets/key.js");
  return { ...routes, ...key };
}

function call(): { ctx: RouteContext; status: () => number; json: () => Record<string, unknown>; raw: () => string } {
  let status = 0;
  let body = "";
  const res = {
    headersSent: false,
    writeHead(s: number) {
      status = s;
      return this;
    },
    setHeader() {},
    end(p?: string) {
      if (p) body += p;
    },
  } as unknown as ServerResponse;
  return {
    ctx: { req: {} as never, res, params: {}, url: new URL("http://127.0.0.1/api/vault-key") } as unknown as RouteContext,
    status: () => status,
    json: () => JSON.parse(body) as Record<string, unknown>,
    raw: () => body,
  };
}

/** Every way the key's bytes could be written out. None may appear in an answer. */
function leaks(text: string): string[] {
  return [keyBytes.toString("hex"), keyBytes.toString("base64"), keyBytes.toString("base64url"), keyBytes.toString("latin1")].filter(
    (form) => text.includes(form),
  );
}

describe("GET /api/vault-key — the state, the place, never the key", () => {
  it("a key Postern keeps in a file: its absolute path, not acknowledged, and no byte of the key", async () => {
    process.env.PCI_MASTER_KEY_PATH = keyPath;
    writeFileSync(keyPath, keyBytes, { mode: 0o600 });
    const { getVaultKeyRoute } = await fresh();
    const r = call();
    await getVaultKeyRoute(r.ctx);
    expect(r.status()).toBe(200);
    expect(r.json()).toEqual({ custody: "file", keyPath, keyExists: true, backupAcknowledged: false });
    expect(leaks(r.raw())).toEqual([]);
  });

  it("a key the person manages (PCI_MASTER_KEY): custody env, no path, nothing to acknowledge, and no byte of it", async () => {
    process.env.PCI_MASTER_KEY = keyBytes.toString("base64");
    process.env.PCI_MASTER_KEY_PATH = keyPath;
    const { getVaultKeyRoute } = await fresh();
    const r = call();
    await getVaultKeyRoute(r.ctx);
    expect(r.json()).toEqual({ custody: "env", keyPath: null, keyExists: true, backupAcknowledged: true });
    expect(leaks(r.raw())).toEqual([]);
  });
});

describe("POST /api/vault-key/acknowledge — the person's statement, bound to the key on screen", () => {
  // MUTATION: the route skips acknowledgeVaultKey() → the marker is never written and the banner keeps printing → red.
  it("with the path it was shown: the backup is acknowledged, the boot banner stops, one audit line with no argument", async () => {
    process.env.PCI_MASTER_KEY_PATH = keyPath;
    writeFileSync(keyPath, keyBytes, { mode: 0o600 });
    const { acknowledgeVaultKeyRoute, vaultBackupNotice } = await fresh();
    expect(vaultBackupNotice()).not.toBeNull();
    const r = call();
    await acknowledgeVaultKeyRoute(r.ctx, { confirm: keyPath });
    expect(r.status()).toBe(200);
    expect(r.json()).toMatchObject({ custody: "file", keyPath, backupAcknowledged: true });
    expect(leaks(r.raw())).toEqual([]);
    expect(existsSync(`${keyPath}.backed-up`)).toBe(true);
    expect(vaultBackupNotice()).toBeNull();
    expect(audited).toEqual([{ tool: "acknowledge_vault_key", args: {}, outcome: "ok" }]);
  });

  // MUTATION: drop the confirm check → an empty or wrong body acknowledges → red.
  it("with no confirm, or another path, nothing is written and the banner stays", async () => {
    process.env.PCI_MASTER_KEY_PATH = keyPath;
    writeFileSync(keyPath, keyBytes, { mode: 0o600 });
    const { acknowledgeVaultKeyRoute, vaultBackupNotice } = await fresh();
    for (const body of [{}, { confirm: join(tmp, "other.key") }, { confirm: "" }, null]) {
      await expect(acknowledgeVaultKeyRoute(call().ctx, body)).rejects.toThrow();
    }
    expect(existsSync(`${keyPath}.backed-up`)).toBe(false);
    expect(vaultBackupNotice()).not.toBeNull();
    expect(audited).toEqual([]);
  });

  it("with no key file yet, there is nothing to acknowledge: refused, nothing written", async () => {
    process.env.PCI_MASTER_KEY_PATH = keyPath;
    const { acknowledgeVaultKeyRoute } = await fresh();
    await expect(acknowledgeVaultKeyRoute(call().ctx, { confirm: keyPath })).rejects.toThrow(/no key file/);
    expect(existsSync(`${keyPath}.backed-up`)).toBe(false);
  });

  it("a key the person manages: the answer is its status, and no marker is written", async () => {
    process.env.PCI_MASTER_KEY = keyBytes.toString("base64");
    process.env.PCI_MASTER_KEY_PATH = keyPath;
    const { acknowledgeVaultKeyRoute } = await fresh();
    const r = call();
    await acknowledgeVaultKeyRoute(r.ctx, {});
    expect(r.json()).toEqual({ custody: "env", keyPath: null, keyExists: true, backupAcknowledged: true });
    expect(existsSync(`${keyPath}.backed-up`)).toBe(false);
  });
});

describe("the routes are registered as admin routes", () => {
  it("GET /api/vault-key and POST /api/vault-key/acknowledge are in the table, with no cross-site exemption", async () => {
    vi.resetModules();
    const { createRestApp } = await import("./index.js");
    const app = createRestApp({ staticDir: tmp });
    const mine = app.routes.filter((r) => r.pattern.startsWith("/api/vault-key"));
    expect(mine.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual(["GET /api/vault-key", "POST /api/vault-key/acknowledge"]);
    for (const r of mine) expect(r.crossSiteAllowed).toBeNull();
  });

  // MUTATION: register GET /api/vault-key without localOnly → a rebound name reads the key's path → red.
  it("a request whose Host is not loopback is refused before the handler runs, as on every admin route", async () => {
    process.env.PCI_MASTER_KEY_PATH = keyPath;
    writeFileSync(keyPath, keyBytes, { mode: 0o600 });
    vi.resetModules();
    const { createRestApp } = await import("./index.js");
    const server = createServer(createRestApp({ staticDir: tmp }));
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as AddressInfo).port;
    const get = (host: string) =>
      new Promise<{ status: number; body: string }>((ok, fail) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/api/vault-key", headers: { host } }, (res) => {
          let body = "";
          res.on("data", (c: Buffer) => (body += c.toString("utf8")));
          res.on("end", () => ok({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", fail);
        req.end();
      });
    try {
      const rebound = await get("evil.example");
      expect(rebound.status).toBe(403);
      expect(rebound.body).not.toContain(keyPath);
      const local = await get(`127.0.0.1:${port}`);
      expect(local.status).toBe(200);
      expect(leaks(local.body)).toEqual([]);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });
});
