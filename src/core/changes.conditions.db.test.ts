// Conditions on values (design note §15), against a real Postgres: run only through `npm run test:db` /
// `npm run test:db:file`. What matches, for each kind and each sector's main object, counted and read alike;
// what is refused before any SQL runs, in query's own words; what a condition can never reveal; positions
// that bind a condition; the record's own rules with a condition. All data is invented.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { AuthContext } from "../auth/index.js";
import type { ChangesCount, CountChangesParams } from "./changes.js";
import { capturing, examinedEveryPlan } from "../test-support/plans.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";

const HAS_DB = !!process.env.DATABASE_URL;

let pool: typeof import("../db.js").pool;
let changes: typeof import("./changes.js");
let reconcileFinance: typeof import("./finance-dedup.js").reconcileFinance;
const made: string[] = [];

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  changes = await import("./changes.js");
  ({ reconcileFinance } = await import("./finance-dedup.js"));
});

afterAll(async () => {
  if (!HAS_DB) return;
  for (const u of made) {
    await pool.query(`delete from change_log where user_id = $1`, [u]);
    await pool.query(`delete from change_log_stage where user_id = $1`, [u]);
    await pool.query(`delete from connectors where user_id = $1`, [u]);
    await pool.query(`delete from provider_credentials where user_id = $1`, [u]);
    await pool.query(`delete from change_log_horizon where user_id = $1`, [u]);
    await pool.query(`delete from users where id = $1`, [u]);
  }
  await assertNoOpenSessions(pool, "changes.conditions.db.test.ts");
  await pool.end();
}, 120_000);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ctxFor = (userId: string, sectors: string[]): AuthContext => ({ userId, agentId: "conditions-test", grantedSectors: new Set(sectors) });

async function newUser(): Promise<string> {
  const id = randomUUID();
  made.push(id);
  await pool.query(`insert into users (id, label) values ($1, 'conditions-test')`, [id]);
  return id;
}

async function conn(userId: string, sector: string, provider = "cond_test"): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id) values ($1, $2, 'static_token', $3) returning id`,
    [userId, provider, randomUUID()],
  );
  const k = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, created_at) values ($1, $2, $3, $4, 'active', now() - interval '400 days') returning id`,
    [userId, cred.rows[0].id, sector, provider],
  );
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [k.rows[0].id]);
  return k.rows[0].id as string;
}

/** A "now" cursor past this user's own earlier writes (the gate is the cluster's: ask until nothing waits). */
async function startNow(ctx: AuthContext, params: CountChangesParams = {}): Promise<string> {
  const end = Date.now() + 10_000;
  for (;;) {
    const cursor = (await changes.countChanges(ctx, params)).cursor;
    const waiting = await changes.countChanges(ctx, { ...params, cursor });
    if ((waiting.count === 0 && !waiting.more) || Date.now() > end) return cursor;
    await sleep(100);
  }
}

async function countSettled(ctx: AuthContext, params: CountChangesParams, atLeast: number): Promise<ChangesCount> {
  const end = Date.now() + 15_000;
  for (;;) {
    const c = await changes.countChanges(ctx, params);
    if (c.count >= atLeast || Date.now() > end) return c;
    await sleep(100);
  }
}

/** Every change get_changes returns from `cursor` with `params`, paged, until nothing is left. */
async function readAll(ctx: AuthContext, cursor: string, params: { object?: string; where?: Record<string, unknown> } = {}) {
  const got: { change_id: string; kind: string; record_id: string | null | undefined }[] = [];
  let c = cursor;
  for (let i = 0; i < 200; i++) {
    const a = await changes.getChanges(ctx, { cursor: c, limit: 500, ...params });
    got.push(...a.changes.map((x) => ({ change_id: x.change_id, kind: x.kind, record_id: x.record_id })));
    c = a.cursor;
    if (!a.has_more) break;
  }
  return got;
}

/** One table's record, written as a source would write it: appear, change, remove, return. */
interface Shape {
  key: string;
  sector: string;
  insert: (u: string, c: string, matching: boolean) => Promise<string>;
  change: (id: string) => Promise<unknown>;
  table: string;
  where: Record<string, unknown>;
}
const SHAPES: Shape[] = [
  {
    key: "mail",
    sector: "mail",
    table: "mail_messages",
    where: { from_address: "watched@example.test" },
    insert: async (u, c, m) =>
      (await pool.query(
        `insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, $3, 'invented', $4, now(), '{}') returning id`,
        [c, u, `m-${randomUUID()}`, m ? "watched@example.test" : "other@example.test"],
      )).rows[0].id,
    change: (id) => pool.query(`update mail_messages set is_read = true where id = $1`, [id]),
  },
  {
    key: "contacts",
    sector: "contacts",
    table: "contacts",
    where: { display_name: { contains: "Ada" } },
    insert: async (u, c, m) =>
      (await pool.query(`insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, $3, $4, '{}') returning id`, [c, u, `c-${randomUUID()}`, m ? "Ada One" : "Bo One"])).rows[0].id,
    change: (id) => pool.query(`update contacts set company = 'Example Works' where id = $1`, [id]),
  },
  {
    key: "calendar",
    sector: "calendar",
    table: "calendar_events",
    where: { summary: { contains: "Standup" }, all_day: false },
    insert: async (u, c, m) =>
      (await pool.query(
        `insert into calendar_events (connection_id, user_id, source_object_id, summary, starts_at, all_day, raw) values ($1, $2, $3, $4, now() + interval '1 day', false, '{}') returning id`,
        [c, u, `e-${randomUUID()}`, m ? "Team Standup" : "Lunch"],
      )).rows[0].id,
    change: (id) => pool.query(`update calendar_events set location = 'Room 2' where id = $1`, [id]),
  },
  {
    key: "home",
    sector: "home",
    table: "home_entities",
    where: { entity_id: "lock.front" },
    insert: async (u, c, m) => {
      const entity = m ? "lock.front" : `light.${randomUUID().slice(0, 6)}`;
      return (await pool.query(
        `insert into home_entities (connection_id, user_id, source_object_id, entity_id, domain, state, raw) values ($1, $2, $3, $3, $4, 'locked', '{}') returning id`,
        [c, u, entity, entity.split(".")[0]],
      )).rows[0].id;
    },
    change: (id) => pool.query(`update home_entities set state = 'unlocked' where id = $1`, [id]),
  },
];

describe.skipIf(!HAS_DB)("what matches: the record as it is now satisfies `where`, for every kind, counted and read alike", () => {
  for (const shape of SHAPES) {
    // Mutations: drop the condition from the read, from the count, or from the walk; judge the wrong row.
    it(`${shape.key}: appeared, changed, removed and returned of a matching record are told; of another record, none`, async () => {
      const u = await newUser();
      const c = await conn(u, shape.sector);
      const ctx = ctxFor(u, [shape.sector]);
      const cond = { object: shape.key, where: shape.where };
      const start = await startNow(ctx, cond);
      const plain = await startNow(ctx);
      const hit = await shape.insert(u, c, true);
      const miss = await shape.insert(u, c, false);
      await shape.change(hit);
      await shape.change(miss);
      for (const id of [hit, miss]) await pool.query(`update ${shape.table} set deleted_at = now() where id = $1`, [id]);
      for (const id of [hit, miss]) await pool.query(`update ${shape.table} set deleted_at = null where id = $1`, [id]);
      const all = await countSettled(ctx, { cursor: plain }, 8);
      expect(all.count, "without a condition, both records' eight changes").toBe(8);
      const counted = await countSettled(ctx, { cursor: start, ...cond }, 4);
      expect(counted.kinds).toEqual({ appeared: 1, changed: 1, removed: 1, returned: 1 });
      expect(counted.objects).toEqual([shape.key]);
      const read = await readAll(ctx, counted.from, cond);
      expect(read.map((x) => x.kind)).toEqual(["appeared", "changed", "removed", "returned"]);
      // The matcher's shared walk says the same: four matches past the start, of eight entries in its sector.
      const [examined] = await changes.examineChanges(u, [{ ctx, cursor: start, ...cond }]);
      expect(examined).toMatchObject({ status: "ok", matched: 4, seen: 8 });
      expect(new Set(read.map((x) => x.record_id))).toEqual(new Set([hit]));
      // The count's groups name the changes the read gives, to the change id.
      expect(counted.groups.flatMap((g) => [g.first, g.last]).every((id) => read.some((x) => x.change_id === id))).toBe(true);
      // The record moved out of the condition: what was told stays; its later changes are not told.
      const after = await startNow(ctx, cond);
      await pool.query(`update ${shape.table} set ${Object.keys(shape.where)[0]} = 'moved-away' where id = $1`, [hit]);
      await countSettled(ctx, { cursor: plain }, 9);
      expect((await changes.countChanges(ctx, { cursor: after, ...cond })).count).toBe(0);
    });
  }

  // Mutation: match finance against a row query does not serve (drop the shadowed predicate).
  it("finance: only records query serves; a row merged away is not judged; amounts by their sign", async () => {
    const u = await newUser();
    const c = await conn(u, "finance", "plaid");
    const ctx = ctxFor(u, ["finance"]);
    const cond = { object: "finance.transaction", where: { amount: { lt: -500 } } };
    const start = await startNow(ctx, cond);
    const txn = async (soid: string, amount: string) =>
      pool.query(
        `insert into finance_transactions (connection_id, user_id, source_object_id, account_source_id, posted_at, amount, currency, description, merchant, pending, raw)
         values ($1, $2, $3, 'acct-1', now() - interval '1 day', $4, 'USD', 'Example Shop', 'Example Shop', false, '{}')`,
        [c, u, soid, amount],
      );
    await pool.query(
      `insert into finance_accounts (connection_id, user_id, source_object_id, name, account_type, current_balance, currency, balance_at, institution_name, mask, raw)
       values ($1, $2, 'acct-1', 'Example Account', 'checking', '100.00', 'USD', now(), 'Example Bank', '0001', '{}')`,
      [c, u],
    );
    await txn("t-big", "-750.00");
    await txn("t-small", "-12.00");
    await txn("t-income", "900.00");
    await reconcileFinance(u);
    const counted = await countSettled(ctx, { cursor: start, ...cond }, 1);
    expect(counted.count).toBe(1);
    const read = await readAll(ctx, counted.from, cond);
    const big = (await pool.query(`select id from finance_transactions where user_id = $1 and source_object_id = 't-big'`, [u])).rows[0].id;
    expect(read.map((x) => x.record_id)).toEqual([big]);
    // The same record, no longer served (merged away): its entries are not judged by its row.
    const small = (await pool.query(`select id from finance_transactions where user_id = $1 and source_object_id = 't-small'`, [u])).rows[0].id;
    await pool.query(`update finance_transactions set shadowed_by_id = $2 where id = $1`, [big, small]);
    expect((await changes.countChanges(ctx, { cursor: start, ...cond })).count).toBe(0);
    await pool.query(`update finance_transactions set shadowed_by_id = null where id = $1`, [big]);
  });
});

describe.skipIf(!HAS_DB)("refused before any SQL runs, in query's own words", () => {
  // Mutations: skip the value's type check; skip the bound on where; let where name a column query hides.
  it("every way to reach SQL, another column or table, a function, a pattern, a huge or nested where, and every confusion of types", async () => {
    const u = await newUser();
    const ctx = ctxFor(u, ["mail", "finance", "home"]);
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, 1]));
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ where: { subject: "x" } }, /where needs object/],
      [{ object: "finance" }, /full object key/],
      [{ object: "finance.nope" }, /full object key/],
      [{ object: "mail; drop table users" }, /./],
      [{ object: "mail", where: { raw: "x" } }, /unknown field in where: raw/],
      [{ object: "mail", where: { user_id: randomUUID() } }, /unknown field in where: user_id/],
      [{ object: "mail", where: { deleted_at: null } }, /unknown field in where: deleted_at/],
      [{ object: "finance.transaction", where: { shadowed_by_id: null } }, /unknown field in where: shadowed_by_id/],
      [{ object: "mail", where: { connection_id: randomUUID() } }, /unknown field in where: connection_id/],
      [{ object: "mail", where: { 'subject" = subject or "1"="1': "x" } }, /unknown field in where/],
      [{ object: "mail", where: { "(select 1)": 1 } }, /unknown field in where/],
      [{ object: "mail", where: JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown> }, /unknown field in where: __proto__/],
      [{ object: "mail", where: { constructor: "x" } }, /unknown field in where: constructor/],
      [{ object: "mail", where: { subject: { like: "%" } } }, /unsupported operator: like/],
      [{ object: "mail", where: { subject: { regex: ".*" } } }, /unsupported operator: regex/],
      [{ object: "mail", where: { subject: { or: [] } } }, /unsupported operator: or/],
      [{ object: "mail", where: { subject: { lower: "x" } } }, /unsupported operator: lower/],
      [{ object: "mail", where: { subject: { in: Array.from({ length: 201 }, (_, i) => `s${i}`) } } }, /at most 200 elements/],
      [{ object: "mail", where: { subject: { in: [["nested"]] } } }, /scalar elements only/],
      [{ object: "mail", where: { subject: { eq: { nested: { deeper: 1 } } } } }, /"subject" takes a string; got an object/],
      [{ object: "mail", where: { subject: ["a"] } }, /bare array value/],
      [{ object: "mail", where: { subject: { contains: 5 } } }, /requires a string/],
      [{ object: "mail", where: { is_read: "yes" } }, /"is_read" takes true or false/],
      [{ object: "mail", where: { received_at: { gt: "yesterday" } } }, /takes an ISO time/],
      [{ object: "finance.transaction", where: { amount: { gt: "500 or 1=1" } } }, /"amount" takes a number/],
      [{ object: "finance.transaction", where: { amount: { gt: null } } }, /cannot take null/],
      [{ object: "finance.transaction", where: { amount: [1, 2] } }, /bare array value/],
      [{ object: "finance.transaction", where: { amount: { gt: true } } }, /"amount" takes a number/],
      [{ object: "finance.transaction", where: { id: "not-a-uuid" } }, /takes a uuid/],
      [{ object: "home", where: { state: { gt: 1, contains: 2 } } }, /requires a string/],
      [{ object: "mail", where: many }, /at most 16 fields/],
      [{ object: "mail", where: { subject: "x".repeat(2_100) } }, /at most 2048 characters/],
      [{ object: "mail", where: [] as unknown as Record<string, unknown> }, /where must be an object/],
      [{ object: "mail", where: "subject = 'x'" as unknown as Record<string, unknown> }, /where must be an object/],
    ];
    const connect = vi.spyOn(pool, "connect");
    const queryCalls = vi.spyOn(pool, "query");
    try {
      for (const [params, message] of cases) {
        for (const call of [() => changes.getChanges(ctx, params), () => changes.countChanges(ctx, params)]) {
          const err = await call().then(() => null, (e: unknown) => e);
          expect(err, JSON.stringify(params).slice(0, 80)).toBeInstanceOf(Error);
          expect((err as Error).message, JSON.stringify(params).slice(0, 80)).toMatch(message);
        }
      }
      expect(connect).not.toHaveBeenCalled(); // no statement was sent for any of them
      expect(queryCalls).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
      queryCalls.mockRestore();
    }
  });

  it("a `contains` is a literal substring: % and _ match only themselves", async () => {
    const u = await newUser();
    const c = await conn(u, "mail");
    const ctx = ctxFor(u, ["mail"]);
    const cond = { object: "mail", where: { subject: { contains: "50%_off" } } };
    const start = await startNow(ctx, cond);
    const plain = await startNow(ctx);
    for (const subject of ["get 50%_off today", "get 50 percent off", "50x off"]) {
      await pool.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, received_at, raw) values ($1, $2, $3, $4, now(), '{}')`, [c, u, `m-${randomUUID()}`, subject]);
    }
    await countSettled(ctx, { cursor: plain }, 3);
    expect((await changes.countChanges(ctx, { cursor: start, ...cond })).count).toBe(1);
  });
});

describe.skipIf(!HAS_DB)("a condition never reveals what the key may not read", () => {
  // Mutations: drop the object's permission check; drop the user scope of the record.
  it("a key without the sector, a sector taken away, another user's rows, and changes elsewhere that change nothing", async () => {
    const u = await newUser();
    const other = await newUser();
    const [mc, cc] = [await conn(u, "mail"), await conn(u, "contacts")];
    const oc = await conn(other, "mail");
    const cond = { object: "mail", where: { from_address: "watched@example.test" } };
    // Without the sector: refused as the read refuses it, before any SQL.
    await expect(changes.countChanges(ctxFor(u, ["contacts"]), cond)).rejects.toMatchObject({ name: "AccessDenied" });
    const ctx = ctxFor(u, ["mail", "contacts"]);
    const start = await startNow(ctx, cond);
    // Another user's matching mail, with the same ids in its row fields: never counted.
    await pool.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, 'shared-soid', 'x', 'watched@example.test', now(), '{}')`, [oc, other]);
    await pool.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, 'shared-soid', 'x', 'watched@example.test', now(), '{}')`, [mc, u]);
    const first = await countSettled(ctx, { cursor: start, ...cond }, 1);
    expect(first.count).toBe(1);
    // A thousand changes in another sector: the same answer, and the same entries examined, under every plan.
    const reads = (q: string) => q.includes("change_log l");
    const before = await capturing(pool, () => changes.countChanges(ctx, { cursor: start, ...cond }), reads);
    const examinedBefore = (await examinedEveryPlan(pool, before.sent)).most;
    await pool.query(`insert into contacts (connection_id, user_id, source_object_id, display_name, raw) select $1, $2, 'c-' || g || '-' || gen_random_uuid(), 'Invented', '{}' from generate_series(1, 1000) g`, [cc, u]);
    await pool.query("analyze change_log");
    const after = await capturing(pool, () => changes.countChanges(ctx, { cursor: start, ...cond }), reads);
    expect(after.out.count).toBe(1);
    const every = await examinedEveryPlan(pool, after.sent);
    expect(every.most).toBe(examinedBefore);
    for (const c of every.conds) expect(c).toMatch(/\bsector = /);
    // The sector taken away: the conditioned cursor is refused for this key, as the read refuses it.
    await expect(changes.countChanges(ctxFor(u, ["contacts"]), { cursor: first.cursor, ...cond })).rejects.toMatchObject({ name: "AccessDenied" });
    // And given back: it goes on from where it was.
    expect((await changes.countChanges(ctx, { cursor: first.cursor, ...cond })).count).toBe(0);
  });
});

describe.skipIf(!HAS_DB)("positions bind a condition: narrow, never widen", () => {
  // Mutations: let a conditioned cursor be read without its condition, or with another; drop the flag.
  it("a conditioned cursor is 112 characters and needs its own condition; an unconditioned one keeps its form and may be narrowed", async () => {
    const u = await newUser();
    const mc = await conn(u, "mail");
    const ctx = ctxFor(u, ["mail", "contacts"]);
    const cond = { object: "mail", where: { from_address: "watched@example.test" } };
    const plain = await startNow(ctx);
    expect(plain).toHaveLength(changes.CURSOR_CHARS);
    const narrowed = await changes.getChanges(ctx, { cursor: plain, ...cond });
    expect(narrowed.cursor).toHaveLength(changes.CONDITION_CURSOR_CHARS);
    expect(changes.CONDITION_CURSOR_CHARS).toBeLessThanOrEqual(changes.MAX_CURSOR_CHARS);
    const bound = narrowed.cursor;
    await expect(changes.getChanges(ctx, { cursor: bound })).rejects.toThrow(/made for a condition/);
    await expect(changes.getChanges(ctx, { cursor: bound, object: "mail", where: { from_address: "other@example.test" } })).rejects.toThrow(/another condition/);
    await expect(changes.getChanges(ctx, { cursor: bound, object: "contacts" })).rejects.toThrow(/another condition/);
    // The same condition, written with its keys in another order, is the same condition.
    const same = { object: "mail", where: { subject: { contains: "a", neq: "b" }, from_address: "watched@example.test" } };
    const swapped = { object: "mail", where: { from_address: "watched@example.test", subject: { neq: "b", contains: "a" } } };
    const c1 = (await changes.getChanges(ctx, { cursor: plain, ...same })).cursor;
    await expect(changes.getChanges(ctx, { cursor: c1, ...swapped })).resolves.toBeTruthy();
    // Narrower kinds under it are fine.
    await expect(changes.getChanges(ctx, { cursor: bound, ...cond, kinds: ["appeared"] })).resolves.toBeTruthy();
    // A wider read from the unconditioned start still sees every entry (no skip across cursors).
    await pool.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, $3, 'x', 'someone@example.test', now(), '{}')`, [mc, u, `m-${randomUUID()}`]);
    await countSettled(ctx, { cursor: plain }, 1);
    expect((await readAll(ctx, plain)).length).toBe(1);
    expect((await readAll(ctx, bound, cond)).length).toBe(0);
  });
});

describe.skipIf(!HAS_DB)("the record's own rules hold with a condition", () => {
  it("a held-open write, the budget (`more`), too old, and an erase", async () => {
    const u = await newUser();
    const mc = await conn(u, "mail");
    const ctx = ctxFor(u, ["mail"]);
    const cond = { object: "mail", where: { from_address: "watched@example.test" } };
    const start = await startNow(ctx, cond);
    const addMail = (q: { query: pg.Pool["query"] } = pool) =>
      q.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, $3, 'x', 'watched@example.test', now(), '{}')`, [mc, u, `m-${randomUUID()}`]);
    // Held open: the count stops at the gate; nothing is skipped when it commits.
    const held = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await held.connect();
    let during: ChangesCount;
    try {
      await held.query("begin");
      await addMail(held);
      await addMail();
      during = await changes.countChanges(ctx, { cursor: start, ...cond });
      expect(during.count).toBe(0);
    } finally {
      await held.query("commit").catch(() => {});
      await held.end();
    }
    expect((await countSettled(ctx, { cursor: during.cursor, ...cond }, 2)).count).toBe(2);
    // Held back is said only for an entry this question would give: behind an open write, a change that does
    // not match is held for the read without the condition, and not for the one with it.
    const s1 = await startNow(ctx, cond);
    const p1 = await startNow(ctx);
    const hold = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await hold.connect();
    try {
      await hold.query("begin");
      await hold.query("select pg_current_xact_id()");
      await pool.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, $3, 'x', 'someone@example.test', now(), '{}')`, [mc, u, `m-${randomUUID()}`]);
      expect((await changes.getChanges(ctx, { cursor: p1 })).held_back).toBe(true);
      expect((await changes.getChanges(ctx, { cursor: s1, ...cond })).held_back).toBe(false);
    } finally {
      await hold.query("rollback").catch(() => {});
      await hold.end();
    }
    // The budget: past it, `more`, and the count is a lower bound that the read agrees with.
    const { CHANGE_BOUNDS } = await import("../changes/bounds.js");
    const b = CHANGE_BOUNDS as { readScanEntries: number };
    const was = b.readScanEntries;
    const s2 = await startNow(ctx, cond);
    for (let i = 0; i < 5; i++) await addMail();
    await countSettled(ctxFor(u, ["mail"]), { cursor: await startNow(ctx) }, 0);
    b.readScanEntries = 3;
    try {
      const c = await changes.countChanges(ctx, { cursor: s2, ...cond });
      expect(c.more).toBe(true);
      expect(c.count).toBe(3);
      const page = await changes.getChanges(ctx, { cursor: c.from, ...cond });
      expect(page.changes.length).toBeLessThanOrEqual(3);
      expect(page.has_more).toBe(true);
    } finally {
      b.readScanEntries = was;
    }
    // Too old: said for the condition's sector, and what is held is still counted.
    const s3 = await startNow(ctx, cond);
    await addMail();
    await pool.query(
      `insert into change_log_horizon (user_id, sector, txid, seq, seen_at, moved_by)
       values ($1, 'mail', (pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000000)::text::xid8, 1, now(), pg_current_xact_id())
       on conflict (user_id, sector) do update set txid = excluded.txid, moved_by = excluded.moved_by`,
      [u],
    );
    const old = await countSettled(ctx, { cursor: s3, ...cond }, 1);
    expect(old.status).toBe("too_old");
    expect((await changes.getChanges(ctx, { cursor: old.from, ...cond })).status).toBe("too_old");
    // An erase: what was erased is not counted.
    const { forgetChanges } = await import("../changes/forget.js");
    const s4 = await startNow(ctx, cond);
    await addMail();
    await countSettled(ctx, { cursor: s4, ...cond }, 1);
    await forgetChanges(pool, u, { kind: "connection", connectionId: mc, sector: "mail" });
    expect((await changes.countChanges(ctx, { cursor: s4, ...cond })).count).toBe(0);
  }, 60_000);
});
