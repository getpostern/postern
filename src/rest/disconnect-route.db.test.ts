// DELETE /api/connectors/:id for a Plaid bank, through the REAL application object over real HTTP
// (docs/specs/after-an-erase-a-bank-is-told-truly.md, Disconnect; review B1). The core's refusal is proved in
// src/plaid/lifecycle.db.test.ts; this proves the edge: a refusal reaches the Console as a 409 with its code
// (not a 500 that loses it), the person's `removeEvenIfStillLinked` reaches the core, and the refusal leaves
// its audit line. Gated on DATABASE_URL (the throwaway test database). Plaid is answered at `fetch`; the test's
// own requests use node:http, so they never pass through that mock.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HAS_DB = !!process.env.DATABASE_URL;
const LOCAL_USER = "00000000-0000-0000-0000-000000000001";

/** How Plaid answers /item/remove for this test (the shape plaidPost reads: a 2xx, or a non-2xx `{error_code}`). */
let removeAnswer: { status: number; body: unknown } = { status: 200, body: { request_id: "r" } };
const removeCalls: unknown[] = [];
const realFetch = globalThis.fetch;

describe.skipIf(!HAS_DB)("DELETE /api/connectors/:id — a Plaid bank Plaid did not unlink (real app, real HTTP)", () => {
  let server: Server;
  let port: number;
  let staticDir: string;
  const made: string[] = [];

  beforeAll(async () => {
    process.env.PLAID_CLIENT_ID = process.env.PLAID_CLIENT_ID ?? "test-client-id";
    process.env.PLAID_SECRET = process.env.PLAID_SECRET ?? "test-secret";
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/item/remove")) {
        removeCalls.push(init?.body ? (JSON.parse(init.body as string) as { access_token?: unknown }).access_token : null);
        return new Response(JSON.stringify(removeAnswer.body), { status: removeAnswer.status });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    staticDir = mkdtempSync(join(tmpdir(), "postern-disconnect-route-"));
    const { createRestApp } = await import("./index.js");
    server = createServer(createRestApp({ staticDir }));
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    port = (server.address() as AddressInfo).port;
  });

  beforeEach(() => {
    removeAnswer = { status: 200, body: { request_id: "r" } };
    removeCalls.length = 0;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await new Promise<void>((ok) => server.close(() => ok()));
    rmSync(staticDir, { recursive: true, force: true });
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = any($1)`, [made]);
    await pool.end();
  });

  /** One Plaid bank of the local operator (the edge acts as them), with a sealed token. */
  async function seedBank(token: string): Promise<{ connectionId: string; credentialId: string }> {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    const ref = await seal({ userId: LOCAL_USER, provider: "plaid", purpose: "access" }, token);
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, external_item_id, item_status, status)
       values ($1, 'plaid', 'byo_app', $2, $3, 'ok', 'active') returning id`,
      [LOCAL_USER, ref, `item-${token}`],
    );
    made.push(cred.rows[0].id as string);
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'finance', 'plaid', 'active') returning id`,
      [LOCAL_USER, cred.rows[0].id],
    );
    return { connectionId: conn.rows[0].id as string, credentialId: cred.rows[0].id as string };
  }

  function del(connectionId: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const payload = JSON.stringify(body);
    return new Promise((ok, fail) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "DELETE",
          path: `/api/connectors/${connectionId}`,
          headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        },
        (res) => {
          let text = "";
          res.on("data", (c: Buffer) => (text += c.toString("utf8")));
          res.on("end", () => ok({ status: res.statusCode ?? 0, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} }));
        },
      );
      req.on("error", fail);
      req.end(payload);
    });
  }

  /** Run `fn` with the audit writer started, then drain it, so the lines `fn` enqueued are in the table. */
  async function withFlushedAudit(fn: () => Promise<void>): Promise<void> {
    const { startAuditWriter } = await import("../audit/index.js");
    const stop = startAuditWriter({ intervalMs: 1_000_000, batchSize: 1_000_000 });
    try {
      await fn();
    } finally {
      await stop();
    }
  }

  // MUTATION: drop the ConflictError catch in deleteConnectorRoute → the refusal is a 500 with no code → red.
  // MUTATION: drop the 'error' audit line before the throw in disconnectConnection → red.
  it("Plaid did not confirm: 409 with the code, the bank and its token kept, and an audit line that names no bank", async () => {
    const { pool } = await import("../db.js");
    const bank = await seedBank("tok-edge-keep");
    removeAnswer = { status: 500, body: { error_code: "INTERNAL_SERVER_ERROR" } };
    let r: { status: number; json: Record<string, unknown> } = { status: 0, json: {} };
    await withFlushedAudit(async () => {
      r = await del(bank.connectionId, { confirmToken: bank.connectionId });
    });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("plaid_not_unlinked");
    expect(JSON.stringify(r.json)).not.toContain("tok-edge-keep");
    const kept = await pool.query(`select count(*)::int as n from connectors where id = $1`, [bank.connectionId]);
    expect(kept.rows[0].n).toBe(1);
    const audit = await pool.query(
      `select outcome, args from audit_log where tool = 'disconnect' and args->>'connectionId' = $1`,
      [bank.connectionId],
    );
    expect(audit.rows).toEqual([{ outcome: "error", args: { connectionId: bank.connectionId, sector: "finance", plaidUnlinked: false } }]);
  });

  // MUTATION: deleteConnectorRoute stops passing removeEvenIfStillLinked to the core → the 409 again → red.
  it("removeEvenIfStillLinked in the body reaches the core: the bank is removed and the answer says Plaid did not confirm", async () => {
    const { pool } = await import("../db.js");
    const bank = await seedBank("tok-edge-force");
    removeAnswer = { status: 400, body: { error_code: "INVALID_ACCESS_TOKEN" } };
    const r = await del(bank.connectionId, { confirmToken: bank.connectionId, removeEvenIfStillLinked: true });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ connectionId: bank.connectionId, credentialRemoved: true, plaid: { unlinked: false } });
    const gone = await pool.query(`select count(*)::int as n from connectors where id = $1`, [bank.connectionId]);
    expect(gone.rows[0].n).toBe(0);
    expect(removeCalls).toEqual(["tok-edge-force"]);
  });

  it("a flag that is not a boolean is refused before anything runs", async () => {
    const bank = await seedBank("tok-edge-shape");
    const r = await del(bank.connectionId, { confirmToken: bank.connectionId, removeEvenIfStillLinked: "yes" });
    expect(r.status).toBe(400);
    expect(removeCalls).toEqual([]);
  });
});
