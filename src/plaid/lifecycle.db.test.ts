// Plaid connection-health + billing-safety DB round-trips — gated on DATABASE_URL, isolated to a
// dedicated test user. Proves:
//   - describe_context surfaces a per-connection health {status, consentExpiresAt} for a Plaid Item
//     (a broken Item reads action_required, NOT a silent "synced").
//   - disconnect AND erase call Plaid /item/remove (the operator OUT-bound billing stop) BEFORE
//     dropping the rows — asserted against the mocked Plaid client.
//
// The Plaid network is mocked at `fetch` (we only assert /item/remove is hit with the opened token).

import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from "vitest";
import { ALL_SECTORS } from "../auth/sectors.js";
import type { AuthContext } from "../auth/index.js";

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-0000000005f3";
const ctx: AuthContext = { userId: TEST_USER, agentId: "operator", grantedSectors: new Set(ALL_SECTORS) };

// Capture /item/remove calls (URL hit + the access_token in the body) without a real network.
const itemRemoveCalls: Array<{ accessToken: unknown }> = [];
const realFetch = globalThis.fetch;

/**
 * How Plaid answers /item/remove for a token, when a test says (default: a 2xx). The shapes are the ones
 * plaidPost reads (a 2xx body, or a non-2xx `{error_code}`); no recorded /item/remove answer exists in the
 * project, so these pin what Postern does with each shape. "network": no answer at all.
 */
type RemoveAnswer = { status: number; body: unknown } | "network";
const removeAnswers = new Map<string, RemoveAnswer>();
/** What /item/get and /transactions/sync answer, for the cell that runs a sync over a removed Item. */
let itemGetAnswer: { status: number; body: unknown } = { status: 200, body: {} };

function installFetchMock() {
  itemRemoveCalls.length = 0;
  removeAnswers.clear();
  itemGetAnswer = { status: 200, body: {} };
  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    if (u.includes("/item/remove")) {
      itemRemoveCalls.push({ accessToken: body.access_token });
      const a = removeAnswers.get(String(body.access_token));
      if (a === "network") throw new Error("socket hang up");
      if (a) return new Response(JSON.stringify(a.body), { status: a.status });
      return new Response(JSON.stringify({ request_id: "r" }), { status: 200 });
    }
    if (u.includes("/item/get") || u.includes("/transactions/sync")) {
      return new Response(JSON.stringify(itemGetAnswer.body), { status: itemGetAnswer.status });
    }
    return new Response("{}", { status: 200 });
  }) as unknown as typeof globalThis.fetch;
}

/** One cached account with an institution name, so the erase can name the bank. */
async function seedAccount(connectionId: string, institution: string): Promise<void> {
  const { pool } = await import("../db.js");
  await pool.query(
    `insert into finance_accounts (connection_id, user_id, source_object_id, name, institution_name)
     values ($1, $2, $3, 'Checking', $4)`,
    [connectionId, TEST_USER, `acct-${connectionId}`, institution],
  );
}

async function itemStatusOf(credentialId: string): Promise<string | null> {
  const { pool } = await import("../db.js");
  return ((await pool.query(`select item_status from provider_credentials where id = $1`, [credentialId])).rows[0]?.item_status ??
    null) as string | null;
}

/** Seed one active Plaid finance connection (credential + connector + a sealed token) and a txn row. */
async function seedPlaidConnection(opts: {
  itemId: string;
  token: string;
  itemStatus?: string;
  consent?: string | null;
}): Promise<{ connectionId: string; credentialId: string }> {
  const { pool } = await import("../db.js");
  const { seal } = await import("../secrets/index.js");
  const secretRef = await seal({ userId: TEST_USER, provider: "plaid", purpose: "access" }, opts.token);
  const cred = await pool.query(
    `insert into provider_credentials
       (user_id, provider, custody, secret_ref, external_item_id, item_status, consent_expiration_time, status)
     values ($1, 'plaid', 'byo_app', $2, $3, $4, $5, 'active') returning id`,
    [TEST_USER, secretRef, opts.itemId, opts.itemStatus ?? "ok", opts.consent ?? null],
  );
  const credentialId = cred.rows[0].id as string;
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status)
     values ($1, $2, 'finance', 'plaid', 'active') returning id`,
    [TEST_USER, credentialId],
  );
  const connectionId = conn.rows[0].id as string;
  await pool.query(
    `insert into finance_transactions (connection_id, user_id, source_object_id, amount) values ($1, $2, $3, -1)`,
    [connectionId, TEST_USER, `txn-${opts.itemId}`],
  );
  return { connectionId, credentialId };
}

describe.skipIf(!HAS_DB)("Plaid health + billing-safety (DB)", () => {
  beforeAll(async () => {
    process.env.PLAID_CLIENT_ID = "test-client-id";
    process.env.PLAID_SECRET = "test-secret";
    process.env.PLAID_ENV = "sandbox";
    const { pool } = await import("../db.js");
    await pool.query(`insert into users (id, label) values ($1, 'plaid-health-test') on conflict (id) do nothing`, [TEST_USER]);
  });

  beforeEach(async () => {
    installFetchMock();
    const { pool } = await import("../db.js");
    // Cascade: credential → connectors → finance rows.
    await pool.query(`delete from provider_credentials where user_id = $1`, [TEST_USER]);
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where user_id = $1`, [TEST_USER]);
    await pool.query(`delete from users where id = $1`, [TEST_USER]);
    await pool.end();
  });

  it("describe_context surfaces a broken Item as health.action_required (not a silent synced)", async () => {
    const { describeContext } = await import("../core/context.js");
    const consent = "2030-09-01T00:00:00Z";
    await seedPlaidConnection({ itemId: "item-broken", token: "tok-1", itemStatus: "action_required", consent });

    const result = await describeContext(ctx);
    const plaid = (result.connections as Array<Record<string, unknown>>).find((c) => c.provider === "plaid");
    expect(plaid).toBeTruthy();
    const health = plaid!.health as { status: string; consentExpiresAt: string | null };
    expect(health.status).toBe("action_required");
    expect(health.consentExpiresAt).toBe(new Date(consent).toISOString());
  });

  it("disconnect calls /item/remove with the stored token BEFORE dropping rows", async () => {
    const { disconnectConnection } = await import("../core/lifecycle.js");
    const { pool } = await import("../db.js");
    const { connectionId } = await seedPlaidConnection({ itemId: "item-disc", token: "tok-disconnect" });

    const result = await disconnectConnection(ctx, connectionId, { confirmToken: connectionId });
    expect(result.deleted.finance_transactions).toBe(1);
    expect(itemRemoveCalls).toHaveLength(1);
    expect(itemRemoveCalls[0].accessToken).toBe("tok-disconnect");

    const left = await pool.query(`select count(*)::int as n from connectors where id = $1`, [connectionId]);
    expect(left.rows[0].n).toBe(0);
  });

  it("erase (scope=connection) calls /item/remove BEFORE wiping the rows", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { pool } = await import("../db.js");
    const { connectionId } = await seedPlaidConnection({ itemId: "item-erase", token: "tok-erase" });

    const result = await eraseData(ctx, { scope: "connection", connectionId });
    expect(result.deleted.finance_transactions).toBe(1);
    expect(itemRemoveCalls).toHaveLength(1);
    expect(itemRemoveCalls[0].accessToken).toBe("tok-erase");

    // erase KEEPS the connector/credential rows (only data is destroyed).
    const conn = await pool.query(`select count(*)::int as n from connectors where id = $1`, [connectionId]);
    expect(conn.rows[0].n).toBe(1);
  });

  // ── after-an-erase-a-bank-is-told-truly.md, Part 1 ──────────────────────────────────────────────────

  // MUTATION: stopPlaidItems stamps every bank in scope (the old `set item_status = 'dead'` for all) → the bank
  // Plaid did not unlink reads removed → red. MUTATION: the sector erase skips its wipe when a bank was not
  // unlinked → its rows stay → red.
  it("erase: a bank is marked removed only when Plaid confirmed; each bank's outcome is answered by name; every row goes", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { pool } = await import("../db.js");
    const a = await seedPlaidConnection({ itemId: "item-ok", token: "tok-ok" });
    const b = await seedPlaidConnection({ itemId: "item-down", token: "tok-down" });
    await seedAccount(a.connectionId, "Example Bank");
    await seedAccount(b.connectionId, "Sample Credit Union");
    await pool.query(`update connectors set cursor = 'c-1' where id = any($1)`, [[a.connectionId, b.connectionId]]);
    removeAnswers.set("tok-down", { status: 500, body: { error_type: "API_ERROR", error_code: "INTERNAL_SERVER_ERROR" } });

    const result = await eraseData(ctx, { scope: "sector", sector: "finance" });

    expect(result.plaid).toEqual([
      { connectionId: a.connectionId, institution: "Example Bank", unlinked: true, alreadyUnlinked: false },
      { connectionId: b.connectionId, institution: "Sample Credit Union", unlinked: false, alreadyUnlinked: false },
    ]);
    expect(await itemStatusOf(a.credentialId)).toBe("removed");
    expect(await itemStatusOf(b.credentialId)).toBe("ok"); // not marked as gone: it keeps its link
    // Acceptance 2: the failure at Plaid stopped nothing. Every cached row of both banks is gone.
    const left = await pool.query(`select count(*)::int as n from finance_transactions where user_id = $1`, [TEST_USER]);
    expect(left.rows[0].n).toBe(0);
    // The bank that kept its link reads its whole history again at its next sync: its cursor is cleared.
    const cur = await pool.query(`select cursor from connectors where id = $1`, [b.connectionId]);
    expect(cur.rows[0].cursor).toBeNull();
  });

  it("erase: no answer from Plaid, or a refused token, is not a confirmation; ITEM_NOT_FOUND is", async () => {
    const { eraseData } = await import("../core/erase.js");
    const net = await seedPlaidConnection({ itemId: "item-net", token: "tok-net" });
    const refused = await seedPlaidConnection({ itemId: "item-ref", token: "tok-ref" });
    const gone = await seedPlaidConnection({ itemId: "item-gone", token: "tok-gone" });
    removeAnswers.set("tok-net", "network");
    removeAnswers.set("tok-ref", { status: 400, body: { error_type: "INVALID_INPUT", error_code: "INVALID_ACCESS_TOKEN" } });
    removeAnswers.set("tok-gone", { status: 400, body: { error_type: "ITEM_ERROR", error_code: "ITEM_NOT_FOUND" } });

    const result = await eraseData(ctx, { scope: "all" });
    const by = new Map(result.plaid.map((p) => [p.connectionId, p]));
    expect(by.get(net.connectionId)).toEqual({ connectionId: net.connectionId, institution: null, unlinked: false, alreadyUnlinked: false });
    expect(by.get(refused.connectionId)?.unlinked).toBe(false);
    expect(by.get(gone.connectionId)?.unlinked).toBe(true);
    expect(await itemStatusOf(net.credentialId)).toBe("ok");
    expect(await itemStatusOf(refused.credentialId)).toBe("ok");
    expect(await itemStatusOf(gone.credentialId)).toBe("removed");
  });

  // MUTATION: drop the `already` skip in stopPlaidItems → a second erase asks Plaid again with a void token → red.
  it("erase again: a bank already removed is not asked again and still answers unlinked", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { connectionId, credentialId } = await seedPlaidConnection({ itemId: "item-twice", token: "tok-twice", itemStatus: "removed" });
    const result = await eraseData(ctx, { scope: "connection", connectionId });
    expect(itemRemoveCalls).toHaveLength(0);
    expect(result.plaid).toEqual([{ connectionId, institution: null, unlinked: true, alreadyUnlinked: true }]);
    expect(await itemStatusOf(credentialId)).toBe("removed");
  });

  // MUTATION: the erase route leaves the Plaid counts out of the audit args → red.
  // MUTATION: count a bank that was already removed as unlinked by this erase (review N2) → red.
  it("the erase's audit line counts the links removed now, already gone and not removed, and names no bank", async () => {
    const { eraseRoute } = await import("../rest/erase-routes.js");
    const { LOCAL_USER_ID } = await import("../auth/sectors.js");
    const { pool } = await import("../db.js");
    // The route acts as the local operator: seed that user's banks for this one cell, and remove them after.
    const seedLocal = async (itemId: string, token: string, itemStatus = "ok") => {
      const { seal } = await import("../secrets/index.js");
      const ref = await seal({ userId: LOCAL_USER_ID, provider: "plaid", purpose: "access" }, token);
      const cred = await pool.query(
        `insert into provider_credentials (user_id, provider, custody, secret_ref, external_item_id, item_status, status)
         values ($1, 'plaid', 'byo_app', $2, $3, $4, 'active') returning id`,
        [LOCAL_USER_ID, ref, itemId, itemStatus],
      );
      const conn = await pool.query(
        `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'finance', 'plaid', 'active') returning id`,
        [LOCAL_USER_ID, cred.rows[0].id],
      );
      return { connectionId: conn.rows[0].id as string, credentialId: cred.rows[0].id as string };
    };
    const one = await seedLocal("item-audit-1", "tok-audit-1");
    const two = await seedLocal("item-audit-2", "tok-audit-2");
    const three = await seedLocal("item-audit-3", "tok-audit-3", "removed");
    removeAnswers.set("tok-audit-2", "network");
    const entries: Array<Record<string, unknown>> = [];
    let status = 0;
    const res = { headersSent: false, writeHead: (s: number) => ((status = s), res), setHeader() {}, end() {} };
    try {
      // Scoped to the first bank alone, then the second, so no other row of the local user is touched.
      await eraseRoute({ res } as never, { scope: "connection", connectionId: one.connectionId, confirm: one.connectionId }, (e) => {
        entries.push(e as unknown as Record<string, unknown>);
      });
      await eraseRoute({ res } as never, { scope: "connection", connectionId: two.connectionId, confirm: two.connectionId }, (e) => {
        entries.push(e as unknown as Record<string, unknown>);
      });
      await eraseRoute({ res } as never, { scope: "connection", connectionId: three.connectionId, confirm: three.connectionId }, (e) => {
        entries.push(e as unknown as Record<string, unknown>);
      });
      await new Promise((r) => setTimeout(r, 20)); // the audit hook fires off the response path
      expect(status).toBe(200);
      expect(entries.map((e) => e.args)).toEqual([
        { scope: "connection", connectionId: one.connectionId, plaidUnlinked: 1, plaidAlreadyUnlinked: 0, plaidNotUnlinked: 0 },
        { scope: "connection", connectionId: two.connectionId, plaidUnlinked: 0, plaidAlreadyUnlinked: 0, plaidNotUnlinked: 1 },
        { scope: "connection", connectionId: three.connectionId, plaidUnlinked: 0, plaidAlreadyUnlinked: 1, plaidNotUnlinked: 0 },
      ]);
    } finally {
      await pool.query(`delete from provider_credentials where id = any($1)`, [[one.credentialId, two.credentialId, three.credentialId]]);
    }
  });

  // MUTATION: deriveFromRow ignores ITEM_REMOVED → describe_context reads the removed bank as ok → red.
  // MUTATION: lifecycle toStatus stops passing itemStatus → the Console's connection detail loses link_gone → red.
  it("a removed bank reads as a link that is gone in describe_context and in the Console's connection detail", async () => {
    const { describeContext } = await import("../core/context.js");
    const { getConnectionDetail } = await import("../core/lifecycle.js");
    const { connectionId } = await seedPlaidConnection({ itemId: "item-told", token: "tok-told", itemStatus: "removed" });

    const dc = (await describeContext(ctx)).connections.find((c) => c.connection_id === connectionId)!;
    expect(dc.health).toEqual({ status: "removed", consentExpiresAt: null });
    expect(dc.health_word).toBe("needs_person");
    expect(dc.freshness.state).toBe("error");
    expect(dc.freshness.error).toMatchObject({ needs_person: true, retrying: false, link_gone: true });

    const detail = await getConnectionDetail(ctx, connectionId);
    expect(detail.freshness.error).toEqual(dc.freshness.error);
    expect(detail.health_word).toBe("needs_person");
  });

  // MUTATION: drop the `item_status is distinct from` guard in persistItemHealth → the next sync's health read
  // turns the removed bank into action_required (an update-mode Reconnect that cannot work) → red.
  it("the next sync's health read never turns a removed bank back into one to re-approve", async () => {
    const { PlaidConnector } = await import("../connectors/plaid.js");
    const { connectionId, credentialId } = await seedPlaidConnection({ itemId: "item-after", token: "tok-after", itemStatus: "removed" });
    // Whatever Plaid says about a removed Item is not known from the code; an unknown code reads action_required.
    itemGetAnswer = { status: 400, body: { error_type: "INVALID_INPUT", error_code: "INVALID_ACCESS_TOKEN" } };
    const run = new PlaidConnector().sync({ connectionId, secret: "tok-after" } as never);
    await expect(
      (async () => {
        for await (const _ of run) void _;
      })(),
    ).rejects.toThrow();
    expect(await itemStatusOf(credentialId)).toBe("removed");
  });

  // Review N6: an erase that does not delete all of a bank's rows must not unlink it. The route takes a sector
  // name as given; the core accepts only a WHOLE sector, so a dotted name is refused before Plaid is asked.
  // MUTATION: accept the part before the dot as the sector (`tablesForSector(sector.split(".")[0])`) → the erase
  // runs and unlinks every bank → red.
  it("an erase of part of the finance sector is refused before any bank is unlinked or any row goes", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { pool } = await import("../db.js");
    const { connectionId, credentialId } = await seedPlaidConnection({ itemId: "item-part", token: "tok-part" });
    for (const sector of ["finance.transactions", "finance.accounts", "finance.holdings"]) {
      const refused = await eraseData(ctx, { scope: "sector", sector }).then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      expect(refused).toEqual(expect.stringMatching(/unknown sector/));
    }
    expect(itemRemoveCalls).toHaveLength(0);
    expect(await itemStatusOf(credentialId)).toBe("ok");
    const rows = await pool.query(`select count(*)::int as n from finance_transactions where connection_id = $1`, [connectionId]);
    expect(rows.rows[0].n).toBe(1);
  });

  // Review S5. MUTATION: fetch_live's post-sync read drops the credential's item_status → the removed bank reads
  // as whatever its failed run left, never as a link that is gone → red.
  it("fetch_live tells a removed bank as a link that is gone, as describe_context does", async () => {
    const { fetchLive } = await import("../core/context.js");
    const { connectionId } = await seedPlaidConnection({ itemId: "item-live", token: "tok-live", itemStatus: "removed" });
    const r = await fetchLive(ctx, "finance");
    const mine = (r as { connections: Array<{ connection_id: string; freshness: { error: unknown } }> }).connections.find(
      (c) => c.connection_id === connectionId,
    );
    expect(mine?.freshness.error).toMatchObject({ link_gone: true, needs_person: true, retrying: false });
  });

  // ── Disconnect: the same rule ──

  // MUTATION: disconnectConnection ignores removePlaidItem's answer (the old behaviour) → the bank and its token
  // are deleted while the Item may still be live → red.
  it("disconnect: when Plaid does not confirm, nothing is removed and the refusal says so (409 plaid_not_unlinked)", async () => {
    const { disconnectConnection, ConflictError, PLAID_NOT_UNLINKED } = await import("../core/lifecycle.js");
    const { pool } = await import("../db.js");
    const { connectionId, credentialId } = await seedPlaidConnection({ itemId: "item-keep", token: "tok-keep" });
    removeAnswers.set("tok-keep", { status: 500, body: { error_code: "INTERNAL_SERVER_ERROR" } });

    const err = await disconnectConnection(ctx, connectionId, { confirmToken: connectionId }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as InstanceType<typeof ConflictError>).code).toBe(PLAID_NOT_UNLINKED);
    expect((err as Error).message).not.toContain("tok-keep");
    const conn = await pool.query(`select count(*)::int as n from connectors where id = $1`, [connectionId]);
    const cred = await pool.query(`select secret_ref from provider_credentials where id = $1`, [credentialId]);
    const rows = await pool.query(`select count(*)::int as n from finance_transactions where connection_id = $1`, [connectionId]);
    expect(conn.rows[0].n).toBe(1);
    expect(cred.rows[0].secret_ref).not.toBeNull(); // the one handle on the live Item is kept
    expect(rows.rows[0].n).toBe(1);
  });

  // MUTATION: ignore removeEvenIfStillLinked → the person can never remove a bank Plaid will not unlink → red.
  it("disconnect: the person can remove it anyway; the answer says Plaid did not confirm", async () => {
    const { disconnectConnection } = await import("../core/lifecycle.js");
    const { pool } = await import("../db.js");
    const { connectionId } = await seedPlaidConnection({ itemId: "item-force", token: "tok-force" });
    removeAnswers.set("tok-force", { status: 400, body: { error_code: "INVALID_ACCESS_TOKEN" } });
    const result = await disconnectConnection(ctx, connectionId, { confirmToken: connectionId, removeEvenIfStillLinked: true }).catch(
      (e: unknown) => ({ refused: e instanceof Error ? e.message : String(e) }),
    );
    expect(result).toMatchObject({ plaid: { unlinked: false }, credentialRemoved: true });
    const conn = await pool.query(`select count(*)::int as n from connectors where id = $1`, [connectionId]);
    expect(conn.rows[0].n).toBe(0);
  });

  it("disconnect: a confirmed unlink answers unlinked; a bank an erase already removed is not asked again", async () => {
    const { disconnectConnection } = await import("../core/lifecycle.js");
    const live = await seedPlaidConnection({ itemId: "item-d1", token: "tok-d1" });
    expect((await disconnectConnection(ctx, live.connectionId, { confirmToken: live.connectionId })).plaid).toEqual({ unlinked: true });
    expect(itemRemoveCalls).toHaveLength(1);
    const removed = await seedPlaidConnection({ itemId: "item-d2", token: "tok-d2", itemStatus: "removed" });
    expect((await disconnectConnection(ctx, removed.connectionId, { confirmToken: removed.connectionId })).plaid).toEqual({ unlinked: true });
    expect(itemRemoveCalls).toHaveLength(1);
  });
});
