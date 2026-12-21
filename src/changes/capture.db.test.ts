// The record of changes (ADR 0042) against a real Postgres — gated on DATABASE_URL (the ADR-0015 guard
// forces it to a *_test database). Every property here was proved able to fail: each test was run against
// the mutation named in its comment and went red (the record is in docs/specs/know-what-changed.design.md).
//
// The writes go through the REAL paths: syncConnection with a registered fake connector (the runner's
// batched upsert, its tombstone, its sweep), ingestRecords (push), the Home Assistant connector's own
// statements, the finance dedup, erase and disconnect. Only the restore and prune scenarios plant rows by
// hand, because a restore cannot be run here (no pg_dump) and 30 days cannot pass.
//
// All data is invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import type { Connector, RawRecord, SyncPolicy } from "../connectors/types.js";
import type { AuthContext } from "../auth/index.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-00000000c4a6";
const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 3600, freshnessToleranceSec: 3600, supportsIncremental: true };

let pool: typeof import("../db.js").pool;
const ctx = (): AuthContext => ({
  userId: USER,
  agentId: "change-record-test",
  grantedSectors: new Set(["mail", "finance", "home", "health", "calendar", "contacts"]),
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from connectors where user_id = $1`, [USER]);
  await pool.query(`delete from provider_credentials where user_id = $1`, [USER]);
  await pool.query(`delete from change_log_stage where user_id = $1`, [USER]);
  await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
  await pool.end();
});

// ── helpers ────────────────────────────────────────────────────────────────────────────────────────

let credSeq = 0;
/**
 * A fresh credential + connector. `loaded` = its first load is over (so its writes are news): the
 * first-load fact is planted directly (src/changes/first-load.ts), and `last_synced_at` is set too only
 * so the row looks like a synced connection — the record never reads it.
 */
async function makeConn(
  sector: string,
  provider: string,
  opts: { loaded?: boolean; createdDaysAgo?: number } = {},
): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, $2, 'static_token', $3) returning id`,
    [USER, provider, `chg-item-${process.pid}-${++credSeq}`],
  );
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, created_at, last_synced_at)
     values ($1, $2, $3, $4, 'active', now() - make_interval(days => $5), $6) returning id`,
    [USER, cred.rows[0].id, sector, provider, opts.createdDaysAgo ?? 0, opts.loaded ? new Date(Date.now() - 60_000) : null],
  );
  const id = conn.rows[0].id as string;
  if (opts.loaded) await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [id]);
  return id;
}

interface Entry {
  kind: string;
  object: string | null;
  source_object_id: string | null;
  fields: Record<string, unknown> | null;
}
async function entries(connectionId: string): Promise<Entry[]> {
  const r = await pool.query<Entry>(
    `select kind, object, source_object_id, fields from change_log where connection_id = $1 order by txid, seq`,
    [connectionId],
  );
  return r.rows;
}
async function staged(connectionId: string): Promise<Array<Record<string, unknown>>> {
  const r = await pool.query(
    `select op, source_object_id, served_before, served_after, fields from change_log_stage
      where connection_id = $1 order by txid, seq`,
    [connectionId],
  );
  return r.rows;
}

/** A fake poll connector whose records are whatever `feed` holds at sync time. */
function fakeConnector(
  provider: string,
  sector: string,
  objectType: string,
  feed: () => RawRecord[],
  normalize: (raw: RawRecord) => Record<string, unknown>,
): Connector {
  return {
    provider,
    sector,
    objectType,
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

interface Mail {
  subject: string;
  received_at: string;
  is_read?: boolean;
}
const mailNormalize = (raw: RawRecord): Record<string, unknown> => {
  const m = raw.raw as Mail;
  return {
    source_object_id: raw.externalId,
    subject: m.subject,
    from_address: "someone@example.test",
    received_at: m.received_at,
    is_read: m.is_read ?? false,
    folder: "inbox",
  };
};
const mailRec = (id: string, m: Mail): RawRecord => ({ externalId: id, raw: m, cursor: `c-${id}` });
// One fixed clock for the whole file: a record re-sent later must carry the SAME instant, or the
// re-sync would (rightly) record a changed received_at.
const BASE = Date.now();
const ago = (days: number): string => new Date(BASE - days * 86_400_000).toISOString();

/** Register a fake mail provider for one connection; returns the feed to mutate and a sync function. */
async function mailSource(connectionId: string, provider: string) {
  const { registerConnector, syncConnection } = await import("../sync/index.js");
  let feed: RawRecord[] = [];
  registerConnector(fakeConnector(provider, "mail", "message", () => feed, mailNormalize));
  return {
    set(records: RawRecord[]) {
      feed = records;
    },
    async sync(batchRows?: number) {
      const r = await syncConnection(connectionId, { attempts: 1, batchRows });
      expect(r.ok, r.error).toBe(true);
    },
  };
}

// ── 1. Nothing different records nothing ────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: nothing different records nothing", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  // Mutation: the generated compare always says "differs" (IS DISTINCT FROM -> true).
  it("an identical re-sync records nothing", async () => {
    const conn = await makeConn("mail", "chg_mail_resync", { loaded: true });
    const src = await mailSource(conn, "chg_mail_resync");
    src.set([mailRec("m1", { subject: "Lunch on Friday", received_at: ago(1) }), mailRec("m2", { subject: "Invoice 1042", received_at: ago(2) })]);
    await src.sync();
    expect((await entries(conn)).map((e) => e.kind)).toEqual(["appeared", "appeared"]);
    await src.sync(); // the same records again, a full re-write of both rows
    await src.sync(1); // and again, one row per statement
    expect(await entries(conn)).toHaveLength(2);
  });

  // Mutations: compare always differs; `state_timestamp` removed from home's datesOnly.
  it("a Home Assistant restart snapshot records nothing, even when only last_changed moved", async () => {
    const { HomeAssistantConnector, buildCapabilityCache } = await import("../connectors/homeassistant.js");
    const conn = await makeConn("home", "home_assistant", { loaded: true });
    const states = (lastChanged: string) => [
      { entity_id: "light.hall", state: "on", attributes: { brightness: 120, friendly_name: "Hall" }, last_changed: lastChanged },
      { entity_id: "sensor.porch_temp", state: "4.5", attributes: { unit_of_measurement: "°C" }, last_changed: lastChanged },
    ];
    const ws = (s: unknown[]) => ({
      command: async (type: string) => (type === "get_states" ? s : type === "get_services" ? {} : []),
      close() {},
    });
    const ha = new HomeAssistantConnector();
    ha.registerConnection(conn, ws(states("2026-03-01T08:00:00Z")) as never, buildCapabilityCache({}, [], [], []), USER);
    await (ha as unknown as { onWsReconnect(id: string): Promise<void> }).onWsReconnect(conn);
    expect((await entries(conn)).map((e) => e.kind)).toEqual(["appeared", "appeared"]);

    // Postern restarts: the same snapshot. Then Home Assistant restarts: same states, new last_changed.
    await ha.stop(conn); // the process ends, and with it its hold on the connection's writes
    const ha2 = new HomeAssistantConnector();
    ha2.registerConnection(conn, ws(states("2026-03-01T08:00:00Z")) as never, buildCapabilityCache({}, [], [], []), USER);
    await (ha2 as unknown as { onWsReconnect(id: string): Promise<void> }).onWsReconnect(conn);
    await ha2.stop(conn);
    const ha3 = new HomeAssistantConnector();
    ha3.registerConnection(conn, ws(states("2026-03-02T09:30:00Z")) as never, buildCapabilityCache({}, [], [], []), USER);
    await (ha3 as unknown as { onWsReconnect(id: string): Promise<void> }).onWsReconnect(conn);
    expect(await entries(conn)).toHaveLength(2);
  });

  // Mutation: `balance_at` removed from finance.account's datesOnly.
  it("Plaid moving only balance_at records nothing; a real balance change carries balance_at with it", async () => {
    // Plaid's own normalizer (it stamps balance_at with the sync time), through the real runner, which
    // also runs the finance dedup after the sync, and the dedup publishes the stage. Only the transport
    // is fake. The connection's first load is over (loaded: true), so the account is news.
    const { PlaidConnector } = await import("../connectors/plaid.js");
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    const plaid = new PlaidConnector();
    const conn = await makeConn("finance", "chg_plaidlike", { loaded: true });
    let current = 120;
    registerConnector({
      ...fakeConnector("chg_plaidlike", "finance", "transaction", () => [
        {
          object: "account",
          externalId: "acc-1",
          cursor: "c",
          raw: { account_id: "acc-1", name: "Everyday", type: "depository", mask: "0011", balances: { current, iso_currency_code: "USD" } },
        },
      ], (rec) => plaid.normalize(rec) as unknown as Record<string, unknown>),
    });
    const sync = async () => {
      const r = await syncConnection(conn, { attempts: 1 });
      expect(r.ok, r.error).toBe(true);
    };
    await sync();
    expect((await entries(conn)).map((x) => x.kind)).toEqual(["appeared"]);
    expect(await staged(conn)).toEqual([]); // the dedup published it
    const at1 = await pool.query(`select balance_at from finance_accounts where connection_id = $1`, [conn]);
    await new Promise((r) => setTimeout(r, 20));
    await sync(); // same balance, new balance_at
    const at2 = await pool.query(`select balance_at from finance_accounts where connection_id = $1`, [conn]);
    expect(at2.rows[0].balance_at.getTime()).toBeGreaterThan(at1.rows[0].balance_at.getTime());
    expect((await entries(conn)).map((x) => x.kind)).toEqual(["appeared"]);
    current = 95.5;
    await sync();
    const e = await entries(conn);
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed"]);
    expect(Object.keys(e[1].fields as object).sort()).toEqual(["balance_at", "current_balance"]);
    expect((e[1].fields as Record<string, unknown[]>).current_balance).toEqual([120, 95.5]);
    expect(await staged(conn)).toEqual([]);
  });

  // Mutation: compare the values as text (`::text IS DISTINCT FROM`).
  it("values compare by type: key order, 1.0 and 1, two forms of one instant", async () => {
    const conn = await makeConn("home", "chg_home_values", { loaded: true });
    await pool.query(
      `insert into home_entities (connection_id, user_id, source_object_id, entity_id, domain, state, state_timestamp,
                                  attributes, raw)
       values ($1, $2, 'sensor.x', 'sensor.x', 'sensor', '1.0', '2026-05-01T10:00:00Z', '{"a": 1.0, "b": [1, 2]}', '{}')`,
      [conn, USER],
    );
    const hconn = await makeConn("health", "chg_health_values", { loaded: true });
    await pool.query(
      `insert into health_samples (connection_id, user_id, source_object_id, metric_type, value, unit, window_start, raw)
       values ($1, $2, 'hr:1', 'heart_rate', 61.0, 'bpm', '2026-05-01T10:00:00Z', '{}')`,
      [hconn, USER],
    );
    const before = (await entries(conn)).length + (await entries(hconn)).length;
    // The same values, written in other forms: key order, numeric scale, the instant in another offset.
    await pool.query(
      `update home_entities set attributes = '{"b": [1, 2], "a": 1}', state_timestamp = '2026-05-01T12:00:00+02:00'
        where connection_id = $1`,
      [conn],
    );
    await pool.query(
      `update health_samples set value = 61, window_start = '2026-05-01 05:00:00-05' where connection_id = $1`,
      [hconn],
    );
    expect((await entries(conn)).length + (await entries(hconn)).length).toBe(before);
  });

  // Mutation: the batcher's in-batch dedupe removed would throw; here: the entry must hold the stored row
  // as "before" and the LAST version as "after".
  it("one batch carrying the same record twice records one entry, stored row to last version", async () => {
    const { IngestBatcher } = await import("../sync/runner.js");
    const conn = await makeConn("mail", "chg_mail_twice", { loaded: true });
    const src = await mailSource(conn, "chg_mail_twice");
    src.set([mailRec("t1", { subject: "Draft agenda", received_at: ago(1) })]);
    await src.sync();
    const batcher = new IngestBatcher(conn, 50);
    for (const subject of ["Agenda v2", "Agenda v3"]) {
      await batcher.addUpsert(
        "mail_messages",
        { connection_id: conn, user_id: USER, source_object_id: "t1", subject, received_at: ago(1), folder: "inbox", raw: "{}", ingested_at: new Date(), deleted_at: null },
        null,
      );
    }
    await batcher.flush();
    const e = await entries(conn);
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed"]);
    expect(e[1].fields?.subject).toEqual(["Draft agenda", "Agenda v3"]);
  });

  // Mutation: raise maxValueBytes past the value.
  it("a value too large to copy is named, not copied", async () => {
    const conn = await makeConn("mail", "chg_mail_large", { loaded: true });
    const src = await mailSource(conn, "chg_mail_large");
    src.set([mailRec("big", { subject: "short", received_at: ago(1) })]);
    await src.sync();
    src.set([mailRec("big", { subject: "x".repeat(5000), received_at: ago(1) })]);
    await src.sync();
    const e = await entries(conn);
    expect(e[1].fields?.subject).toEqual(["short", { omitted: true, bytes: 5002 }]);
  });
});

// ── 2. Every write and remove path records ──────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: every write and remove path records", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  // Mutation: drop the trigger on mail_messages.
  it("runner: appeared, changed, removed (deletion record), returned", async () => {
    const conn = await makeConn("mail", "chg_mail_paths", { loaded: true });
    const src = await mailSource(conn, "chg_mail_paths");
    src.set([mailRec("p1", { subject: "Quarterly review", received_at: ago(1) })]);
    await src.sync();
    src.set([mailRec("p1", { subject: "Quarterly review", received_at: ago(1), is_read: true })]);
    await src.sync();
    src.set([{ externalId: "p1", raw: null, deleted: true }]);
    await src.sync();
    src.set([mailRec("p1", { subject: "Quarterly review", received_at: ago(1), is_read: true })]);
    await src.sync();
    const e = await entries(conn);
    expect(e.map((x) => x.kind)).toEqual(["appeared", "changed", "removed", "returned"]);
    expect(e[1].fields).toEqual({ is_read: [false, true] });
    expect(e[3].fields).toBeNull(); // it came back as it was
  });

  // Mutation: drop the trigger on mail_messages.
  it("snapshot sweep: removed, and the bring-back pass: returned", async () => {
    const { reconcileObjectSnapshot } = await import("../sync/runner.js");
    const conn = await makeConn("mail", "chg_mail_sweep", { loaded: true });
    const src = await mailSource(conn, "chg_mail_sweep");
    src.set([mailRec("s1", { subject: "Kept", received_at: ago(1) }), mailRec("s2", { subject: "Swept", received_at: ago(1) })]);
    await src.sync();
    await reconcileObjectSnapshot(conn, "mail", "message", new Set(["s1"]), new Date(Date.now() + 1000));
    const w = { column: "received_at", from: new Date(Date.now() - 5 * 86_400_000), to: new Date(), resurrectPresent: true };
    await reconcileObjectSnapshot(conn, "mail", "message", new Set(["s1", "s2"]), new Date(0), w);
    expect((await entries(conn)).map((x) => `${x.kind}:${x.source_object_id}`)).toEqual([
      "appeared:s1",
      "appeared:s2",
      "removed:s2", // not in the snapshot, ingested before the fence
      "returned:s2", // the census saw it again: the bring-back pass
    ]);
  });

  // Mutation: drop the trigger on health_samples.
  it("push ingest records", async () => {
    const { registerConnector, ingestRecords } = await import("../sync/index.js");
    const conn = await makeConn("health", "chg_health_push", { loaded: true });
    registerConnector(
      fakeConnector("chg_health_push", "health", "health_sample", () => [], (raw) => ({
        source_object_id: raw.externalId,
        metric_type: "steps",
        value: (raw.raw as { v: number }).v,
        unit: "count",
        window_start: (raw.raw as { at: string }).at,
      })),
    );
    const r = await ingestRecords(conn, [{ externalId: "steps:1", object: "health_sample", raw: { v: 4200, at: ago(0) } }]);
    expect(r.ok, r.error).toBe(true);
    expect((await entries(conn)).map((x) => x.kind)).toEqual(["appeared"]);
  });

  // Mutation: drop the trigger on home_entities.
  it("Home Assistant: live upsert, tombstone, return, snapshot insert, snapshot sweep", async () => {
    const { HomeAssistantConnector, buildCapabilityCache } = await import("../connectors/homeassistant.js");
    const conn = await makeConn("home", "home_assistant", { loaded: true });
    interface HaPrivate {
      onEvent(c: string, e: unknown): Promise<void>;
      onWsReconnect(c: string): Promise<void>;
    }
    const ev = (eid: string, state: string | null) => ({
      event_type: "state_changed",
      data: { entity_id: eid, new_state: state === null ? null : { entity_id: eid, state, attributes: {} } },
    });
    // The stream's writes, by the connection's one writer (an empty list first: it writes nothing).
    const stream = new HomeAssistantConnector();
    stream.registerConnection(conn, { command: async () => [], close() {} } as never, buildCapabilityCache({}, [], [], []), USER);
    const ha = stream as unknown as HaPrivate;
    await ha.onEvent(conn, ev("lock.front", "locked"));
    await ha.onEvent(conn, ev("lock.front", "unlocked"));
    await ha.onEvent(conn, ev("lock.front", null));
    await ha.onEvent(conn, ev("lock.front", "unlocked"));
    await stream.stop(conn);
    const live = new HomeAssistantConnector();
    live.registerConnection(
      conn,
      {
        command: async (t: string) => (t === "get_states" ? [{ entity_id: "lock.back", state: "locked", attributes: {} }] : t === "get_services" ? {} : []),
        close() {},
      } as never,
      buildCapabilityCache({}, [], [], []),
      USER,
    );
    await (live as unknown as HaPrivate).onWsReconnect(conn); // lock.front is not in the snapshot: swept
    const e = await entries(conn);
    expect(e.map((x) => `${x.kind}:${x.source_object_id}`)).toEqual([
      "appeared:lock.front",
      "changed:lock.front",
      "removed:lock.front",
      "returned:lock.front",
      "appeared:lock.back",
      "removed:lock.front",
    ]);
    expect(e[1].fields).toEqual({ state: ["locked", "unlocked"] });
  });

  // Mutations: drop the trigger on finance_accounts; or stage without the served-ness columns.
  it("finance: the dedup publishes one merged account; the shadowed_by_id foreign key stages on its own", async () => {
    const { reconcileFinance } = await import("../core/finance-dedup.js");
    const plaid = await makeConn("finance", "plaid", { loaded: true });
    const sfin = await makeConn("finance", "simplefin", { loaded: true });
    const acct = (conn: string, sid: string, domain: string | null) =>
      pool.query(
        `insert into finance_accounts (connection_id, user_id, source_object_id, name, account_type, current_balance,
                                       balance_at, institution_name, mask, org_domain, raw)
         values ($1, $2, $3, 'Example Card', 'credit', '-40.00', '2026-04-01T00:00:00Z', 'Example Bank', '0042', $4, '{}')`,
        [conn, USER, sid, domain],
      );
    await acct(plaid, "p-0042", null);
    await acct(sfin, "s-0042", "examplebank.test");
    await reconcileFinance(USER);
    const union = await pool.query(
      `select id, connection_id, source_object_id from finance_accounts where user_id = $1 and source_object_id like 'union:%'`,
      [USER],
    );
    expect(union.rows).toHaveLength(1);
    const anchor = union.rows[0].connection_id as string;
    // One account, seen by both providers in one publish: one entry, under the id the agent reads.
    const published = [...(await entries(plaid)), ...(await entries(sfin))];
    expect(published.map((x) => `${x.kind}:${x.source_object_id}`)).toEqual([`appeared:${union.rows[0].source_object_id}`]);
    expect([...(await staged(plaid)), ...(await staged(sfin))]).toEqual([]);

    // The merged row is hard-deleted outside a reconcile: the foreign key un-hides both members, with
    // no statement of ours, and the stage holds it for the next reconcile.
    await pool.query(`delete from change_log where user_id = $1`, [USER]);
    await pool.query(`delete from finance_accounts where id = $1`, [union.rows[0].id]);
    const after = [...(await staged(plaid)), ...(await staged(sfin))];
    expect(after.find((s) => s.op === "delete")?.served_before).toBe(true);
    const back = after.filter((s) => s.op === "update" && s.served_after === true);
    expect(back.map((s) => s.source_object_id).sort()).toEqual(["p-0042", "s-0042"]);
    expect(anchor === plaid || anchor === sfin).toBe(true);
    expect([...(await entries(plaid)), ...(await entries(sfin))]).toEqual([]);
  });

  // Mutation: the generator skips one REGISTRY table.
  it("every REGISTRY table carries the generated trigger, exactly as generated", async () => {
    const { planChangeCapture } = await import("./capture.js");
    const { REGISTRY } = await import("../core/schema.js");
    const client = await pool.connect();
    try {
      expect(await planChangeCapture(client)).toEqual([]);
      const r = await client.query<{ relname: string }>(
        `select c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid where t.tgname = 'postern_capture'`,
      );
      expect(r.rows.map((x) => x.relname).sort()).toEqual(Object.values(REGISTRY).map((t) => t.table).sort());
    } finally {
      client.release();
    }
  });

  // Mutation: the generator skips one REGISTRY table (this one writes a row into EVERY table).
  it("a write to any REGISTRY table records (generic, one row per table)", async () => {
    const { REGISTRY } = await import("../core/schema.js");
    for (const [key, s] of Object.entries(REGISTRY)) {
      const t = { table: s.table, sector: key.split(".")[0], staged: s.serveDeduped === true };
      const conn = await makeConn(t.sector, `chg_generic_${t.table}`, { loaded: true });
      const time = s.primaryTime ?? null;
      const cols = ["connection_id", "user_id", "source_object_id", "raw", ...(time ? [time] : [])];
      const vals: unknown[] = [conn, USER, `g-${t.table}`, "{}", ...(time ? [new Date().toISOString()] : [])];
      if (t.table === "health_samples") {
        cols.push("metric_type");
        vals.push("steps");
      }
      if (t.table === "home_entities") {
        cols.push("entity_id", "domain");
        vals.push("sensor.g", "sensor");
      }
      const ph = vals.map((_, i) => `$${i + 1}`).join(", ");
      await pool.query(`insert into "${t.table}" (${cols.map((c) => `"${c}"`).join(", ")}) values (${ph})`, vals);
      const got = t.staged ? await staged(conn) : await entries(conn);
      expect(got.length, `${t.table} recorded nothing`).toBe(1);
    }
  });
});

// ── 3. The entry commits with the change ────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: the entry commits with the change", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  // Mutation: the trigger writes the entry on ANOTHER connection (dblink), outside the writer's transaction.
  it("an entry is visible exactly when its change is, and a rollback leaves neither", async () => {
    const conn = await makeConn("mail", "chg_mail_atomic", { loaded: true });
    const src = await mailSource(conn, "chg_mail_atomic");
    src.set([mailRec("a1", { subject: "Before", received_at: ago(1) })]);
    await src.sync();
    const writer = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await writer.connect();
    try {
      await writer.query("begin");
      await writer.query(`update mail_messages set subject = 'After' where connection_id = $1`, [conn]);
      expect(await entries(conn)).toHaveLength(1); // not yet visible from outside
      await writer.query("rollback");
      expect(await entries(conn)).toHaveLength(1);
      const row = await pool.query(`select subject from mail_messages where connection_id = $1`, [conn]);
      expect(row.rows[0].subject).toBe("Before");

      // One statement that fails part way (its second row breaks a constraint): the first row's change
      // and its entry both vanish.
      await expect(
        writer.query(
          `insert into mail_messages (connection_id, user_id, source_object_id, subject, raw)
           values ($1, $2, 'a1', 'After', '{}'), ($1, $2, null, 'x', '{}')
           on conflict (connection_id, source_object_id) do update set subject = excluded.subject`,
          [conn, USER],
        ),
      ).rejects.toThrow();
      expect(await entries(conn)).toHaveLength(1);

      await writer.query("begin");
      await writer.query(`update mail_messages set subject = 'After' where connection_id = $1`, [conn]);
      await writer.query("commit");
      const e = await entries(conn);
      expect(e).toHaveLength(2);
      expect(e[1].fields?.subject).toEqual(["Before", "After"]);
    } finally {
      await writer.end();
    }
  });
});

// ── 4. Positions: the late-commit trap ──────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: positions", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  async function twoRows(provider: string): Promise<{ conn: string; ids: Record<string, string> }> {
    const conn = await makeConn("contacts", provider, { loaded: true });
    for (const sid of ["x", "y"]) {
      await pool.query(
        `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, $3, $3, '{}')`,
        [conn, USER, sid],
      );
    }
    const r = await pool.query(`select id, source_object_id from contacts where connection_id = $1`, [conn]);
    return { conn, ids: Object.fromEntries(r.rows.map((x) => [x.source_object_id, x.id])) };
  }

  // Mutation: drop the gate (`txid < xmin`) from readChangesAfter.
  it("a late commit is delivered once, in order: held back, never skipped", async () => {
    const { positionNow, readChangesAfter } = await import("./position.js");
    const { conn, ids } = await twoRows("chg_contacts_late");
    const from = await positionNow(pool);
    const a = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await a.connect();
    try {
      await a.query("begin");
      await a.query(`update contacts set display_name = 'Ada' where id = $1`, [ids.x]); // inserts its entry FIRST
      await pool.query(`update contacts set display_name = 'Bo' where id = $1`, [ids.y]); // commits FIRST
      const held = await readChangesAfter(pool, USER, ["contacts"], from, 100);
      expect(held.entries.filter((e) => e.connectionId === conn)).toEqual([]);
      expect(held.heldBack).toBe(true);
      expect(held.more).toBe(false);
      await a.query("commit");
    } finally {
      await a.end();
    }
    const page = await readChangesAfter(pool, USER, ["contacts"], from, 100);
    const mine = page.entries.filter((e) => e.connectionId === conn);
    expect(mine.map((e) => e.fields?.display_name)).toEqual([
      ["x", "Ada"],
      ["y", "Bo"],
    ]);
    const after = await readChangesAfter(pool, USER, ["contacts"], page.next, 100);
    expect(after.entries.filter((e) => e.connectionId === conn)).toEqual([]);
  });

  // Mutation: order by seq alone.
  it("order is by transaction, then insert order — not insert order alone", async () => {
    const { positionNow, readChangesAfter } = await import("./position.js");
    const { conn, ids } = await twoRows("chg_contacts_order");
    const from = await positionNow(pool);
    const a = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await a.connect();
    try {
      await a.query("begin");
      await a.query("select pg_current_xact_id()"); // A takes the LOWER transaction id...
      await pool.query(`update contacts set display_name = 'Bo' where id = $1`, [ids.y]); // ...B inserts first
      await a.query(`update contacts set display_name = 'Ada' where id = $1`, [ids.x]);
      await a.query("commit");
    } finally {
      await a.end();
    }
    const page = await readChangesAfter(pool, USER, ["contacts"], from, 100);
    expect(page.entries.filter((e) => e.connectionId === conn).map((e) => e.fields?.display_name)).toEqual([
      ["x", "Ada"],
      ["y", "Bo"],
    ]);
  });

  it("a read while one write stays open: what it returns", async () => {
    const { positionNow, readChangesAfter } = await import("./position.js");
    const { conn, ids } = await twoRows("chg_contacts_open");
    const from = await positionNow(pool);
    const hang = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await hang.connect();
    try {
      await hang.query("begin");
      await hang.query("select pg_current_xact_id()"); // an open write transaction (it holds an id)
      for (let i = 0; i < 3; i++) {
        await pool.query(`update contacts set display_name = $2 where id = $1`, [ids.y, `Bo ${i}`]);
      }
      const page = await readChangesAfter(pool, USER, ["contacts"], from, 100);
      expect(page.entries.filter((e) => e.connectionId === conn)).toEqual([]);
      expect(page.heldBack).toBe(true);
      expect(page.next).toEqual(from); // the agent keeps its position
    } finally {
      await hang.query("rollback");
      await hang.end();
    }
    const page = await readChangesAfter(pool, USER, ["contacts"], from, 100);
    expect(page.entries.filter((e) => e.connectionId === conn)).toHaveLength(3);
    expect(page.heldBack).toBe(false);
  });
});

// ── 5. The quiet switch cannot leak ─────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: the quiet switch", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  async function oneRow(provider: string): Promise<{ conn: string; id: string }> {
    const conn = await makeConn("contacts", provider, { loaded: true });
    const r = await pool.query(
      `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, 'q', 'Q', '{}') returning id`,
      [conn, USER],
    );
    return { conn, id: r.rows[0].id as string };
  }

  // Mutation: the trigger honours any non-empty value (drop the `= pg_current_xact_id()` check).
  it("silences its own transaction only; a session-level value left on a pooled connection silences nothing", async () => {
    const { quietThisTransaction } = await import("./quiet.js");
    const { conn, id } = await oneRow("chg_contacts_quiet");
    const one = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 }); // every query: the SAME connection
    try {
      const c = await one.connect();
      try {
        await c.query("begin");
        await quietThisTransaction(c);
        await c.query(`update contacts set display_name = 'Quiet 1' where id = $1`, [id]);
        // Mistake 1: a SESSION-level value (it outlives the transaction), bound to this transaction.
        await c.query(`select set_config('postern.changes_quiet', pg_current_xact_id()::text, false)`);
        await c.query("commit");
      } finally {
        c.release();
      }
      expect(await entries(conn)).toHaveLength(1); // only the insert
      // The next write on the same pooled connection, with mistake 1 still set on it: recorded.
      await one.query(`update contacts set display_name = 'Loud 1' where id = $1`, [id]);
      // Mistake 2: a plain session SET to a constant. Still recorded.
      await one.query(`set postern.changes_quiet = 'on'`);
      await one.query(`update contacts set display_name = 'Loud 2' where id = $1`, [id]);
      expect((await entries(conn)).map((e) => e.fields?.display_name)).toEqual([
        undefined, // the insert: an appearance carries no fields
        ["Quiet 1", "Loud 1"],
        ["Loud 1", "Loud 2"],
      ]);
    } finally {
      await one.end();
    }
  });

  // Mutation: quietThisTransaction does nothing.
  it("withQuietTransaction records nothing for its own writes", async () => {
    const { withQuietTransaction } = await import("./quiet.js");
    const { conn, id } = await oneRow("chg_contacts_quiet2");
    await withQuietTransaction(pool, (c) => c.query(`update contacts set display_name = 'Shh' where id = $1`, [id]));
    expect(await entries(conn)).toHaveLength(1);
  });
});

// ── 6. First load and history ───────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: first load and history", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  // Mutation: drop the `c.loaded IS NOT TRUE` check from the generated trigger.
  it("a first load across several batch transactions and a failed run records nothing; the next sync is news", async () => {
    const conn = await makeConn("mail", "chg_mail_first");
    // Dated INSIDE the history grace: only the first-load rule can keep these quiet (R2 would not).
    const first = Array.from({ length: 5 }, (_, i) => mailRec(`f${i}`, { subject: `Recent ${i}`, received_at: ago(i * 0.5) }));
    // A first run that dies after two batches (one row per statement): rows land, the run fails.
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    registerConnector(
      fakeConnector("chg_mail_first", "mail", "message", () => {
        const out: RawRecord[] = [...first.slice(0, 2)];
        out.push({ externalId: "boom", raw: { subject: "x", received_at: "not a time" } });
        return out;
      }, mailNormalize),
    );
    const failed = await syncConnection(conn, { attempts: 1, batchRows: 1 });
    expect(failed.ok).toBe(false);
    const rows = await pool.query(`select count(*)::int as n from mail_messages where connection_id = $1`, [conn]);
    expect(rows.rows[0].n).toBe(2);
    // The retry completes the first load, one row per statement.
    const src2 = await mailSource(conn, "chg_mail_first");
    src2.set(first);
    await src2.sync(1);
    expect(await entries(conn)).toEqual([]);
    src2.set([...first, mailRec("new", { subject: "Fresh", received_at: ago(0) })]);
    await src2.sync();
    expect((await entries(conn)).map((e) => `${e.kind}:${e.source_object_id}`)).toEqual(["appeared:new"]);
  });

  // Mutations: drop the history rule; widen it (compare with created_at + grace instead of minus).
  // (A workout, not a mail: mail has no history date any more, see the next test.)
  it("history: an appearance dated before the connection (minus the grace) is not news; a late arrival is", async () => {
    const conn = await makeConn("health", "chg_workout_history", { loaded: true, createdDaysAgo: 30 });
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    let feed: RawRecord[] = [];
    const workout = (id: string, sport: string, at: string): RawRecord => ({ object: "workout", externalId: id, raw: { sport, at } });
    registerConnector(
      fakeConnector("chg_workout_history", "health", "workout", () => feed, (r) => {
        const w = r.raw as { sport: string; at: string };
        return { source_object_id: r.externalId, sport: w.sport, started_at: w.at };
      }),
    );
    const sync = async () => expect((await syncConnection(conn, { attempts: 1 })).ok).toBe(true);
    feed = [
      workout("old", "run", ago(60)), // 30 days before the connection
      workout("late", "swim", ago(33)), // 3 days before it: inside the grace
      workout("now", "ride", ago(0)),
    ];
    await sync();
    expect((await entries(conn)).map((e) => e.source_object_id).sort()).toEqual(["late", "now"]);
    // The old one changes later: that IS news (the rule is for appearances only).
    feed = [workout("old", "trail run", ago(60))];
    await sync();
    expect((await entries(conn)).map((e) => `${e.kind}:${e.source_object_id}`)).toContain("changed:old");
  });

  // Mutation: put `historyTime: "received_at"` back on the REGISTRY mail entry. The rule hid an old mail
  // moved back into the inbox; the mail connectors now tell loaded history themselves (section 11).
  it("mail has no 7-day rule: an old mail that appears on a connection made long after it is news", async () => {
    const conn = await makeConn("mail", "chg_mail_history", { loaded: true, createdDaysAgo: 30 });
    const src = await mailSource(conn, "chg_mail_history");
    src.set([mailRec("old", { subject: "Moved back into the inbox", received_at: ago(400) })]);
    await src.sync();
    expect((await entries(conn)).map((e) => `${e.kind}:${e.source_object_id}`)).toEqual(["appeared:old"]);
  });

  // Mutation: the erase's wipe without resetFirstLoad.
  it("after an erase, the reload is quiet until a sync completes; then changes are news again", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn("mail", "chg_mail_erase_reload", { loaded: true });
    const src = await mailSource(conn, "chg_mail_erase_reload");
    const feed = [mailRec("e1", { subject: "One", received_at: ago(1) }), mailRec("e2", { subject: "Two", received_at: ago(2) })];
    src.set(feed);
    await src.sync();
    await eraseData(ctx(), { scope: "connection", connectionId: conn });
    expect(await entries(conn)).toEqual([]);
    await src.sync(1); // the reload, one row per statement
    expect(await entries(conn)).toEqual([]);
    src.set([...feed, mailRec("e3", { subject: "Three", received_at: ago(0) })]);
    await src.sync();
    expect((await entries(conn)).map((e) => `${e.kind}:${e.source_object_id}`)).toEqual(["appeared:e3"]);
  });
});

// ── 7. Erase and disconnect leave no entry ──────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: erase and disconnect", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  // Mutation: skip forgetChanges in eraseData.
  it("erase leaves no entry, also when it stopped half way and is run again", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn("mail", "chg_mail_erase", { loaded: true });
    const src = await mailSource(conn, "chg_mail_erase");
    src.set([mailRec("r1", { subject: "Private", received_at: ago(1) })]);
    await src.sync();
    src.set([mailRec("r1", { subject: "Private", received_at: ago(1), is_read: true })]);
    await src.sync();
    expect(await entries(conn)).toHaveLength(2);
    // "Stopped half way": the rows are gone but the entries are still there (the last step never ran).
    await pool.query(`delete from mail_messages where connection_id = $1`, [conn]);
    expect(await entries(conn)).toHaveLength(2);
    await eraseData(ctx(), { scope: "connection", connectionId: conn });
    expect(await entries(conn)).toEqual([]);
    await eraseData(ctx(), { scope: "connection", connectionId: conn });
    expect(await entries(conn)).toEqual([]);
  });

  /** Two providers' copies of one account, merged by the dedup. Returns both connections and the anchor. */
  async function mergedPair(mask: string): Promise<{ anchor: string; other: string }> {
    const { reconcileFinance } = await import("../core/finance-dedup.js");
    await pool.query(`delete from finance_accounts where user_id = $1`, [USER]);
    const plaid = await makeConn("finance", "plaid", { loaded: true });
    const sfin = await makeConn("finance", "simplefin", { loaded: true });
    for (const [conn, sid, domain] of [[plaid, `p-${mask}`, null], [sfin, `s-${mask}`, "examplebank.test"]] as const) {
      await pool.query(
        `insert into finance_accounts (connection_id, user_id, source_object_id, name, account_type, current_balance,
                                       balance_at, institution_name, mask, org_domain, raw)
         values ($1, $2, $3, 'Example Saver', 'depository', '300.00', '2026-04-01T00:00:00Z', 'Example Bank', $4, $5, '{}')`,
        [conn, USER, sid, mask, domain],
      );
    }
    await reconcileFinance(USER);
    const u = await pool.query(
      `select connection_id from finance_accounts where user_id = $1 and source_object_id like 'union:%'`,
      [USER],
    );
    expect(u.rows).toHaveLength(1);
    const anchor = u.rows[0].connection_id as string;
    // The merged account was published, under the anchor connection.
    expect((await entries(anchor)).map((x) => x.kind)).toEqual(["appeared"]);
    return { anchor, other: anchor === plaid ? sfin : plaid };
  }
  /**
   * After the erase or disconnect: nothing about it was recorded, and nothing waits in the stage that
   * a later reconcile would publish. The later reconcile is a normal (not quiet) one, as a sync runs.
   */
  async function silentAfter(survivor: string): Promise<void> {
    const { reconcileFinance } = await import("../core/finance-dedup.js");
    expect(await staged(survivor)).toEqual([]);
    expect(await unionStaged()).toBe(0);
    await reconcileFinance(USER);
    expect(await entries(survivor)).toEqual([]);
    expect(await unionEntries()).toBe(0);
  }
  const unionEntries = async () =>
    (await pool.query(
      `select count(*)::int as n from change_log where user_id = $1 and source_object_id like 'union:%'`,
      [USER],
    )).rows[0].n as number;
  const unionStaged = async () =>
    (await pool.query(
      `select count(*)::int as n from change_log_stage where user_id = $1 and source_object_id like 'union:%'`,
      [USER],
    )).rows[0].n as number;

  // Mutations: wipe without the quiet switch (the foreign key un-hides the survivor); skip forgetChanges.
  it("erasing the finance connection that anchors a merged row records nothing and forgets the merged row", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { anchor, other } = await mergedPair("0077");
    await eraseData(ctx(), { scope: "connection", connectionId: anchor });
    expect(await staged(anchor)).toEqual([]);
    expect(await entries(anchor)).toEqual([]);
    await silentAfter(other); // the survivor's un-hiding is not news, now or at the next reconcile
  });

  // Mutation: skip forgetChanges in eraseData. (The erase's reconcile without { quiet: true } stays green
  // here: the forget after it deletes what it would tell. publish.db.test.ts holds that one, with an erase
  // whose last step fails.)
  it("erasing the other finance connection: the reconcile that dissolves the merged row records nothing", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { anchor, other } = await mergedPair("0078");
    await eraseData(ctx(), { scope: "connection", connectionId: other });
    expect(await staged(other)).toEqual([]);
    await silentAfter(anchor);
  });

  // Mutation: skip forgetChanges in disconnectConnection. (Entries in change_log would go anyway with
  // the connector's cascade; staged finance rows have no foreign key, so only forgetChanges removes them.
  // The reconcile publishes the stage, so the test leaves one change unpublished first.)
  it("disconnect leaves no entry and no staged change, and running it again finds nothing", async () => {
    const { disconnectConnection } = await import("../core/lifecycle.js");
    const { anchor, other } = await mergedPair("0079");
    await pool.query(
      `update finance_accounts set current_balance = '310.00' where connection_id = $1 and source_object_id not like 'union:%'`,
      [anchor],
    ); // a change no reconcile has published yet
    expect(await staged(anchor)).toHaveLength(1);
    await disconnectConnection(ctx(), anchor, { confirmToken: anchor });
    expect(await staged(anchor)).toEqual([]);
    expect(await entries(anchor)).toEqual([]);
    await silentAfter(other);
    await expect(disconnectConnection(ctx(), anchor, { confirmToken: anchor })).rejects.toThrow();
    expect(await staged(anchor)).toEqual([]);
  });

  // Mutation: disconnect's finance reconcile without { quiet: true }.
  it("disconnecting the other finance connection: the reconcile that dissolves the merged row records nothing", async () => {
    const { disconnectConnection } = await import("../core/lifecycle.js");
    const { anchor, other } = await mergedPair("0080");
    await disconnectConnection(ctx(), other, { confirmToken: other });
    expect(await staged(other)).toEqual([]);
    await silentAfter(anchor);
  });
});

// ── 8. Pruning and the horizon ──────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: pruning", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  async function plant(conn: string, sector: string, n: number, daysOld: number): Promise<void> {
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select $1, $2, $3, 'x', 'changed', now() - make_interval(days => $5) from generate_series(1, $4)`,
      [USER, conn, sector, n, daysOld],
    );
  }

  // Mutations: skip the age pass; do not move the horizon.
  it("age: old entries go, young stay, and a position behind the horizon is too old", async () => {
    const { pruneChangeLog } = await import("./prune.js");
    const { checkPosition, currentGeneration } = await import("./position.js");
    await pool.query(`delete from change_log where user_id = $1 and sector = 'contacts'`, [USER]);
    await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
    const conn = await makeConn("contacts", "chg_contacts_prune", { loaded: true });
    await plant(conn, "contacts", 7, 40);
    // Ordered by the table's typed columns: a bare `order by txid` would bind to the text alias.
    const firstOld = await pool.query(
      `select l.txid::text as txid, l.seq::text as seq from change_log l where l.connection_id = $1 order by l.txid, l.seq limit 1`,
      [conn],
    );
    await plant(conn, "contacts", 3, 1);
    const r = await pruneChangeLog();
    expect(r.ran).toBe(true);
    expect((await pool.query(`select count(*)::int as n from change_log where connection_id = $1`, [conn])).rows[0].n).toBe(3);
    const h = await pool.query(`select txid::text as txid, seq::text as seq from change_log_horizon where user_id = $1 and sector = 'contacts'`, [USER]);
    expect(h.rows).toHaveLength(1);
    const generation = (await currentGeneration(pool))!;
    const behind = { generation, txid: firstOld.rows[0].txid, seq: firstOld.rows[0].seq };
    expect(await checkPosition(pool, USER, ["contacts"], behind)).toEqual({ ok: false, reason: "pruned" });
    const atHorizon = { generation, txid: h.rows[0].txid, seq: h.rows[0].seq };
    expect(await checkPosition(pool, USER, ["contacts"], atHorizon)).toEqual({ ok: true });
    expect(await checkPosition(pool, USER, ["mail"], behind)).toEqual({ ok: true }); // per sector
  });

  // The size pass, and the age pass across powers of ten, are in ./prune.db.test.ts.

  // Mutation: prune past the read gate (drop the `txid < pg_snapshot_xmin(...)` line from the batch delete).
  it("an entry held back by an open write is never pruned before a reader could see it", async () => {
    const { pruneChangeLog } = await import("./prune.js");
    // The age pass deletes a PREFIX (everything before the first young entry), so start the sector empty.
    await pool.query(`delete from change_log where user_id = $1 and sector = 'contacts'`, [USER]);
    const conn = await makeConn("contacts", "chg_contacts_prune_gate", { loaded: true });
    const n = async () =>
      (await pool.query(`select count(*)::int as n from change_log where connection_id = $1`, [conn])).rows[0].n;
    const hang = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await hang.connect();
    try {
      await hang.query("begin");
      await hang.query("select pg_current_xact_id()");
      await plant(conn, "contacts", 4, 40); // committed AFTER the open write began: held back, and old
      await pruneChangeLog();
      expect(await n()).toBe(4);
    } finally {
      await hang.query("rollback");
      await hang.end();
    }
    await pruneChangeLog();
    expect(await n()).toBe(0);
  });
});

// ── 9. Restore ──────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("change record: restore", () => {
  let client: pg.PoolClient;
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  async function withClient<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    client = await pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  // Mutation: the witness check always holds.
  it("a logical restore (the meta rows re-inserted) empties the record and starts a new generation", async () => {
    const { ensureChangeCapture } = await import("./capture.js");
    const { currentGeneration, positionNow, checkPosition } = await import("./position.js");
    const conn = await makeConn("contacts", "chg_contacts_restore", { loaded: true });
    await pool.query(
      `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, 'r', 'R', '{}')`,
      [conn, USER],
    );
    const before = await positionNow(pool);
    // What pg_restore does to the meta rows: the same values, inserted again by a new transaction.
    await withClient(async (c) => {
      await c.query("begin");
      await c.query("create temp table meta_copy on commit drop as select * from change_log_meta");
      await c.query("delete from change_log_meta");
      await c.query("insert into change_log_meta select * from meta_copy");
      await c.query("commit");
    });
    const out = await withClient((c) => ensureChangeCapture(c));
    expect(out.record).toBe("restore-detected");
    expect((await pool.query(`select count(*)::int as n from change_log`)).rows[0].n).toBe(0);
    expect(await currentGeneration(pool)).not.toBe(before.generation);
    expect(await checkPosition(pool, USER, ["contacts"], before)).toEqual({ ok: false, reason: "generation" });
    // And a normal start after that changes nothing.
    expect((await withClient((c) => ensureChangeCapture(c))).record).toBe("unchanged");
  });

  // Mutation: drop storedTxidAhead from the start-up check.
  it("a stored transaction id ahead of the cluster (a fresh cluster) empties the record too", async () => {
    const { ensureChangeCapture } = await import("./capture.js");
    const { currentGeneration } = await import("./position.js");
    const conn = await makeConn("contacts", "chg_contacts_ahead", { loaded: true });
    const gen = await currentGeneration(pool);
    const x = await pool.query<{ xmax: string }>(`select pg_snapshot_xmax(pg_current_snapshot())::text as xmax`);
    const ahead = (BigInt(x.rows[0].xmax) + 1_000_000n).toString();
    await pool.query(
      `insert into change_log (txid, user_id, connection_id, sector, object, kind) values ($1::xid8, $2, $3, 'contacts', 'contact', 'changed')`,
      [ahead, USER, conn],
    );
    const out = await withClient((c) => ensureChangeCapture(c));
    expect(out.record).toBe("restore-detected");
    expect(await currentGeneration(pool)).not.toBe(gen);
    expect((await pool.query(`select count(*)::int as n from change_log`)).rows[0].n).toBe(0);
  });

  // Mutation: drop the sequence check from checkPosition.
  it("a position ahead of the entry sequence (an older dump restored in place) is too old", async () => {
    const { checkPosition, currentGeneration } = await import("./position.js");
    const conn = await makeConn("contacts", "chg_contacts_inplace", { loaded: true });
    const r = await pool.query(
      `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, 'p', 'P', '{}') returning id`,
      [conn, USER],
    );
    for (let i = 0; i < 5; i++) await pool.query(`update contacts set display_name = $2 where id = $1`, [r.rows[0].id, `P${i}`]);
    const last = await pool.query<{ txid: string; seq: string }>(
      `select l.txid::text as txid, l.seq::text as seq from change_log l
        where l.connection_id = $1 order by l.txid desc, l.seq desc limit 1`,
      [conn],
    );
    const generation = (await currentGeneration(pool))!;
    const pos = { generation, txid: last.rows[0].txid, seq: last.rows[0].seq };
    expect(await checkPosition(pool, USER, ["contacts"], pos)).toEqual({ ok: true });
    // The in-place restore of an older dump: the newest entries are gone and the sequence is back.
    await pool.query(`delete from change_log where connection_id = $1 and seq > $2::bigint - 3`, [conn, pos.seq]);
    await pool.query(`select setval(pg_get_serial_sequence('change_log', 'seq'), $1::bigint - 3)`, [pos.seq]);
    try {
      expect(await checkPosition(pool, USER, ["contacts"], pos)).toEqual({ ok: false, reason: "ahead-of-sequence" });
    } finally {
      await pool.query(
        `select setval(pg_get_serial_sequence('change_log', 'seq'), greatest($1::bigint, (select coalesce(max(seq), 1) from change_log)))`,
        [pos.seq],
      );
    }
  });

  // Mutation: drop the transaction-id check from checkPosition.
  it("a position whose transaction id is ahead of the cluster is too old", async () => {
    const { checkPosition, currentGeneration } = await import("./position.js");
    const generation = (await currentGeneration(pool))!;
    const x = await pool.query<{ xmax: string }>(`select pg_snapshot_xmax(pg_current_snapshot())::text as xmax`);
    const pos = { generation, txid: (BigInt(x.rows[0].xmax) + 10n).toString(), seq: "1" };
    expect(await checkPosition(pool, USER, ["contacts"], pos)).toEqual({ ok: false, reason: "ahead-of-cluster" });
  });
});

// ── 10. Start-up: two processes, and a start with nothing to change ─────────────────────────────────

describe.skipIf(!HAS_DB)("change record: start-up", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-record-test') on conflict (id) do nothing`, [USER]);
  });

  // Mutation: planChangeCapture treats a function whose body differs as the same (drop the prosrc
  // compare), so the next start keeps the old trigger.
  it("a REGISTRY change (a field added, a field moved to dates only) regenerates the trigger at the next start", async () => {
    const { runMigrations } = await import("../db/migrate.js");
    const { planChangeCapture } = await import("./capture.js");
    const { REGISTRY } = await import("../core/schema.js");
    const mail = REGISTRY.mail as unknown as { fields: Record<string, string>; changes?: Record<string, unknown> };
    const conn = await makeConn("mail", "chg_mail_registry", { loaded: true });
    const src = await mailSource(conn, "chg_mail_registry");
    src.set([mailRec("g1", { subject: "Packing list", received_at: ago(1) })]);
    await src.sync();
    const set = (sql: string) => pool.query(`update mail_messages set ${sql} where connection_id = $1`, [conn]);
    const kinds = async () => (await entries(conn)).map((e) => `${e.kind}:${Object.keys(e.fields ?? {}).join(",")}`);

    // Before: `labels` is stored but not a REGISTRY field, so a labels-only write records nothing;
    // `is_read` is a real field.
    await set(`labels = array['travel']`);
    await set(`is_read = true`);
    expect(await kinds()).toEqual(["appeared:", "changed:is_read"]);

    const savedFields = mail.fields;
    const savedChanges = mail.changes;
    try {
      // The REGISTRY of the next build: labels joins the read contract (typed loosely here: the
      // generator only needs its name), and is_read is declared as a field that only dates the row.
      mail.fields = { ...savedFields, labels: "text" };
      mail.changes = { ...savedChanges, datesOnly: ["is_read"] };
      const client = await pool.connect();
      try {
        expect((await planChangeCapture(client)).some((d) => d.includes("postern_capture_mail_messages"))).toBe(true);
      } finally {
        client.release();
      }
      await runMigrations(); // the next start
      await set(`labels = array['travel', 'work']`);
      await set(`is_read = false`); // dates only now: alone, it records nothing
      await set(`labels = array['work'], is_read = true`); // with a real change, it travels along
      expect(await kinds()).toEqual(["appeared:", "changed:is_read", "changed:labels", "changed:labels,is_read"]);
      const c2 = await pool.connect();
      try {
        expect(await planChangeCapture(c2)).toEqual([]); // and the start after that is a no-op again
      } finally {
        c2.release();
      }
    } finally {
      mail.fields = savedFields;
      mail.changes = savedChanges;
      await runMigrations(); // put the trigger of this build back for the tests that follow
    }
    await set(`labels = array['home']`);
    expect((await kinds()).length).toBe(4); // labels is not compared again
  });

  // Mutation: the merge keeps v4 or v5 as the stamp (a database that ran that build would keep its bodies,
  // and the 7-day rule would stay on mail or on calendar events).
  it("a database that ran main at 76e5542 (v3), the mail build (v4) or the calendar build (v5) gets this build's bodies once", async () => {
    const { runMigrations } = await import("../db/migrate.js");
    const { captureHelpers, captureTables, planChangeCapture } = await import("./capture.js");
    const all = [...captureHelpers(), ...captureTables().map((t) => t.fn)];
    const stamp = /-- postern change capture v[0-9]+:/;
    expect(all.every((f) => f.body.includes("-- postern change capture v6:"))).toBe(true);
    const plan = async () => {
      const c = await pool.connect();
      try {
        return await planChangeCapture(c);
      } finally {
        c.release();
      }
    };
    const tag = "$postern$"; // the generator's own dollar quote (capture.ts createFunctionSql)
    for (const old of ["v3", "v4", "v5"]) {
      // Every owned function as that build left it, as far as its stamp goes.
      for (const f of all) {
        const vol = f.volatility === "i" ? "IMMUTABLE" : "VOLATILE";
        const body = f.body.replace(stamp, `-- postern change capture ${old}:`);
        await pool.query(`CREATE OR REPLACE FUNCTION "${f.name}"(${f.args}) RETURNS ${f.returns} LANGUAGE ${f.language} ${vol} AS ${tag}${body}${tag}`);
      }
      expect((await plan()).length, old).toBe(all.length); // every body is replaced, once
      await runMigrations();
      expect(await plan(), old).toEqual([]); // and the next start changes nothing
    }
    const bodies = await pool.query(
      `select proname, prosrc from pg_proc where proname in ('postern_capture_mail_messages', 'postern_capture_calendar_events')`,
    );
    expect(bodies.rows).toHaveLength(2);
    for (const r of bodies.rows) expect(r.prosrc as string, r.proname as string).not.toContain("interval '7 days'");
  });

  // Mutation: remove the migrator's advisory lock.
  it("four processes starting together after an upgrade: all succeed, the triggers exist exactly once", async () => {
    const { runMigrations } = await import("../db/migrate.js");
    const { captureTables, planChangeCapture } = await import("./capture.js");
    // The state an upgrade starts from: no capture objects at all.
    for (const t of captureTables()) await pool.query(`drop trigger if exists postern_capture on "${t.table}"`);
    for (const t of captureTables()) await pool.query(`drop function if exists "${t.fn.name}"()`);
    for (const f of ["postern_change_keys(jsonb, jsonb)", "postern_change_pair(jsonb, jsonb)", "postern_change_value(jsonb)"]) {
      await pool.query(`drop function if exists ${f}`);
    }
    const results = await Promise.allSettled([runMigrations(), runMigrations(), runMigrations(), runMigrations()]);
    expect(results.map((r) => (r.status === "rejected" ? String(r.reason) : "ok"))).toEqual(["ok", "ok", "ok", "ok"]);
    const client = await pool.connect();
    try {
      expect(await planChangeCapture(client)).toEqual([]);
    } finally {
      client.release();
    }
    const n = await pool.query(`select count(*)::int as n from pg_trigger where tgname = 'postern_capture'`);
    expect(n.rows[0].n).toBe(captureTables().length);
  });

  // Mutation: planChangeCapture always returns the full DDL (a start that always regenerates).
  it("a start with nothing to change runs no DDL and needs no lock on any domain table", async () => {
    const { runMigrations } = await import("../db/migrate.js");
    const { captureTables } = await import("./capture.js");
    await runMigrations();
    const fnXmins = async () =>
      (await pool.query(`select proname, xmin::text as x from pg_proc where proname like 'postern\\_%' order by proname`)).rows;
    const before = await fnXmins();
    const locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await locker.connect();
    let pending: Promise<unknown> | null = null;
    try {
      await locker.query("begin");
      await locker.query(`lock table ${captureTables().map((t) => `"${t.table}"`).join(", ")} in access exclusive mode`);
      pending = runMigrations();
      const outcome = await Promise.race([
        pending.then(() => "done"),
        new Promise((resolve) => setTimeout(() => resolve("blocked"), 5_000)),
      ]);
      expect(outcome).toBe("done");
    } finally {
      await locker.query("rollback");
      await locker.end();
      await pending;
    }
    expect(await fnXmins()).toEqual(before);
  });
});
