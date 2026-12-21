// Claims (src/changes/claim.ts) against a real Postgres — gated on DATABASE_URL (the ADR-0015 guard forces
// it to a *_test database). Each test names, in its comment, the mutation that turned it red.
//
// The writes go through the REAL paths: syncConnection with a registered fake connector (the runner's
// batched upsert and tombstone), writeClaimed, and plain SQL on one pooled connection for the leak.
// Every connection states its first-load fact in its own setup: `loaded` and the start of watching are
// planted, so its writes are news unless something silences them. All data is invented.

import { createHash } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import type { Connector, RawRecord, SyncContext, SyncPolicy } from "../connectors/types.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-00000000c1a1";
const USER2 = "00000000-0000-0000-0000-00000000c1a2";
const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 3600, freshnessToleranceSec: 3600, supportsIncremental: true };
const DECLARED: SyncPolicy = {
  ...POLL,
  claims: { contact: { appeared: "an invented re-read of a contact already reported", removed: "an invented re-id" } },
};
const writer = (provider: string, policy: SyncPolicy = DECLARED) => ({ provider, policy });

let pool: typeof import("../db.js").pool;

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  for (const u of [USER, USER2]) {
    await pool.query(`insert into users (id, label) values ($1, 'claim-test') on conflict (id) do nothing`, [u]);
  }
});

afterAll(async () => {
  if (!HAS_DB) return;
  for (const u of [USER, USER2]) {
    await pool.query(`delete from connectors where user_id = $1`, [u]);
    await pool.query(`delete from provider_credentials where user_id = $1`, [u]);
    await pool.query(`delete from change_log_stage where user_id = $1`, [u]);
    await pool.query(`delete from change_log_horizon where user_id = $1`, [u]);
  }
  await pool.end();
});

let credSeq = 0;
/**
 * A fresh credential + connector. Load fact, stated: `loaded` (default true: its writes are news) and the
 * start of watching (`watchedDaysAgo`, default 300; null = a row that never stored one). `createdDaysAgo`
 * is the connection's creation, which the 7-day history rule reads.
 */
async function conn(
  sector: string,
  provider: string,
  o: { user?: string; loaded?: boolean; watchedDaysAgo?: number | null; createdDaysAgo?: number } = {},
): Promise<string> {
  const user = o.user ?? USER;
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, $2, 'static_token', $3) returning id`,
    [user, provider, `claim-item-${process.pid}-${++credSeq}`],
  );
  const c = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, last_synced_at, created_at)
     values ($1, $2, $3, $4, 'active', now() - interval '1 minute', now() - make_interval(days => $5)) returning id`,
    [user, cred.rows[0].id, sector, provider, o.createdDaysAgo ?? 400],
  );
  const id = c.rows[0].id as string;
  const watched = o.watchedDaysAgo === undefined ? 300 : o.watchedDaysAgo;
  await pool.query(
    `insert into change_log_load (connection_id, loaded, watching_since)
     values ($1, $2, case when $3::int is null then null else now() - make_interval(days => $3::int) end)`,
    [id, o.loaded ?? true, watched],
  );
  return id;
}

async function entries(connectionId: string): Promise<Array<{ kind: string; soid: string; fields: Record<string, unknown> | null; txid: string }>> {
  const r = await pool.query(
    `select kind, source_object_id as soid, fields, txid::text as txid from change_log where connection_id = $1 order by txid, seq`,
    [connectionId],
  );
  return r.rows;
}
const kinds = async (c: string) => (await entries(c)).map((e) => `${e.kind} ${e.soid}`);

const contact = (id: string, name: string, claim?: RawRecord["claim"]): RawRecord => ({
  object: "contact",
  externalId: id,
  raw: { name },
  ...(claim ? { claim } : {}),
});
const gone = (id: string, claim?: unknown): RawRecord => ({
  object: "contact",
  externalId: id,
  deleted: true,
  raw: null,
  ...(claim ? { claim: claim as RawRecord["claim"] } : {}),
});

/** A fake source on one connection: set the feed, then sync through the real runner. */
async function source(c: string, provider: string, policy: SyncPolicy, sector = "contacts", object = "contact") {
  const { registerConnector, syncConnection } = await import("../sync/index.js");
  let feed: RawRecord[] = [];
  let seen: SyncContext | undefined;
  const connector: Connector = {
    provider,
    sector,
    objectType: object,
    policy,
    actions: [],
    async *sync(ctx) {
      seen = ctx;
      for (const r of feed) yield r;
    },
    normalize: (rec) =>
      object === "calendar_event"
        ? { source_object_id: rec.externalId, summary: (rec.raw as { s: string }).s, starts_at: (rec.raw as { at: string }).at }
        : object === "workout"
          ? { source_object_id: rec.externalId, sport: (rec.raw as { s: string }).s, started_at: (rec.raw as { at: string }).at }
          : { source_object_id: rec.externalId, display_name: (rec.raw as { name: string }).name },
    strongKeys: () => ({}),
    async execute() {
      return { ok: true };
    },
  };
  registerConnector(connector);
  return {
    set(records: RawRecord[]) {
      feed = records;
    },
    sync: () => syncConnection(c, { attempts: 1 }),
    ctx: () => seen,
  };
}

async function liveNames(c: string): Promise<Record<string, string | null>> {
  const r = await pool.query(
    `select source_object_id, display_name, deleted_at from contacts where connection_id = $1 order by source_object_id`,
    [c],
  );
  return Object.fromEntries(r.rows.map((x) => [x.source_object_id, x.deleted_at ? null : x.display_name]));
}
const insertContact = (c: string, id: string, name = "Someone Example") => ({
  sql: `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, $3, $4, '{}')`,
  values: [c, USER, id, name],
});

describe.skipIf(!HAS_DB)("claims: each silences only the one kind it names", () => {
  // Mutations: the runner's flush ignores the claim (always the plain pool.query); the trigger's claim block removed.
  it("through the runner, an appearance claim silences that appearance and nothing beside it", async () => {
    const c = await conn("contacts", "claim_fake_appear");
    const src = await source(c, "claim_fake_appear", DECLARED);
    src.set([contact("a", "Ada Example"), contact("b", "Bea Example", "appeared")]);
    expect((await src.sync()).ok).toBe(true);
    expect(await kinds(c)).toEqual(["appeared a"]);
    expect(await liveNames(c)).toEqual({ a: "Ada Example", b: "Bea Example" });
  });

  // Mutations: the runner's flush ignores the claim; addTombstone leaves the claimed soid out.
  it("through the runner, a removal claim silences that removal", async () => {
    const c = await conn("contacts", "claim_fake_remove");
    const src = await source(c, "claim_fake_remove", DECLARED);
    src.set([contact("a", "Ada Example"), contact("b", "Bea Example")]);
    await src.sync();
    src.set([gone("a"), gone("b", "removed")]);
    expect((await src.sync()).ok).toBe(true);
    expect(await kinds(c)).toEqual(["appeared a", "appeared b", "removed a"]);
    expect(await liveNames(c)).toEqual({ a: null, b: null });
  });

  // Mutation: the trigger reads the appearance claim for `changed` too.
  it("under the appearance claim, a moved field still records changed", async () => {
    const c = await conn("contacts", "claim_fake_changed");
    const src = await source(c, "claim_fake_changed", DECLARED);
    src.set([contact("a", "Ada Example")]);
    await src.sync();
    src.set([contact("a", "Ada Lovelace-Example", "appeared")]);
    expect((await src.sync()).ok).toBe(true);
    const e = await entries(c);
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed"]);
    expect(e[1].fields).toEqual({ display_name: ["Ada Example", "Ada Lovelace-Example"] });
  });

  // Mutation: the trigger reads the appearance claim for `returned` too.
  it("under the appearance claim, a record that comes back still records returned", async () => {
    const c = await conn("contacts", "claim_fake_returned");
    const src = await source(c, "claim_fake_returned", DECLARED);
    src.set([contact("a", "Ada Example")]);
    await src.sync();
    src.set([gone("a")]);
    await src.sync();
    src.set([contact("a", "Ada Example", "appeared")]);
    expect((await src.sync()).ok).toBe(true);
    expect(await kinds(c)).toEqual(["appeared a", "removed a", "returned a"]);
  });

  // Mutation: the trigger's `removed` branch reads the appearance setting.
  it("an appearance claim on a row that is tombstoned records removed", async () => {
    const { writeClaimed } = await import("./claim.js");
    const c = await conn("contacts", "claim_sql_tomb");
    await pool.query(insertContact(c, "a").sql, insertContact(c, "a").values);
    await writeClaimed(pool, writer("claim_sql_tomb"), { kind: "appeared", table: "contacts", connectionId: c, sourceObjectIds: ["a"] }, {
      sql: `update contacts set deleted_at = now() where connection_id = $1 and source_object_id = $2`,
      values: [c, "a"],
    });
    expect(await kinds(c)).toEqual(["appeared a", "removed a"]);
  });

  // Mutation: the trigger's `appeared` branch reads the removal setting.
  it("a removal claim on a row that is inserted records appeared", async () => {
    const { writeClaimed } = await import("./claim.js");
    const c = await conn("contacts", "claim_sql_insert");
    await writeClaimed(pool, writer("claim_sql_insert"), { kind: "removed", table: "contacts", connectionId: c, sourceObjectIds: ["a"] }, insertContact(c, "a"));
    expect(await kinds(c)).toEqual(["appeared a"]);
  });

  // Mutations: a claim splits the batch again; a soid's later claimed write wins over an unclaimed one
  // before it; a later unclaimed write does not take the soid out of the claimed set.
  it("a run that mixes claimed and unclaimed records writes them in one statement; one unclaimed write of a record is recorded", async () => {
    const c = await conn("contacts", "claim_fake_mixed");
    const src = await source(c, "claim_fake_mixed", DECLARED);
    src.set([
      contact("a", "Ada Example"),
      contact("b", "Bea Example", "appeared"),
      contact("c", "Cy Example"),
      contact("b", "Bea Example-Moved"), // the same record again, unclaimed: in doubt, recorded
      contact("d", "Dee Example"),
      contact("d", "Dee Example", "appeared"), // an unclaimed write first: still recorded
      contact("e", "Eve Example", "appeared"),
      contact("e", "Eve Example-Moved", "appeared"), // claimed every time: quiet
    ]);
    expect((await src.sync()).ok).toBe(true);
    const e = await entries(c);
    expect(e.map((x) => `${x.kind} ${x.soid}`)).toEqual(["appeared a", "appeared b", "appeared c", "appeared d"]);
    expect(new Set(e.map((x) => x.txid)).size).toBe(1);
    expect(await liveNames(c)).toEqual({ a: "Ada Example", b: "Bea Example-Moved", c: "Cy Example", d: "Dee Example", e: "Eve Example-Moved" });
    src.set([gone("a"), gone("b", "removed"), gone("c"), gone("d", "removed"), gone("d")]);
    expect((await src.sync()).ok).toBe(true);
    // One statement tombstones several rows, and Postgres visits them in the plan's order, not the
    // list's: the entries of one statement are compared as a set.
    expect((await kinds(c)).slice(4).sort()).toEqual(["removed a", "removed c", "removed d"]);
  });
});

describe.skipIf(!HAS_DB)("claims: one write of one record, never a transaction", () => {
  // The reviewer's M3 shape. Mutations: the trigger drops the row-id check (any row of the stamped table
  // and connection); drops the connection; drops the table.
  it("a claim names its rows: another record, another connection, another table and another user are recorded", async () => {
    const { writeClaimed } = await import("./claim.js");
    const c = await conn("contacts", "claim_sql_m3");
    const twin = await conn("contacts", "claim_sql_m3_twin");
    const other = await conn("calendar", "claim_sql_m3_cal", { user: USER2 });
    await writeClaimed(pool, writer("claim_sql_m3"), { kind: "appeared", table: "contacts", connectionId: c, sourceObjectIds: ["declared"] }, {
      sql: `with other_user as (
              insert into calendar_events (connection_id, user_id, source_object_id, summary, starts_at, raw)
              values ($3, $4, 'declared', 'Invented', now() + interval '1 day', '{}') returning 1
            ), same_soid_other_connection as (
              insert into contacts (connection_id, user_id, source_object_id, display_name, raw)
              values ($5, $2, 'declared', 'Twin Example', '{}') returning 1
            ), same_soid_same_connection_other_table as (
              insert into calendar_events (connection_id, user_id, source_object_id, summary, starts_at, raw)
              values ($1, $2, 'declared', 'Invented', now() + interval '2 days', '{}') returning 1
            )
            insert into contacts (connection_id, user_id, source_object_id, display_name, raw)
            values ($1, $2, 'declared', 'Dee Example', '{}'), ($1, $2, 'beside', 'Bee Example', '{}')`,
      values: [c, USER, other, USER2, twin],
    });
    const own = await pool.query(
      `select kind || ' ' || object || ' ' || source_object_id as e from change_log where connection_id = $1 order by 1`,
      [c],
    );
    expect(own.rows.map((r) => r.e)).toEqual(["appeared calendar_event declared", "appeared contact beside"]);
    expect(await kinds(twin)).toEqual(["appeared declared"]);
    expect(await kinds(other)).toEqual(["appeared declared"]);
  });

  // Mutation: writeClaimed sends its statement through the simple protocol (several commands allowed).
  it("writeClaimed runs exactly one statement: a second command is refused and nothing is written", async () => {
    const { writeClaimed } = await import("./claim.js");
    const c = await conn("contacts", "claim_sql_one");
    const row = (id: string) =>
      `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ('${c}', '${USER}', '${id}', 'Invented', '{}')`;
    await expect(
      writeClaimed(pool, writer("claim_sql_one"), { kind: "appeared", table: "contacts", connectionId: c, sourceObjectIds: ["x"] }, {
        sql: `${row("x")}; ${row("y")}`,
        values: [],
      }),
    ).rejects.toThrow(/multiple commands/);
    expect(await liveNames(c)).toEqual({});
  });

  // Mutation: writeClaimed skips the declaration check.
  it("writeClaimed refuses an undeclared claim, or Home Assistant's, before it writes", async () => {
    const { writeClaimed } = await import("./claim.js");
    const c = await conn("contacts", "claim_sql_helper");
    const claim = { kind: "appeared" as const, table: "contacts", connectionId: c, sourceObjectIds: ["refused"] };
    await expect(writeClaimed(pool, writer("claim_sql_helper", POLL), claim, insertContact(c, "refused"))).rejects.toThrow(/not declared/);
    await expect(writeClaimed(pool, writer("home_assistant"), claim, insertContact(c, "refused"))).rejects.toThrow(/refused for 'home_assistant'/);
    expect(await liveNames(c)).toEqual({});
  });

  // Mutation: the batcher accepts a claim from a writer that declared none (a self-managed writer).
  it("a write buffer with no declared writer refuses any claim before it buffers", async () => {
    const { IngestBatcher } = await import("../sync/runner.js");
    const c = await conn("contacts", "claim_sql_nowriter");
    const b = new IngestBatcher(c, 10);
    await expect(
      b.addUpsert("contacts", { connection_id: c, user_id: USER, source_object_id: "z", display_name: "Zed Example", raw: {} }, null, "appeared"),
    ).rejects.toThrow(/declares no claims/);
    await b.flush();
    expect(await liveNames(c)).toEqual({});
  });
});

describe.skipIf(!HAS_DB)("claims: bound to their own transaction", () => {
  // Mutation: the trigger drops the transaction id from the stamp's head (any stamp left on the session).
  it("a stamp left by an ended transaction, or set for the session, silences nothing on the same pooled connection", async () => {
    const { CLAIM_SETTINGS } = await import("./claim.js");
    const c = await conn("contacts", "claim_sql_leak");
    const name = (id: string) => createHash("sha256").update(id, "utf8").digest("hex");
    const tail = ` contacts ${c} ,${["quiet-1", "loud-1", "loud-2"].map((id) => `${name(id)},`).join("")}`;
    const one = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 }); // every query: the SAME connection
    const ins = (q: pg.Pool | pg.PoolClient, id: string) => q.query(insertContact(c, id).sql, insertContact(c, id).values);
    const tomb = (q: pg.Pool | pg.PoolClient, id: string) =>
      q.query(`update contacts set deleted_at = now() where connection_id = $1 and source_object_id = $2`, [c, id]);
    try {
      // Mistake 1: a stamp set for the SESSION inside a transaction. It holds there, and only there.
      const t = await one.connect();
      try {
        await t.query("begin");
        for (const k of ["appeared", "removed"] as const) {
          await t.query(`select set_config($1, pg_current_xact_id()::text || $2, false)`, [CLAIM_SETTINGS[k], tail]);
        }
        await ins(t, "quiet-1");
        await t.query("commit");
      } finally {
        t.release();
      }
      expect(await kinds(c)).toEqual([]);
      await ins(one, "loud-1");
      await tomb(one, "loud-1");
      // Mistake 2: a session-level stamp set outside any transaction. Mistake 3: a plain SET.
      await one.query(`select set_config($1, pg_current_xact_id()::text || $2, false)`, [CLAIM_SETTINGS.appeared, tail]);
      await ins(one, "loud-2");
      await one.query(`set postern.changes_claim_removed = 'on'`);
      await tomb(one, "loud-2");
      expect(await kinds(c)).toEqual(["appeared loud-1", "removed loud-1", "appeared loud-2", "removed loud-2"]);
    } finally {
      await one.end();
    }
  });
});

// A claim refusal is Postern's own (a connector's declaration broken), not a sentence about the source:
// since small-debts item 3 (review B3) the run records the fixed sentence and the refusal's reason goes to
// the log, so each cell reads its reason there.
let internalLog: import("../test-support/internal-log.js").InternalLog | null = null;
beforeAll(async () => {
  internalLog = (await import("../test-support/internal-log.js")).captureInternalLog();
});
afterAll(() => internalLog?.stop());
function expectInternal(r: { error?: string }, reason: RegExp): void {
  expect(r.error).toBe("internal error: something failed inside Postern. Tell the person who runs Postern; its log has the detail.");
  expect(internalLog!.last()).toMatch(reason);
}

describe.skipIf(!HAS_DB)("claims: only a declared claim may be made", () => {
  // Mutation: the batcher skips claimRefusal.
  it("an undeclared claim fails the run, and its record is not written", async () => {
    const c = await conn("contacts", "claim_fake_undeclared");
    const src = await source(c, "claim_fake_undeclared", POLL);
    src.set([contact("a", "Ada Example", "appeared")]);
    const r = await src.sync();
    expect(r.ok).toBe(false);
    expectInternal(r, /not declared/);
    expect(await liveNames(c)).toEqual({});
  });

  // Mutation: claimRefusal accepts an empty reason.
  it("a claim declared with an empty reason fails the run", async () => {
    const c = await conn("contacts", "claim_fake_empty");
    const src = await source(c, "claim_fake_empty", { ...POLL, claims: { contact: { appeared: "  " } } });
    src.set([contact("a", "Ada Example", "appeared")]);
    expect((await src.sync()).ok).toBe(false);
    expect(await liveNames(c)).toEqual({});
  });

  // Mutation: claimRefusal skips the live/deletion match for a live record.
  it("a live record that claims a removal fails the run", async () => {
    const c = await conn("contacts", "claim_fake_mismatch");
    const src = await source(c, "claim_fake_mismatch", DECLARED);
    src.set([contact("a", "Ada Example", "removed")]);
    const r = await src.sync();
    expect(r.ok).toBe(false);
    expectInternal(r, /cannot claim/);
    expect(await liveNames(c)).toEqual({});
  });

  // R7. Mutation: claimRefusal skips the live/deletion match for a deletion.
  it("a deletion that claims an appearance fails the run, and the record stays live", async () => {
    const c = await conn("contacts", "claim_fake_r7");
    const src = await source(c, "claim_fake_r7", DECLARED);
    src.set([contact("a", "Ada Example")]);
    expect((await src.sync()).ok).toBe(true);
    src.set([gone("a", "appeared")]);
    const r = await src.sync();
    expect(r.ok).toBe(false);
    expectInternal(r, /deletion record of 'contact' cannot claim 'appeared'/);
    expect(await liveNames(c)).toEqual({ a: "Ada Example" });
    expect(await kinds(c)).toEqual(["appeared a"]);
  });

  // Mutation: claimRefusal skips the staged (finance) refusal.
  it("a claim on a staged (finance) object fails the run", async () => {
    const c = await conn("finance", "claim_fake_finance");
    const src = await source(c, "claim_fake_finance", { ...POLL, claims: { transaction: { removed: "an invented bridge re-id" } } }, "finance", "transaction");
    src.set([{ object: "transaction", externalId: "t-1", deleted: true, raw: null, claim: "removed" }]);
    const r = await src.sync();
    expect(r.ok).toBe(false);
    expectInternal(r, /staged/);
  });
});

describe.skipIf(!HAS_DB)("claims: a page of mixed claims costs what an unclaimed page costs", () => {
  // Mutation: a change of claim flushes the batch (the first build: about 500 transactions for this page).
  it("500 records, every second one claimed: three statements of up to 200 rows, 250 entries", async () => {
    const c = await conn("contacts", "claim_fake_page");
    const src = await source(c, "claim_fake_page", DECLARED);
    src.set(Array.from({ length: 500 }, (_, i) => contact(`p${i}`, `Person ${i}`, i % 2 ? "appeared" : undefined)));
    expect((await src.sync()).ok).toBe(true);
    const e = await entries(c);
    expect(e.length).toBe(250);
    expect(e.every((x) => Number(x.soid.slice(1)) % 2 === 0)).toBe(true);
    expect(new Set(e.map((x) => x.txid)).size).toBe(3);
  }, 60_000);
});

describe.skipIf(!HAS_DB)("claims: the 7-day history rule belongs to a writer that declared no claim", () => {
  // On an object that still has a history date (the calendar object has none since the calendars claim).
  const event = (id: string, daysFromNow: number, claim?: RawRecord["claim"]): RawRecord => ({
    object: "workout",
    externalId: id,
    raw: { s: `Invented ${id}`, at: new Date(Date.now() + daysFromNow * 86_400_000).toISOString() },
    ...(claim ? { claim } : {}),
  });
  const OWNER: SyncPolicy = { ...POLL, claims: { workout: { appeared: "an invented window move" } } };

  // Mutations: the batcher stamps only a batch that claims a row; the trigger keeps the rule under a stamp.
  it("a workout logged today for a date 10 days back, on a connection made yesterday: recorded for a claimant, hidden for others", async () => {
    const owner = await conn("health", "claim_fake_cal_owner", { createdDaysAgo: 1, watchedDaysAgo: 1 });
    const plain = await conn("health", "claim_fake_cal_plain", { createdDaysAgo: 1, watchedDaysAgo: 1 });
    const a = await source(owner, "claim_fake_cal_owner", OWNER, "health", "workout");
    const b = await source(plain, "claim_fake_cal_plain", POLL, "health", "workout");
    a.set([event("past-10", -10), event("past-10-claimed", -10, "appeared")]);
    b.set([event("past-10", -10)]);
    expect((await a.sync()).ok).toBe(true);
    expect((await b.sync()).ok).toBe(true);
    expect(await kinds(owner)).toEqual(["appeared past-10"]);
    expect(await kinds(plain)).toEqual([]);
  });
});

describe.skipIf(!HAS_DB)("claims: the start of watching", () => {
  // Mutations: finishFullRead does not keep it; resetFirstLoad does not clear it; no fall-back to the
  // connection's creation; the runner does not hand it to the connector.
  it("is the start of the read that ended the first load; an erase clears it; the next first load sets it again", async () => {
    const { startFullRead, finishFullRead, resetFirstLoad } = await import("./first-load.js");
    const c = await conn("contacts", "claim_fake_watch", { loaded: false, watchedDaysAgo: null });
    const src = await source(c, "claim_fake_watch", DECLARED);
    const first = await startFullRead(pool, c);
    expect(first.watchingSince).toBeNull();
    await finishFullRead(pool, first);
    expect((await startFullRead(pool, c)).watchingSince?.getTime()).toBe(first.startedAt.getTime());
    expect((await src.sync()).ok).toBe(true);
    expect(src.ctx()?.watchingSince?.getTime()).toBe(first.startedAt.getTime());

    await resetFirstLoad(pool, USER, { kind: "connection", connectionId: c, sector: "contacts" });
    expect((await startFullRead(pool, c)).watchingSince).toBeNull();
    expect((await src.sync()).ok).toBe(true); // the first load after the erase
    expect(src.ctx()?.watchingSince ?? null).toBeNull();
    const after = await startFullRead(pool, c);
    expect(after.watchingSince!.getTime()).toBeGreaterThan(first.startedAt.getTime());
    expect((await src.sync()).ok).toBe(true);
    expect(src.ctx()?.watchingSince?.getTime()).toBe(after.watchingSince!.getTime());

    // A loaded row that never stored it reads as the connection's creation: earlier, so fewer claims.
    const legacy = await conn("contacts", "claim_fake_watch_legacy", { watchedDaysAgo: null, createdDaysAgo: 42 });
    const made = await pool.query(`select created_at from connectors where id = $1`, [legacy]);
    expect((await startFullRead(pool, legacy)).watchingSince?.getTime()).toBe((made.rows[0].created_at as Date).getTime());
  });
});
