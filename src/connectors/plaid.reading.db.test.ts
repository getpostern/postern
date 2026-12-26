// A Plaid link read through the real runner (a-brokerage-by-plaid-links-as-empty): every account of the link
// from /accounts/get, the bank's name with no account, a link that shares no account told as such by the one
// freshness derivation, a quiet run that still stores where it ran to, no holdings call and no replayed history
// for links that work today, and the cross-provider merge for a newly listed investment account. DB-gated, on a
// dedicated test user; Plaid is mocked at `fetch` (never called).
//
// SHAPE SOURCES (the design note's table): /accounts/get `{accounts, item}` and its Account object
// (plaid.com/docs/api/accounts/, the same object as the recorded /transactions/sync account in plaid.fixtures.ts);
// /item/get `item.institution_name` (plaid.com/docs/api/items/); /transactions/sync pages as recorded in
// plaid.fixtures.ts. Every value is invented.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { ALL_SECTORS } from "../auth/sectors.js";
import type { AuthContext } from "../auth/index.js";
import { PlaidConnector, PLAID_NO_ACCOUNTS_MESSAGE, PLAID_HOLDINGS_NOT_READ_MESSAGE } from "./plaid.js";
import {
  RAW_ACCOUNT,
  RAW_TXN_DEBIT,
  RAW_ACCOUNT_BROKERAGE,
  RAW_ACCOUNT_RETIREMENT,
  ITEM_GET_NAMED_RESPONSE,
  accountsGetResponse,
} from "./plaid.fixtures.js";

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-0000000005f4";
const ctx: AuthContext = { userId: TEST_USER, agentId: "operator", grantedSectors: new Set(ALL_SECTORS) };
const realFetch = globalThis.fetch;

/** What the mocked Plaid answers, per test. */
let listed: unknown[] = [];
let pages: Array<Record<string, unknown>> = [];
let pageIndex = 0;
let calls: Array<{ path: string; body: Record<string, unknown> }> = [];
/** /item/get's answer (default: the Item names "Sample Brokerage"); /institutions/get_by_id's (default: refused). */
let itemAnswer: { status: number; body: unknown } = { status: 200, body: ITEM_GET_NAMED_RESPONSE };
let institutionAnswer: { status: number; body: unknown } = { status: 400, body: { error_code: "NOT_MOCKED" } };

function installPlaid(): void {
  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    calls.push({ path, body });
    if (path === "/item/get") return new Response(JSON.stringify(itemAnswer.body), { status: itemAnswer.status });
    if (path === "/institutions/get_by_id") return new Response(JSON.stringify(institutionAnswer.body), { status: institutionAnswer.status });
    if (path === "/accounts/get") return new Response(JSON.stringify(accountsGetResponse(listed)), { status: 200 });
    if (path === "/transactions/sync") {
      const page = pages[Math.min(pageIndex++, pages.length - 1)];
      return new Response(JSON.stringify(page), { status: 200 });
    }
    return new Response(JSON.stringify({ error_code: "NOT_MOCKED" }), { status: 400 });
  }) as unknown as typeof globalThis.fetch;
}

/** One /transactions/sync page (the recorded shape): no account, `added` as given. */
function page(added: unknown[], cursor: string): Record<string, unknown> {
  return { accounts: [], added, modified: [], removed: [], next_cursor: cursor, has_more: false, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE" };
}

async function db() {
  return (await import("../db.js")).pool;
}

/** One Plaid link (credential + finance connector + sealed token); `loaded`: its first load is already over. */
async function seedLink(opts: { itemId: string; loaded?: boolean }): Promise<{ connectionId: string; credentialId: string }> {
  const pool = await db();
  const { seal } = await import("../secrets/index.js");
  const ref = await seal({ userId: TEST_USER, provider: "plaid", purpose: "access" }, `access-sample-${opts.itemId}`);
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, secret_ref, external_item_id, item_status, status)
     values ($1, 'plaid', 'byo_app', $2, $3, 'ok', 'active') returning id`,
    [TEST_USER, ref, opts.itemId],
  );
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, created_at)
     values ($1, $2, 'finance', 'plaid', 'active', now() - interval '30 days') returning id`,
    [TEST_USER, cred.rows[0].id],
  );
  const connectionId = conn.rows[0].id as string;
  if (opts.loaded) {
    await pool.query(
      `insert into change_log_load (connection_id, epoch, loaded, watching_since) values ($1, 0, true, now() - interval '30 days')`,
      [connectionId],
    );
  }
  return { connectionId, credentialId: cred.rows[0].id as string };
}

async function sync(connectionId: string) {
  const { syncConnection } = await import("../sync/index.js");
  return syncConnection(connectionId, { attempts: 1 });
}

/** What the record of changes told about this connection: "<kind> <object> <source id>", in order. */
async function told(connectionId: string): Promise<string[]> {
  const pool = await db();
  const r = await pool.query(
    `select kind, object, source_object_id from change_log where connection_id = $1 order by seq`,
    [connectionId],
  );
  return r.rows.map((x) => `${x.kind} ${x.object} ${x.source_object_id}`);
}

/** The live, served accounts of the test user with this mask (what query() serves: shadowed rows hidden). */
async function servedFor(mask: string): Promise<Array<{ source_object_id: string }>> {
  const pool = await db();
  const r = await pool.query(
    `select source_object_id from finance_accounts where user_id = $1 and mask = $2 and deleted_at is null and shadowed_by_id is null`,
    [TEST_USER, mask],
  );
  return r.rows as Array<{ source_object_id: string }>;
}

/**
 * A SimpleFIN account (as that connector stores one) and a loaded Plaid link that lists the same investment account
 * (same institution name and last 4): after one sync the dedup merges them. Returns the Plaid link.
 */
async function seedMergedPair(itemId: string): Promise<{ connectionId: string; credentialId: string }> {
  const pool = await db();
  const sfCred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, status) values ($1, 'simplefin', 'static_token', 'active') returning id`,
    [TEST_USER],
  );
  const sfConn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'finance', 'simplefin', 'active') returning id`,
    [TEST_USER, sfCred.rows[0].id],
  );
  await pool.query(
    `insert into finance_accounts (connection_id, user_id, source_object_id, name, currency, current_balance, institution_name, mask, raw)
     values ($1, $2, 'ACT-sample-4321', 'Sample Individual Brokerage (4321)', 'USD', 1250.5, 'Sample Brokerage', '4321', $3)`,
    [sfConn.rows[0].id, TEST_USER, JSON.stringify({ id: "ACT-sample-4321", holdings: [{ id: "HOL-sample-1", symbol: "SMPL" }] })],
  );
  const link = await seedLink({ itemId, loaded: true });
  listed = [RAW_ACCOUNT_BROKERAGE];
  expect((await sync(link.connectionId)).ok).toBe(true);
  return link;
}

describe.skipIf(!HAS_DB)("a Plaid link read through the runner (DB)", () => {
  beforeAll(async () => {
    process.env.PLAID_CLIENT_ID = "test-client-id";
    process.env.PLAID_SECRET = "test-secret";
    process.env.PLAID_ENV = "sandbox";
    const pool = await db();
    await pool.query(`insert into users (id, label) values ($1, 'plaid-reading-test') on conflict (id) do nothing`, [TEST_USER]);
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new PlaidConnector());
  });

  beforeEach(async () => {
    listed = [];
    pages = [page([], "cursor-sample-1")];
    pageIndex = 0;
    calls = [];
    itemAnswer = { status: 200, body: ITEM_GET_NAMED_RESPONSE };
    institutionAnswer = { status: 400, body: { error_code: "NOT_MOCKED" } };
    installPlaid();
    const pool = await db();
    await pool.query(`delete from finance_accounts where user_id = $1`, [TEST_USER]);
    await pool.query(`delete from provider_credentials where user_id = $1`, [TEST_USER]);
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    const pool = await db();
    await pool.query(`delete from finance_accounts where user_id = $1`, [TEST_USER]);
    await pool.query(`delete from provider_credentials where user_id = $1`, [TEST_USER]);
    await pool.query(`delete from users where id = $1`, [TEST_USER]);
    await pool.end();
  });

  // The evidence: a brokerage link, already loaded, that stored nothing. MUTATION: list accounts from the sync
  // pages again → no account row → red. MUTATION: drop keepCursor → no cursor stored → red. MUTATION: turn the
  // holdings switch on → a holdings call is made → red (and it is not mocked, so the run fails).
  it("an existing brokerage link: every account listed, the bank named, its cursor kept, no holdings call, one appearance per account", async () => {
    const pool = await db();
    const { connectionId, credentialId } = await seedLink({ itemId: "item-brokerage", loaded: true });
    listed = [RAW_ACCOUNT_BROKERAGE, RAW_ACCOUNT_RETIREMENT];

    const r = await sync(connectionId);
    expect(r.ok).toBe(true);
    expect(r.needsPerson).toBeUndefined();

    const accounts = await pool.query(
      `select source_object_id, account_type, current_balance::text as bal, institution_name from finance_accounts
        where connection_id = $1 and deleted_at is null order by source_object_id`,
      [connectionId],
    );
    expect(accounts.rows).toEqual([
      { source_object_id: "acc_sample_1", account_type: "investment", bal: "1250.5", institution_name: "Sample Brokerage" },
      { source_object_id: "acc_sample_2", account_type: "brokerage", bal: "300", institution_name: "Sample Brokerage" },
    ]);
    expect(calls.some((c) => c.path === "/investments/holdings/get")).toBe(false);
    const conn = await pool.query(`select cursor, status, last_synced_at from connectors where id = $1`, [connectionId]);
    expect(conn.rows[0]).toMatchObject({ cursor: "cursor-sample-1", status: "active" });
    expect(conn.rows[0].last_synced_at).not.toBeNull();
    const cred = await pool.query(`select institution_name from provider_credentials where id = $1`, [credentialId]);
    expect(cred.rows[0].institution_name).toBe("Sample Brokerage");

    // What an agent is told: one appearance per newly listed account, nothing else (no transaction is replayed).
    // One publish writes both in one transaction; their order within it is not a fact, so it is not asserted.
    expect((await told(connectionId)).sort()).toEqual(["appeared account acc_sample_1", "appeared account acc_sample_2"]);

    // The fact beside the link: its investment accounts are listed without their holdings. Not an error, not an ask.
    const { describeContext } = await import("../core/context.js");
    const { getConnectionDetail } = await import("../core/lifecycle.js");
    const dc = (await describeContext(ctx)).connections.find((c) => c.connection_id === connectionId)!;
    const fact = { investment_accounts: 2, read: false, message: PLAID_HOLDINGS_NOT_READ_MESSAGE };
    expect(dc.health?.holdings).toEqual(fact);
    expect(dc.freshness.state).toBe("ok");
    expect(dc.freshness.error).toBeNull();
    expect(dc.health_word).toBe("delivering");
    expect(dc.label).toBe("Sample Brokerage");
    const detail = await getConnectionDetail(ctx, connectionId);
    expect(detail.holdings).toEqual(fact);
    expect(detail.shares_no_accounts).toBe(false);
  });

  // Acceptance 8 + the trap of replayed history. MUTATION: send no cursor on the second run (restart the drain)
  // → the sync call carries none → red. MUTATION: tombstone an account absent from one answer → red.
  it("a link that works today: the second read replays nothing, keeps its cursor, and loses no account absent from one answer", async () => {
    const pool = await db();
    const { connectionId } = await seedLink({ itemId: "item-bank" });
    listed = [RAW_ACCOUNT];
    pages = [page([RAW_TXN_DEBIT], "cursor-sample-a"), page([], "cursor-sample-b")];
    expect((await sync(connectionId)).ok).toBe(true); // the first load: accounts + a transaction, nothing told
    expect(await told(connectionId)).toEqual([]);

    calls = [];
    const r2 = await sync(connectionId);
    expect(r2.ok).toBe(true);
    expect(calls.find((c) => c.path === "/transactions/sync")?.body.cursor).toBe("cursor-sample-a");
    expect(await told(connectionId)).toEqual([]); // the same account rewritten with the same values: no change
    const conn = await pool.query(`select cursor from connectors where id = $1`, [connectionId]);
    expect(conn.rows[0].cursor).toBe("cursor-sample-b");

    listed = []; // an empty answer: the stored account stays live
    await sync(connectionId);
    const live = await pool.query(`select count(*)::int as n from finance_accounts where connection_id = $1 and deleted_at is null`, [
      connectionId,
    ]);
    expect(live.rows[0].n).toBe(1);
    const txns = await pool.query(`select count(*)::int as n from finance_transactions where connection_id = $1 and deleted_at is null`, [
      connectionId,
    ]);
    expect(txns.rows[0].n).toBe(1);
  });

  // Acceptance 5, 6, 7. MUTATION: the runner writes a needs-person run as 'active' → describe_context reads ok and
  // delivering → red. MUTATION: drop the credential's name from the banks view placeholder → "Plaid" → red.
  // MUTATION: end the first load on a needs-person run that wrote nothing → the shared accounts arrive as news → red.
  it("a link that shares no account: told as such to the person and an agent, named, ran to the end; once shared, nothing is replayed", async () => {
    const pool = await db();
    const { connectionId } = await seedLink({ itemId: "item-empty" });

    const r = await sync(connectionId);
    expect(r.ok).toBe(true);
    expect(r.needsPerson).toBe(PLAID_NO_ACCOUNTS_MESSAGE);
    const row = (
      await pool.query(`select status, last_error, needs_person, last_synced_at, cursor, refused_at from connectors where id = $1`, [connectionId])
    ).rows[0];
    expect(row).toMatchObject({ status: "error", last_error: PLAID_NO_ACCOUNTS_MESSAGE, needs_person: true, cursor: "cursor-sample-1", refused_at: null });
    expect(row.last_synced_at).not.toBeNull(); // it ran to the end

    const { describeContext } = await import("../core/context.js");
    const dc = (await describeContext(ctx)).connections.find((c) => c.connection_id === connectionId)!;
    expect(dc.label).toBe("Sample Brokerage");
    expect(dc.freshness.state).toBe("error");
    expect(dc.freshness.error).toMatchObject({ message: PLAID_NO_ACCOUNTS_MESSAGE, needs_person: true, retrying: true });
    expect(dc.health_word).toBe("needs_person");
    expect(dc.health?.holdings).toBeUndefined(); // no investment account listed: no holdings fact

    // The banks view's card for a connection with no account (the Console's Sources page).
    const { summarizeBanks, loadFinanceConnectors } = await import("../rest/finance-routes.js");
    const card = summarizeBanks([], await loadFinanceConnectors(TEST_USER)).find((b) => b.providers[0]?.connectionId === connectionId)!;
    expect(card.institution).toBe("Sample Brokerage");
    expect(card.health).toBe("error");
    // The Console's connection detail says which complaint it is. MUTATION: serve it as false always → red.
    const { getConnectionDetail } = await import("../core/lifecycle.js");
    expect((await getConnectionDetail(ctx, connectionId)).shares_no_accounts).toBe(true);

    // Review S2 (M13): a read that gives no name never erases a known one. MUTATION: store the fresh read alone
    // (`institution_name = $7`) → the credential's name goes → red.
    itemAnswer = { status: 200, body: { item: { item_id: "item_sample_1" } } };
    await sync(connectionId);
    const credName = await pool.query(
      `select pc.institution_name from provider_credentials pc join connectors c on c.credential_id = pc.id where c.id = $1`,
      [connectionId],
    );
    expect(credName.rows[0].institution_name).toBe("Sample Brokerage");
    itemAnswer = { status: 200, body: ITEM_GET_NAMED_RESPONSE };

    // The same sentence on the next run keeps its start; the first load is still not over.
    const since1 = (await pool.query(`select failing_since from connectors where id = $1`, [connectionId])).rows[0].failing_since;
    await sync(connectionId);
    const since2 = (await pool.query(`select failing_since from connectors where id = $1`, [connectionId])).rows[0].failing_since;
    expect(since2).toEqual(since1);
    const load = await pool.query(`select loaded from change_log_load where connection_id = $1`, [connectionId]);
    expect(load.rows[0]?.loaded ?? false).toBe(false);

    // The person shares accounts at Plaid: the next run clears the complaint, and what arrives is loaded history.
    listed = [RAW_ACCOUNT_BROKERAGE];
    pages = [page([RAW_TXN_DEBIT], "cursor-sample-2")];
    pageIndex = 0;
    expect((await sync(connectionId)).needsPerson).toBeUndefined();
    const after = (await pool.query(`select status, last_error, failing_since from connectors where id = $1`, [connectionId])).rows[0];
    expect(after).toEqual({ status: "active", last_error: null, failing_since: null });
    expect(await told(connectionId)).toEqual([]);
  });

  // Acceptance 10. MUTATION: give the newly listed Plaid account a different class (e.g. normalize its type to
  // "depository") → the class guard refuses the merge → two served rows → red.
  it("a newly listed investment account that another provider already serves is merged, not listed twice", async () => {
    const pool = await db();
    const sfCred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, status) values ($1, 'simplefin', 'static_token', 'active') returning id`,
      [TEST_USER],
    );
    const sfConn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'finance', 'simplefin', 'active') returning id`,
      [TEST_USER, sfCred.rows[0].id],
    );
    await pool.query(
      `insert into finance_accounts (connection_id, user_id, source_object_id, name, currency, current_balance, institution_name, mask, raw)
       values ($1, $2, 'ACT-sample-4321', 'Sample Individual Brokerage (4321)', 'USD', 1250.5, 'Sample Brokerage', '4321', $3)`,
      [sfConn.rows[0].id, TEST_USER, JSON.stringify({ id: "ACT-sample-4321", holdings: [{ id: "HOL-sample-1", symbol: "SMPL" }] })],
    );
    const { connectionId } = await seedLink({ itemId: "item-merge", loaded: true });
    listed = [RAW_ACCOUNT_BROKERAGE];
    expect((await sync(connectionId)).ok).toBe(true);

    const served = await pool.query(
      `select source_object_id from finance_accounts where user_id = $1 and mask = '4321' and deleted_at is null and shadowed_by_id is null`,
      [TEST_USER],
    );
    expect(served.rows).toHaveLength(1);
    expect(String(served.rows[0].source_object_id)).toMatch(/^union:/);
    // Review S2 (M21): the merged row is not the link's own account, so the link still counts one investment
    // account. MUTATION: count `union:` rows too → 2 → red.
    const { plaidHoldingsFacts } = await import("./plaid.js");
    expect((await plaidHoldingsFacts(TEST_USER, [connectionId])).get(connectionId)?.investment_accounts).toBe(1);
  });

  // Review B1. A failed /item/get used to blank the name on every account written that run; for Plaid the name is
  // the only merge key, so the merge dropped and every account was told as changed. MUTATION: write accounts with
  // the fresh name only (drop the stored names) → a null name on every account → change entries, two served rows → red.
  it("a quiet sync whose /item/get fails changes no name, tells no change, and keeps the merge", async () => {
    const pool = await db();
    const { connectionId } = await seedMergedPair("item-b1");
    const before = await pool.query(`select count(*)::int as n from change_log where user_id = $1`, [TEST_USER]);
    itemAnswer = { status: 500, body: { error_type: "API_ERROR", error_code: "INTERNAL_SERVER_ERROR" } };
    expect((await sync(connectionId)).ok).toBe(true);
    const after = await pool.query(`select count(*)::int as n from change_log where user_id = $1`, [TEST_USER]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    // The link's own row and the merged row it serves through both keep the name.
    const names = await pool.query(`select institution_name from finance_accounts where connection_id = $1`, [connectionId]);
    expect(names.rows.map((r) => r.institution_name)).toEqual(["Sample Brokerage", "Sample Brokerage"]);
    expect(await servedFor("4321")).toHaveLength(1);
  });

  // Review S1. An existing link's accounts keep the exact name they carry, whatever Plaid's strings say now; the
  // credential takes that name too. MUTATION: let a fresh name win over the stored ones → the accounts are renamed,
  // told as changed → red. MUTATION: read the Item's name before get_by_id for a link with no name → red (unit test).
  it("an existing link's accounts keep their stored name when Plaid's strings differ; nothing is told", async () => {
    const pool = await db();
    const { connectionId, credentialId } = await seedLink({ itemId: "item-s1", loaded: true });
    listed = [RAW_ACCOUNT_BROKERAGE];
    institutionAnswer = { status: 200, body: { institution: { name: "Sample Brokerage Inc." } } };
    await sync(connectionId); // as a link synced before this change: its accounts carry get_by_id's name
    await pool.query(`update provider_credentials set institution_name = null where id = $1`, [credentialId]); // pre-0029
    const told1 = (await told(connectionId)).length;

    institutionAnswer = { status: 200, body: { institution: { name: "Sample Brokerage Holdings" } } };
    itemAnswer = { status: 200, body: { item: { item_id: "item_sample_1", institution_id: "ins_sample_1", institution_name: "Sample Brokerage Co" } } };
    listed = [RAW_ACCOUNT_BROKERAGE, RAW_ACCOUNT_RETIREMENT];
    await sync(connectionId);
    const names = await pool.query(
      `select source_object_id, institution_name from finance_accounts where connection_id = $1 order by source_object_id`,
      [connectionId],
    );
    expect(names.rows).toEqual([
      { source_object_id: "acc_sample_1", institution_name: "Sample Brokerage Inc." },
      { source_object_id: "acc_sample_2", institution_name: "Sample Brokerage Inc." }, // a new account takes the link's name
    ]);
    const cred = await pool.query(`select institution_name from provider_credentials where id = $1`, [credentialId]);
    expect(cred.rows[0].institution_name).toBe("Sample Brokerage Inc.");
    const entries = (await told(connectionId)).slice(told1);
    expect(entries).toEqual(["appeared account acc_sample_2"]); // the new account only; no rename
  });

  // Review S2 (M19): the person's pause wins over a needs-person run, as over every other write. MUTATION: drop the
  // `status not in ('paused', 'revoked')` guard on that write → the paused link reads 'error' → red.
  it("a paused link whose run finds no account stays paused", async () => {
    const pool = await db();
    const { connectionId } = await seedLink({ itemId: "item-paused" });
    await pool.query(`update connectors set status = 'paused' where id = $1`, [connectionId]);
    await sync(connectionId);
    const row = await pool.query(`select status, last_error from connectors where id = $1`, [connectionId]);
    expect(row.rows[0]).toEqual({ status: "paused", last_error: null });
  });

  // Review S2 (M20): a link whose holdings ARE read says so. MUTATION: serve read=false always → red.
  it("a link whose positions were read is served read=true, with no message", async () => {
    const pool = await db();
    const { connectionId } = await seedLink({ itemId: "item-read", loaded: true });
    listed = [RAW_ACCOUNT_BROKERAGE];
    await sync(connectionId);
    await pool.query(
      `insert into finance_holdings (connection_id, user_id, source_object_id, account_source_id, symbol, as_of)
       values ($1, $2, 'acc_sample_1:sec_sample_1', 'acc_sample_1', 'SMPL', now())`,
      [connectionId, TEST_USER],
    );
    const { plaidHoldingsFacts } = await import("./plaid.js");
    expect((await plaidHoldingsFacts(TEST_USER, [connectionId])).get(connectionId)).toEqual({
      investment_accounts: 1,
      read: true,
      message: null,
    });
  });

  // Review S2 (M25): the Plaid poll view names a bank with no account by the name stored on its credential.
  // MUTATION: drop the credential's name from the view → null → red. The view reads the local operator's rows.
  it("the poll view names a bank with no account by its stored name", async () => {
    const pool = await db();
    const { LOCAL_USER_ID } = await import("../auth/sectors.js");
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, external_item_id, item_status, status, institution_name)
       values ($1, 'plaid', 'byo_app', 'item-view-sample', 'ok', 'active', 'Sample Brokerage') returning id`,
      [LOCAL_USER_ID],
    );
    try {
      const conn = await pool.query(
        `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'finance', 'plaid', 'active') returning id`,
        [LOCAL_USER_ID, cred.rows[0].id],
      );
      const { loadPlaidConnectionViews } = await import("../rest/plaid-routes.js");
      const [view] = await loadPlaidConnectionViews([conn.rows[0].id as string]);
      expect(view.institutionName).toBe("Sample Brokerage");
    } finally {
      await pool.query(`delete from provider_credentials where id = $1`, [cred.rows[0].id]);
    }
  });
});
