// Home Assistant against a real Postgres: the order of an entity's versions, the placeholder, an
// unload against a removal, "unavailable" and back, and the first full list after an erase (plan
// know-what-changed, "Home Assistant (pull request 3a)"). Gated on DATABASE_URL (a *_test database).
//
// Every test states the connection's first-load fact in its setup. The races are run as real races:
// a third connection holds the entity's row lock, both writers are issued and seen WAITING on it in
// pg_stat_activity, newer first, and the lock is released — so the older writer commits last, on its
// own pooled connection, exactly the order that used to win.
//
// All data is invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import type { AuthContext } from "../auth/index.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-00000000a3d1";

let pool: typeof import("../db.js").pool;

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  await pool.query(`insert into users (id, label) values ($1, 'ha-order-test') on conflict (id) do nothing`, [USER]);
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from connectors where user_id = $1`, [USER]);
  await pool.query(`delete from provider_credentials where user_id = $1`, [USER]);
  await pool.end();
});

/**
 * A fresh Home Assistant connection with its first-load fact SET EXPLICITLY: `loaded` true plants the
 * fact (every write is news from the start), false plants "not loaded" (the first full read ends it).
 */
let credSeq = 0;
async function makeConn(loaded: boolean): Promise<string> {
  // One credential per connection (the per-provider uniqueness is keyed on the item id).
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, 'home_assistant', 'static_token', $2) returning id`,
    [USER, `ha-order-${process.pid}-${++credSeq}`],
  );
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'home', 'home_assistant', 'active') returning id`,
    [USER, cred.rows[0].id],
  );
  const id = conn.rows[0].id as string;
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, $2)`, [id, loaded]);
  return id;
}

/** The record, oldest first: "kind:entity" (and the state pair when the state changed). */
async function entries(conn: string): Promise<string[]> {
  const r = await pool.query<{ kind: string; source_object_id: string; fields: Record<string, [unknown, unknown]> | null }>(
    `select kind, source_object_id, fields from change_log where connection_id = $1 order by txid, seq`,
    [conn],
  );
  return r.rows.map((e) => {
    const s = e.fields?.state;
    return `${e.kind}:${e.source_object_id}` + (s ? ` ${String(s[0])}->${String(s[1])}` : "");
  });
}

async function rowOf(conn: string, eid: string) {
  const r = await pool.query<{ state: string; deleted: boolean; source_updated_at: string | null }>(
    `select state, deleted_at is not null as deleted, source_updated_at::text as source_updated_at
       from home_entities where connection_id = $1 and source_object_id = $2`,
    [conn, eid],
  );
  return r.rows[0];
}

/** Home Assistant time, microseconds, `s` seconds after an invented instant. */
const at = (s: number): string =>
  new Date(Date.UTC(2026, 3, 1, 10, 0, 0) + s * 1000).toISOString().replace(/\.(\d{3})Z$/, ".$1250+00:00");

interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
}
const st = (eid: string, state: string, t: string, attributes: Record<string, unknown> = {}): HaState => ({
  entity_id: eid,
  state,
  attributes,
  last_changed: t,
  last_updated: t,
});
/** Home Assistant's "not set up" placeholder (its state-object docs: `restored: true`, `unavailable`). */
const placeholder = (eid: string, t: string): HaState =>
  st(eid, "unavailable", t, { restored: true, friendly_name: "Placeholder name from the registry" });
const changed = (s: HaState, firedAt = s.last_updated) => ({
  event_type: "state_changed",
  time_fired: firedAt,
  data: { entity_id: s.entity_id, new_state: s },
});
const gone = (eid: string, firedAt: string) => ({
  event_type: "state_changed",
  time_fired: firedAt,
  data: { entity_id: eid, new_state: null },
});

interface HaPrivate {
  onEvent(c: string, e: unknown): Promise<void>;
  onWsReconnect(c: string): Promise<void>;
  fullRead(c: string, conn: unknown): Promise<void>;
  checkFullRead(c: string): Promise<void>;
  connections: Map<string, { readDue: number | null }>;
  execute(actionId: string, params: Record<string, unknown>, ctx: unknown): Promise<{ ok: boolean }>;
  fetchRecordLive(ctx: unknown, id: string): Promise<unknown>;
}

/** What the fake Home Assistant answers; each field is read at call time, so a test can move it. */
interface FakeHa {
  states: HaState[];
  registry: { entity_id: string; device_id: null; area_id: null; disabled_by?: string | null }[];
  coreState: string;
  services?: Record<string, Record<string, unknown>>;
}

/** One Postern process's Home Assistant stream for `conn`, over a fake socket. */
async function process_(conn: string, ha: FakeHa): Promise<HaPrivate> {
  const { HomeAssistantConnector, buildCapabilityCache } = await import("./homeassistant.js");
  const c = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
  c.registerConnection(
    conn,
    {
      command: async (t: string) => {
        if (t === "get_states") return ha.states;
        if (t === "get_config") return { state: ha.coreState, version: "2026.4.0" };
        if (t === "get_services") return ha.services ?? {};
        if (t === "config/entity_registry/list") return ha.registry;
        if (t === "call_service") return { context: { id: "01J0000000000000000000ACTN" } };
        return [];
      },
      close() {},
    } as never,
    buildCapabilityCache((ha.services ?? {}) as never, [], [], ha.registry),
    USER,
  );
  return c as unknown as HaPrivate;
}

/** Run `writers` in order against a held row lock, each seen waiting before the next is issued. */
async function inLockOrder(conn: string, eid: string, writers: (() => Promise<unknown>)[]): Promise<void> {
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await holder.query("begin");
    const locked = await holder.query(
      `select 1 from home_entities where connection_id = $1 and source_object_id = $2 for update`,
      [conn, eid],
    );
    expect(locked.rows).toHaveLength(1);
    const running: Promise<unknown>[] = [];
    for (let i = 0; i < writers.length; i++) {
      running.push(writers[i]());
      await waitForLockWaiters(i + 1);
    }
    await holder.query("commit");
    await Promise.all(running);
  } finally {
    await holder.end();
  }
}

async function waitForLockWaiters(n: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const r = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query ilike '%home_entities%'`,
    );
    if (r.rows[0].n >= n) return;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error(`never saw ${n} writer(s) waiting on the row lock`);
}

// ── Requirement 1: an older value never replaces a newer one ────────────────────────────────────────

describe.skipIf(!HAS_DB)("Home Assistant order: two writers in the wrong order", () => {
  // Mutation: the conflict-arm guard removed from both upserts (NEWER_WINS → true).
  it("a reconnect's list, older, committing after the live event it raced: the row and the record keep the newer value", async () => {
    // Load fact: NOT loaded; the first full read below is the real path that ends it.
    const conn = await makeConn(false);
    const ha: FakeHa = { states: [st("sensor.hall_temp", "19.5", at(0))], registry: [], coreState: "RUNNING" };
    const p = await process_(conn, ha);
    await p.onWsReconnect(conn); // first load
    expect(await entries(conn)).toEqual([]);

    // The reconnect's list was taken at 19.9 (t=10); the live event says 20.4 (t=20) and is issued first.
    ha.states = [st("sensor.hall_temp", "19.9", at(10))];
    await inLockOrder(conn, "sensor.hall_temp", [
      () => p.onEvent(conn, changed(st("sensor.hall_temp", "20.4", at(20)))),
      () => p.onWsReconnect(conn),
    ]);

    const row = await rowOf(conn, "sensor.hall_temp");
    expect(row.state).toBe("20.4");
    const t = await pool.query(
      `select source_updated_at = $2::timestamptz as same from home_entities where connection_id = $1 and source_object_id = 'sensor.hall_temp'`,
      [conn, at(20)],
    );
    expect(t.rows[0].same).toBe(true); // Home Assistant's own time, to the microsecond
    expect(await entries(conn)).toEqual(["changed:sensor.hall_temp 19.5->20.4"]);
  });

  // Mutation: same — and this is the false back-and-forth pair of the note.
  it("two processes' streams, the lagging one delivering the older event last: no back-and-forth", async () => {
    // Load fact: LOADED, planted (each live write is news).
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [], registry: [], coreState: "RUNNING" };
    const server = await process_(conn, ha);
    const stdio = await process_(conn, ha);
    await server.onEvent(conn, changed(st("light.porch", "off", at(0))));
    expect(await entries(conn)).toEqual(["appeared:light.porch"]);

    await inLockOrder(conn, "light.porch", [
      () => server.onEvent(conn, changed(st("light.porch", "on", at(30)))),
      () => stdio.onEvent(conn, changed(st("light.porch", "off", at(0)))), // its stream is behind
    ]);

    expect((await rowOf(conn, "light.porch")).state).toBe("on");
    expect(await entries(conn)).toEqual(["appeared:light.porch", "changed:light.porch off->on"]);
  });

  // Mutation: the removal's time not stored (tombstoneEntity ignores `at`), and the tombstone not
  // ordered (its time compare removed).
  it("a removal is a version too: an older state cannot bring it back, an older removal cannot take a newer state", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [], registry: [], coreState: "RUNNING" };
    const server = await process_(conn, ha);
    const stdio = await process_(conn, ha);
    await server.onEvent(conn, changed(st("switch.heater", "on", at(0))));
    await server.onEvent(conn, gone("switch.heater", at(50))); // removed at t=50
    await stdio.onEvent(conn, changed(st("switch.heater", "on", at(40)))); // a lagging stream's older state
    expect((await rowOf(conn, "switch.heater")).deleted).toBe(true);
    expect(await entries(conn)).toEqual(["appeared:switch.heater", "removed:switch.heater"]);

    await server.onEvent(conn, changed(st("switch.heater", "off", at(70)))); // added again, after the removal
    await stdio.onEvent(conn, gone("switch.heater", at(50))); // the lagging stream's old removal
    const row = await rowOf(conn, "switch.heater");
    expect(row.deleted).toBe(false);
    expect(row.state).toBe("off");
    expect(await entries(conn)).toEqual([
      "appeared:switch.heater",
      "removed:switch.heater",
      "returned:switch.heater on->off",
    ]);
  });

  // Mutation: the newer-wins arm removed (only the same time or the window passes). The re-sync after
  // an action and fetch_live are writers too; the guard must not drop their fresh value — and must
  // refuse their stale one.
  it("an action's re-sync and fetch_live write the fresh value, and never the stale one", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const ha: FakeHa = {
      states: [st("light.desk", "off", at(0))],
      registry: [],
      coreState: "RUNNING",
      services: { light: { turn_on: { description: "Turn on", fields: {} } } },
    };
    const p = await process_(conn, ha);
    await p.onEvent(conn, changed(ha.states[0]));

    // The action is dispatched; Home Assistant has applied it by the time the re-sync lists the states.
    ha.states = [st("light.desk", "on", at(5), { brightness: 200 })];
    const res = await p.execute("home.light.turn_on", { entity_id: "light.desk" }, { userId: USER, connectionId: conn, secretRef: null });
    expect(res.ok).toBe(true);
    for (let i = 0; i < 200 && (await rowOf(conn, "light.desk")).state !== "on"; i++) await new Promise((r) => setTimeout(r, 10));
    expect((await rowOf(conn, "light.desk")).state).toBe("on");

    // A newer live event (dimmed), then a fetch_live whose list still holds the older version.
    await p.onEvent(conn, changed(st("light.desk", "on", at(9), { brightness: 40 })));
    await p.fetchRecordLive({ userId: USER, connectionId: conn, secretRef: null, secret: "invented" }, "light.desk");
    const rows = await pool.query(`select attributes from home_entities where connection_id = $1 and source_object_id = 'light.desk'`, [conn]);
    expect((rows.rows[0].attributes as { brightness: number }).brightness).toBe(40);

    // fetch_live with the fresh version writes it.
    ha.states = [st("light.desk", "off", at(12))];
    await p.fetchRecordLive({ userId: USER, connectionId: conn, secretRef: null, secret: "invented" }, "light.desk");
    expect((await rowOf(conn, "light.desk")).state).toBe("off");
    expect(await entries(conn)).toEqual([
      "appeared:light.desk",
      "changed:light.desk off->on",
      "changed:light.desk", // brightness 200 -> 40
      "changed:light.desk on->off",
    ]);
  });
});

describe.skipIf(!HAS_DB)("Home Assistant order: fetch_live's removal", () => {
  // Mutation: fetch_live's tombstone without the list's fence.
  it("an entity a live event adds after fetch_live's list was taken is not removed by that list", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [], registry: [], coreState: "RUNNING" };
    const p = await process_(conn, ha);
    await p.onEvent(conn, changed(st("fan.office", "off", at(0))));
    await p.onEvent(conn, gone("fan.office", at(5)));
    // fetch_live takes the list (the fan is absent); before it acts on it, the fan is added again live.
    const realCommand = (p as unknown as { connections: Map<string, { ws: { command(t: string): Promise<unknown> } }> })
      .connections.get(conn)!.ws;
    const listed = realCommand.command.bind(realCommand);
    realCommand.command = async (t: string) => {
      const out = await listed(t);
      if (t === "get_states") await p.onEvent(conn, changed(st("fan.office", "on", at(9))));
      return out;
    };
    await p.fetchRecordLive({ userId: USER, connectionId: conn, secretRef: null, secret: "invented" }, "fan.office");
    const row = await rowOf(conn, "fan.office");
    expect(row.deleted).toBe(false);
    expect(row.state).toBe("on");
  });
});

// ── Requirement 1, the clocks: an upgrade, a clock that goes back, a time that looks newer ──────────

describe.skipIf(!HAS_DB)("Home Assistant order: clocks and the upgrade", () => {
  // Mutation: a stored row with no source time treated as newest (the null arm removed).
  it("a row an older build wrote (no source time, a far-future last_updated in raw) takes the next value", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    await pool.query(
      `insert into home_entities (connection_id, user_id, source_object_id, entity_id, domain, state, availability, attributes, raw)
       values ($1, $2, 'sensor.attic', 'sensor.attic', 'sensor', '31', 'online', '{}', $3)`,
      [conn, USER, JSON.stringify(st("sensor.attic", "31", "2031-01-01T00:00:00.000000+00:00"))],
    );
    const p = await process_(conn, { states: [], registry: [], coreState: "RUNNING" });
    await p.onEvent(conn, changed(st("sensor.attic", "28", at(0))));
    expect((await rowOf(conn, "sensor.attic")).state).toBe("28");
    // (the planted row is itself recorded: the connection is loaded)
    expect(await entries(conn)).toEqual(["appeared:sensor.attic", "changed:sensor.attic 31->28"]);
  });

  // Mutation: the window arm removed (a stored time ahead of Home Assistant's clock then freezes it).
  it("a stored time ahead of the clock protects it only for the window, then any value replaces it", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const p = await process_(conn, { states: [], registry: [], coreState: "RUNNING" });
    await p.onEvent(conn, changed(st("sensor.garage", "12", "2027-06-01T00:00:00.000000+00:00"))); // clock was ahead
    await p.onEvent(conn, changed(st("sensor.garage", "13", at(0)))); // the clock is right again
    expect((await rowOf(conn, "sensor.garage")).state).toBe("12"); // inside the window: a race cannot be told apart
    // The window runs out (the row was written more than its length ago).
    await pool.query(
      `update home_entities set ingested_at = ingested_at - interval '121 seconds' where connection_id = $1`,
      [conn],
    );
    await p.onEvent(conn, changed(st("sensor.garage", "14", at(1))));
    expect((await rowOf(conn, "sensor.garage")).state).toBe("14");
    expect(await entries(conn)).toEqual(["appeared:sensor.garage", "changed:sensor.garage 12->14"]);
  });

  // Mutation: followStreamClock does not schedule the read.
  it("Home Assistant's clock going back on one stream schedules a full read after the window, which then writes what it holds", async () => {
    // Load fact: NOT loaded; the first full read ends it.
    const conn = await makeConn(false);
    const ha: FakeHa = { states: [st("binary_sensor.door", "off", at(100))], registry: [], coreState: "RUNNING" };
    const p = await process_(conn, ha);
    await p.onWsReconnect(conn);
    await p.onEvent(conn, changed(st("binary_sensor.door", "on", at(110))));
    // The clock steps back 60 s; the door closes at what is now t=55 — older than the stored t=110.
    await p.onEvent(conn, changed(st("binary_sensor.door", "off", at(55))));
    expect((await rowOf(conn, "binary_sensor.door")).state).toBe("on"); // refused inside the window
    const due = p.connections.get(conn)!.readDue;
    expect(due).not.toBeNull();
    expect(due! - Date.now()).toBeGreaterThan(120_000); // after the window, not before it

    // The scheduled read runs once the window is out (simulated by ageing the rows).
    ha.states = [st("binary_sensor.door", "off", at(55))];
    await pool.query(`update home_entities set ingested_at = ingested_at - interval '125 seconds' where connection_id = $1`, [conn]);
    await p.fullRead(conn, p.connections.get(conn));
    expect((await rowOf(conn, "binary_sensor.door")).state).toBe("off");
    expect(await entries(conn)).toEqual(["changed:binary_sensor.door off->on", "changed:binary_sensor.door on->off"]);
  });

  // Mutation: the full read's refusal probe always says "a race" (returns false).
  it("a full list refused for a row written before the read began schedules a re-read; a stream in order schedules nothing", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [], registry: [], coreState: "RUNNING" };
    const p = await process_(conn, ha);
    await p.onEvent(conn, changed(st("sensor.cellar", "9", at(300))));
    await p.onEvent(conn, changed(st("sensor.cellar", "10", at(301))));
    expect(p.connections.get(conn)!.readDue).toBeNull(); // in order: nothing owed
    // Home Assistant restored from a backup taken earlier: it now reports an older version.
    ha.states = [st("sensor.cellar", "8", at(200))];
    await p.onWsReconnect(conn);
    expect((await rowOf(conn, "sensor.cellar")).state).toBe("10");
    expect(p.connections.get(conn)!.readDue).not.toBeNull();
  });
});

// ── Requirements 3 and 4: the placeholder, and "unavailable" and back ───────────────────────────────

describe.skipIf(!HAS_DB)("Home Assistant placeholder and unavailable", () => {
  // Mutation: the placeholder arm removed from NEWER_WINS.
  it("the 'not set up' placeholder never replaces a real value, from the stream or from a list; a real value after it is news", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [], registry: [{ entity_id: "lock.back_door", device_id: null, area_id: null }], coreState: "RUNNING" };
    const p = await process_(conn, ha);
    await p.onEvent(conn, changed(st("lock.back_door", "locked", at(0))));
    await p.onEvent(conn, changed(placeholder("lock.back_door", at(10)))); // its integration reloads
    ha.states = [placeholder("lock.back_door", at(20))]; // Home Assistant restarted, integration not up
    await p.onWsReconnect(conn);
    const row = await rowOf(conn, "lock.back_door");
    expect(row.state).toBe("locked");
    expect(row.deleted).toBe(false); // an unload is not a removal
    await p.onEvent(conn, changed(st("lock.back_door", "unlocked", at(30)))); // integration up, changed meanwhile
    expect(await entries(conn)).toEqual(["appeared:lock.back_door", "changed:lock.back_door locked->unlocked"]);
  });

  it("a placeholder with nothing stored is inserted (there is no real value to keep)", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const p = await process_(conn, { states: [], registry: [], coreState: "RUNNING" });
    await p.onEvent(conn, changed(placeholder("sensor.new_meter", at(0))));
    expect((await rowOf(conn, "sensor.new_meter")).state).toBe("unavailable");
  });

  // Mutation: the placeholder test widened to any 'unavailable' (the `restored` condition dropped).
  it("a real 'unavailable' and back is two recorded changes", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const p = await process_(conn, { states: [], registry: [], coreState: "RUNNING" });
    await p.onEvent(conn, changed(st("media_player.den", "idle", at(0))));
    await p.onEvent(conn, changed(st("media_player.den", "unavailable", at(10), { friendly_name: "Den" })));
    await p.onEvent(conn, changed(st("media_player.den", "idle", at(20), { friendly_name: "Den" })));
    expect(await entries(conn)).toEqual([
      "appeared:media_player.den",
      "changed:media_player.den idle->unavailable",
      "changed:media_player.den unavailable->idle",
    ]);
    const r = await pool.query(
      `select fields from change_log where connection_id = $1 and fields ? 'availability' order by txid, seq`,
      [conn],
    );
    expect(r.rows.map((x) => x.fields.availability)).toEqual([["online", "unavailable"], ["unavailable", "online"]]);
  });
});

// ── Requirement 2: an unload is not a removal ───────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("Home Assistant unload against removal", () => {
  // Mutation: the run-state check removed (isRunning always true).
  it("a list read while Home Assistant starts removes nothing and is read again; once it runs, nothing was recorded", async () => {
    // Load fact: NOT loaded; the first full read ends it.
    const conn = await makeConn(false);
    const ha: FakeHa = {
      states: [st("light.hall", "on", at(0)), st("sensor.template_power", "120", at(0))], // the second has no registry entry
      registry: [{ entity_id: "light.hall", device_id: null, area_id: null }],
      coreState: "RUNNING",
    };
    const p = await process_(conn, ha);
    await p.onWsReconnect(conn);
    // Home Assistant restarts; Postern reconnects while it is still loading its integrations.
    ha.coreState = "STARTING";
    ha.states = [st("light.hall", "on", at(60))];
    await p.onWsReconnect(conn);
    expect((await rowOf(conn, "sensor.template_power")).deleted).toBe(false);
    expect(p.connections.get(conn)!.readDue).not.toBeNull(); // read again shortly
    ha.coreState = "RUNNING";
    ha.states = [st("light.hall", "on", at(60)), st("sensor.template_power", "120", at(70))];
    await p.fullRead(conn, p.connections.get(conn));
    expect(await entries(conn)).toEqual([]);
  });

  // Mutation: a mid-start list ends the first load (finishFullRead before the run-state return).
  it("a first list read while Home Assistant starts does not end the first load", async () => {
    // Load fact: NOT loaded.
    const conn = await makeConn(false);
    const ha: FakeHa = { states: [st("light.hall", "on", at(0))], registry: [], coreState: "STARTING" };
    const p = await process_(conn, ha);
    await p.onWsReconnect(conn);
    ha.coreState = "RUNNING";
    ha.states = [st("light.hall", "on", at(0)), st("sensor.late_integration", "3", at(20))];
    await p.fullRead(conn, p.connections.get(conn));
    expect(await entries(conn)).toEqual([]); // the late entity is part of the first load, not news
    await p.onEvent(conn, changed(st("sensor.late_integration", "4", at(30))));
    expect(await entries(conn)).toEqual(["changed:sensor.late_integration 3->4"]);
  });

  // Mutation: disabled registry entries counted as live in the reconcile.
  it("a disabled registered entity is not live: a list without it removes it; an enabled one is kept", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const ha: FakeHa = {
      states: [st("sensor.kept", "1", at(0))],
      registry: [
        { entity_id: "sensor.disabled_noise", device_id: null, area_id: null, disabled_by: "user" },
        { entity_id: "sensor.slow_loader", device_id: null, area_id: null, disabled_by: null },
      ],
      coreState: "RUNNING",
    };
    const p = await process_(conn, ha);
    await p.onEvent(conn, changed(st("sensor.disabled_noise", "5", at(0))));
    await p.onEvent(conn, changed(st("sensor.slow_loader", "6", at(0))));
    await pool.query(`update home_entities set ingested_at = ingested_at - interval '10 seconds' where connection_id = $1`, [conn]);
    await p.onWsReconnect(conn);
    expect((await rowOf(conn, "sensor.disabled_noise")).deleted).toBe(true);
    expect((await rowOf(conn, "sensor.slow_loader")).deleted).toBe(false);
  });

  // No mutation: this documents the limit. An entity with no registry entry gets the same null when
  // its integration reloads as when it is deleted; Postern cannot tell them apart.
  it("an entity with no registry entry that reloads reads as removed, then returned (cannot be told apart)", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    const p = await process_(conn, { states: [], registry: [], coreState: "RUNNING" });
    await p.onEvent(conn, changed(st("sensor.yaml_template", "7", at(0))));
    await p.onEvent(conn, gone("sensor.yaml_template", at(10)));
    await p.onEvent(conn, changed(st("sensor.yaml_template", "7", at(11))));
    expect(await entries(conn)).toEqual([
      "appeared:sensor.yaml_template",
      "removed:sensor.yaml_template",
      "returned:sensor.yaml_template",
    ]);
  });
});

// ── Requirement 5: after an erase, the first full list is read soon ─────────────────────────────────

describe.skipIf(!HAS_DB)("Home Assistant after an erase", () => {
  // Mutation: checkFullRead never reads.
  it("the erase ran elsewhere; a quiet home's rows come back at the next check, recording nothing; the next change is news", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { firstLoadDone } = await import("../changes/first-load.js");
    // Load fact: NOT loaded; the first full read ends it.
    const conn = await makeConn(false);
    const ha: FakeHa = {
      states: [st("climate.living", "heat", at(0)), st("cover.blind", "open", at(0)), st("lock.front", "locked", at(0))],
      registry: [],
      coreState: "RUNNING",
    };
    const p = await process_(conn, ha);
    await p.onWsReconnect(conn);
    expect(await firstLoadDone(pool, conn)).toBe(true);

    const ctx: AuthContext = { userId: USER, agentId: "ha-order-test", grantedSectors: new Set(["home"]) };
    await eraseData(ctx, { scope: "connection", connectionId: conn }); // nothing tells the stream
    expect(await firstLoadDone(pool, conn)).toBe(false);
    const empty = await pool.query(`select count(*)::int as n from home_entities where connection_id = $1`, [conn]);
    expect(empty.rows[0].n).toBe(0);

    await p.checkFullRead(conn); // the timer's tick; no live event happened
    const back = await pool.query(`select count(*)::int as n from home_entities where connection_id = $1`, [conn]);
    expect(back.rows[0].n).toBe(3);
    expect(await firstLoadDone(pool, conn)).toBe(true);
    expect(await entries(conn)).toEqual([]);
    await p.onEvent(conn, changed(st("cover.blind", "closed", at(40))));
    expect(await entries(conn)).toEqual(["changed:cover.blind open->closed"]);
  });

  it("a loaded connection's check reads nothing", async () => {
    // Load fact: LOADED, planted.
    const conn = await makeConn(true);
    let lists = 0;
    const ha: FakeHa = { states: [], registry: [], coreState: "RUNNING" };
    const p = await process_(conn, ha);
    Object.defineProperty(ha, "states", { get: () => (lists++, []) });
    await p.checkFullRead(conn);
    expect(lists).toBe(0);
  });
});
