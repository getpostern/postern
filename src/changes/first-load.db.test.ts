// The end of a first load, against a real Postgres (ADR 0042; plan `know-what-changed`: "The first load is
// over only when a full read that started after the source was connected, or after its data was last
// erased, has finished"). Gated on DATABASE_URL (a *_test database).
//
// The first build read that from `connectors.last_synced_at`, and a review proved it wrong twice: Home
// Assistant stamps that on a single live event (and a zero-state snapshot returns before stamping
// anything), and a run stamps it when it ENDS, so a run that started before an erase ended the erase's
// quiet. Each probe of that review is a test here. Every connection's first load is reached through the
// real paths (a sync run, a Home Assistant snapshot, a push); nothing plants the fact, so these tests
// mean the same on the first build, where they are red.
//
// All data is invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import type { Connector, RawRecord, SyncPolicy } from "../connectors/types.js";
import type { AuthContext } from "../auth/index.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-00000000c4a8";
const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 3600, freshnessToleranceSec: 3600, supportsIncremental: true };
const PUSH: SyncPolicy = { mode: "push", pushKind: "webhook", supportsIncremental: false };

let pool: typeof import("../db.js").pool;
const ctx = (): AuthContext => ({
  userId: USER,
  agentId: "first-load-test",
  grantedSectors: new Set(["mail", "home", "health", "contacts"]),
});

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  await pool.query(`insert into users (id, label) values ($1, 'first-load-test') on conflict (id) do nothing`, [USER]);
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from connectors where user_id = $1`, [USER]);
  await pool.query(`delete from provider_credentials where user_id = $1`, [USER]);
  await pool.end();
});

let credSeq = 0;
/** A fresh connection that has never synced. */
async function makeConn(sector: string, provider: string): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, $2, 'static_token', $3) returning id`,
    [USER, provider, `first-load-item-${process.pid}-${++credSeq}`],
  );
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, $3, $4, 'active') returning id`,
    [USER, cred.rows[0].id, sector, provider],
  );
  return conn.rows[0].id as string;
}

async function entries(connectionId: string): Promise<string[]> {
  const r = await pool.query<{ kind: string; source_object_id: string }>(
    `select kind, source_object_id from change_log where connection_id = $1 order by txid, seq`,
    [connectionId],
  );
  return r.rows.map((e) => `${e.kind}:${e.source_object_id}`);
}

function connector(
  provider: string,
  sector: string,
  objectType: string,
  policy: SyncPolicy,
  sync: () => AsyncIterable<RawRecord>,
  normalize: (raw: RawRecord) => Record<string, unknown>,
): Connector {
  return {
    provider,
    sector,
    objectType,
    policy,
    actions: [],
    sync,
    normalize,
    strongKeys() {
      return {};
    },
    async execute() {
      return { ok: true };
    },
  };
}

const people = (n: number, suffix = ""): RawRecord[] =>
  Array.from({ length: n }, (_, i) => ({ externalId: `person-${i}`, raw: { name: `Person ${i}${suffix}` } }));
const contactNormalize = (r: RawRecord) => ({
  source_object_id: r.externalId,
  display_name: (r.raw as { name: string }).name,
});

/**
 * A fake contacts source. `hold()` makes the NEXT run stop after it has written every record and wait
 * there, still in flight, until the returned release is called.
 */
async function contactsSource(connectionId: string, provider: string) {
  const { registerConnector, syncConnection } = await import("../sync/index.js");
  let feed: RawRecord[] = [];
  let gate: { reached: () => void; wait: Promise<void> } | null = null;
  registerConnector(
    connector(provider, "contacts", "contact", POLL, async function* () {
      for (const r of feed) yield r;
      const g = gate;
      gate = null;
      if (g) {
        g.reached();
        await g.wait;
      }
    }, contactNormalize),
  );
  return {
    set(records: RawRecord[]) {
      feed = records;
    },
    hold(): { atGate: Promise<void>; release: () => void } {
      let release = (): void => {};
      let reached = (): void => {};
      const atGate = new Promise<void>((r) => (reached = r));
      const wait = new Promise<void>((r) => (release = r));
      gate = { reached, wait };
      return { atGate, release };
    },
    run: (batchRows?: number) => syncConnection(connectionId, { attempts: 1, batchRows }),
    async sync(batchRows?: number) {
      const r = await syncConnection(connectionId, { attempts: 1, batchRows });
      expect(r.ok, r.error).toBe(true);
    },
  };
}

// ── Poll connectors: a run that started before an erase ─────────────────────────────────────────────

describe.skipIf(!HAS_DB)("first load: a poll run that an erase overtook", () => {
  // Mutation: the runner ends the first load without the epoch check (the finish ignores the epoch the
  // run started in) — or the first build, which compared the run's END time with the erase.
  it("a loaded connection: erase during a run, then the reload — nothing recorded; the next change is news", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn("contacts", "fl_contacts_race_loaded");
    const src = await contactsSource(conn, "fl_contacts_race_loaded");
    src.set(people(30));
    await src.sync(); // the first load
    expect(await entries(conn)).toEqual([]);

    const { atGate, release } = src.hold();
    const inFlight = src.run(10); // writes all 30 (three batches), then waits, still running
    await atGate;
    await eraseData(ctx(), { scope: "connection", connectionId: conn }); // the erase lands mid-run
    release();
    expect((await inFlight).ok).toBe(true); // it finishes AFTER the erase
    await src.sync(); // the reload: the source still has all 30
    expect(await entries(conn)).toEqual([]);

    // A full read that started after the erase has finished: changes are news again.
    src.set([...people(29), { externalId: "person-29", raw: { name: "Person 29 Renamed" } }]);
    await src.sync();
    expect(await entries(conn)).toEqual(["changed:person-29"]);
  });

  // Mutation: as above.
  it("a first load in flight when the erase lands does not end the first load", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn("contacts", "fl_contacts_race_first");
    const src = await contactsSource(conn, "fl_contacts_race_first");
    src.set(people(20));
    const { atGate, release } = src.hold();
    const first = src.run(5);
    await atGate;
    await eraseData(ctx(), { scope: "connection", connectionId: conn });
    release();
    expect((await first).ok).toBe(true);
    await src.sync(); // the reload, started after the erase: THIS is the first load
    expect(await entries(conn)).toEqual([]);
    src.set([...people(20), { externalId: "person-new", raw: { name: "New Person" } }]);
    await src.sync();
    expect(await entries(conn)).toEqual(["appeared:person-new"]);
  });

  // Mutations: the erase resets the first load once, before its deletes, in a statement of its own
  // (the first build's order); or not at all.
  it("a run that starts while the erase is still deleting cannot end the erase's quiet", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn("contacts", "fl_contacts_race_mid");
    const src = await contactsSource(conn, "fl_contacts_race_mid");
    src.set(people(3));
    await src.sync(); // loaded
    // Hold a lock on one row, so the erase's delete of this connection's contacts waits on it.
    const locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await locker.connect();
    let erasing: Promise<unknown> | null = null;
    let during: Promise<unknown> | null = null;
    try {
      await locker.query("begin");
      await locker.query(`select 1 from contacts where connection_id = $1 and source_object_id = 'person-0' for update`, [conn]);
      erasing = eraseData(ctx(), { scope: "connection", connectionId: conn });
      await waitUntil(async () => {
        const r = await pool.query(
          `select count(*)::int as n from pg_stat_activity
            where wait_event_type = 'Lock' and query like 'delete from "contacts"%'`,
        );
        return r.rows[0].n > 0;
      });
      // A run that STARTS now, while the delete has not committed: it writes a record the delete
      // cannot see, and it may finish before the delete does.
      src.set([{ externalId: "person-9", raw: { name: "Person 9" } }]);
      during = src.run();
      await Promise.race([during, new Promise((r) => setTimeout(r, 500))]);
    } finally {
      await locker.query("rollback");
      await locker.end();
      await erasing;
      await during;
    }
    // The reload of what the erase removed is still history.
    src.set([...people(3), { externalId: "person-9", raw: { name: "Person 9" } }]);
    await src.sync();
    expect(await entries(conn)).toEqual([]);
  });
});

async function waitUntil(probe: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await probe()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitUntil: the condition never held");
}

// ── Poll connectors: an empty source ────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("first load: an empty poll source", () => {
  // Mutation: the runner ends the first load only after a run that wrote a record.
  it("a successful run that finds nothing ends the first load, so the source's first real record is news", async () => {
    const conn = await makeConn("contacts", "fl_contacts_empty");
    const src = await contactsSource(conn, "fl_contacts_empty");
    src.set([]);
    await src.sync(); // a new address book with nothing in it yet
    src.set(people(1));
    await src.sync();
    expect(await entries(conn)).toEqual(["appeared:person-0"]);
  });
});

// ── Home Assistant: the stream says itself when its first full list is in ───────────────────────────

describe.skipIf(!HAS_DB)("first load: Home Assistant", () => {
  interface HaPrivate {
    onWsReconnect(c: string): Promise<void>;
    onEvent(c: string, e: unknown): Promise<void>;
  }
  const sensors = (n: number, value: (i: number) => string = (i) => String(i)) =>
    Array.from({ length: n }, (_, i) => ({ entity_id: `sensor.room_${i}`, state: value(i), attributes: {} }));
  const event = (entityId: string, state: string) => ({
    event_type: "state_changed",
    data: { entity_id: entityId, new_state: { entity_id: entityId, state, attributes: {} } },
  });
  async function ha(conn: string, states: () => unknown[]): Promise<HaPrivate> {
    const { HomeAssistantConnector, buildCapabilityCache } = await import("../connectors/homeassistant.js");
    const c = new HomeAssistantConnector();
    c.registerConnection(
      conn,
      { command: async (t: string) => (t === "get_states" ? states() : t === "get_services" ? {} : []), close() {} } as never,
      buildCapabilityCache({}, [], [], []),
      USER,
    );
    return c as unknown as HaPrivate;
  }

  // Mutations: a live event ends the first load (the first build: its freshness stamp did); the erase
  // does not reset it.
  it("erase, one live event, one reconnect snapshot: nothing recorded; a live event after that is news at once", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn("home", "home_assistant");
    const live = await ha(conn, () => sensors(40));
    await live.onWsReconnect(conn); // the first load
    expect(await entries(conn)).toEqual([]);
    await eraseData(ctx(), { scope: "connection", connectionId: conn });
    await live.onEvent(conn, event("sensor.room_0", "100")); // one chatty sensor, before any snapshot
    await live.onWsReconnect(conn); // the reload of what the erase removed
    expect(await entries(conn)).toEqual([]);
    await live.onEvent(conn, event("sensor.room_7", "71"));
    expect(await entries(conn)).toEqual(["changed:sensor.room_7"]);
  });

  // Mutations: a zero-state snapshot ends the first load; a live event ends it.
  it("a zero-state first snapshot and a live event do not end the first load; the real snapshot does", async () => {
    const conn = await makeConn("home", "home_assistant");
    let states: unknown[] = []; // Home Assistant still booting
    const live = await ha(conn, () => states);
    await live.onWsReconnect(conn);
    await live.onEvent(conn, event("sensor.room_0", "1"));
    states = sensors(40);
    await live.onWsReconnect(conn); // the real first load
    expect(await entries(conn)).toEqual([]);
    await live.onEvent(conn, event("sensor.room_3", "33"));
    expect(await entries(conn)).toEqual(["changed:sensor.room_3"]);
  });
});

// ── The start of a read, to the microsecond ─────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("first load: the start of the read keeps its microseconds", () => {
  // Mutation: the start carried through a JavaScript Date (milliseconds), as before the fix: then
  // `history_before` is .xxx000 against a real start of .xxxyyy, and a sample dated one microsecond
  // before the real start is recorded as news.
  it("a sample dated one microsecond before the read's real start is history", async () => {
    const { startFullRead, finishFullRead } = await import("./first-load.js");
    let checked = 0;
    for (let attempt = 0; attempt < 20 && checked === 0; attempt++) {
      const conn = await makeConn("health", "fl_health_us");
      const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      let real = "";
      try {
        await client.query("begin");
        const read = await startFullRead(client, conn);
        real = (await client.query<{ t: string }>(`select to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t`)).rows[0].t;
        await finishFullRead(client, read, { historyBefore: read.startedAtExact });
        await client.query("commit");
      } finally {
        await client.end();
      }
      const micros = Number(real.slice(-7, -1));
      if (micros % 1000 < 2) continue; // a start on a whole millisecond tells nothing; try again
      const justBefore = `${real.slice(0, -7)}${String(micros - 1).padStart(6, "0")}Z`;
      await pool.query(
        `insert into health_workouts (connection_id, user_id, source_object_id, sport, started_at) values ($1, $2, 'workout-us', 'running', $3)`,
        [conn, USER, justBefore],
      );
      expect(await entries(conn)).toEqual([]);
      checked++;
    }
    expect(checked).toBe(1);
  });
});

// ── Push (Apple Health): the first push is the first load ───────────────────────────────────────────

describe.skipIf(!HAS_DB)("first load: push", () => {
  // Mutations: an empty push ends the first load; the history-before-the-first-push rule dropped from
  // the trigger; the first push does not record where its history ends (no historyBefore).
  it("one export split over several pushes records nothing; a new sample after it is news; an empty first push ends nothing", async () => {
    const { registerConnector, ingestRecords } = await import("../sync/index.js");
    const conn = await makeConn("health", "fl_health_push");
    registerConnector(
      connector("fl_health_push", "health", "health_sample", PUSH, async function* () {}, (raw) => {
        const s = raw.raw as { v: number; at: string };
        return { source_object_id: raw.externalId, metric_type: "heart_rate", value: s.v, unit: "count/min", window_start: s.at };
      }),
    );
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    const sample = (id: string, v: number, at: string): RawRecord => ({ externalId: id, object: "health_sample", raw: { v, at } });
    const push = async (records: RawRecord[]) => {
      const r = await ingestRecords(conn, records);
      expect(r.ok, r.error).toBe(true);
    };

    await push([]); // the app's connection test: an empty push
    // The first export, too big for one request: three pushes. Most of it is the device's past (inside
    // the 7-day grace, so only the first-load rules can keep it quiet); hr:g was measured after the
    // empty test push, so only "the first push that wrote a record is the first load" keeps it quiet.
    const afterTestPush = new Date(Date.now() + 60_000).toISOString();
    await push([sample("hr:a", 61, hoursAgo(2)), sample("hr:b", 64, hoursAgo(30)), sample("hr:g", 67, afterTestPush)]);
    await push([sample("hr:c", 70, hoursAgo(50)), sample("hr:d", 58, hoursAgo(1))]);
    await push([sample("hr:e", 66, hoursAgo(100))]);
    expect(await entries(conn)).toEqual([]);

    // Later: a sample measured after the first push landed is news; so is a change to an old one.
    await push([sample("hr:f", 72, new Date(Date.now() + 120_000).toISOString()), sample("hr:a", 62, hoursAgo(2))]);
    expect(await entries(conn)).toEqual(["appeared:hr:f", "changed:hr:a"]);
  });
});
