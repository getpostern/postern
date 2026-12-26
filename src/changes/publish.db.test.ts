// The finance publish (ADR 0042; plan `know-what-changed`, "Finance (pull request 2)"; design note section
// 13), against a real Postgres, gated on DATABASE_URL (a *_test database).
//
// An agent reads the SERVED finance view, so every assertion is on the entries it would read, never on
// the stage. The writes are the ones ingest makes (a row inserted, updated or tombstoned: the trigger does
// not know who wrote) and the dedup's own; the Plaid and SimpleFIN cases also run through the real runner,
// Plaid through its real connector with only `fetch` faked. Every setup states each connection's load fact
// (`loaded`) and its age (`createdDaysAgo`), so no test passes because a connection is quietly still in its
// first load, or because a date fell before the history line. Each test starts from an empty user.
//
// Each property was run against the mutation named above it, and went red (the design note records it).
// All data is invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import pg from "pg";
import type { Connector, RawRecord, SyncContext, SyncPolicy } from "../connectors/types.js";
import type { PlaidSyncPage } from "../connectors/plaid.js";
import { CHANGE_BOUNDS } from "./bounds.js";

// The erase's last step, made able to fail once (one test); otherwise it is the real one.
vi.mock("./forget.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./forget.js")>();
  return { ...actual, forgetChanges: vi.fn(actual.forgetChanges) };
});

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-0000000fe7c1";
const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 3600, freshnessToleranceSec: 3600, supportsIncremental: true };

let pool: typeof import("../db.js").pool;
let reconcile: (opts?: { quiet?: boolean }) => Promise<unknown>;
let reconcileFinance: typeof import("../core/finance-dedup.js").reconcileFinance;

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  ({ reconcileFinance } = await import("../core/finance-dedup.js"));
  reconcile = (opts) => reconcileFinance(USER, opts);
  await pool.query(`insert into users (id, label) values ($1, 'finance-publish-test') on conflict (id) do nothing`, [USER]);
});

afterAll(async () => {
  if (!HAS_DB) return;
  await clean();
  await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
  await pool.end();
});

async function clean(): Promise<void> {
  await pool.query(`delete from connectors where user_id = $1`, [USER]); // cascades the finance rows
  await pool.query(`delete from provider_credentials where user_id = $1`, [USER]);
  await pool.query(`delete from change_log_stage where user_id = $1`, [USER]);
  await pool.query(`delete from change_log where user_id = $1`, [USER]);
}

// ── helpers ────────────────────────────────────────────────────────────────────────────────────────

// One clock for the whole run: two providers' copies of one charge carry the same instant, as real ones do
// when the dedup joins them. A test about "after the connection was made" uses its own explicit instant.
const NOW = Date.now();
const day = (daysAgo: number): string => new Date(NOW - daysAgo * 86_400_000).toISOString();
const date = (daysAgo: number): string => day(daysAgo).slice(0, 10);

let credSeq = 0;
/** A credential and its finance connection, with its load fact and its age stated. */
async function makeConn(provider: string, opts: { loaded: boolean; createdDaysAgo: number }): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, $2, 'static_token', $3) returning id`,
    [USER, provider, `fin-pub-item-${process.pid}-${++credSeq}`],
  );
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, created_at)
     values ($1, $2, 'finance', $3, 'active', now() - make_interval(days => $4)) returning id`,
    [USER, cred.rows[0].id, provider, opts.createdDaysAgo],
  );
  const id = conn.rows[0].id as string;
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, $2)`, [id, opts.loaded]);
  return id;
}

async function loadedFact(conn: string): Promise<boolean | null> {
  const r = await pool.query<{ loaded: boolean }>(`select loaded from change_log_load where connection_id = $1`, [conn]);
  return r.rows[0]?.loaded ?? null;
}

async function account(conn: string, soid: string, mask: string, type: string, domain: string | null): Promise<void> {
  await pool.query(
    `insert into finance_accounts (connection_id, user_id, source_object_id, name, account_type, current_balance,
                                   currency, balance_at, institution_name, mask, org_domain, raw)
     values ($1, $2, $3, 'Example Account', $4, '-40.00', 'USD', '2026-11-01T00:00:00Z', 'Example Bank', $5, $6, '{}')`,
    [conn, USER, soid, type, mask, domain],
  );
}

interface Two {
  plaid: string;
  sfin: string;
  pAcct: string;
  sAcct: string;
}
/**
 * One account at both providers, merged by the dedup. Both connections are old (400 days, so no date in
 * the past year is before the history line) and have the load fact given. The accounts' own entries are
 * dropped: they are not what these tests are about.
 */
async function twoProviders(mask: string, load: { plaid: boolean; simplefin: boolean }, type = "credit"): Promise<Two> {
  const plaid = await makeConn("plaid", { loaded: load.plaid, createdDaysAgo: 400 });
  const sfin = await makeConn("simplefin", { loaded: load.simplefin, createdDaysAgo: 400 });
  const pAcct = `p-acct-${mask}`;
  const sAcct = `s-acct-${mask}`;
  await account(plaid, pAcct, mask, type, null);
  await account(sfin, sAcct, mask, type, "examplebank.test");
  await reconcile();
  const u = await pool.query(`select 1 from finance_accounts where user_id = $1 and source_object_id like 'union:%'`, [USER]);
  expect(u.rows).toHaveLength(1);
  await pool.query(`delete from change_log where user_id = $1`, [USER]);
  return { plaid, sfin, pAcct, sAcct };
}

async function txn(
  conn: string,
  soid: string,
  acct: string,
  amount: string,
  postedDaysAgo: number,
  opts: { pending?: boolean; pendingSourceId?: string | null } = {},
): Promise<void> {
  await pool.query(
    `insert into finance_transactions (connection_id, user_id, source_object_id, account_source_id, posted_at, amount,
                                       currency, description, merchant, pending, pending_source_id, raw)
     values ($1, $2, $3, $4, $5, $6, 'USD', 'Example Cafe', 'Example Cafe', $7, $8, '{}')`,
    [conn, USER, soid, acct, day(postedDaysAgo), amount, opts.pending ?? false, opts.pendingSourceId ?? null],
  );
}

/** As ingest removes a record: a tombstone. */
async function tombstone(table: string, conn: string, soid: string): Promise<void> {
  const r = await pool.query(
    `update ${table} set deleted_at = now() where connection_id = $1 and source_object_id = $2 and deleted_at is null`,
    [conn, soid],
  );
  expect(r.rowCount).toBe(1);
}

/** Every id a test has seen, by its source id: a `replaced` entry names the old one only by row id. */
const names = new Map<string, string>();
async function remember(): Promise<void> {
  for (const t of ["finance_accounts", "finance_transactions", "finance_holdings"]) {
    const r = await pool.query<{ id: string; s: string }>(
      `select id, source_object_id as s from ${t} where user_id = $1`,
      [USER],
    );
    for (const x of r.rows) names.set(x.id, x.s);
  }
}

interface Entry {
  kind: string;
  object: string;
  row_id: string;
  source_object_id: string;
  fields: Record<string, unknown> | null;
}
async function entriesOf(object: string): Promise<Entry[]> {
  const r = await pool.query<Entry>(
    `select kind, object, row_id, source_object_id, fields from change_log
      where user_id = $1 and object = $2 order by txid, seq`,
    [USER, object],
  );
  return r.rows;
}

/**
 * What the agent is told about one object, as "<kind> <source id>", and "from <old source id>" for a
 * `replaced`, whose fields are {id: [old row id, this row id]} and the served fields that differ, listed
 * after a "+" ("replaced p-post from p-pend +amount,pending"). Entries of one publish come out in row-id
 * order, which is random, so each publish is compared as a set by the caller.
 */
async function told(object = "transaction"): Promise<string[]> {
  await remember();
  return (await entriesOf(object)).map((e) => {
    if (e.kind !== "replaced") return `${e.kind} ${e.source_object_id}`;
    const [from, to] = (e.fields as { id: [string, string] }).id;
    expect(to).toBe(e.row_id);
    const extra = Object.keys(e.fields ?? {})
      .filter((k) => k !== "id")
      .sort();
    return `replaced ${e.source_object_id} from ${names.get(from) ?? from}${extra.length > 0 ? ` +${extra.join(",")}` : ""}`;
  });
}

const union = (...soids: string[]): string => `union:${[...soids].sort().join("+")}`;
const sorted = (xs: string[]): string[] => [...xs].sort();

/** The user's finance horizon as "txid:seq", or null when there is none. */
async function horizonOf(): Promise<string | null> {
  const r = await pool.query<{ h: string }>(
    `select txid::text || ':' || seq::text as h from change_log_horizon where user_id = $1 and sector = 'finance'`,
    [USER],
  );
  return r.rows[0]?.h ?? null;
}

async function stagedCount(): Promise<number> {
  const r = await pool.query<{ n: number }>(`select count(*)::int as n from change_log_stage where user_id = $1`, [USER]);
  return r.rows[0].n;
}

// ── 1. One provider, then two ──────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("finance publish: what the agent is told", () => {
  beforeEach(async () => {
    await clean();
    names.clear();
  });

  // Mutation: publish nothing (skip publishStaged in reconcileFinance).
  it("a new transaction seen by one provider: appeared", async () => {
    const { sfin, sAcct } = await twoProviders("0101", { plaid: true, simplefin: true });
    await txn(sfin, "s-101", sAcct, "-12.50", 3);
    await reconcile();
    expect(await told()).toEqual(["appeared s-101"]);
    expect(await stagedCount()).toBe(0);
  });

  // Mutations: the hidden provider row counts as served (servedAfter ignores the pointer); no edges.
  it("the same charge then seen by the second provider: one replaced, to the merged id; never a second appeared", async () => {
    const { plaid, sfin, pAcct, sAcct } = await twoProviders("0102", { plaid: true, simplefin: true });
    await txn(sfin, "s-102", sAcct, "-12.50", 3);
    await reconcile();
    await remember();
    await txn(plaid, "p-102", pAcct, "-12.50", 3);
    await reconcile();
    expect(await told()).toEqual(["appeared s-102", `replaced ${union("p-102", "s-102")} from s-102`]);
  });

  // Mutation: a merged row that appears is published without a member in the publish (drop `explained`).
  it("both providers in one publish: one appeared, under the merged id", async () => {
    const { plaid, sfin, pAcct, sAcct } = await twoProviders("0103", { plaid: true, simplefin: true });
    await txn(sfin, "s-103", sAcct, "-7.25", 2);
    await txn(plaid, "p-103", pAcct, "-7.25", 2);
    await reconcile();
    expect(await told()).toEqual([`appeared ${union("p-103", "s-103")}`]);
  });

  // Mutation: a merged row that appears with no member in the publish is told too (`explained` → true).
  it("two first loads: the merged rows they build say nothing, and the first news after them is told", async () => {
    // Both connections new and NOT loaded: everything is history, the merged rows included.
    const plaid = await makeConn("plaid", { loaded: false, createdDaysAgo: 0 });
    const sfin = await makeConn("simplefin", { loaded: false, createdDaysAgo: 0 });
    await account(plaid, "p-acct-0108", "0108", "credit", null);
    await account(sfin, "s-acct-0108", "0108", "credit", "examplebank.test");
    await txn(plaid, "p-108", "p-acct-0108", "-19.00", 2); // inside the grace window: only the load fact hides it
    await txn(sfin, "s-108", "s-acct-0108", "-19.00", 2);
    await reconcile();
    expect(await told("account")).toEqual([]);
    expect(await told()).toEqual([]);
    await pool.query(`update change_log_load set loaded = true where connection_id = any($1::uuid[])`, [[plaid, sfin]]);
    await txn(sfin, "s-108b", "s-acct-0108", "-20.00", 0);
    await reconcile();
    expect(await told()).toEqual(["appeared s-108b"]);
  });

  // Mutation: one replaced per merged successor only (skip a successor already covered).
  it("a join of two records the agent already holds: a replaced for each, to the merged id", async () => {
    const { plaid, sfin, pAcct, sAcct } = await twoProviders("0104", { plaid: true, simplefin: true });
    await txn(sfin, "s-104", sAcct, "-30.00", 10);
    await txn(plaid, "p-104", pAcct, "-30.00", 5); // five days apart: two charges, as far as the dedup can tell
    await reconcile();
    await remember();
    expect(sorted(await told())).toEqual(["appeared p-104", "appeared s-104"]);
    await pool.query(
      `update finance_transactions set posted_at = $3 where connection_id = $1 and source_object_id = $2`,
      [plaid, "p-104", day(10)],
    ); // the bank corrects the date: now they are one charge
    await reconcile();
    const e = await told();
    expect(sorted(e.slice(2))).toEqual([
      `replaced ${union("p-104", "s-104")} from p-104 +posted_at`, // the bank's corrected date is news
      `replaced ${union("p-104", "s-104")} from s-104`, // the same values: an id change only
    ]);
    expect(e).toHaveLength(4);
  });

  // Mutation: an ended merged row with successors is told `removed` (skip the successor branch).
  it("an unjoin: a replaced for each record that carries on", async () => {
    const { plaid, sfin, pAcct, sAcct } = await twoProviders("0105", { plaid: true, simplefin: true });
    await txn(sfin, "s-105", sAcct, "-44.00", 4);
    await txn(plaid, "p-105", pAcct, "-44.00", 4);
    await reconcile();
    await remember();
    await pool.query(
      `update finance_transactions set amount = '-45.00' where connection_id = $1 and source_object_id = $2`,
      [plaid, "p-105"],
    ); // Plaid modifies its copy: no longer the same charge
    await reconcile();
    const e = await told();
    expect(e[0]).toBe(`appeared ${union("p-105", "s-105")}`);
    expect(sorted(e.slice(1))).toEqual([
      `replaced p-105 from ${union("p-105", "s-105")} +amount`, // what Plaid changed
      `replaced s-105 from ${union("p-105", "s-105")}`,
    ]);
    expect(e).toHaveLength(3);
  });

  // Mutation (the review's X9): served-before is read from the record's LAST staged row.
  it("removed and back again before one publish: nothing", async () => {
    const conn = await makeConn("simplefin", { loaded: true, createdDaysAgo: 400 });
    await txn(conn, "s-110", "s-acct-0110", "-5.00", 2);
    await reconcile();
    await tombstone("finance_transactions", conn, "s-110");
    await pool.query(`update finance_transactions set deleted_at = null where connection_id = $1`, [conn]);
    await reconcile();
    expect(await told()).toEqual(["appeared s-110"]);
  });

  // Mutation: a merged row that ends with no successor is never told (drop the `removed` for merged).
  it("a merged charge that both providers remove: removed, under the merged id", async () => {
    const { plaid, sfin, pAcct, sAcct } = await twoProviders("0106", { plaid: true, simplefin: true });
    await txn(sfin, "s-106", sAcct, "-3.00", 4);
    await txn(plaid, "p-106", pAcct, "-3.00", 4);
    await reconcile();
    await tombstone("finance_transactions", plaid, "p-106");
    await tombstone("finance_transactions", sfin, "s-106");
    await reconcile();
    expect(await told()).toEqual([`appeared ${union("p-106", "s-106")}`, `removed ${union("p-106", "s-106")}`]);
  });

  // Mutations: the reconcile publishes even when quiet; the quiet one keeps the stage; it drops the
  // stage without moving the horizon.
  it("a quiet reconcile publishes nothing, drops what is staged, and says so with the horizon", async () => {
    const { sfin, sAcct } = await twoProviders("0107", { plaid: true, simplefin: true });
    await txn(sfin, "s-107", sAcct, "-1.00", 1);
    const before = await horizonOf();
    await reconcile({ quiet: true });
    expect(await told()).toEqual([]);
    expect(await stagedCount()).toBe(0);
    const after = await horizonOf();
    expect(after).not.toBeNull();
    expect(after).not.toEqual(before);
    await reconcile();
    expect(await told()).toEqual([]);
  });

  // Mutation: the quiet reconcile moves the horizon even when it dropped nothing.
  it("a quiet reconcile with nothing staged leaves the horizon where it was", async () => {
    await twoProviders("0109", { plaid: true, simplefin: true });
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
    await reconcile({ quiet: true });
    expect(await horizonOf()).toBeNull();
  });
});

// ── 2. Pending to posted ───────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("finance publish: pending to posted", () => {
  beforeEach(async () => {
    await clean();
    names.clear();
  });

  // Mutation: ignore `changes.replaces` (no link successor in the TS decision).
  it("linked (the posted one names the pending one): one replaced", async () => {
    const { plaid, pAcct } = await twoProviders("0201", { plaid: true, simplefin: true });
    await txn(plaid, "p-pend-201", pAcct, "-8.00", 1, { pending: true });
    await reconcile();
    await remember();
    await tombstone("finance_transactions", plaid, "p-pend-201");
    await txn(plaid, "p-post-201", pAcct, "-8.00", 0, { pendingSourceId: "p-pend-201" });
    await reconcile();
    expect(await told()).toEqual(["appeared p-pend-201", "replaced p-post-201 from p-pend-201 +pending,posted_at"]);
  });

  // Mutation: the link successor's own served id only (drop the `succ_ptr` branch).
  it("linked, and the posted one joins the other provider's copy: a replaced for each, to the merged id", async () => {
    const { plaid, sfin, pAcct, sAcct } = await twoProviders("0202", { plaid: true, simplefin: true });
    await txn(sfin, "s-post-202", sAcct, "-9.00", 1);
    await txn(plaid, "p-pend-202", pAcct, "-9.00", 1, { pending: true }); // a pending Plaid row never joins
    await reconcile();
    await remember();
    expect(sorted(await told())).toEqual(["appeared p-pend-202", "appeared s-post-202"]);
    await tombstone("finance_transactions", plaid, "p-pend-202");
    await txn(plaid, "p-post-202", pAcct, "-9.00", 1, { pendingSourceId: "p-pend-202" });
    await reconcile();
    const e = await told();
    expect(sorted(e.slice(2))).toEqual([
      `replaced ${union("p-post-202", "s-post-202")} from p-pend-202 +pending`,
      `replaced ${union("p-post-202", "s-post-202")} from s-post-202`,
    ]);
    expect(e).toHaveLength(4);
  });

  // Mutation: a link is followed without the same connection (drop `q.connection_id = …` in the lateral).
  it("not linked: removed, then appeared", async () => {
    const { plaid, sfin, pAcct, sAcct } = await twoProviders("0203", { plaid: true, simplefin: true });
    await txn(plaid, "p-pend-203", pAcct, "-6.00", 1, { pending: true });
    // Another connection's row that names the same source id must not count as the successor.
    await txn(sfin, "s-unrelated-203", sAcct, "-99.00", 1, { pendingSourceId: "p-pend-203" });
    await reconcile();
    await tombstone("finance_transactions", plaid, "p-pend-203");
    await txn(plaid, "p-post-203", pAcct, "-6.00", 0);
    await reconcile();
    const e = await told();
    expect(sorted(e.slice(0, 2))).toEqual(["appeared p-pend-203", "appeared s-unrelated-203"]);
    expect(sorted(e.slice(2))).toEqual(["appeared p-post-203", "removed p-pend-203"]);
  });

  // Mutations: the posted one is told `appeared` while its pending one is served (drop the predecessor
  // edge); the pending one's later removal is told again (drop the check of the record).
  it("posted a run earlier than the pending one is removed: replaced at once, then nothing", async () => {
    const { plaid, pAcct } = await twoProviders("0204", { plaid: true, simplefin: true });
    await txn(plaid, "p-pend-204", pAcct, "-5.00", 2, { pending: true });
    await reconcile();
    await txn(plaid, "p-post-204", pAcct, "-5.50", 1, { pendingSourceId: "p-pend-204" }); // a tip
    await reconcile();
    await remember();
    expect(await told()).toEqual(["appeared p-pend-204", "replaced p-post-204 from p-pend-204 +amount,pending,posted_at"]);
    const tip = (await entriesOf("transaction"))[1].fields as Record<string, unknown>;
    expect(tip.amount).toEqual([-5, -5.5]);
    await tombstone("finance_transactions", plaid, "p-pend-204");
    await reconcile();
    expect(await told()).toEqual(["appeared p-pend-204", "replaced p-post-204 from p-pend-204 +amount,pending,posted_at"]);
  });

  // Mutation: the link edge runs only when the pending one is gone in the same publish.
  it("the pending one removed a run before the posted one arrives: removed, then replaced", async () => {
    const { plaid, pAcct } = await twoProviders("0205", { plaid: true, simplefin: true });
    await txn(plaid, "p-pend-205", pAcct, "-7.00", 2, { pending: true });
    await reconcile();
    await remember();
    await tombstone("finance_transactions", plaid, "p-pend-205");
    await reconcile();
    await txn(plaid, "p-post-205", pAcct, "-7.00", 1, { pendingSourceId: "p-pend-205" });
    await reconcile();
    expect(await told()).toEqual([
      "appeared p-pend-205",
      "removed p-pend-205",
      "replaced p-post-205 from p-pend-205 +pending,posted_at",
    ]);
  });

  // Mutation: a pending one that a posted one already names is told `appeared` (drop the suppression).
  it("a pending one that arrives after the posted one that names it: nothing, then replaced at its removal", async () => {
    const { plaid, pAcct } = await twoProviders("0206", { plaid: true, simplefin: true });
    await txn(plaid, "p-post-206", pAcct, "-4.00", 1, { pendingSourceId: "p-pend-206" });
    await reconcile();
    await txn(plaid, "p-pend-206", pAcct, "-4.00", 2, { pending: true });
    await reconcile();
    expect(await told()).toEqual(["appeared p-post-206"]);
    await remember();
    // It was served all along: its removal says where its id went.
    await tombstone("finance_transactions", plaid, "p-pend-206");
    await reconcile();
    expect(await told()).toEqual(["appeared p-post-206", "replaced p-post-206 from p-pend-206 +pending,posted_at"]);
  });

  // Mutation: the check of the record is skipped (every later removal of a pending one is linked).
  it("both loaded in a first load, then the pending one removed: one replaced, once", async () => {
    const plaid = await makeConn("plaid", { loaded: false, createdDaysAgo: 400 });
    await account(plaid, "p-acct-0207", "0207", "credit", null);
    await txn(plaid, "p-pend-207", "p-acct-0207", "-3.00", 2, { pending: true });
    await txn(plaid, "p-post-207", "p-acct-0207", "-3.00", 1, { pendingSourceId: "p-pend-207" });
    await reconcile();
    await pool.query(`update change_log_load set loaded = true where connection_id = $1`, [plaid]);
    expect(await told()).toEqual([]);
    await remember();
    await tombstone("finance_transactions", plaid, "p-pend-207");
    await reconcile();
    expect(await told()).toEqual(["replaced p-post-207 from p-pend-207 +pending,posted_at"]);
  });

  // Mutation (the review's): the successor lookup takes a removed row (drop `q.deleted_at is null`).
  it("a pending one named by a removed posted one and by a live one: its removal says nothing more", async () => {
    const { plaid, pAcct } = await twoProviders("0208", { plaid: true, simplefin: true });
    await txn(plaid, "p-pend-208", pAcct, "-6.00", 2, { pending: true });
    await reconcile();
    // The lowest id names it first and is removed; a later posted one names it too and stays.
    await pool.query(
      `insert into finance_transactions (id, connection_id, user_id, source_object_id, account_source_id, posted_at, amount,
                                         currency, description, merchant, pending, pending_source_id, raw)
       values ('00000000-0000-0000-0000-000000000208', $1, $2, 'p-post-a-208', $3, $4, '-6.00', 'USD', 'Example Cafe',
               'Example Cafe', false, 'p-pend-208', '{}')`,
      [plaid, USER, pAcct, day(1)],
    );
    await reconcile();
    await tombstone("finance_transactions", plaid, "p-post-a-208");
    await reconcile();
    await pool.query(
      `insert into finance_transactions (id, connection_id, user_id, source_object_id, account_source_id, posted_at, amount,
                                         currency, description, merchant, pending, pending_source_id, raw)
       values ('ffffffff-ffff-4fff-bfff-ffffffff0208', $1, $2, 'p-post-b-208', $3, $4, '-6.00', 'USD', 'Example Cafe',
               'Example Cafe', false, 'p-pend-208', '{}')`,
      [plaid, USER, pAcct, day(1)],
    );
    await reconcile();
    await remember();
    const known = await told();
    expect(known).toEqual([
      "appeared p-pend-208",
      "replaced p-post-a-208 from p-pend-208 +pending,posted_at",
      "removed p-post-a-208",
      "replaced p-post-b-208 from p-pend-208 +pending,posted_at",
    ]);
    await tombstone("finance_transactions", plaid, "p-pend-208");
    await reconcile();
    expect(await told()).toEqual(known);
  });
});

// ── 3. First loads ─────────────────────────────────────────────────────────────────────────────────

/** A fake poll connector whose records are whatever `feed` holds at sync time. */
function fakeConnector(
  provider: string,
  feed: () => RawRecord[],
  normalize: (raw: RawRecord) => Record<string, unknown>,
): Connector {
  return {
    provider,
    sector: "finance",
    objectType: "transaction",
    policy: POLL,
    actions: [],
    async *sync() {
      for (const r of feed()) yield r;
    },
    normalize,
    strongKeys() {
      return {};
    },
    async execute() {
      return { ok: true };
    },
  };
}

function plaidTxn(id: string, daysAgo: number, amount: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    transaction_id: id,
    account_id: "pl-acct-0301",
    amount, // Plaid: positive = money out
    iso_currency_code: "USD",
    date: date(daysAgo),
    name: "Example Bakery",
    merchant_name: "Example Bakery",
    pending: false,
    pending_transaction_id: null,
    payment_channel: "in store",
    personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_BAKERY" },
    location: { city: null, region: null },
    ...extra,
  };
}

describe.skipIf(!HAS_DB)("finance publish: first loads", () => {
  const savedFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  beforeEach(async () => {
    await clean();
    names.clear();
  });
  afterAll(() => {
    globalThis.fetch = savedFetch;
    process.env = { ...savedEnv };
  });

  /**
   * The real Plaid connector through the real runner. Only `fetch` is fake: it answers the four
   * endpoints a sync calls and refuses anything else, so no request can leave this process. `run` syncs
   * once with one page that holds the given status. /accounts/get (the account list since
   * a-brokerage-by-plaid-links-as-empty; its shape: plaid.com/docs/api/accounts/) lists the account of the page
   * about to be read, with the same balance, as Plaid's cached answer would.
   */
  async function plaidThroughRunner(mask: string) {
    process.env.PLAID_CLIENT_ID = "test-client-invented";
    process.env.PLAID_SECRET = "test-secret-invented";
    process.env.PLAID_ENV = "sandbox";
    const pages: PlaidSyncPage[] = [];
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/item/get")) return json({ item: { item_id: `item-invented-${mask}`, institution_id: "ins_invented_1" } });
      if (u.endsWith("/institutions/get_by_id")) return json({ institution: { name: "Example Bank" } });
      if (u.endsWith("/accounts/get")) return json({ accounts: pages[0]?.accounts ?? [], item: {} });
      if (u.endsWith("/transactions/sync")) {
        const p = pages.shift();
        if (!p) return new Response(JSON.stringify({ error_code: "TEST_NO_PAGE" }), { status: 400 });
        return json(p);
      }
      return new Response(JSON.stringify({ error_code: "TEST_UNEXPECTED_CALL" }), { status: 400 });
    }) as typeof fetch;
    const { PlaidConnector } = await import("../connectors/plaid.js");
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    const plaid = new PlaidConnector();
    const realSync = plaid.sync.bind(plaid);
    plaid.sync = (c: SyncContext) => realSync({ ...c, secret: "access-sandbox-invented" });
    registerConnector(plaid);
    // Old enough that no date here is before the history line: only the first load can hold them back.
    const conn = await makeConn("plaid", { loaded: false, createdDaysAgo: 400 });
    let balance = 50;
    let n = 0;
    const run = async (status: string, added: Record<string, unknown>[], removed: string[] = []) => {
      pages.push({
        accounts: [
          {
            account_id: "pl-acct-0301",
            name: "Example Card",
            official_name: null,
            type: "credit",
            subtype: "credit card",
            mask,
            balances: { current: balance, available: null, iso_currency_code: "USD" },
          },
        ],
        added,
        modified: [],
        removed: removed.map((transaction_id) => ({ transaction_id })),
        next_cursor: `cursor-invented-${++n}`,
        has_more: false,
        transactions_update_status: status,
      } as unknown as PlaidSyncPage);
      const r = await syncConnection(conn, { attempts: 1 });
      expect(r.ok, r.error).toBe(true);
      expect(pages).toHaveLength(0);
    };
    return { conn, run, setBalance: (b: number) => (balance = b) };
  }

  /** describe_context's word for one connection. */
  async function historyLoadingOf(conn: string): Promise<boolean | undefined> {
    const { describeContext } = await import("../core/context.js");
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    const d = await describeContext(ctx);
    return d.connections.find((c) => c.connection_id === conn)?.history_loading;
  }

  // Mutations: the runner does not end the first load while Plaid says the history is arriving; the
  // date line is the first load's instant, not the day before; the trigger ignores the line; Plaid never
  // reports the status; Plaid's normalizer drops pending_transaction_id; describe_context ignores the
  // deadline.
  it("Plaid: while the history arrives, only what is dated before the first load is history; the rest is news", async () => {
    const { conn, run, setBalance } = await plaidThroughRunner("0301");
    expect(await historyLoadingOf(conn)).toBe(true); // no first load yet
    await run("NOT_READY", []); // the first call often returns nothing at all
    expect(await loadedFact(conn)).toBe(true);
    expect(await historyLoadingOf(conn)).toBe(true);
    setBalance(62.5);
    await run("INITIAL_UPDATE_COMPLETE", [
      plaidTxn("pl-t-recent", 2, 4.5), // part of the history Plaid is still sending
      plaidTxn("pl-t-today", 0, 3.25), // made today: news
      plaidTxn("pl-t-yday", 1, 2.75), // yesterday, as UTC dates it: today somewhere, so news too
    ]);
    expect(sorted(await told())).toEqual(["appeared pl-t-today", "appeared pl-t-yday"]);
    expect(await told("account")).toEqual(["changed pl-acct-0301"]);
    await run("INITIAL_UPDATE_COMPLETE", [], ["pl-t-recent"]); // a removal is news
    expect((await told()).slice(2)).toEqual(["removed pl-t-recent"]);
    await run("HISTORICAL_UPDATE_COMPLETE", [plaidTxn("pl-t-old", 200, 61)]); // the rest of the history
    expect(await told()).toHaveLength(3);
    expect(await historyLoadingOf(conn)).toBe(false);

    await run("HISTORICAL_UPDATE_COMPLETE", [plaidTxn("pl-pend", 1, 9.99, { pending: true })]);
    await remember();
    await run(
      "HISTORICAL_UPDATE_COMPLETE",
      [plaidTxn("pl-post", 0, 11.99, { pending_transaction_id: "pl-pend" })], // a tip
      ["pl-pend"],
    );
    expect((await told()).slice(3)).toEqual(["appeared pl-pend", "replaced pl-post from pl-pend +amount,pending,posted_at"]);
    const link = await pool.query(
      `select pending_source_id from finance_transactions where connection_id = $1 and source_object_id = 'pl-post'`,
      [conn],
    );
    expect(link.rows[0].pending_source_id).toBe("pl-pend");
  });

  // Mutations: the loading state has no end (the trigger and the runner ignore the deadline).
  it("Plaid never says the history is complete: the state ends at its deadline, whatever Plaid says", async () => {
    const { conn, run } = await plaidThroughRunner("0303");
    await run("NOT_READY", []);
    const fact = await pool.query<{ ok: boolean }>(
      `select history_loading_until between now() + make_interval(days => $2) - interval '1 hour'
                                    and now() + make_interval(days => $2) as ok
         from change_log_load where connection_id = $1`,
      [conn, CHANGE_BOUNDS.historyLoadingDays],
    );
    expect(fact.rows[0].ok).toBe(true);
    // The stated number of days have passed (moved here, as the clock would move it).
    await pool.query(`update change_log_load set history_loading_until = now() - interval '1 second' where connection_id = $1`, [conn]);
    expect(await historyLoadingOf(conn)).toBe(false);
    await run("INITIAL_UPDATE_COMPLETE", [plaidTxn("pl-t-late", 3, 7.5)]); // dated before the first load
    expect(await told()).toEqual(["appeared pl-t-late"]);
    const after = await pool.query(
      `select history_before, history_loading_until from change_log_load where connection_id = $1`,
      [conn],
    );
    expect(after.rows[0]).toEqual({ history_before: null, history_loading_until: null });
  });

  // Mutation: the stage trigger skips the first-load rule (rule 4) for provider rows.
  it("SimpleFIN: the first successful run is history; the next one is news, except a correction dated before the connection", async () => {
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    // A new connection, not loaded: its first run backfills a year.
    const conn = await makeConn("simplefin", { loaded: false, createdDaysAgo: 0 });
    let feed: RawRecord[] = [];
    // The date is fixed when the record is made, as a bridge's would be: a later sync sends the same one.
    const rec = (id: string, daysAgo: number, amount: string): RawRecord => ({
      object: "transaction",
      externalId: id,
      cursor: "c",
      raw: { id, postedAt: day(daysAgo), amount },
    });
    registerConnector(
      fakeConnector("simplefin", () => feed, (r) => {
        const x = r.raw as { id: string; postedAt: string; amount: string };
        return {
          source_object_id: x.id,
          account_source_id: "s-acct-0302",
          posted_at: x.postedAt,
          amount: x.amount,
          currency: "USD",
          description: "Example Grocer",
          merchant: "Example Grocer",
          pending: false,
        };
      }),
    );
    const sync = async () => {
      const r = await syncConnection(conn, { attempts: 1 });
      expect(r.ok, r.error).toBe(true);
    };
    expect(await loadedFact(conn)).toBe(false);
    // Dated inside the grace window too (2 days ago), so the history line cannot be what hides it.
    feed = [rec("s-a", 300, "-20.00"), rec("s-b", 40, "-21.00"), rec("s-c", 2, "-22.00")];
    await sync();
    expect(await loadedFact(conn)).toBe(true);
    expect(await told()).toEqual([]);
    feed = [...feed, rec("s-new", 1, "-23.00"), rec("s-correction", 30, "-24.00")];
    await sync();
    expect(await told()).toEqual(["appeared s-new"]);
  });

  // Residual, recorded (design note 13 item 11): a second provider's first load, next to a loaded first,
  // tells each joined charge's id change once. Mutation: provider rows of a connection in its first load
  // are staged (drop rule 4 from the stage trigger), which tells the new copies as well.
  it("a second provider's first load next to a loaded one: one replaced per joined charge, nothing else", async () => {
    const plaid = await makeConn("plaid", { loaded: true, createdDaysAgo: 400 });
    const sfin = await makeConn("simplefin", { loaded: false, createdDaysAgo: 0 });
    await account(plaid, "p-acct-0303", "0303", "credit", null);
    await txn(plaid, "p-303a", "p-acct-0303", "-11.00", 20);
    await txn(plaid, "p-303b", "p-acct-0303", "-12.00", 3);
    await reconcile();
    await remember();
    await pool.query(`delete from change_log where user_id = $1 and object = 'account'`, [USER]);
    expect(sorted(await told())).toEqual(["appeared p-303a", "appeared p-303b"]);
    // SimpleFIN's first run, as the runner does it: rows, the dedup, then the load ends.
    await account(sfin, "s-acct-0303", "0303", "credit", "examplebank.test");
    await txn(sfin, "s-303a", "s-acct-0303", "-11.00", 20);
    await txn(sfin, "s-303b", "s-acct-0303", "-12.00", 3);
    await txn(sfin, "s-303c", "s-acct-0303", "-13.00", 2); // only SimpleFIN has it: history, not news
    await reconcile();
    await pool.query(`update change_log_load set loaded = true where connection_id = $1`, [sfin]);
    const e = await told();
    expect(sorted(e.slice(2))).toEqual([
      `replaced ${union("p-303a", "s-303a")} from p-303a`,
      `replaced ${union("p-303b", "s-303b")} from p-303b`,
    ]);
    expect(e).toHaveLength(4);
  });
});

// ── 4. Balances, holdings, erase, bridges ──────────────────────────────────────────────────────────

async function holding(conn: string, soid: string, acct: string, value: string, asOfDaysAgo: number): Promise<void> {
  await pool.query(
    `insert into finance_holdings (connection_id, user_id, source_object_id, account_source_id, symbol, name,
                                   quantity, market_value, cost_basis, currency, as_of, raw)
     values ($1, $2, $3, $4, 'EXMPL', 'Example Index Fund', '10', $5, '900.00', 'USD', $6, '{}')`,
    [conn, USER, soid, acct, value, day(asOfDaysAgo)],
  );
}

describe.skipIf(!HAS_DB)("finance publish: balances, holdings, erase, bridges", () => {
  beforeEach(async () => {
    await clean();
    names.clear();
  });

  // Mutation: `as_of` removed from finance.holding's datesOnly (a date-only move then tells `changed`).
  it("a holding: a value change is changed (with its date); a date-only move is nothing; removed and returned", async () => {
    const conn = await makeConn("simplefin", { loaded: true, createdDaysAgo: 400 });
    await holding(conn, "s-h-401", "s-acct-0401", "1000.00", 2);
    await reconcile();
    await pool.query(`update finance_holdings set as_of = $2 where connection_id = $1`, [conn, day(1)]);
    await reconcile();
    await pool.query(`update finance_holdings set market_value = '1010.00', as_of = $2 where connection_id = $1`, [conn, day(0)]);
    await reconcile();
    const e = await entriesOf("holding");
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed"]);
    expect(Object.keys(e[1].fields ?? {}).sort()).toEqual(["as_of", "market_value"]);
    expect((e[1].fields as Record<string, unknown[]>).market_value).toEqual([1000, 1010]); // numbers, as stored
    await tombstone("finance_holdings", conn, "s-h-401"); // the sweep: the bridge stopped sending it
    await reconcile();
    await pool.query(`update finance_holdings set deleted_at = null where connection_id = $1`, [conn]); // it is back
    await reconcile();
    expect(await told("holding")).toEqual(["appeared s-h-401", "changed s-h-401", "removed s-h-401", "returned s-h-401"]);
  });

  // Mutation: a merged row is never told `changed` (skip merged rows in the changed branch).
  it("a merged holding whose member changed value: changed, under the merged id", async () => {
    const t = await twoProviders("0402", { plaid: true, simplefin: true }, "investment");
    // Plaid dates a position by its price and is credited a few days for it (finance-dedup.ts,
    // freshestMember), so its copy is dated well back here: SimpleFIN's is the fresher one.
    await holding(t.plaid, "p-h-402", t.pAcct, "500.00", 10);
    await holding(t.sfin, "s-h-402", t.sAcct, "500.00", 3);
    await reconcile();
    const u = await told("holding");
    expect(u).toHaveLength(1);
    expect(u[0]).toMatch(/^appeared union:holding:/);
    await pool.query(
      `update finance_holdings set market_value = '520.00', as_of = $2 where connection_id = $1 and source_object_id = 's-h-402'`,
      [t.sfin, day(0)],
    ); // the fresher copy wins the merged values
    await reconcile();
    const e = await entriesOf("holding");
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed"]);
    expect(e[1].source_object_id).toBe(e[0].source_object_id);
    expect((e[1].fields as Record<string, unknown[]>).market_value).toEqual([500, 520]);
  });

  // Mutation (the review's X6): a merged row's `changed` needs a member's row that changed a value.
  it("a merged holding whose served values switch to the other provider on a date-only move: changed", async () => {
    const t = await twoProviders("0409", { plaid: true, simplefin: true }, "investment");
    await holding(t.plaid, "p-h-409", t.pAcct, "1000.00", 9); // Plaid's price date: credited a few days
    await holding(t.sfin, "s-h-409", t.sAcct, "1000.00", 6);
    await reconcile();
    await pool.query(`update finance_holdings set market_value = '1500.00', quantity = '15' where connection_id = $1`, [t.sfin]);
    await reconcile(); // Plaid's copy is still the fresher one: what is served does not move
    expect((await entriesOf("holding")).map((e) => e.kind)).toEqual(["appeared"]);
    await pool.query(`update finance_holdings set as_of = $2 where connection_id = $1`, [t.sfin, day(4)]);
    await reconcile(); // only SimpleFIN's date moved, and now its values are served
    const e = await entriesOf("holding");
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed"]);
    expect(e[1].source_object_id).toBe(e[0].source_object_id);
    const f = e[1].fields as Record<string, unknown[]>;
    expect(f.market_value).toEqual([1000, 1500]);
    expect(f.quantity).toEqual([10, 15]);
    const served = await pool.query(
      `select market_value::text as v from finance_holdings where user_id = $1 and source_object_id like 'union:%'`,
      [USER],
    );
    expect(served.rows[0].v).toBe("1500.00");
  });

  // Mutation (the review's X6, accounts): as above.
  it("a merged account whose served balance switches to the other provider on a date-only move: changed", async () => {
    const t = await twoProviders("0410", { plaid: true, simplefin: true });
    await pool.query(`update finance_accounts set balance_at = null where user_id = $1 and source_object_id not like 'union:%'`, [USER]);
    await pool.query(`update finance_accounts set current_balance = '-55.00' where connection_id = $1`, [t.sfin]);
    await reconcile();
    const shown = await pool.query<{ b: string }>(
      `select current_balance::text as b from finance_accounts where user_id = $1 and source_object_id like 'union:%'`,
      [USER],
    );
    // A dated balance beats an undated one: date the copy that is not served now.
    const other = shown.rows[0].b === "-40.00" ? t.sfin : t.plaid;
    const otherBalance = other === t.sfin ? -55 : -40;
    await pool.query(`delete from change_log where user_id = $1`, [USER]);
    await pool.query(`update finance_accounts set balance_at = $2 where connection_id = $1`, [other, day(0)]);
    await reconcile();
    const e = await entriesOf("account");
    expect(e.map((x) => `${x.kind} ${x.source_object_id.startsWith("union:") ? "merged" : x.source_object_id}`)).toEqual([
      "changed merged",
    ]);
    expect((e[0].fields as Record<string, unknown[]>).current_balance).toEqual([Number(shown.rows[0].b), otherBalance]);
  });

  // Mutation (the review's): the fold keeps the LAST before-value (`order by o.seq desc` for b).
  it("two changes to one record before one publish: one changed, from the first value to the last", async () => {
    const conn = await makeConn("simplefin", { loaded: true, createdDaysAgo: 400 });
    await txn(conn, "s-411", "s-acct-0411", "-10.00", 2);
    await reconcile();
    await pool.query(`update finance_transactions set amount = '-11.00' where connection_id = $1`, [conn]);
    await pool.query(`update finance_transactions set amount = '-12.00' where connection_id = $1`, [conn]);
    await reconcile();
    const e = await entriesOf("transaction");
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed"]);
    expect(e[1].fields).toEqual({ amount: [-10, -12] });
  });

  // Mutation (the review's): `returned` without its test that the row was not hidden before.
  it("one member leaves a three-way merged account that carries on: appeared, not returned", async () => {
    const plaidA = await makeConn("plaid", { loaded: true, createdDaysAgo: 400 });
    const plaidB = await makeConn("plaid", { loaded: true, createdDaysAgo: 400 }); // a second Item of one card
    const sfin = await makeConn("simplefin", { loaded: true, createdDaysAgo: 400 });
    await account(plaidA, "pa-acct-0412", "0412", "credit", null);
    await account(plaidB, "pb-acct-0412", "0412", "credit", null);
    await account(sfin, "s-acct-0412", "0412", "credit", "examplebank.test");
    await reconcile();
    const merged = await pool.query(`select 1 from finance_accounts where user_id = $1 and source_object_id like 'union:%'`, [USER]);
    expect(merged.rows).toHaveLength(1);
    await pool.query(`delete from change_log where user_id = $1`, [USER]);
    await pool.query(`update finance_accounts set mask = '0413' where connection_id = $1`, [plaidB]); // it is another card now
    await reconcile();
    const left = await pool.query(`select 1 from finance_accounts where user_id = $1 and source_object_id like 'union:%' and deleted_at is null`, [USER]);
    expect(left.rows).toHaveLength(1); // the other two stay merged, under the same id
    expect(await told("account")).toEqual(["appeared pb-acct-0412"]);
  });

  // Mutations: the erase's wipe without the quiet switch; skip forgetChanges in eraseData.
  it("erasing one provider of a merged charge: nothing is told, then or at the next reconcile", async () => {
    const { eraseData } = await import("../core/erase.js");
    const t = await twoProviders("0403", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-403", t.sAcct, "-70.00", 5);
    await txn(t.plaid, "p-403", t.pAcct, "-70.00", 5);
    await reconcile();
    const before = await told();
    expect(before).toEqual([`appeared ${union("p-403", "s-403")}`]);
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    await eraseData(ctx, { scope: "connection", connectionId: t.plaid });
    await reconcile();
    // The merged charge's entry went with the erase (it carried the erased provider's values); the
    // survivor is served under its own id again, and that is not news. An entry about a record that
    // stays went, so a reader from before is told "too old".
    expect(await told()).toEqual([]);
    expect(await horizonOf()).not.toBeNull();
    const served = await pool.query(
      `select source_object_id from finance_transactions where user_id = $1 and deleted_at is null and shadowed_by_id is null`,
      [USER],
    );
    expect(served.rows.map((r) => r.source_object_id)).toEqual(["s-403"]);
  });

  // Mutation: the erase's wipe without the quiet switch (its cascades are staged, and the reconcile that
  // drops them moves the horizon although no entry the agent held went).
  it("erasing one provider of a merged charge that no entry names: no horizon moves", async () => {
    const { eraseData } = await import("../core/erase.js");
    const t = await twoProviders("0417", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-417", t.sAcct, "-70.00", 5);
    await txn(t.plaid, "p-417", t.pAcct, "-70.00", 5);
    await reconcile();
    await pool.query(`delete from change_log where user_id = $1`, [USER]); // pruned, say
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
    const m = await pool.query<{ connection_id: string }>(
      `select connection_id from finance_transactions where user_id = $1 and source_object_id = $2`,
      [USER, union("p-417", "s-417")],
    );
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    await eraseData(ctx, { scope: "connection", connectionId: m.rows[0].connection_id }); // the anchor
    expect(await stagedCount()).toBe(0);
    expect(await horizonOf()).toBeNull();
    await reconcile();
    expect(await told()).toEqual([]);
  });

  // Mutation: the erase's reconcile without { quiet: true }. The forget after it deletes what that
  // reconcile would tell, so only an erase whose last step fails shows it (the entry is also visible to
  // a reader between the two steps).
  it("an erase whose last step fails has told nothing about the erase; running it again finishes", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { forgetChanges } = await import("./forget.js");
    const t = await twoProviders("0408", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-408", t.sAcct, "-74.00", 5);
    await txn(t.plaid, "p-408", t.pAcct, "-74.00", 5);
    await reconcile();
    await remember();
    const u = await pool.query<{ connection_id: string }>(
      `select connection_id from finance_transactions where user_id = $1 and source_object_id = $2`,
      [USER, union("p-408", "s-408")],
    );
    // The connection that does not anchor the merged charge: its wipe leaves the merged row, and the
    // reconcile after the wipe is what drops it.
    const other = u.rows[0].connection_id === t.plaid ? t.sfin : t.plaid;
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    vi.mocked(forgetChanges).mockRejectedValueOnce(new Error("test: the last step fails"));
    await expect(eraseData(ctx, { scope: "connection", connectionId: other })).rejects.toThrow("test: the last step fails");
    expect(await told()).toEqual([`appeared ${union("p-408", "s-408")}`]); // nothing new
    await eraseData(ctx, { scope: "connection", connectionId: other });
    expect(await told()).toEqual([]);
  });

  // Mutation: forgetMerged keeps the `replaced` entries whose old id was a merged row.
  it("erasing one provider after an unjoin: the replaced entries that name the merged row go too", async () => {
    const { eraseData } = await import("../core/erase.js");
    const t = await twoProviders("0407", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-407", t.sAcct, "-72.00", 5);
    await txn(t.plaid, "p-407", t.pAcct, "-72.00", 5);
    await txn(t.plaid, "p-pend-407", t.pAcct, "-2.00", 1, { pending: true });
    await reconcile();
    await remember();
    await tombstone("finance_transactions", t.plaid, "p-pend-407");
    await txn(t.sfin, "s-post-407", t.sAcct, "-2.50", 0);
    await pool.query(
      `update finance_transactions set amount = '-73.00' where connection_id = $1 and source_object_id = 'p-407'`,
      [t.plaid],
    ); // the unjoin
    await reconcile();
    expect(sorted(await told())).toEqual(
      sorted([
        `appeared ${union("p-407", "s-407")}`,
        "appeared p-pend-407",
        "removed p-pend-407",
        "appeared s-post-407",
        `replaced p-407 from ${union("p-407", "s-407")} +amount`,
        `replaced s-407 from ${union("p-407", "s-407")}`,
      ]),
    );
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
    await eraseData(ctx, { scope: "connection", connectionId: t.plaid });
    // SimpleFIN's own news stays; the entry that says its charge had been merged with Plaid's goes, and
    // the horizon says that something about a record that stays is gone.
    expect(await told()).toEqual(["appeared s-post-407"]);
    expect(await horizonOf()).not.toBeNull();
  });

  // Mutations: the forget takes every entry about a merged row (the first build's rule); the horizon
  // moves on every erase.
  it("erasing another bank leaves this bank's entries, merged ones included, and moves no horizon", async () => {
    const { eraseData } = await import("../core/erase.js");
    const t = await twoProviders("0414", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-414", t.sAcct, "-44.00", 4);
    await txn(t.plaid, "p-414", t.pAcct, "-44.00", 4);
    await reconcile();
    await pool.query(
      `update finance_transactions set amount = '-45.00' where connection_id = $1 and source_object_id = 'p-414'`,
      [t.plaid],
    ); // the unjoin
    await reconcile();
    const other = await makeConn("plaid", { loaded: true, createdDaysAgo: 400 }); // another bank: its own Item
    await account(other, "o-acct-0414", "0415", "depository", null);
    await txn(other, "o-414", "o-acct-0414", "-3.00", 1);
    await reconcile();
    const before = await told();
    expect(before).toHaveLength(4);
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    await eraseData(ctx, { scope: "connection", connectionId: other });
    expect(await told()).toEqual(before.filter((x) => x !== "appeared o-414"));
    expect(await horizonOf()).toBeNull();
  });

  // Mutation: the quiet reconcile of an erase publishes what was staged (it then tells the survivor's
  // pending change as an appearance: the agent already knows the purchase under the merged id).
  it("an erase after an unpublished change to the survivor: no appeared, and the horizon says what went", async () => {
    const { eraseData } = await import("../core/erase.js");
    const t = await twoProviders("0416", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-416", t.sAcct, "-33.00", 3);
    await txn(t.plaid, "p-416", t.pAcct, "-33.00", 3);
    await reconcile();
    expect(await told()).toEqual([`appeared ${union("p-416", "s-416")}`]);
    // SimpleFIN renames the charge; its ingest commits, and its reconcile has not run yet.
    await pool.query(
      `update finance_transactions set description = 'Example Cafe Uptown' where connection_id = $1 and source_object_id = 's-416'`,
      [t.sfin],
    );
    expect(await stagedCount()).toBeGreaterThan(0);
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    await eraseData(ctx, { scope: "connection", connectionId: t.plaid });
    await reconcile();
    expect(await told()).toEqual([]);
    expect(await stagedCount()).toBe(0);
    expect(await horizonOf()).not.toBeNull();
  });

  // Mutation: a disconnect's reconcile without { quiet: true }.
  it("disconnecting one provider of a merged charge: nothing is told, then or at the next reconcile", async () => {
    const { disconnectConnection } = await import("../core/lifecycle.js");
    const t = await twoProviders("0404", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-404", t.sAcct, "-71.00", 5);
    await txn(t.plaid, "p-404", t.pAcct, "-71.00", 5);
    await reconcile();
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    await disconnectConnection(ctx, t.sfin, { confirmToken: t.sfin });
    await reconcile();
    expect(await told()).toEqual([]);
  });

  // Mutation: disconnect skips forgetChanges (the connector's cascade takes only the entries filed
  // under it).
  it("disconnecting one provider after an unjoin: the entries that hold its data go, with the horizon", async () => {
    const { disconnectConnection } = await import("../core/lifecycle.js");
    const t = await twoProviders("0418", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-418", t.sAcct, "-72.00", 5);
    await txn(t.plaid, "p-418", t.pAcct, "-72.00", 5);
    await reconcile();
    await remember();
    await pool.query(
      `update finance_transactions set amount = '-73.00' where connection_id = $1 and source_object_id = 'p-418'`,
      [t.plaid],
    ); // the unjoin
    await reconcile();
    expect(await told()).toContain(`replaced s-418 from ${union("p-418", "s-418")}`);
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
    const ctx = { userId: USER, agentId: "finance-publish-test", grantedSectors: new Set(["finance"]) };
    await disconnectConnection(ctx, t.plaid, { confirmToken: t.plaid });
    expect(await told()).toEqual([]);
    expect(await horizonOf()).not.toBeNull();
  });

  // Mutation: a provider row's removal is told only when it was served (drop the provider `removed`).
  it("a bridge re-id at Plaid: removed and appeared; merged, one replaced", async () => {
    const t = await twoProviders("0405", { plaid: true, simplefin: true });
    await txn(t.plaid, "p-old-405", t.pAcct, "-15.00", 6);
    await txn(t.sfin, "s-405", t.sAcct, "-15.00", 6);
    await txn(t.plaid, "p-old-405b", t.pAcct, "-16.00", 6); // only Plaid has this one
    await reconcile();
    await remember();
    await tombstone("finance_transactions", t.plaid, "p-old-405");
    await tombstone("finance_transactions", t.plaid, "p-old-405b");
    await txn(t.plaid, "p-new-405", t.pAcct, "-15.00", 6);
    await txn(t.plaid, "p-new-405b", t.pAcct, "-16.00", 6);
    await reconcile();
    const e = await told();
    expect(sorted(e.slice(0, 2))).toEqual(sorted([`appeared ${union("p-old-405", "s-405")}`, "appeared p-old-405b"]));
    // The merged charge carries on under a new merged id; the Plaid-only one is gone, and a new one is
    // here (one publish: entries come out in id order).
    expect(sorted(e.slice(2))).toEqual(
      sorted([
        "removed p-old-405b",
        `replaced ${union("p-new-405", "s-405")} from ${union("p-old-405", "s-405")}`,
        "appeared p-new-405b",
      ]),
    );
  });

  // Mutation: none needed beyond the first test's; recorded because the read must say it.
  it("a bridge re-id at SimpleFIN: an appeared per new id; the old ones stay served", async () => {
    const conn = await makeConn("simplefin", { loaded: true, createdDaysAgo: 400 });
    await txn(conn, "s-old-406", "s-acct-0406", "-17.00", 6);
    await reconcile();
    await txn(conn, "s-new-406", "s-acct-0406", "-17.00", 6); // SimpleFIN never removes a transaction
    await reconcile();
    expect(await told()).toEqual(["appeared s-old-406", "appeared s-new-406"]);
  });
});

// ── 5. Which staged rows a publish takes ───────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("finance publish: what one reconcile takes", () => {
  beforeEach(async () => {
    await clean();
    names.clear();
  });

  // Mutation: take every visible staged row (`pg_visible_in_snapshot(...)` → true).
  it("a batch that commits after the reconcile's snapshot, and that it never read, waits for the next one", async () => {
    const { snapshotForPublish, publishStaged } = await import("./publish.js");
    const t = await twoProviders("0501", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-501", t.sAcct, "-15.00", 2);
    await reconcile();
    await remember();
    const client = await pool.connect();
    try {
      await client.query("begin");
      const snap = await snapshotForPublish(client);
      await txn(t.plaid, "p-501", t.pAcct, "-15.00", 2); // commits now, after the snapshot; no pass ran
      await publishStaged(client, USER, snap);
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await told()).toEqual(["appeared s-501"]); // not told as a new charge before the dedup sees it
    expect(await stagedCount()).toBe(1);
    await reconcile();
    expect(await told()).toEqual(["appeared s-501", `replaced ${union("p-501", "s-501")} from s-501`]);
  });

  // Mutation: drop the members clause from the seed.
  it("a member's change that commits after the snapshot, which the passes read and merged, is taken with the merged row", async () => {
    const { snapshotForPublish, publishStaged } = await import("./publish.js");
    const t = await twoProviders("0502", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-502", t.sAcct, "-25.00", 2);
    await txn(t.plaid, "p-502", t.pAcct, "-25.00", 2);
    await reconcile();
    const u = await pool.query<{ id: string }>(
      `select id from finance_transactions where user_id = $1 and source_object_id = $2`,
      [USER, union("p-502", "s-502")],
    );
    const client = await pool.connect();
    try {
      await client.query("begin");
      const snap = await snapshotForPublish(client);
      // An ingest batch commits after the snapshot; the transaction pass reads it and recomputes the
      // merged row. (Done by hand here: the timing cannot be arranged through the passes.)
      await pool.query(
        `update finance_transactions set description = 'Example Cafe Downtown' where connection_id = $1 and source_object_id = 's-502'`,
        [t.sfin],
      );
      await client.query(`update finance_transactions set description = 'Example Cafe Downtown' where id = $1`, [u.rows[0].id]);
      await publishStaged(client, USER, snap);
      await client.query("commit");
    } finally {
      client.release();
    }
    const e = await entriesOf("transaction");
    expect(e.map((x) => `${x.kind} ${x.source_object_id}`)).toEqual([
      `appeared ${union("p-502", "s-502")}`,
      `changed ${union("p-502", "s-502")}`,
    ]);
    expect(e[1].fields).toEqual({ description: ["Example Cafe", "Example Cafe Downtown"] });
    expect(await stagedCount()).toBe(0);
  });

  // Mutation: drop the record that names a seeded one from the seed.
  it("a posted record that commits after the snapshot, naming a pending one the publish takes, is taken with it", async () => {
    const { snapshotForPublish, publishStaged } = await import("./publish.js");
    const { plaid, pAcct } = await twoProviders("0503", { plaid: true, simplefin: true });
    await txn(plaid, "p-pend-503", pAcct, "-11.00", 1, { pending: true });
    await reconcile();
    await remember();
    await tombstone("finance_transactions", plaid, "p-pend-503"); // commits before the snapshot
    const client = await pool.connect();
    try {
      await client.query("begin");
      const snap = await snapshotForPublish(client);
      await txn(plaid, "p-post-503", pAcct, "-11.00", 0, { pendingSourceId: "p-pend-503" }); // after it
      await publishStaged(client, USER, snap);
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await told()).toEqual(["appeared p-pend-503", "replaced p-post-503 from p-pend-503 +pending,posted_at"]);
    expect(await stagedCount()).toBe(0);
    await reconcile();
    expect(await told()).toHaveLength(2); // never a later "appeared p-post-503"
  });

  // Mutation: drop the record a seeded one names from the seed.
  it("a pending record's removal that commits after the snapshot, named by a posted one the publish takes, is taken with it", async () => {
    const { snapshotForPublish, publishStaged } = await import("./publish.js");
    const { plaid, pAcct } = await twoProviders("0504", { plaid: true, simplefin: true });
    await txn(plaid, "p-pend-504", pAcct, "-12.00", 1, { pending: true });
    await reconcile();
    await remember();
    await txn(plaid, "p-post-504", pAcct, "-12.00", 0, { pendingSourceId: "p-pend-504" }); // before the snapshot
    const client = await pool.connect();
    try {
      await client.query("begin");
      const snap = await snapshotForPublish(client);
      await tombstone("finance_transactions", plaid, "p-pend-504"); // after it
      await publishStaged(client, USER, snap);
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await told()).toEqual(["appeared p-pend-504", "replaced p-post-504 from p-pend-504 +pending,posted_at"]);
    expect(await stagedCount()).toBe(0);
    await reconcile();
    expect(await told()).toHaveLength(2);
  });

  // Mutation: the publish shares the dedup's fate (no savepoint: its error rolls the reconcile back).
  it("a publish that fails keeps the dedup: one copy is served, the changes wait, the next reconcile tells them", async () => {
    const t = await twoProviders("0506", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-506", t.sAcct, "-12.00", 2);
    await txn(t.plaid, "p-506", t.pAcct, "-12.00", 2);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // The record refuses this user's appearances for a moment (a constraint only this test adds).
    await pool.query(
      `alter table change_log add constraint zz_publish_test_refuse check (kind <> 'appeared' or user_id <> '${USER}') not valid`,
    );
    let failed = 0;
    try {
      await reconcile();
      failed = errors.mock.calls.length;
    } finally {
      await pool.query(`alter table change_log drop constraint zz_publish_test_refuse`);
      errors.mockRestore();
    }
    expect(failed).toBe(1);
    const served = await pool.query(
      `select source_object_id from finance_transactions where user_id = $1 and deleted_at is null and shadowed_by_id is null`,
      [USER],
    );
    expect(served.rows.map((r) => r.source_object_id)).toEqual([union("p-506", "s-506")]);
    expect(await told()).toEqual([]);
    expect(await stagedCount()).toBeGreaterThan(0);
    await reconcile();
    expect(await told()).toEqual([`appeared ${union("p-506", "s-506")}`]);
    expect(await stagedCount()).toBe(0);
  });

  // Mutations: no batch bound (one transaction takes all); the reconcile stops after one batch.
  it("one publish takes at most the bound; the reconcile runs again until the stage is published", async () => {
    const conn = await makeConn("simplefin", { loaded: true, createdDaysAgo: 400 });
    for (let i = 0; i < 12; i++) await txn(conn, `s-507-${i}`, "s-acct-0507", `-${i + 1}.07`, 1);
    await reconcileFinance(USER, { maxRecordsPerPublish: 5 });
    expect(await stagedCount()).toBe(0);
    const r = await pool.query<{ txid: string; n: number }>(
      `select txid::text, count(*)::int as n from change_log where user_id = $1 group by txid order by min(seq)`,
      [USER],
    );
    expect(r.rows.map((x) => x.n)).toEqual([5, 5, 2]);
  });

  // Mutation: a batch is cut at the bound without the records joined to the ones it took.
  it("a batch never splits a merged row from its members", async () => {
    const t = await twoProviders("0508", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-508", t.sAcct, "-18.00", 2);
    await txn(t.plaid, "p-508", t.pAcct, "-18.00", 2);
    await reconcileFinance(USER, { maxRecordsPerPublish: 1 });
    expect(await told()).toEqual([`appeared ${union("p-508", "s-508")}`]);
    expect(await stagedCount()).toBe(0);
  });

  // Mutation (the review's): the insert without its test that the connection still exists.
  it("staged rows of a connection deleted outside erase and disconnect: the reconcile publishes the rest", async () => {
    const t = await twoProviders("0509", { plaid: true, simplefin: true });
    await txn(t.sfin, "s-509", t.sAcct, "-21.00", 2);
    await txn(t.plaid, "p-509", t.pAcct, "-21.00", 2);
    await reconcile();
    const m = await pool.query<{ connection_id: string }>(
      `select connection_id from finance_transactions where user_id = $1 and source_object_id = $2`,
      [USER, union("p-509", "s-509")],
    );
    const anchor = m.rows[0].connection_id;
    const survivor = anchor === t.plaid ? t.sfin : t.plaid;
    const survivorSoid = anchor === t.plaid ? "s-509" : "p-509";
    // Not quiet, as a plain cascade would run it: the merged row's delete is staged under the gone
    // connection, and the survivor's copy goes in the same moment.
    await tombstone("finance_transactions", survivor, survivorSoid);
    await pool.query(`delete from connectors where id = $1`, [anchor]);
    await txn(t.sfin === survivor ? t.sfin : t.plaid, "x-509", t.sfin === survivor ? t.sAcct : t.pAcct, "-1.00", 1);
    await reconcile();
    expect(await stagedCount()).toBe(0);
    expect(await told()).toEqual(["appeared x-509"]); // the merged charge's entries went with its connection
  });
});

// ── 6. The stage's bounds ──────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("finance publish: the stage's bounds", () => {
  beforeEach(async () => {
    await clean();
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
  });

  async function plantStage(conn: string, n: number, daysOld: number, firstSeq?: bigint): Promise<void> {
    if (firstSeq === undefined) {
      await pool.query(
        `insert into change_log_stage (user_id, connection_id, object, row_id, source_object_id, op, served_after, seen_at)
         select $1, $2, 'transaction', gen_random_uuid(), 'planted-' || g, 'insert', true, now() - make_interval(days => $4)
           from generate_series(1, $3) g`,
        [USER, conn, n, daysOld],
      );
      return;
    }
    await pool.query(
      `insert into change_log_stage (seq, user_id, connection_id, object, row_id, source_object_id, op, served_after, seen_at)
       overriding system value
       select $5::bigint + g, $1, $2, 'transaction', gen_random_uuid(), 'planted-' || g, 'insert', true,
              now() - make_interval(days => $4)
         from generate_series(0, $3 - 1) g`,
      [USER, conn, n, daysOld, firstSeq.toString()],
    );
  }
  const stagedOf = async (conn: string) =>
    (await pool.query<{ n: number }>(`select count(*)::int as n from change_log_stage where connection_id = $1`, [conn])).rows[0].n;

  // Mutations: drop unpublished rows without moving the horizon; move it to (xmin, 0).
  it("age: an unpublished change past the bound goes, and every position a reader held is told too old", async () => {
    const { pruneChangeLog } = await import("./prune.js");
    const { checkPosition, currentGeneration } = await import("./position.js");
    const conn = await makeConn("plaid", { loaded: true, createdDaysAgo: 400 });
    // A reader holds "now" while an older write is still open: its position is that write's id, seq 0,
    // which is also the read gate during the prune. A horizon at the gate would not be after it.
    const old = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await old.connect();
    try {
      await old.query("begin");
      const x = (await old.query<{ x: string }>("select pg_current_xact_id()::text as x")).rows[0].x;
      // Planted after the open write took its id, so later transactions have finished and that id is
      // not ahead of the cluster.
      await plantStage(conn, 3, 40);
      await plantStage(conn, 2, 1);
      const generation = (await currentGeneration(pool))!;
      const held = { generation, txid: x, seq: "0" };
      expect(await checkPosition(pool, USER, ["finance"], held)).toEqual({ ok: true });
      const r = await pruneChangeLog();
      expect(r.ran).toBe(true);
      expect(await stagedOf(conn)).toBe(2);
      expect(await checkPosition(pool, USER, ["finance"], held)).toEqual({ ok: false, reason: "pruned" });
      expect(await checkPosition(pool, USER, ["mail"], held)).toEqual({ ok: true }); // finance only
    } finally {
      await old.query("rollback").catch(() => {});
      await old.end();
    }
  });

  // Mutation: the orphan sweep moves the horizon too (route it through the horizon-moving drop).
  it("a staged row whose connection is gone is swept without telling anyone too old", async () => {
    const { pruneChangeLog } = await import("./prune.js");
    const conn = await makeConn("plaid", { loaded: true, createdDaysAgo: 400 });
    await plantStage(conn, 2, 1);
    await pool.query(
      `insert into change_log_stage (user_id, connection_id, object, row_id, source_object_id, op, served_after)
       values ($1, gen_random_uuid(), 'transaction', gen_random_uuid(), 'orphan', 'insert', true)`,
      [USER],
    );
    expect(await stagedCount()).toBe(3);
    const r = await pruneChangeLog();
    expect(r.ran).toBe(true);
    expect(await stagedCount()).toBe(2);
    const h = await pool.query(`select 1 from change_log_horizon where user_id = $1`, [USER]);
    expect(h.rows).toEqual([]);
  });

  // Mutations: the size pass's keep-position ordered by the text of seq; the size pass skipped.
  it("size: exactly the oldest staged rows beyond the cap go, across a power of ten in seq, and the horizon moves", async () => {
    const { pruneChangeLog } = await import("./prune.js");
    // A small cap (the prune's test knob): the rule is the same at 500,000, and the shared test database
    // has no room for half a million planted rows.
    const cap = 1_000;
    const conn = await makeConn("plaid", { loaded: true, createdDaysAgo: 400 });
    const S = 10_000_000n; // the planted sequence numbers cross it: as text, 10000000 sorts before 9999997
    await plantStage(conn, cap + 3, 1, S - 3n);
    try {
      const r = await pruneChangeLog({ maxStagedPerUser: cap });
      expect(r.ran).toBe(true);
      const left = await pool.query<{ n: number; first: string; last: string }>(
        `select count(*)::int as n, min(seq)::text as first, max(seq)::text as last from change_log_stage where connection_id = $1`,
        [conn],
      );
      expect(left.rows[0].n).toBe(cap);
      expect(left.rows[0].first).toBe(S.toString()); // S - 3, S - 2, S - 1 went
      expect(left.rows[0].last).toBe((S - 3n + BigInt(cap) + 2n).toString());
      const h = await pool.query(`select 1 from change_log_horizon where user_id = $1 and sector = 'finance'`, [USER]);
      expect(h.rows).toHaveLength(1);
    } finally {
      await pool.query(`delete from change_log_stage where connection_id = $1`, [conn]);
    }
  });
});

// ── 7. The upgrade ─────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("finance publish: the upgrade", () => {
  beforeEach(async () => {
    await clean();
  });

  // Mutation: the backfill without the provider test (it then fills SimpleFIN and merged rows too).
  it("migration 0022 fills the pending link of existing Plaid rows from raw, and nothing else", async () => {
    const { readFile } = await import("node:fs/promises");
    const sql = await readFile(new URL("../../db/migrations/0022_finance_publish.sql", import.meta.url), "utf8");
    const plaid = await makeConn("plaid", { loaded: true, createdDaysAgo: 400 });
    const sfin = await makeConn("simplefin", { loaded: true, createdDaysAgo: 400 });
    const plant = (conn: string, soid: string, raw: unknown) =>
      pool.query(
        `insert into finance_transactions (connection_id, user_id, source_object_id, amount, raw) values ($1, $2, $3, '-1.00', $4)`,
        [conn, USER, soid, JSON.stringify(raw)],
      );
    await plant(plaid, "p-linked", { pending_transaction_id: "p-was-pending" });
    await plant(plaid, "p-empty", { pending_transaction_id: "" });
    await plant(plaid, "p-null", { pending_transaction_id: null });
    await plant(plaid, "p-number", { pending_transaction_id: 42 });
    await plant(plaid, "union:p-x+s-x", { pending_transaction_id: "p-was-pending" });
    await plant(sfin, "s-shaped", { pending_transaction_id: "s-was-pending" });
    // As the migrator runs it: one quiet transaction.
    const { quietThisTransaction } = await import("./quiet.js");
    const client = await pool.connect();
    try {
      await client.query("begin");
      await quietThisTransaction(client);
      await client.query(sql);
      await client.query("commit");
    } finally {
      client.release();
    }
    const r = await pool.query<{ s: string; p: string | null }>(
      `select source_object_id as s, pending_source_id as p from finance_transactions where user_id = $1 order by source_object_id`,
      [USER],
    );
    expect(Object.fromEntries(r.rows.map((x) => [x.s, x.p]))).toEqual({
      "p-empty": null,
      "p-linked": "p-was-pending",
      "p-null": null,
      "p-number": null,
      "s-shaped": null,
      "union:p-x+s-x": null,
    });
    // The upgrade itself is not news: nothing recorded, and what was staged before it is dropped.
    expect(await stagedCount()).toBe(0);
    expect(await entriesOf("transaction")).toEqual([]);
  });

  // Mutations: 0022 without its delete; without its horizon move.
  it("migration 0022 drops what an older build staged, first loads included: the first reconcile tells nothing", async () => {
    const { readFile } = await import("node:fs/promises");
    const sql = await readFile(new URL("../../db/migrations/0022_finance_publish.sql", import.meta.url), "utf8");
    const { quietThisTransaction } = await import("./quiet.js");
    const migrate = async () => {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await quietThisTransaction(client);
        await client.query(sql);
        await client.query("commit");
      } finally {
        client.release();
      }
    };
    // A fresh start: nothing staged for this user, and no horizon moves.
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
    await migrate();
    expect(await horizonOf()).toBeNull();
    // A first load that ran on a build with staging only: its trigger staged every insert, and it ended
    // the load.
    const conn = await makeConn("plaid", { loaded: false, createdDaysAgo: 3 });
    await account(conn, "p-acct-0901", "0901", "credit", null);
    for (let i = 0; i < 20; i++) await txn(conn, `p-901-${i}`, "p-acct-0901", `-${i + 1}.13`, i * 10 + 1);
    await pool.query(
      `insert into change_log_stage (user_id, connection_id, object, row_id, source_object_id, op, served_before, served_after, fields, seen_at)
       select user_id, connection_id, 'transaction', id, source_object_id, 'insert', null::boolean, true, null::jsonb, now() - interval '2 days'
         from finance_transactions where connection_id = $1
       union all
       select user_id, connection_id, 'account', id, source_object_id, 'insert', null::boolean, true, null::jsonb, now() - interval '2 days'
         from finance_accounts where connection_id = $1`,
      [conn],
    );
    await pool.query(`update change_log_load set loaded = true where connection_id = $1`, [conn]);
    expect(await stagedCount()).toBe(21);
    await migrate();
    expect(await stagedCount()).toBe(0);
    // It held some real news too, which is lost: a reader from before is told "too old" for finance.
    expect(await horizonOf()).not.toBeNull();
    await reconcile(); // the first finance sync after the upgrade
    expect(await told()).toEqual([]);
    expect(await told("account")).toEqual([]);
    await txn(conn, "p-901-new", "p-acct-0901", "-2.00", 0); // and what comes after it is news
    await reconcile();
    expect(await told()).toEqual(["appeared p-901-new"]);
  });
});
