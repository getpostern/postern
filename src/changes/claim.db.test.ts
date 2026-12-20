// Claims (src/changes/claim.ts) against a real Postgres — gated on DATABASE_URL (the ADR-0015 guard forces
// it to a *_test database). Each test names, in its comment, the mutation that turned it red.
//
// The writes go through the REAL paths: syncConnection with a registered fake connector (the runner's
// batched upsert and tombstone), withDeclaredClaim, and plain SQL on one pooled connection for the leak.
// Every connection states its first-load fact in its own setup: `loaded` is planted, so its writes are
// news unless something silences them. All data is invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import type { Connector, RawRecord, SyncPolicy } from "../connectors/types.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-00000000c1a1";
const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 3600, freshnessToleranceSec: 3600, supportsIncremental: true };
const DECLARED: SyncPolicy = {
  ...POLL,
  claims: { contact: { appeared: "an invented re-read of a contact already reported", removed: "an invented re-id" } },
};

let pool: typeof import("../db.js").pool;

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  await pool.query(`insert into users (id, label) values ($1, 'claim-test') on conflict (id) do nothing`, [USER]);
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from connectors where user_id = $1`, [USER]);
  await pool.query(`delete from provider_credentials where user_id = $1`, [USER]);
  await pool.query(`delete from change_log_stage where user_id = $1`, [USER]);
  await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
  await pool.end();
});

let credSeq = 0;
/** A fresh credential + connector whose first load is OVER (`loaded` planted): its writes are news. */
async function loadedConn(sector: string, provider: string): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, $2, 'static_token', $3) returning id`,
    [USER, provider, `claim-item-${process.pid}-${++credSeq}`],
  );
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, last_synced_at)
     values ($1, $2, $3, $4, 'active', now() - interval '1 minute') returning id`,
    [USER, cred.rows[0].id, sector, provider],
  );
  const id = conn.rows[0].id as string;
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [id]);
  return id;
}

async function entries(connectionId: string): Promise<Array<{ kind: string; soid: string; fields: Record<string, unknown> | null }>> {
  const r = await pool.query(
    `select kind, source_object_id as soid, fields from change_log where connection_id = $1 order by txid, seq`,
    [connectionId],
  );
  return r.rows;
}
const kinds = async (conn: string) => (await entries(conn)).map((e) => `${e.kind} ${e.soid}`);

const contact = (id: string, name: string, claim?: RawRecord["claim"]): RawRecord => ({
  object: "contact",
  externalId: id,
  raw: { name },
  ...(claim ? { claim } : {}),
});
const gone = (id: string, claim?: RawRecord["claim"]): RawRecord => ({
  object: "contact",
  externalId: id,
  deleted: true,
  raw: null,
  ...(claim ? { claim } : {}),
});

/** A fake contacts source on one connection: set the feed, then sync through the real runner. */
async function contactsSource(conn: string, provider: string, policy: SyncPolicy, sector = "contacts", object = "contact") {
  const { registerConnector, syncConnection } = await import("../sync/index.js");
  let feed: RawRecord[] = [];
  const connector: Connector = {
    provider,
    sector,
    objectType: object,
    policy,
    actions: [],
    async *sync() {
      for (const r of feed) yield r;
    },
    normalize: (rec) => ({ source_object_id: rec.externalId, display_name: (rec.raw as { name: string }).name }),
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
    sync: () => syncConnection(conn, { attempts: 1 }),
  };
}

async function liveNames(conn: string): Promise<Record<string, string | null>> {
  const r = await pool.query(
    `select source_object_id, display_name, deleted_at from contacts where connection_id = $1 order by source_object_id`,
    [conn],
  );
  return Object.fromEntries(r.rows.map((x) => [x.source_object_id, x.deleted_at ? null : x.display_name]));
}

describe.skipIf(!HAS_DB)("claims: each silences only the one kind it names", () => {
  // Mutations: the runner's flush ignores the claim (always the plain pool.query); the trigger's claim block removed.
  it("through the runner, an appearance claim silences that appearance and nothing beside it", async () => {
    const conn = await loadedConn("contacts", "claim_fake_appear");
    const src = await contactsSource(conn, "claim_fake_appear", DECLARED);
    src.set([contact("a", "Ada Example"), contact("b", "Bea Example", "appeared")]);
    expect((await src.sync()).ok).toBe(true);
    expect(await kinds(conn)).toEqual(["appeared a"]);
    expect(await liveNames(conn)).toEqual({ a: "Ada Example", b: "Bea Example" });
  });

  // Mutations: the runner's flush ignores the claim; addTombstone leaves the claim out of the batch.
  it("through the runner, a removal claim silences that removal", async () => {
    const conn = await loadedConn("contacts", "claim_fake_remove");
    const src = await contactsSource(conn, "claim_fake_remove", DECLARED);
    src.set([contact("a", "Ada Example"), contact("b", "Bea Example")]);
    await src.sync();
    src.set([gone("a"), gone("b", "removed")]);
    expect((await src.sync()).ok).toBe(true);
    expect(await kinds(conn)).toEqual(["appeared a", "appeared b", "removed a"]);
    expect(await liveNames(conn)).toEqual({ a: null, b: null });
  });

  // Test 1. Mutation: the trigger reads the appearance claim for `changed` too.
  it("under the appearance claim, a moved field still records changed", async () => {
    const conn = await loadedConn("contacts", "claim_fake_changed");
    const src = await contactsSource(conn, "claim_fake_changed", DECLARED);
    src.set([contact("a", "Ada Example")]);
    await src.sync();
    src.set([contact("a", "Ada Lovelace-Example", "appeared")]);
    expect((await src.sync()).ok).toBe(true);
    const e = await entries(conn);
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed"]);
    expect(e[1].fields).toEqual({ display_name: ["Ada Example", "Ada Lovelace-Example"] });
  });

  // Mutation: the trigger reads the appearance claim for `returned` too.
  it("under the appearance claim, a record that comes back still records returned", async () => {
    const conn = await loadedConn("contacts", "claim_fake_returned");
    const src = await contactsSource(conn, "claim_fake_returned", DECLARED);
    src.set([contact("a", "Ada Example")]);
    await src.sync();
    src.set([gone("a")]);
    await src.sync();
    src.set([contact("a", "Ada Example", "appeared")]);
    expect((await src.sync()).ok).toBe(true);
    expect(await kinds(conn)).toEqual(["appeared a", "removed a", "returned a"]);
  });

  // Test 2. Mutation: the trigger's `removed` branch reads the appearance setting.
  it("under the appearance claim, a tombstone records removed", async () => {
    const { withClaimedTransaction } = await import("./claim.js");
    const conn = await loadedConn("contacts", "claim_sql_tomb");
    await pool.query(
      `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, 'a', 'Ada Example', '{}')`,
      [conn, USER],
    );
    await withClaimedTransaction(pool, ["appeared"], (c) =>
      c.query(`update contacts set deleted_at = now() where connection_id = $1 and source_object_id = 'a'`, [conn]),
    );
    expect(await kinds(conn)).toEqual(["appeared a", "removed a"]);
  });

  // Test 3. Mutation: the trigger's `appeared` branch reads the removal setting.
  it("under the removal claim, an insert records appeared", async () => {
    const { withClaimedTransaction } = await import("./claim.js");
    const conn = await loadedConn("contacts", "claim_sql_insert");
    await withClaimedTransaction(pool, ["removed"], (c) =>
      c.query(
        `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, 'a', 'Ada Example', '{}')`,
        [conn, USER],
      ),
    );
    expect(await kinds(conn)).toEqual(["appeared a"]);
  });

  // Mutations: addUpsert / addTombstone leave the claim out of the batch key.
  it("a run that mixes claimed and unclaimed records keeps them apart and in order", async () => {
    const conn = await loadedConn("contacts", "claim_fake_mixed");
    const src = await contactsSource(conn, "claim_fake_mixed", DECLARED);
    src.set([
      contact("a", "Ada Example"),
      contact("b", "Bea Example", "appeared"),
      contact("c", "Cy Example"),
      contact("b", "Bea Example-Moved"), // the same record again, unclaimed, with a real change
    ]);
    expect((await src.sync()).ok).toBe(true);
    expect(await kinds(conn)).toEqual(["appeared a", "appeared c", "changed b"]);
    expect(await liveNames(conn)).toEqual({ a: "Ada Example", b: "Bea Example-Moved", c: "Cy Example" });
    src.set([gone("a"), gone("b", "removed"), gone("c")]);
    expect((await src.sync()).ok).toBe(true);
    expect((await kinds(conn)).slice(3)).toEqual(["removed a", "removed c"]);
  });
});

describe.skipIf(!HAS_DB)("claims: bound to their own transaction", () => {
  // Test 4. Mutation: the trigger honours any non-empty claim value (drop the `= pg_current_xact_id()` check).
  it("a claim left by an ended transaction, or set for the session, silences nothing on the same pooled connection", async () => {
    const { withClaimedTransaction, CLAIM_SETTINGS } = await import("./claim.js");
    const conn = await loadedConn("contacts", "claim_sql_leak");
    const one = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 }); // every query: the SAME connection
    const insert = (q: pg.Pool | pg.PoolClient, id: string) =>
      q.query(
        `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, $3, 'Someone Example', '{}')`,
        [conn, USER, id],
      );
    const tomb = (q: pg.Pool | pg.PoolClient, id: string) =>
      q.query(`update contacts set deleted_at = now() where connection_id = $1 and source_object_id = $2`, [conn, id]);
    try {
      // A claimed transaction, which also leaves a SESSION-level value bound to itself (mistake 1).
      await withClaimedTransaction(one, ["appeared", "removed"], async (c) => {
        await insert(c, "quiet-1");
        for (const k of ["appeared", "removed"] as const) {
          await c.query(`select set_config($1, pg_current_xact_id()::text, false)`, [CLAIM_SETTINGS[k]]);
        }
      });
      expect(await kinds(conn)).toEqual([]);
      // The next writes on the same connection: recorded.
      await insert(one, "loud-1");
      await tomb(one, "loud-1");
      // Mistake 2: a session-level value set outside any claimed transaction. Mistake 3: a plain SET.
      await one.query(`select set_config($1, pg_current_xact_id()::text, false)`, [CLAIM_SETTINGS.appeared]);
      await insert(one, "loud-2");
      await one.query(`set postern.changes_claim_removed = 'on'`);
      await tomb(one, "loud-2");
      expect(await kinds(conn)).toEqual(["appeared loud-1", "removed loud-1", "appeared loud-2", "removed loud-2"]);
    } finally {
      await one.end();
    }
  });
});

describe.skipIf(!HAS_DB)("claims: only a declared claim may be made", () => {
  // Test 5. Mutation: applyRecords skips claimRefusal.
  it("an undeclared claim fails the run, and its record is not written", async () => {
    const conn = await loadedConn("contacts", "claim_fake_undeclared");
    const src = await contactsSource(conn, "claim_fake_undeclared", POLL);
    src.set([contact("a", "Ada Example", "appeared")]);
    const r = await src.sync();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not declared/);
    expect(await liveNames(conn)).toEqual({});
  });

  // Mutation: claimRefusal accepts an empty reason.
  it("a claim declared with an empty reason fails the run", async () => {
    const conn = await loadedConn("contacts", "claim_fake_empty");
    const src = await contactsSource(conn, "claim_fake_empty", { ...POLL, claims: { contact: { appeared: "  " } } });
    src.set([contact("a", "Ada Example", "appeared")]);
    expect((await src.sync()).ok).toBe(false);
    expect(await liveNames(conn)).toEqual({});
  });

  // Mutation: claimRefusal skips the live/deletion match.
  it("a live record that claims a removal fails the run", async () => {
    const conn = await loadedConn("contacts", "claim_fake_mismatch");
    const src = await contactsSource(conn, "claim_fake_mismatch", DECLARED);
    src.set([contact("a", "Ada Example", "removed")]);
    const r = await src.sync();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/cannot claim/);
    expect(await liveNames(conn)).toEqual({});
  });

  // Mutation: claimRefusal skips the staged (finance) refusal.
  it("a claim on a staged (finance) object fails the run", async () => {
    const conn = await loadedConn("finance", "claim_fake_finance");
    const src = await contactsSource(
      conn,
      "claim_fake_finance",
      { ...POLL, claims: { transaction: { removed: "an invented bridge re-id" } } },
      "finance",
      "transaction",
    );
    src.set([{ object: "transaction", externalId: "t-1", deleted: true, raw: null, claim: "removed" }]);
    const r = await src.sync();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/staged/);
  });

  // Mutation: withDeclaredClaim skips the check.
  it("withDeclaredClaim refuses an undeclared claim before it writes, and silences a declared one", async () => {
    const { withDeclaredClaim } = await import("./claim.js");
    const conn = await loadedConn("contacts", "claim_sql_helper");
    const insert = (id: string) => (c: pg.PoolClient) =>
      c.query(
        `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, $3, 'Dee Example', '{}')`,
        [conn, USER, id],
      );
    await expect(withDeclaredClaim(pool, { policy: POLL, key: "contacts", kinds: ["appeared"] }, insert("refused"))).rejects.toThrow(
      /not declared/,
    );
    expect(await liveNames(conn)).toEqual({});
    await withDeclaredClaim(pool, { policy: DECLARED, key: "contacts", kinds: ["appeared"] }, insert("claimed"));
    expect(await liveNames(conn)).toEqual({ claimed: "Dee Example" });
    expect(await kinds(conn)).toEqual([]);
  });
});
