// countChanges (a wake-up's count, ADR 0046) against a real Postgres — gated on DATABASE_URL (a *_test
// database). THE PROPERTY: a wake-up counts exactly what get_changes returns to the same key from
// `data.from` up to its `cursor` — the count, the kinds, the sectors and the record types — also under a
// held-back read, a too-old position, a reset, a sector taken away, and the read's budget of examined
// entries. Entries come from real writes through the capture triggers, except where a test needs a prune
// or 70,000 entries it cannot make otherwise; those plant entries, and say so. Each test has its own
// invented user. All data is invented. Every cursor is opaque text from the core here: the tests never read
// one, build one, or compare two by their parts.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { AuthContext } from "../auth/index.js";
import type { ChangeOut, ChangesCount, CountChangesParams } from "./changes.js";
import { capturing, examinedEveryPlan } from "../test-support/plans.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";

const HAS_DB = !!process.env.DATABASE_URL;

let pool: typeof import("../db.js").pool;
let changes: typeof import("./changes.js");
const made: string[] = [];

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  changes = await import("./changes.js");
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
  await assertNoOpenSessions(pool, "changes.count.db.test.ts");
  await pool.end();
}, 120_000);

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

/**
 * A "now" cursor past this user's own earlier writes. "Now" is the gate, the cluster's: while a write that
 * began before those writes is still open anywhere, a "now" cursor is behind them. So ask until a count from
 * the cursor finds nothing waiting for this user.
 */
async function startNow(ctx: AuthContext, params: CountChangesParams = {}): Promise<string> {
  const end = Date.now() + 10_000;
  for (;;) {
    const cursor = (await changes.countChanges(ctx, params)).cursor;
    const waiting = await changes.countChanges(ctx, { ...params, cursor });
    if ((waiting.count === 0 && !waiting.more) || Date.now() > end) return cursor;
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

/** Every change get_changes returns to `ctx` from `cursor`, paged as an agent pages, until nothing is left. */
async function readAll(ctx: AuthContext, cursor: string): Promise<ChangeOut[]> {
  const got: ChangeOut[] = [];
  let c = cursor;
  for (let i = 0; i < 1_000; i++) {
    const a = await changes.getChanges(ctx, { cursor: c, limit: 500 });
    got.push(...a.changes);
    c = a.cursor;
    if (!a.has_more) break;
  }
  return got;
}

/**
 * Everything get_changes returns to `ctx` between `count.from` and `count.cursor`, with no look inside a
 * cursor: what a read from `from` returns that a read from `cursor` does not (nothing is written meanwhile).
 */
async function readRange(ctx: AuthContext, count: ChangesCount): Promise<ChangeOut[]> {
  const after = new Set((await readAll(ctx, count.cursor)).map((c) => c.change_id));
  return (await readAll(ctx, count.from)).filter((c) => !after.has(c.change_id));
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
  // Each group's first and last change are the first and the last the read returns for it, in its order.
  const ends = new Map<string, { first: string; last: string }>();
  for (const r of read) {
    const k = `${r.sector}/${r.object}/${r.kind}`;
    const had = ends.get(k);
    ends.set(k, { first: had?.first ?? r.change_id, last: r.change_id });
  }
  expect(new Map(count.groups.map((g) => [`${g.sector}/${g.object}/${g.kind}`, { first: g.first, last: g.last }]))).toEqual(ends);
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
    let during: ChangesCount;
    try {
      await held.query("begin");
      await addContact(u, cc, "Held", held); // the lowest transaction id, committed last
      await addContact(u, cc, "After");
      during = await changes.countChanges(ctx, { cursor: start });
      expect(during.count).toBe(0); // the gate is the held writer's id: nothing above it is counted
      await expectEqual(ctx, during);
    } finally {
      await held.query("commit").catch(() => {}); // never left open: it would hold every other test's gate
      await held.end();
    }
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
    // A prune the test cannot wait for: a horizon planted far past every position this cluster has handed
    // out (read from the cluster, not from a cursor), so the count's own next cursor is still behind it and
    // only the `told` bookkeeping keeps the next count from saying too_old again.
    await pool.query(
      `insert into change_log_horizon (user_id, sector, txid, seq, seen_at, moved_by)
       values ($1, 'contacts', (pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000000)::text::xid8, 1, now(), pg_current_xact_id())`,
      [u],
    );
    const c = await countSettled(ctx, { cursor: start }, 1);
    expect(c.status).toBe("too_old");
    expect(c.too_old).toEqual(["contacts"]);
    const first = await changes.getChanges(ctx, { cursor: c.from });
    expect(first.status).toBe("too_old");
    await expectEqual(ctx, c);
    // Said once: the count's cursor carries it (and is still behind the horizon, which is far ahead).
    expect((await changes.countChanges(ctx, { cursor: c.cursor })).status).toBe("ok");
  });

  it("reset: text that is no cursor this store gave counts nothing, as the read answers reset", async () => {
    const u = await newUser();
    const ctx = ctxFor(u, ["contacts"]);
    for (const text of ["not a cursor", "x".repeat(600)]) {
      const c = await changes.countChanges(ctx, { cursor: text });
      expect(c).toMatchObject({ status: "reset", truncated: true, count: 0 });
      expect((await changes.getChanges(ctx, { cursor: text })).status).toBe("reset");
    }
  });

  // Mutation: weigh `too_old` over every recorded sector in place of those granted now.
  it("too old is weighed only over sectors granted now: a prune in a sector the key cannot read is not told", async () => {
    const u = await newUser();
    const cc = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const start = await startNow(ctx);
    await addContact(u, cc, "Ada");
    await pool.query(
      `insert into change_log_horizon (user_id, sector, txid, seq, seen_at, moved_by)
       values ($1, 'mail', (pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000000)::text::xid8, 1, now(), pg_current_xact_id())`,
      [u],
    );
    const c = await countSettled(ctx, { cursor: start }, 1);
    expect(c.status).toBe("ok");
    expect(c.too_old).toBeUndefined();
    await expectEqual(ctx, c);
  });

  // Mutations: answer no for a cursor from another store; drop the user scope; drop the sector check.
  it("the cheap question: no when nothing was recorded past the cursor for this user and these sectors, yes when something was", async () => {
    const u = await newUser();
    const [cc, mc] = [await conn(u, "contacts"), await conn(u, "mail")];
    const ctx = ctxFor(u, ["contacts", "mail"]);
    const start = await startNow(ctx);
    expect(await changes.changesRecordedAfter(ctx, { cursor: start })).toBe(false);
    const other = await newUser();
    await addMail(other, await conn(other, "mail"), "not yours");
    expect(await changes.changesRecordedAfter(ctx, { cursor: start })).toBe(false);
    await addMail(u, mc, "invented");
    expect(await changes.changesRecordedAfter(ctx, { cursor: start })).toBe(true);
    expect(await changes.changesRecordedAfter(ctx, { cursor: start, sectors: ["contacts"] })).toBe(false);
    await addContact(u, cc, "Ada");
    expect(await changes.changesRecordedAfter(ctx, { cursor: start, sectors: ["contacts"] })).toBe(true);
    expect(await changes.changesRecordedAfter(ctx, { cursor: "not a cursor" })).toBe(true); // the count then says reset
    await expect(changes.changesRecordedAfter(ctxFor(u, ["contacts"]), { cursor: start, sectors: ["mail"] })).rejects.toThrow(/access denied/);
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
    // A key with none of the cursor's sectors is refused, in the read's words, word for word.
    const counted = await changes.countChanges(ctxFor(u, ["home"]), { cursor: start }).then(() => null, (e: Error) => e);
    const read = await changes.getChanges(ctxFor(u, ["home"]), { cursor: start }).then(() => null, (e: Error) => e);
    expect(counted?.message).toMatch(/access denied/);
    expect(counted?.message).toBe(read?.message);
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

  // Mutation: the group's first and last change taken from the cursor (or from any counter) in place of the
  // range's own entries. One position never gives the same cursor text twice, so a wake-up's id cannot come
  // from a cursor; it comes from the groups, which are the same for one range every time.
  it("one range, counted twice from the same cursor: new cursor texts, the same groups to the change", async () => {
    const u = await newUser();
    const [cc, mc] = [await conn(u, "contacts"), await conn(u, "mail")];
    const ctx = ctxFor(u, ["contacts", "mail"]);
    const start = await startNow(ctx);
    await addContact(u, cc, "Ada");
    await addMail(u, mc, "invented 1");
    await addMail(u, mc, "invented 2");
    const a = await countSettled(ctx, { cursor: start }, 3);
    const b = await changes.countChanges(ctx, { cursor: start });
    expect(a.cursor).not.toBe(b.cursor); // sealed afresh: the text says nothing, not even "the same position"
    expect(a.from).not.toBe(b.from);
    expect(b.groups).toEqual(a.groups);
    await expectEqual(ctx, a);
  });

  // THE COUNT EXAMINES ONLY THE CALLER'S OWN READABLE ENTRIES (plan: "A position tells nothing about what the
  // caller may not read"), in the shape of the read's own test and with its instrument: every statement is
  // replayed with its joins forced each way, every scan of change_log must be bounded to this user AND one
  // sector by its index condition, and the most entries any plan examined must not change when other sectors
  // of the same user and another user hold far more (the read's own test uses the same numbers: a few
  // thousand interleaved entries are enough for any walk that is not bounded to show it, and keep the record
  // small). Mutations: the count walks every sector of the user and filters after; the cheap question asks
  // outside the walks' plan.
  it("the count, the cheap question and the matcher's walk examine the same entries beside 1,500 unreadable ones of another sector and 1,500 of another user, under every plan", async () => {
    const u = await newUser();
    const other = await newUser();
    const contacts = await conn(u, "contacts");
    const mail = await conn(u, "mail");
    const otherContacts = await conn(other, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const start = await startNow(ctx);
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select $1, $2, 'contacts', 'contact', case when g % 4 = 0 then 'changed' else 'appeared' end, now() from generate_series(1, 100) g`,
      [u, contacts],
    );
    const all = await countSettled(ctx, { cursor: start }, 100);
    expect(all.count).toBe(100);
    const atEnd = all.cursor;
    // Fresh statistics of a small record first: the case where a planner left to itself reads the whole table.
    await pool.query("analyze change_log");
    const reads = (q: string) => q.includes("change_log l");
    const shapes: Array<[string, () => Promise<unknown>]> = [
      ["a count of 100", () => changes.countChanges(ctx, { cursor: start })],
      ["a count under kinds", () => changes.countChanges(ctx, { cursor: start, kinds: ["changed"] })],
      ["a count with nothing new", () => changes.countChanges(ctx, { cursor: atEnd })],
      ["the cheap question, yes", () => changes.changesRecordedAfter(ctx, { cursor: start })],
      ["the cheap question, no", () => changes.changesRecordedAfter(ctx, { cursor: atEnd })],
      // The matcher's shared walk for saved requests (src/wake/matcher.ts): two requests of this key.
      ["the matcher's walk", () => changes.examineChanges(u, [{ ctx, cursor: start }, { ctx, cursor: start, kinds: ["changed"] }])],
      ["the matcher's walk with nothing new", () => changes.examineChanges(u, [{ ctx, cursor: atEnd }])],
    ];
    const examined = async () => {
      const out: number[] = [];
      for (const [label, call] of shapes) {
        const { sent } = await capturing(pool, call, reads);
        expect(sent.length, `${label}: no statement captured`).toBeGreaterThan(0);
        // Each runs under the walks' plan, whatever the statistics say on the day: the index probe is then
        // the only way in (a small table's statistics can make a planner left to itself read all of it).
        for (const [, , prelude] of sent) expect(prelude.join("; "), `${label}: not under the walks' plan`).toMatch(/enable_seqscan = off/);
        const every = await examinedEveryPlan(pool, sent);
        for (const cond of every.conds) {
          expect(cond, `${label}: a scan of change_log not bounded to one user and one sector`).toMatch(/\buser_id = /);
          expect(cond, `${label}: a scan of change_log not bounded to one user and one sector`).toMatch(/\bsector = /);
        }
        out.push(every.most);
      }
      return out;
    };
    const quiet = await examined();
    // The same user's mail and another user's contacts, interleaved with this key's own entries in the table:
    // first with the statistics from before (as after a bulk load), then with fresh ones.
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select case when g % 2 = 0 then $1::uuid else $3::uuid end, case when g % 2 = 0 then $2::uuid else $4::uuid end,
              case when g % 2 = 0 then 'mail' else 'contacts' end, case when g % 2 = 0 then 'message' else 'contact' end, 'changed', now()
         from generate_series(1, 3000) g`,
      [u, mail, other, otherContacts],
    );
    const stale = await examined();
    expect(stale, shapes.map(([l], i) => `${l}: ${quiet[i]} -> ${stale[i]}`).join("; ")).toEqual(quiet);
    await pool.query("analyze change_log");
    const busy = await examined();
    expect(busy, shapes.map(([l], i) => `${l}: ${quiet[i]} -> ${busy[i]}`).join("; ")).toEqual(quiet);
    // And the answers are the same answers: nothing of the others is counted.
    expect((await changes.countChanges(ctx, { cursor: start })).count).toBe(100);
    expect((await changes.examineChanges(u, [{ ctx, cursor: start }, { ctx, cursor: start, kinds: ["changed"] }])).map((e) => e.status === "ok" && e.matched)).toEqual([100, 25]);
    expect(await changes.changesRecordedAfter(ctx, { cursor: atEnd })).toBe(false);
  }, 60_000);
});

describe.skipIf(!HAS_DB)("the matcher's walk gives each request only its own", () => {
  // Mutations: drop the per-request sector filter of the walk; drop its kind filter; count entries at or
  // before the request's own position.
  it("one walk for several requests of a user: each counts only its sectors, its kinds and what is past its own position", async () => {
    const u = await newUser();
    const [cc, mc] = [await conn(u, "contacts"), await conn(u, "mail")];
    const ctx = ctxFor(u, ["contacts", "mail"]);
    const start = await startNow(ctx);
    await addMail(u, mc, "invented subject 1");
    const a = await addContact(u, cc, "Ada");
    const middle = (await countSettled(ctx, { cursor: start }, 2)).cursor;
    await renameContact(a, "Ada B.");
    await addMail(u, mc, "invented subject 2");
    await countSettled(ctx, { cursor: middle }, 2);
    const walk = await changes.examineChanges(u, [
      { ctx, cursor: start, sectors: ["mail"] },
      { ctx, cursor: start, sectors: ["contacts"] },
      { ctx, cursor: start, sectors: ["contacts"], kinds: ["changed"] },
      { ctx, cursor: middle, sectors: ["mail"] },
      { ctx, cursor: middle },
    ]);
    const got = walk.map((e) => (e.status === "ok" ? [e.matched, e.seen, e.passed] : e.status));
    expect(got).toEqual([
      [2, 2, 4],
      [2, 2, 4],
      [1, 2, 4],
      [1, 1, 2],
      [2, 2, 2],
    ]);
  });
});
