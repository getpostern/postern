// The finance publish as an agent meets it: through the read (`getChanges`, src/core/changes.ts), not
// through change_log rows. Gated on DATABASE_URL (a *_test database). Plan `know-what-changed`, "After the
// review of the first finance build"; design note section 19.
//
// What it proves: an erase never leaves a gap that looks complete to a cursor or a `since` start, also
// for a cursor already told about an earlier move; a `replaced` entry reaches the agent with the fields
// the publish wrote; a publish of several batches while an agent walks hands out every change once.
//
// Each property was run against the mutation named above it, and went red. All data is invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { AuthContext } from "../auth/resolve.js";

// A step the test runs at the start of each publish, inside the reconcile's transaction, after the
// batches before it have committed. Otherwise the real publish.
let beforePublish: (() => Promise<void>) | null = null;
vi.mock("./publish.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./publish.js")>();
  return {
    ...actual,
    publishStaged: async (...args: Parameters<typeof actual.publishStaged>) => {
      if (beforePublish) await beforePublish();
      return actual.publishStaged(...args);
    },
  };
});

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-0000000fe7d1";
const CTX: AuthContext = { userId: USER, agentId: "finance-read-test", grantedSectors: new Set(["finance"]) };

let pool: typeof import("../db.js").pool;
let reconcileFinance: typeof import("../core/finance-dedup.js").reconcileFinance;
let getChanges: typeof import("../core/changes.js").getChanges;

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  ({ reconcileFinance } = await import("../core/finance-dedup.js"));
  ({ getChanges } = await import("../core/changes.js"));
  await pool.query(`insert into users (id, label) values ($1, 'finance-read-test') on conflict (id) do nothing`, [USER]);
});

afterAll(async () => {
  if (!HAS_DB) return;
  await clean();
  await pool.end();
});

async function clean(): Promise<void> {
  await pool.query(`delete from connectors where user_id = $1`, [USER]);
  await pool.query(`delete from provider_credentials where user_id = $1`, [USER]);
  await pool.query(`delete from change_log_stage where user_id = $1`, [USER]);
  await pool.query(`delete from change_log where user_id = $1`, [USER]);
  await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
}

const NOW = Date.now();
const day = (daysAgo: number): string => new Date(NOW - daysAgo * 86_400_000).toISOString();
const union = (...soids: string[]): string => `union:${[...soids].sort().join("+")}`;

let credSeq = 0;
async function makeConn(provider: string): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, $2, 'static_token', $3) returning id`,
    [USER, provider, `fin-read-item-${process.pid}-${++credSeq}`],
  );
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, created_at)
     values ($1, $2, 'finance', $3, 'active', now() - interval '400 days') returning id`,
    [USER, cred.rows[0].id, provider],
  );
  const id = conn.rows[0].id as string;
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [id]);
  return id;
}

async function account(conn: string, soid: string, mask: string, domain: string | null): Promise<void> {
  await pool.query(
    `insert into finance_accounts (connection_id, user_id, source_object_id, name, account_type, current_balance,
                                   currency, balance_at, institution_name, mask, org_domain, raw)
     values ($1, $2, $3, 'Example Account', 'credit', '-40.00', 'USD', '2026-11-01T00:00:00Z', 'Example Bank', $4, $5, '{}')`,
    [conn, USER, soid, mask, domain],
  );
}

async function txn(
  conn: string,
  soid: string,
  acct: string,
  amount: string,
  postedDaysAgo: number,
  opts: { pending?: boolean; pendingSourceId?: string } = {},
): Promise<void> {
  await pool.query(
    `insert into finance_transactions (connection_id, user_id, source_object_id, account_source_id, posted_at, amount,
                                       currency, description, merchant, pending, pending_source_id, raw)
     values ($1, $2, $3, $4, $5, $6, 'USD', 'Example Cafe', 'Example Cafe', $7, $8, '{}')`,
    [conn, USER, soid, acct, day(postedDaysAgo), amount, opts.pending ?? false, opts.pendingSourceId ?? null],
  );
}

/** Two providers holding one merged account; the setup's own entries are not what the tests are about. */
async function twoProviders(mask: string): Promise<{ plaid: string; sfin: string; pAcct: string; sAcct: string }> {
  const plaid = await makeConn("plaid");
  const sfin = await makeConn("simplefin");
  await account(plaid, `p-acct-${mask}`, mask, null);
  await account(sfin, `s-acct-${mask}`, mask, "examplebank.test");
  await reconcileFinance(USER);
  await pool.query(`delete from change_log where user_id = $1`, [USER]);
  return { plaid, sfin, pAcct: `p-acct-${mask}`, sAcct: `s-acct-${mask}` };
}

/** The database's present, as an ISO time with a zone (a `since`). */
async function dbNow(): Promise<string> {
  const r = await pool.query<{ t: string }>(
    `select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as t`,
  );
  return r.rows[0].t;
}

/**
 * The setup's own entries go before a test starts its cursor. The read's gate is cluster-wide: while
 * another database holds a transaction open, a start from now begins before it and can repeat what was
 * written just before (the read's documented rule), which would show up here as the setup's entries.
 */
async function forgetSetup(): Promise<void> {
  await pool.query(`delete from change_log where user_id = $1`, [USER]);
}

/** A cursor from now, as an agent starts one. */
async function startNow(): Promise<string> {
  return (await getChanges(CTX, { sectors: ["finance"] })).cursor;
}

/** Walk a cursor to its end; every answer and every change on the way. */
async function walk(cursor: string, limit = 50) {
  const answers = [];
  let c = cursor;
  for (let i = 0; i < 100; i++) {
    const a = await getChanges(CTX, { cursor: c, limit });
    answers.push(a);
    c = a.cursor;
    if (!a.has_more) break;
  }
  return { answers, changes: answers.flatMap((a) => a.changes), cursor: c };
}

describe.skipIf(!HAS_DB)("finance publish through the read", () => {
  beforeEach(async () => {
    await clean();
    beforePublish = null;
  });

  // Mutations: the forget moves no horizon; it moves it without `moved_by` (a cursor already told about a
  // move is not told again); without `seen_at` (a `since` start is not told).
  it("an erase that takes entries about data that stays: too_old for finance, to a cursor and to a since start", async () => {
    const { eraseData } = await import("../core/erase.js");
    const t = await twoProviders("0601");
    const before = await dbNow(); // the database's clock, as `seen_at` is
    const c0 = await startNow();
    await txn(t.sfin, "s-601", t.sAcct, "-44.00", 4);
    await txn(t.plaid, "p-601", t.pAcct, "-44.00", 4);
    await reconcileFinance(USER);
    await pool.query(`update finance_transactions set amount = '-45.00' where connection_id = $1 and source_object_id = 'p-601'`, [t.plaid]);
    await reconcileFinance(USER); // the unjoin: entries filed under SimpleFIN that hold Plaid's data
    const seen = await walk(c0);
    expect(seen.answers.every((a) => a.status === "ok")).toBe(true);
    expect(seen.changes.map((x) => x.kind).sort()).toEqual(["appeared", "replaced", "replaced"]);
    expect((await getChanges(CTX, { sectors: ["finance"], since: before })).status).toBe("ok"); // the control
    await eraseData(CTX, { scope: "connection", connectionId: t.plaid });
    // A cursor from before the entries: they are gone, and it is told so, never handed a short answer.
    const fromStart = await getChanges(CTX, { cursor: c0 });
    expect(fromStart.status).toBe("too_old");
    expect(fromStart.too_old).toEqual(["finance"]);
    // A start from a time before them: the same.
    const fromTime = await getChanges(CTX, { sectors: ["finance"], since: before });
    expect(fromTime.status).toBe("too_old");
    expect(fromTime.too_old).toEqual(["finance"]);
    // The told cursor goes on, told once.
    const c1 = (await walk(fromStart.cursor)).cursor;
    expect((await getChanges(CTX, { cursor: c1 })).status).toBe("ok");
    // A second erase that takes an entry this cursor has not read yet: told again.
    const plaid2 = await makeConn("plaid");
    const sfin2 = await makeConn("simplefin");
    await account(plaid2, "p-acct-0602", "0602", null);
    await account(sfin2, "s-acct-0602", "0602", "examplebank.test");
    await txn(sfin2, "s-602", "s-acct-0602", "-12.00", 2);
    await txn(plaid2, "p-602", "p-acct-0602", "-12.00", 2);
    await reconcileFinance(USER);
    await eraseData(CTX, { scope: "connection", connectionId: plaid2 });
    const again = await getChanges(CTX, { cursor: c1 });
    expect(again.status).toBe("too_old");
    expect(again.too_old).toEqual(["finance"]);
  });

  // Mutations: the forget, the prune's batch or the quiet reconcile without the horizon lock. Every move
  // of a horizon is serialized, so moves commit in the order of their ids and a cursor told about one is
  // told about each later one (src/changes/horizon.ts). Here: each waits while another holds the lock.
  it("an erase's forget, a prune and a quiet reconcile each wait for another move of a horizon", async () => {
    const { forgetChanges } = await import("./forget.js");
    const { pruneChangeLog } = await import("./prune.js");
    const { HORIZON_LOCK_SQL } = await import("./horizon.js");
    const conn = await makeConn("simplefin");
    // An entry past the age bound: the prune's first batch would delete it.
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, row_id, source_object_id, kind, seen_at)
       values ($1, $2, 'finance', 'transaction', gen_random_uuid(), 'old-entry', 'appeared', now() - interval '40 days')`,
      [USER, conn],
    );
    const oldEntry = async () =>
      (await pool.query(`select 1 from change_log where user_id = $1 and source_object_id = 'old-entry'`, [USER])).rows.length;
    const holder = await pool.connect();
    try {
      for (const [name, run, untouched] of [
        ["prune", () => pruneChangeLog(), async () => (await oldEntry()) === 1],
        ["forget", () => forgetChanges(pool, USER, { kind: "connection", connectionId: conn, sector: "finance" }), async () => true],
        ["quiet reconcile", () => reconcileFinance(USER, { quiet: true }), async () => true],
      ] as const) {
        await holder.query("begin");
        await holder.query(`select pg_advisory_xact_lock(${HORIZON_LOCK_SQL})`);
        let done = false;
        const p = (run as () => Promise<unknown>)().then(() => (done = true));
        await new Promise((r) => setTimeout(r, 300));
        expect(done, `${name} ran while another move held the lock`).toBe(false);
        expect(await untouched(), `${name} wrote while another move held the lock`).toBe(true);
        await holder.query("commit");
        await p;
        expect(done).toBe(true);
      }
      expect(await oldEntry()).toBe(0); // the prune did its work once the lock was free
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
  });

  // Mutation: entries carry no members (the erase of another bank then takes nothing and moves nothing,
  // and this one keeps entries about Plaid's data).
  it("an erase of another bank: the walk is ok and keeps every finance change", async () => {
    const { eraseData } = await import("../core/erase.js");
    const t = await twoProviders("0603");
    const c0 = await startNow();
    await txn(t.sfin, "s-603", t.sAcct, "-44.00", 4);
    await txn(t.plaid, "p-603", t.pAcct, "-44.00", 4);
    await reconcileFinance(USER);
    const other = await makeConn("plaid");
    await account(other, "o-acct-0603", "0604", null);
    await txn(other, "o-603", "o-acct-0603", "-3.00", 1);
    await reconcileFinance(USER);
    await eraseData(CTX, { scope: "connection", connectionId: other });
    const w = await walk(c0);
    expect(w.answers.every((a) => a.status === "ok")).toBe(true);
    expect(w.changes.map((x) => `${x.kind} ${x.source_object_id}`)).toEqual([`appeared ${union("p-603", "s-603")}`]);
  });

  // Mutation: a `replaced` carries no changed fields.
  it("a replaced entry reaches the agent with the ids and the fields that differ", async () => {
    const plaid = await makeConn("plaid");
    await account(plaid, "p-acct-0605", "0605", null);
    await reconcileFinance(USER);
    await txn(plaid, "p-pend-605", "p-acct-0605", "-5.00", 2, { pending: true });
    await reconcileFinance(USER);
    await forgetSetup();
    const c0 = await startNow();
    await pool.query(`update finance_transactions set deleted_at = now() where source_object_id = 'p-pend-605'`);
    await txn(plaid, "p-post-605", "p-acct-0605", "-5.50", 1, { pendingSourceId: "p-pend-605" }); // a tip
    await reconcileFinance(USER);
    const ids = await pool.query<{ id: string; s: string }>(
      `select id, source_object_id as s from finance_transactions where user_id = $1`,
      [USER],
    );
    const id = (s: string) => ids.rows.find((r) => r.s === s)!.id;
    const w = await walk(c0);
    expect(w.changes).toHaveLength(1);
    const e = w.changes[0];
    expect(e.kind).toBe("replaced");
    expect(e.record_id).toBe(id("p-post-605"));
    expect(Object.keys(e.fields ?? {}).sort()).toEqual(["amount", "id", "pending", "posted_at"]);
    expect(e.fields?.id).toEqual([id("p-pend-605"), id("p-post-605")]);
    expect(e.fields?.amount).toEqual([-5, -5.5]);
    expect(e.fields?.pending).toEqual([true, false]);
  });

  // Mutation: a join's `replaced` carries the parent account's source id (it differs across connections).
  it("a join of a known charge: a replaced whose fields hold only the ids", async () => {
    const t = await twoProviders("0606");
    await txn(t.sfin, "s-606", t.sAcct, "-9.00", 2);
    await reconcileFinance(USER);
    await forgetSetup();
    const c0 = await startNow();
    await txn(t.plaid, "p-606", t.pAcct, "-9.00", 2);
    await reconcileFinance(USER);
    const w = await walk(c0);
    expect(w.changes.map((x) => `${x.kind} ${x.source_object_id}`)).toEqual([`replaced ${union("p-606", "s-606")}`]);
    expect(Object.keys(w.changes[0].fields ?? {})).toEqual(["id"]);
  });

  // Mutation: no batch bound (one transaction takes all: one walk). What is proved beside it: a walk
  // between the batches neither skips a change nor hands one out twice.
  it("a publish of several batches while an agent walks: every change once, none skipped", async () => {
    const conn = await makeConn("simplefin");
    await account(conn, "s-acct-0607", "0607", null);
    await reconcileFinance(USER);
    let cursor = await startNow();
    for (let i = 0; i < 23; i++) await txn(conn, `s-607-${i}`, "s-acct-0607", `-${i + 1}.07`, 1);
    const got: Array<{ change_id: string; source_object_id?: string }> = [];
    let walks = 0;
    // At the start of each batch, after the batches before it have committed, the agent walks.
    beforePublish = async () => {
      walks++;
      for (let i = 0; i < 20; i++) {
        const a = await getChanges(CTX, { cursor, limit: 4 });
        got.push(...a.changes);
        cursor = a.cursor;
        if (!a.has_more) break;
      }
    };
    await reconcileFinance(USER, { maxRecordsPerPublish: 5 });
    beforePublish = null;
    // A start from now can repeat a change from just before it while the cluster-wide gate is held (the
    // read's own rule), such as the account's appearance: only the 23 charges count here.
    const ours = () => got.filter((x) => x.source_object_id?.startsWith("s-607-"));
    const inside = ours().length;
    // Then to the end. The gate is cluster-wide: another database's open transaction can hold it back
    // for a moment, so wait it out instead of reading a held answer as the end.
    for (let i = 0; i < 100 && ours().length < 23; i++) {
      const a = await getChanges(CTX, { cursor, limit: 4 });
      got.push(...a.changes);
      cursor = a.cursor;
      if (!a.has_more) await new Promise((r) => setTimeout(r, 100));
    }
    expect(walks).toBe(5); // 23 records in batches of 5
    expect(inside).toBeLessThanOrEqual(20); // nothing of a batch before it commits
    expect(new Set(got.map((x) => x.change_id)).size).toBe(got.length);
    expect(ours().map((x) => x.source_object_id).sort()).toEqual(Array.from({ length: 23 }, (_, i) => `s-607-${i}`).sort());
    expect((await getChanges(CTX, { cursor, limit: 4 })).changes).toEqual([]); // nothing twice, later either
  });
});
