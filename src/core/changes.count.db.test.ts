// countChanges (a wake-up's count, ADR 0046) against a real Postgres — gated on DATABASE_URL (a *_test
// database). THE PROPERTY: a wake-up counts exactly what get_changes returns to the same key from
// `data.from` up to its `cursor` — the count, the kinds, the sectors and the record types — also under a
// held-back read, a too-old position, a reset, a sector taken away, and the read's budget of examined
// entries. Entries come from real writes through the capture triggers, except where a test needs a prune
// or 70,000 entries it cannot make otherwise; those plant entries, and say so. Each test has its own
// invented user. All data is invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { AuthContext } from "../auth/index.js";
import type { ChangeOut, ChangesCount, CountChangesParams } from "./changes.js";

const HAS_DB = !!process.env.DATABASE_URL;

let pool: typeof import("../db.js").pool;
let changes: typeof import("./changes.js");
let position: typeof import("../changes/position.js");
const made: string[] = [];

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  changes = await import("./changes.js");
  position = await import("../changes/position.js");
});

afterAll(async () => {
  if (!HAS_DB) return;
  for (const u of made) {
    await pool.query(`delete from change_log where user_id = $1`, [u]); // by its index, before the cascade would scan for it
    await pool.query(`delete from connectors where user_id = $1`, [u]);
    await pool.query(`delete from provider_credentials where user_id = $1`, [u]);
    await pool.query(`delete from change_log_horizon where user_id = $1`, [u]);
    await pool.query(`delete from users where id = $1`, [u]);
  }
  await pool.end();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ctxFor = (userId: string, sectors: string[]): AuthContext => ({ userId, agentId: "count-test", grantedSectors: new Set(sectors) });

async function newUser(): Promise<string> {
  const id = randomUUID();
  made.push(id);
  await pool.query(`insert into users (id, label) values ($1, 'count-changes-test')`, [id]);
  return id;
}

/** A connection whose first load is over (the fact the record reads), so its writes are news. */
async function conn(userId: string, sector: string): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id) values ($1, 'count_test', 'static_token', $2) returning id`,
    [userId, randomUUID()],
  );
  const k = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, $3, 'count_test', 'active') returning id`,
    [userId, cred.rows[0].id, sector],
  );
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [k.rows[0].id]);
  return k.rows[0].id as string;
}

const addContact = async (u: string, c: string, name: string, q: { query: pg.Pool["query"] } = pool): Promise<string> =>
  (await q.query(
    `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, $3, $4, '{}') returning id`,
    [c, u, `contact-${randomUUID()}`, name],
  )).rows[0].id as string;
const renameContact = (id: string, name: string) => pool.query(`update contacts set display_name = $2 where id = $1`, [id, name]);
const addMail = async (u: string, c: string, subject: string): Promise<string> =>
  (await pool.query(
    `insert into mail_messages (connection_id, user_id, source_object_id, subject, received_at, raw) values ($1, $2, $3, $4, now(), '{}') returning id`,
    [c, u, `mail-${randomUUID()}`, subject],
  )).rows[0].id as string;
const addEvent = async (u: string, c: string, summary: string): Promise<string> =>
  (await pool.query(
    `insert into calendar_events (connection_id, user_id, source_object_id, summary, starts_at, raw) values ($1, $2, $3, $4, now() + interval '1 day', '{}') returning id`,
    [c, u, `event-${randomUUID()}`, summary],
  )).rows[0].id as string;

/** A "now" cursor past this user's own earlier writes (the gate is the cluster's; wait while it is held). */
async function startNow(ctx: AuthContext, params: CountChangesParams = {}): Promise<string> {
  const last = (await pool.query(`select max(txid)::text as t from change_log where user_id = $1`, [ctx.userId])).rows[0].t as string | null;
  const end = Date.now() + 10_000;
  for (;;) {
    const cursor = (await changes.countChanges(ctx, params)).cursor;
    if (last === null || BigInt(changes.decodeCursor(cursor)!.position.txid) > BigInt(last) || Date.now() > end) return cursor;
    await sleep(100);
  }
}

/** Count until the count stops growing (a write held open elsewhere on the cluster holds the gate). */
async function countSettled(ctx: AuthContext, params: CountChangesParams, expectAtLeast: number): Promise<ChangesCount> {
  const end = Date.now() + 15_000;
  for (;;) {
    const c = await changes.countChanges(ctx, params);
    if (c.count >= expectAtLeast || Date.now() > end) return c;
    await sleep(100);
  }
}

/**
 * Everything get_changes returns to `ctx` from `count.from` up to `count.cursor`: paged as an agent pages
 * (following `has_more`), then cut at the count's cursor by the entries' own positions.
 */
async function readRange(ctx: AuthContext, count: ChangesCount): Promise<ChangeOut[]> {
  const end = changes.decodeCursor(count.cursor)!.position;
  let cursor = count.from;
  const got: ChangeOut[] = [];
  for (let i = 0; i < 1_000; i++) {
    const a = await changes.getChanges(ctx, { cursor, limit: 500 });
    got.push(...a.changes);
    cursor = a.cursor;
    if (!a.has_more || position.comparePositions(changes.decodeCursor(cursor)!.position, end) >= 0) break;
  }
  if (got.length === 0) return got;
  const inRange = new Set(
    (await pool.query<{ change_id: string }>(
      `select change_id::text from change_log where change_id = any($1::uuid[]) and (txid, seq) <= ($2::xid8, $3::bigint)`,
      [got.map((g) => g.change_id), end.txid, end.seq],
    )).rows.map((r) => r.change_id),
  );
  return got.filter((g) => inRange.has(g.change_id));
}

/** THE EQUALITY: the count, the kinds, the sectors and the record types of the range, both ways. */
async function expectEqual(ctx: AuthContext, count: ChangesCount): Promise<ChangeOut[]> {
  const read = await readRange(ctx, count);
  const kinds: Record<string, number> = {};
  for (const r of read) kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
  expect(count.count).toBe(read.length);
  expect(count.kinds).toEqual(kinds);
  expect(count.sectors).toEqual([...new Set(read.map((r) => r.sector))].sort());
  expect(count.objects).toEqual([...new Set(read.map((r) => r.object).filter((o): o is string => o !== null))].sort());
  return read;
}

describe.skipIf(!HAS_DB)("a wake-up counts exactly what get_changes returns", () => {
  // Mutations: count every kind whatever the filter; drop the user scope from the walk; count past the
  // gate (no upper bound); start `from` at the count's own cursor; give `from` the cursor's wider filter.
  it("over three sectors and every kind, with and without a filter of sectors and kinds", async () => {
    const u = await newUser();
    const [cc, mc, ec] = [await conn(u, "contacts"), await conn(u, "mail"), await conn(u, "calendar")];
    const ctx = ctxFor(u, ["contacts", "mail", "calendar"]);
    const start = await startNow(ctx);
    const narrowStart = await startNow(ctx, { sectors: ["contacts", "mail"], kinds: ["appeared"] });
    const a = await addContact(u, cc, "Ada");
    await renameContact(a, "Ada B.");
    await addMail(u, mc, "invented subject 1");
    await addMail(u, mc, "invented subject 2");
    await addEvent(u, ec, "invented meeting");
    const all = await countSettled(ctx, { cursor: start }, 5);
    expect(all.count).toBe(5);
    expect(all.kinds).toEqual({ appeared: 4, changed: 1 });
    expect(all.objects).toEqual(["calendar", "contacts", "mail"]);
    await expectEqual(ctx, all);
    // Under the narrow cursor, and narrowing a wide cursor by the call (the `from` must carry the narrow filter).
    const narrowings: [string, CountChangesParams][] = [
      [narrowStart, {}],
      [start, { sectors: ["mail"] }],
      [start, { kinds: ["changed"] }],
    ];
    for (const [cursor, params] of narrowings) {
      const c = await changes.countChanges(ctx, { cursor, ...params });
      await expectEqual(ctx, c);
    }
    // Another user's changes never count.
    const other = await newUser();
    await addMail(other, await conn(other, "mail"), "not yours");
    expect((await changes.countChanges(ctx, { cursor: start })).count).toBe(5);
  });

  // Mutation: count above the gate (the held writer's later neighbours would be counted, then skipped).
  it("under a held-back read: both stop at the gate, and nothing is skipped when the hold ends", async () => {
    const u = await newUser();
    const cc = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const start = await startNow(ctx);
    const held = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await held.connect();
    await held.query("begin");
    await addContact(u, cc, "Held", held); // the lowest transaction id, committed last
    await addContact(u, cc, "After");
    const during = await changes.countChanges(ctx, { cursor: start });
    expect(during.count).toBe(0); // the gate is the held writer's id: nothing above it is counted
    await expectEqual(ctx, during);
    await held.query("commit");
    await held.end();
    const after = await countSettled(ctx, { cursor: during.cursor }, 2);
    expect(after.count).toBe(2);
    await expectEqual(ctx, after);
  });

  // Mutation: drop the told bookkeeping (the cursor would say too_old for ever); drop the horizon check.
  it("too old: both say so for the same sectors, and still count what is held", async () => {
    const u = await newUser();
    const cc = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const start = await startNow(ctx);
    await addContact(u, cc, "Kept");
    const s = changes.decodeCursor(start)!.position;
    // A prune the test cannot wait for: the horizon past the start position (planted), and far enough past
    // it that the count's own next cursor is still behind it, so only the `told` bookkeeping keeps the next
    // count from saying too_old again.
    await pool.query(
      `insert into change_log_horizon (user_id, sector, txid, seq, seen_at, moved_by) values ($1, 'contacts', $2::xid8, 1, now(), pg_current_xact_id())`,
      [u, (BigInt(s.txid) + 1_000_000n).toString()],
    );
    const c = await countSettled(ctx, { cursor: start }, 1);
    expect(c.status).toBe("too_old");
    expect(c.too_old).toEqual(["contacts"]);
    const first = await changes.getChanges(ctx, { cursor: c.from });
    expect(first.status).toBe("too_old");
    await expectEqual(ctx, c);
    // Said once: the count's cursor carries it (its position is still behind the horizon).
    expect(BigInt(changes.decodeCursor(c.cursor)!.position.txid)).toBeLessThan(BigInt(s.txid) + 1_000_000n);
    expect((await changes.countChanges(ctx, { cursor: c.cursor })).status).toBe("ok");
  });

  it("reset: a cursor from no record this store holds counts nothing, as the read answers reset", async () => {
    const u = await newUser();
    const ctx = ctxFor(u, ["contacts"]);
    const foreign = changes.encodeCursor({ position: { generation: randomUUID(), txid: "5", seq: "5" }, told: "0", filter: { sectors: "*", kinds: "*" } });
    const c = await changes.countChanges(ctx, { cursor: foreign });
    expect(c).toMatchObject({ status: "reset", truncated: true, count: 0 });
    expect((await changes.getChanges(ctx, { cursor: foreign })).status).toBe("reset");
    expect((await changes.countChanges(ctx, { cursor: "not a cursor" })).status).toBe("reset");
  });

  // Mutation: count the cursor's sectors instead of those granted now.
  it("a sector taken away mid-walk: both go on with the sectors still granted, and agree", async () => {
    const u = await newUser();
    const [cc, mc] = [await conn(u, "contacts"), await conn(u, "mail")];
    const both = ctxFor(u, ["contacts", "mail"]);
    const start = await startNow(both, { sectors: ["contacts", "mail"] });
    await addContact(u, cc, "Ada");
    await addMail(u, mc, "invented");
    await countSettled(both, { cursor: start }, 2);
    const narrowed = ctxFor(u, ["contacts"]);
    const c = await changes.countChanges(narrowed, { cursor: start });
    expect(c.count).toBe(1);
    expect(c.sectors).toEqual(["contacts"]);
    await expectEqual(narrowed, c);
    // A key with none of the cursor's sectors is refused, as the read refuses it.
    await expect(changes.countChanges(ctxFor(u, ["home"]), { cursor: start })).rejects.toThrow(/no longer granted/);
  });

  // Mutation: count past the budget (no limit on the window); move a full window's cursor to the gate.
  it("the read's budget: past 70,000 examined entries, more: true, a lower bound, and the same range both ways", async () => {
    const { CHANGE_BOUNDS } = await import("../changes/bounds.js");
    const budget = CHANGE_BOUNDS.readScanEntries;
    const u = await newUser();
    const cc = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const start = await startNow(ctx);
    // 70,000 entries are more than a test can write through the triggers: planted, in one transaction.
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind)
       select $1, $2, 'contacts', 'contact', case when g % 1000 = 0 then 'appeared' else 'changed' end
         from generate_series(1, $3::int) g`,
      [u, cc, budget + 500],
    );
    const all = await countSettled(ctx, { cursor: start }, budget);
    expect(all.more).toBe(true);
    expect(all.count).toBe(budget);
    await expectEqual(ctx, all);
    const rest = await changes.countChanges(ctx, { cursor: all.cursor });
    expect(rest).toMatchObject({ more: false, count: 500 });
    // With a filter that matches little, the window is still the budget of examined entries.
    const few = await changes.countChanges(ctx, { cursor: start, kinds: ["appeared"] });
    expect(few.more).toBe(true);
    expect(few.count).toBe(budget / 1000);
    await expectEqual(ctx, few);
  }, 60_000);
});
