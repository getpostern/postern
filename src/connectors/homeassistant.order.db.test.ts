// Home Assistant against a real Postgres: one writer per connection, in the order of the socket (plan
// know-what-changed, "After two reviews of the Home Assistant build"; design note section 9, whose
// "attack it" list numbers the tests below). Gated on DATABASE_URL (a *_test database).
//
// A "process" here is one HomeAssistantConnector instance: its own socket (a fake, or a real one to the
// loopback fake Home Assistant of homeassistant.fixtures.ts) and its own real Postgres session, so the
// writer lock is Postgres's own, never faked. Where the property is about a process dying, a real child
// process holds the lock and is killed. Where commit order matters, a third session holds the entity's
// row until the writers are seen waiting on it in pg_stat_activity.
//
// All data is invented.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { spawn } from "node:child_process";
import pg from "pg";
import type { AuthContext } from "../auth/index.js";
import { startFakeHome, type FakeHome, type FakeState } from "./homeassistant.fixtures.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-0000000a1e01";

let pool: typeof import("../db.js").pool;

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  await pool.query(`insert into users (id, label) values ($1, 'ha-one-writer') on conflict (id) do nothing`, [USER]);
});

/** Every connector a test made, stopped after it (its session ends: its lock is freed). */
const made: { c: { stop(id: string): void }; conn: string }[] = [];
const homes: FakeHome[] = [];
afterEach(async () => {
  for (const m of made.splice(0)) m.c.stop(m.conn);
  for (const h of homes.splice(0)) await h.close();
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from connectors where user_id = $1`, [USER]);
  await pool.query(`delete from provider_credentials where user_id = $1`, [USER]);
  await pool.end();
});

/** A fresh connection with its first-load fact SET: `loaded` true makes every write news from the start. */
let credSeq = 0;
async function makeConn(loaded: boolean): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, 'home_assistant', 'static_token', $2) returning id`,
    [USER, `ha-one-writer-${process.pid}-${++credSeq}`],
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

async function rowOf(conn: string, eid: string): Promise<{ state: string; deleted: boolean } | undefined> {
  const r = await pool.query<{ state: string; deleted: boolean }>(
    `select state, deleted_at is not null as deleted from home_entities where connection_id = $1 and source_object_id = $2`,
    [conn, eid],
  );
  return r.rows[0];
}

/**
 * Replays the record per entity against the rows: each `changed` starts where the entity's last entry
 * ended, no entry repeats a value, and the last value is the row's. Returns the entities that break it.
 */
async function replayBreaks(conn: string): Promise<string[]> {
  const r = await pool.query<{ kind: string; source_object_id: string; fields: { state?: [string, string] } | null }>(
    `select kind, source_object_id, fields from change_log where connection_id = $1 order by txid, seq`,
    [conn],
  );
  const last = new Map<string, string>();
  const broken = new Set<string>();
  for (const e of r.rows) {
    const s = e.fields?.state;
    if (e.kind !== "changed" || !s) continue;
    const prev = last.get(e.source_object_id);
    if ((prev !== undefined && prev !== s[0]) || s[0] === s[1]) broken.add(e.source_object_id);
    last.set(e.source_object_id, s[1]);
  }
  for (const [eid, v] of last) if ((await rowOf(conn, eid))?.state !== v) broken.add(eid);
  return [...broken];
}

interface HaState extends FakeState {
  last_changed: string;
  last_updated: string;
}
/** Home Assistant time, `s` seconds after an invented instant (the connector compares no time). */
const at = (s: number): string => new Date(Date.UTC(2026, 3, 1, 10, 0, 0) + s * 1000).toISOString();
const st = (eid: string, state: string, t = at(0), attributes: Record<string, unknown> = {}): HaState => ({
  entity_id: eid,
  state,
  attributes,
  last_changed: t,
  last_updated: t,
});
/** Home Assistant's "not set up" placeholder (its state-object docs: `restored: true`, `unavailable`). */
const placeholder = (eid: string): HaState => st(eid, "unavailable", at(1), { restored: true, friendly_name: "From the registry" });
const changed = (s: HaState) => ({ event_type: "state_changed", data: { entity_id: s.entity_id, new_state: s } });
const gone = (eid: string) => ({ event_type: "state_changed", data: { entity_id: eid, new_state: null } });
const RUN_STATE_MOVED = { event_type: "core_config_updated", data: {} };

interface Conn {
  readDue: number | null;
  running: boolean | null;
  term: { owner: boolean | null };
  db: pg.Client | null;
}
interface HaPrivate {
  onEvent(c: string, e: unknown): Promise<void>;
  onWsReconnect(c: string): Promise<void>;
  fullRead(c: string, conn: unknown): Promise<void>;
  checkFullRead(c: string): Promise<void>;
  idle(c: string): Promise<void>;
  fetchRecordLive(ctx: unknown, id: string): Promise<unknown>;
  execute(actionId: string, params: Record<string, unknown>, ctx: unknown): Promise<{ ok: boolean }>;
  stop(c: string): void;
  connections: Map<string, Conn>;
}
const connOf = (p: HaPrivate, c: string): Conn => p.connections.get(c)!;
const CTX = (conn: string) => ({ userId: USER, connectionId: conn, secretRef: null, secret: "invented-token" });

/** What a fake socket answers; each field is read at call time, so a test can move it. */
interface FakeHa {
  states: HaState[];
  registry: { entity_id: string; device_id: null; area_id: null; disabled_by?: string | null }[];
  coreState: string;
  /** Runs once, after the list is assembled and before it is answered: what happens while it travels. */
  duringList?: () => Promise<void>;
  asked?: Record<string, number>;
}

type Opts = { ownerRetryMs?: number; timers?: boolean; openSession?: () => pg.Client };

/** One Postern process for `conn` over a fake socket (it answers in call order). Awaits its claim. */
async function proc(conn: string, ha: FakeHa, opts: Opts = {}): Promise<HaPrivate> {
  const { HomeAssistantConnector, buildCapabilityCache } = await import("./homeassistant.js");
  const c = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0, ownerRetryMs: opts.ownerRetryMs, openSession: opts.openSession });
  c.registerConnection(
    conn,
    {
      command: async (t: string) => {
        if (ha.asked) ha.asked[t] = (ha.asked[t] ?? 0) + 1;
        if (t === "get_states") {
          const list = JSON.parse(JSON.stringify(ha.states)) as HaState[];
          const during = ha.duringList;
          ha.duringList = undefined;
          if (during) await during();
          return list;
        }
        if (t === "get_config") {
          if (ha.coreState === "throws") throw new Error("home assistant command failed");
          return { state: ha.coreState, version: "2026.4.0" };
        }
        if (t === "config/entity_registry/list") return ha.registry;
        if (t === "get_services") return {};
        if (t === "call_service") return { context: { id: "01J0000000000000000000ACTN" } };
        return [];
      },
      close() {},
    } as never,
    buildCapabilityCache({}, [], [], ha.registry),
    USER,
    { timers: opts.timers },
  );
  made.push({ c, conn });
  const p = c as unknown as HaPrivate;
  await p.idle(conn);
  return p;
}

/** One Postern process started for real against the fake Home Assistant (real HaWsClient, real socket). */
async function started(conn: string, home: FakeHome, ownerRetryMs = 50): Promise<HaPrivate> {
  const { HomeAssistantConnector } = await import("./homeassistant.js");
  const c = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0, ownerRetryMs });
  made.push({ c, conn });
  await c.start({ ...CTX(conn), haUrl: home.url });
  return c as unknown as HaPrivate;
}

/** `p`, or a failure that names what did not answer within `ms` (never an anonymous 30 s test timeout). */
async function within<T>(what: string, p: Promise<T>, ms = 10_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(what: string, cond: () => Promise<boolean> | boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Statements of this database waiting on a row lock of home_entities. */
async function lockWaiters(): Promise<number> {
  const r = await pool.query<{ n: number }>(
    `select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query ilike '%home_entities%'`,
  );
  return r.rows[0].n;
}

/** Hold the entity's row in an open transaction of a third session while `body` runs; commit after. */
async function holdingRow(conn: string, eid: string, body: () => Promise<void>): Promise<void> {
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await holder.query("begin");
    const r = await holder.query(`select 1 from home_entities where connection_id = $1 and source_object_id = $2 for update`, [conn, eid]);
    expect(r.rows).toHaveLength(1);
    await body();
    await holder.query("commit");
  } finally {
    await holder.end();
  }
}

/** The backend pid of a process's own writer session. */
async function sessionPid(p: HaPrivate, conn: string): Promise<number> {
  const db = connOf(p, conn).db!;
  return (await db.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
}

/** A real child process that takes the connection's writer lock on its own session, then runs `then`. */
function lockingChild(keys: [number, number], then: string) {
  const script = `
    const pg = require("pg");
    (async () => {
      const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
      c.on("error", () => {});
      await c.connect();
      const r = await c.query("select pg_try_advisory_lock($1, $2) as ok", [${keys[0]}, ${keys[1]}]);
      process.stdout.write(r.rows[0].ok ? "writer\\n" : "reader\\n");
      ${then}
    })();`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (d) => void (stderr += String(d)));
  // A child that dies before it answers (its connect refused on a busy cluster, say) fails the test at once
  // and says why, instead of leaving `said` unsettled until the test's 30 s timeout.
  const said = new Promise<string>((resolve, reject) => {
    child.stdout!.once("data", (d) => resolve(String(d).trim()));
    child.once("exit", (code, signal) => reject(new Error(`the locking child exited before it answered (${code ?? signal}): ${stderr.trim()}`)));
  });
  said.catch(() => {}); // the test awaits it; a late rejection after a kill must not go unhandled
  return { child, said };
}

// ── Attacks 1–3: the three blockers of the second review ─────────────────────────────────────────────

describe.skipIf(!HAS_DB)("one writer: the second review's blockers", () => {
  // Attack 1 (B1). Mutations: every process writes (the lock answer ignored); writes not serialized.
  it("two processes each get E1 then E2 while the row is held: only the writer writes, and the record is 0->1, 1->2", async () => {
    for (let trial = 0; trial < 8; trial++) {
      const conn = await makeConn(true);
      const ha: FakeHa = { states: [st("sensor.flow", "0")], registry: [], coreState: "RUNNING" };
      const b = await proc(conn, ha);
      const c = await proc(conn, ha);
      await b.onWsReconnect(conn); // the row exists (a list), however the build lists at its start
      // The earlier build's sequence, where it still exists: make a draw the one that WAL-logs (that
      // draw took its transaction id before the row lock, which reversed the record).
      const seq = await pool.query<{ r: string | null }>(`select to_regclass('home_entities_write_seq')::text as r`);
      if (seq.rows[0].r) {
        for (let k = 0; k < 40; k++) {
          const lc = await pool.query<{ log_cnt: string }>(`select log_cnt::text from home_entities_write_seq`);
          if (lc.rows[0].log_cnt === "1") break;
          await pool.query(`select nextval('home_entities_write_seq')`);
        }
      }
      const base = (await entries(conn)).length;
      await holdingRow(conn, "sensor.flow", async () => {
        const all = [b, c].flatMap((p) => [
          p.onEvent(conn, changed(st("sensor.flow", "1", at(10)))),
          p.onEvent(conn, changed(st("sensor.flow", "2", at(20)))),
        ]);
        void Promise.allSettled(all);
        await waitFor("a writer waiting on the row", async () => (await lockWaiters()) >= 1);
        await new Promise((r) => setTimeout(r, 100)); // any other write that would be sent is queued now
      });
      await Promise.all([b.idle(conn), c.idle(conn)]);
      expect((await entries(conn)).slice(base)).toEqual(["changed:sensor.flow 0->1", "changed:sensor.flow 1->2"]);
      expect((await rowOf(conn, "sensor.flow"))?.state).toBe("2");
      expect(connOf(b, conn).term?.owner).toBe(true);
      expect(connOf(c, conn).term?.owner).toBe(false);
      b.stop(conn);
      c.stop(conn);
    }
  }, 60_000);

  // Attack 2 (B2). Mutation: fetch_live removes whatever the run state.
  it("Home Assistant restarts and is NOT_RUNNING: fetch_live on an entity not loaded yet removes nothing, in the writer or a reader", async () => {
    for (const registered of [false, true]) {
      const conn = await makeConn(true);
      const reg = registered ? [{ entity_id: "switch.garden", device_id: null, area_id: null }] : [];
      const ha: FakeHa = { states: [st("switch.garden", "on"), st("light.desk", "off")], registry: reg, coreState: "RUNNING" };
      const writer = await proc(conn, ha);
      await writer.onWsReconnect(conn);
      const reader = await proc(conn, ha);
      const base = (await entries(conn)).length;
      ha.coreState = "NOT_RUNNING";
      ha.states = [st("light.desk", "off")]; // garden is not loaded yet
      await writer.onWsReconnect(conn);
      for (const p of [writer, reader]) {
        expect(await p.fetchRecordLive(CTX(conn), "switch.garden")).toBeNull();
        await p.idle(conn);
      }
      expect((await rowOf(conn, "switch.garden"))?.deleted).toBe(false);
      ha.coreState = "RUNNING";
      ha.states = [st("switch.garden", "on"), st("light.desk", "off")];
      await writer.onEvent(conn, RUN_STATE_MOVED);
      await writer.idle(conn);
      expect((await entries(conn)).slice(base)).toEqual([]);
    }
  });

  // Attack 2, the answer AFTER the list. Mutation: only the answer before the list decides.
  it("Home Assistant stops while fetch_live's list travels (RUNNING before, STOPPING after): nothing removed", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("switch.pump", "on")], registry: [], coreState: "RUNNING" };
    const writer = await proc(conn, ha);
    ha.states = [];
    ha.duringList = async () => {
      ha.coreState = "STOPPING";
    };
    expect(await writer.fetchRecordLive(CTX(conn), "switch.pump")).toBeNull();
    await writer.idle(conn);
    expect((await rowOf(conn, "switch.pump"))?.deleted).toBe(false);
    // While it runs throughout, an absent entity with no registry entry IS removed (the rule is live).
    ha.coreState = "RUNNING";
    expect(await writer.fetchRecordLive(CTX(conn), "switch.pump")).toBeNull();
    await writer.idle(conn);
    expect((await rowOf(conn, "switch.pump"))?.deleted).toBe(true);
  });

  // Mutation: fetch_live removes a registered entity (one Home Assistant runs) that a list lacks.
  it("fetch_live while Home Assistant runs does not remove a registered entity that its list lacks", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("switch.slow", "on")], registry: [{ entity_id: "switch.slow", device_id: null, area_id: null }], coreState: "RUNNING" };
    const writer = await proc(conn, ha);
    ha.states = [];
    expect(await writer.fetchRecordLive(CTX(conn), "switch.slow")).toBeNull();
    await writer.idle(conn);
    expect((await rowOf(conn, "switch.slow"))?.deleted).toBe(false);
  });

  // Attack 3 (B3). Mutation: the queue does not chain (each write starts at once).
  it("one process gets 300 pairs of events for one entity back to back: 600 entries in order, the row holds the last", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("media_player.tv", "v0")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    const base = (await entries(conn)).length;
    const all: Promise<void>[] = [];
    for (let i = 0; i < 300; i++) {
      all.push(p.onEvent(conn, changed(st("media_player.tv", `a${i}`, at(10 + i)))));
      all.push(p.onEvent(conn, changed(st("media_player.tv", `b${i}`, at(10 + i)))));
    }
    await Promise.all(all);
    const rec = (await entries(conn)).slice(base);
    expect(rec).toHaveLength(600);
    expect(rec[0]).toBe("changed:media_player.tv v0->a0");
    expect(rec[599]).toBe("changed:media_player.tv a299->b299");
    expect(await replayBreaks(conn)).toEqual([]);
    expect(connOf(p, conn).readDue).toBeNull(); // nothing asks for a list
  }, 60_000);
});

// ── Attacks 4–7 and 13: processes, sessions, takeover ───────────────────────────────────────────────

describe.skipIf(!HAS_DB)("one writer: processes and takeover", () => {
  // Attack 4. Mutation: the lock answer ignored (both list and write).
  it("two processes start at once against one home: exactly one writes, and its first list is written once", async () => {
    const conn = await makeConn(true);
    const home = await startFakeHome({ states: [st("light.hall", "on"), st("lock.front", "locked")] });
    homes.push(home);
    const [a, b] = await Promise.all([started(conn, home), started(conn, home)]);
    const owners = [a, b].map((p) => connOf(p, conn).term.owner);
    expect(owners.filter((o) => o === true)).toHaveLength(1);
    expect(owners.filter((o) => o === false)).toHaveLength(1);
    expect(home.asked["get_states"]).toBe(1); // only the writer lists
    expect(await entries(conn)).toEqual(["appeared:light.hall", "appeared:lock.front"]);
    // Both streams get the next change; it is recorded once.
    home.emit(changed(st("lock.front", "unlocked")));
    await waitFor("the change", async () => (await entries(conn)).length === 3);
    await new Promise((r) => setTimeout(r, 50));
    expect(await entries(conn)).toEqual(["appeared:light.hall", "appeared:lock.front", "changed:lock.front locked->unlocked"]);
  });

  // Attack 5. A real child process holds the writer lock; its write waits on the row; it is killed.
  it("the writer is killed while its write waits on the row: its write lands before its lock is freed, and the next writer lists after it", async () => {
    const { writerLockKeys } = await import("./homeassistant.js");
    const conn = await makeConn(true);
    await pool.query(
      `insert into home_entities (connection_id, user_id, source_object_id, entity_id, domain, state) values ($1, $2, 'lock.back', 'lock.back', 'lock', 'locked')`,
      [conn, USER],
    );
    await pool.query(`delete from change_log where connection_id = $1`, [conn]);
    const ha: FakeHa = { states: [st("lock.back", "unlocked")], registry: [], coreState: "RUNNING" };
    let reader: HaPrivate | null = null;
    await holdingRow(conn, "lock.back", async () => {
      const { child, said } = lockingChild(
        writerLockKeys(conn),
        `await c.query("update home_entities set state = 'jammed' where connection_id = $1 and source_object_id = 'lock.back'", [${JSON.stringify(conn)}]);`,
      );
      expect(await within("the locking child", said)).toBe("writer");
      await waitFor("the child's write waiting on the row", async () => (await lockWaiters()) >= 1);
      // Bounded: a reader that took the lock while the child holds it would write here, wait on the held
      // row, and hang the test until its timeout (the shape of the one unexplained 30 s failure, run 11).
      reader = await within("the reader's claim while the child holds the lock", proc(conn, ha, { timers: true, ownerRetryMs: 20 }));
      expect(connOf(reader, conn).term.owner).toBe(false);
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGKILL");
      await within("the killed child's exit", exited);
      // Its backend still waits on the row, so it still holds the lock: no takeover yet.
      await new Promise((r) => setTimeout(r, 150));
      expect(connOf(reader, conn).term.owner).not.toBe(true);
    });
    const r = reader as unknown as HaPrivate;
    await waitFor("the takeover", () => connOf(r, conn).term.owner === true);
    await r.idle(conn);
    expect(await entries(conn)).toEqual(["changed:lock.back locked->jammed", "changed:lock.back jammed->unlocked"]);
    expect((await rowOf(conn, "lock.back"))?.state).toBe("unlocked");
  }, 30_000);

  // Attack 5, the bound: a writer that dies with nothing in flight frees the lock at once.
  it("a killed idle writer frees the lock at once: the next writer takes over within its retry and lists first", async () => {
    const { writerLockKeys } = await import("./homeassistant.js");
    const conn = await makeConn(true);
    const { child, said } = lockingChild(writerLockKeys(conn), `setInterval(() => {}, 1000);`);
    expect(await within("the locking child", said)).toBe("writer");
    const ha: FakeHa = { states: [st("light.porch", "on")], registry: [], coreState: "RUNNING" };
    const reader = await proc(conn, ha, { timers: true, ownerRetryMs: 20 });
    expect(connOf(reader, conn).term.owner).toBe(false);
    const t0 = performance.now();
    child.kill("SIGKILL");
    await waitFor("the takeover", () => connOf(reader, conn).term.owner === true);
    const took = performance.now() - t0;
    await reader.idle(conn);
    expect(await entries(conn)).toEqual(["appeared:light.porch"]);
    expect(took).toBeLessThan(2_000);
  }, 30_000);

  // Attack 6. Mutation: a lost session does not end the term (the process keeps writing).
  it("the server ends the writer's session while its process lives: it writes nothing after, another process takes over with a list", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("cover.blind", "open")], registry: [], coreState: "RUNNING" };
    const a = await proc(conn, ha, { timers: true, ownerRetryMs: 20 });
    const b = await proc(conn, ha, { timers: true, ownerRetryMs: 20 });
    expect([connOf(a, conn).term.owner, connOf(b, conn).term.owner]).toEqual([true, false]);
    await pool.query("select pg_terminate_backend($1)", [await sessionPid(a, conn)]);
    await waitFor("the old writer to notice", () => connOf(a, conn).term.owner !== true);
    await waitFor("a writer again", () => connOf(a, conn).term.owner === true || connOf(b, conn).term.owner === true);
    const writer = connOf(a, conn).term.owner === true ? a : b;
    const other = writer === a ? b : a;
    await writer.idle(conn);
    expect(connOf(other, conn).term.owner).not.toBe(true);
    // Home Assistant moves on; both streams carry it; only the writer of now writes it, once.
    ha.states = [st("cover.blind", "closed")];
    for (const p of [a, b]) await p.onEvent(conn, changed(st("cover.blind", "closed")));
    await Promise.all([a.idle(conn), b.idle(conn)]);
    expect(await entries(conn)).toEqual(["appeared:cover.blind", "changed:cover.blind open->closed"]);
  });

  // Attack 7. Mutation: a queued write is sent through the pool when its session is gone.
  it("split view: the writer's session is ended and an event reaches it before it notices: the write never lands", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("lock.side", "locked")], registry: [], coreState: "RUNNING" };
    const a = await proc(conn, ha);
    await pool.query("select pg_terminate_backend($1)", [await sessionPid(a, conn)]);
    // Handed in at once, before the session's error can have been read: it runs on the dead session.
    await a.onEvent(conn, changed(st("lock.side", "unlocked-by-a-stale-writer"))).catch(() => {});
    await a.idle(conn);
    expect((await rowOf(conn, "lock.side"))?.state).toBe("locked");
    // And once it reads the error, it no longer counts itself the writer (it has no retry timer here).
    await waitFor("the stale writer to notice", () => connOf(a, conn).term.owner !== true);
    const b = await proc(conn, ha);
    expect(connOf(b, conn).term.owner).toBe(true);
    expect(await entries(conn)).toEqual(["appeared:lock.side"]);
  });

  // Mutation: the writer's session settings not applied (a server-wide idle timeout would end the
  // session that holds the lock; without server keepalives a vanished host keeps it for hours).
  //
  // The claim depends on the transport. Over TCP (the image, a person's own Postgres) the keepalives
  // are live and read back as set. Over a Unix socket (the database the npm package starts, which has
  // no TCP listener) Postgres has no keepalives to give: they read 0 whatever was asked, and a peer
  // that dies closes the socket at once. There the test asks that the session really is a socket, that
  // it has no idle timeout, and that the code still SET all four for its session (`source` is
  // 'session' only for a value the session set itself), so the same code keeps them on TCP. Without
  // that last check the socket branch would pass with the settings code deleted, because 0 is also
  // the server's default idle timeout.
  it("the writer's own session has no idle timeout and server keepalives of about 25 s (on TCP)", async () => {
    const conn = await makeConn(true);
    const p = await proc(conn, { states: [], registry: [], coreState: "RUNNING" });
    const db = connOf(p, conn).db!;
    const r = await db.query<{ socket: boolean; idle: string; ka: string; n: string; i: string }>(
      `select inet_server_addr() is null as socket, current_setting('idle_session_timeout') as idle,
              current_setting('tcp_keepalives_idle') as ka, current_setting('tcp_keepalives_count') as n,
              current_setting('tcp_keepalives_interval') as i`,
    );
    const { socket, ...settings } = r.rows[0];
    if (!socket) {
      expect(settings).toEqual({ idle: "0", ka: "10", n: "3", i: "5" });
      return;
    }
    expect(settings.idle).toBe("0");
    const sources = await db.query<{ name: string; source: string }>(
      `select name, source from pg_settings
        where name in ('idle_session_timeout', 'tcp_keepalives_idle', 'tcp_keepalives_count', 'tcp_keepalives_interval')
        order by name`,
    );
    expect(sources.rows).toEqual([
      { name: "idle_session_timeout", source: "session" },
      { name: "tcp_keepalives_count", source: "session" },
      { name: "tcp_keepalives_idle", source: "session" },
      { name: "tcp_keepalives_interval", source: "session" },
    ]);
  });

  // Attack 13. Mutation: a failed open is not caught (the claim throws into the process).
  it("the writer's session cannot be opened: nothing is written, nothing throws; it becomes the writer once the database answers", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("light.attic", "off")], registry: [], coreState: "RUNNING" };
    let down = true;
    const openSession = () =>
      down
        ? new pg.Client({ connectionString: "postgres://nobody:invented@127.0.0.1:1/none_test", connectionTimeoutMillis: 500 })
        : new pg.Client({ connectionString: process.env.DATABASE_URL });
    const p = await proc(conn, ha, { openSession, timers: true, ownerRetryMs: 20 });
    expect(connOf(p, conn).term.owner).not.toBe(true);
    await p.onEvent(conn, changed(st("light.attic", "on")));
    expect(await entries(conn)).toEqual([]);
    down = false;
    await waitFor("the writer", () => connOf(p, conn).term.owner === true);
    await p.idle(conn);
    expect(await entries(conn)).toEqual(["appeared:light.attic"]);
  });
});

// ── Attacks 8, 9, 12: the order of the socket ─────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("one writer: the order of the socket", () => {
  // Attack 8. Mutation: the list's write is handed in when its promise resolves, not at its frame.
  it("a list answer in the middle of 300 events, in one TCP write: every entity replays to its row, nothing repeats", async () => {
    const conn = await makeConn(true);
    const N = 30;
    const value = new Map<string, number>();
    const states = () => Array.from(value, ([eid, v]) => st(eid, `v${v}`));
    for (let i = 0; i < N; i++) value.set(`sensor.room_${i}`, 0);
    const home = await startFakeHome({ states: states() });
    homes.push(home);
    const p = await started(conn, home);
    expect(await entries(conn)).toHaveLength(N);
    const burst = (n: number) =>
      Array.from({ length: n }, (_, j) => {
        const eid = `sensor.room_${(j * 7) % N}`;
        value.set(eid, value.get(eid)! + 1);
        return changed(st(eid, `v${value.get(eid)}`));
      });
    home.onList = (client, answer) => {
      home.onList = undefined;
      const before = burst(150).map((e) => home.eventFrame(client, e));
      const list = { ...(answer as object), result: states() }; // Home Assistant's state after the first 150
      const after = burst(150).map((e) => home.eventFrame(client, e));
      client.together([...before, list, ...after]);
    };
    await p.onWsReconnect(conn); // a list, as after a reconnect
    await waitFor("the burst", async () => (await entries(conn)).length >= N + 300, 10_000);
    await p.idle(conn);
    expect(await entries(conn)).toHaveLength(N + 300);
    expect(await replayBreaks(conn)).toEqual([]);
    for (const [eid, v] of value) expect((await rowOf(conn, eid))?.state).toBe(`v${v}`);
  }, 30_000);

  // Attack 9. Mutation: a reader's fetch_live writes what it read.
  it("fetch_live from a reader during a burst returns the live value and writes nothing", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("sensor.power", "0")], registry: [], coreState: "RUNNING" };
    const writer = await proc(conn, ha);
    const reader = await proc(conn, ha);
    const burst: Promise<void>[] = [];
    for (let i = 1; i <= 100; i++) burst.push(writer.onEvent(conn, changed(st("sensor.power", String(i)))));
    // Home Assistant is ahead of the writer's stream: the reader's answer holds a value no event carried.
    ha.states = [st("sensor.power", "from-the-reader")];
    const live = (await reader.fetchRecordLive(CTX(conn), "sensor.power")) as HaState;
    expect(live.state).toBe("from-the-reader");
    await Promise.all(burst);
    await reader.idle(conn);
    expect((await rowOf(conn, "sensor.power"))?.state).toBe("100");
    expect((await entries(conn)).filter((e) => e.includes("from-the-reader"))).toEqual([]);
    expect(await replayBreaks(conn)).toEqual([]);
  });

  // Attack 12. Mutation: a registry `remove` tombstones the row as well.
  it("a registry remove, a list before Home Assistant drops the state, then the null: one removal", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("switch.pump", "on")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    await p.onEvent(conn, { event_type: "entity_registry_updated", data: { action: "remove", entity_id: "switch.pump" } });
    await p.onWsReconnect(conn); // the state is still in Home Assistant's list
    ha.states = [];
    await p.onEvent(conn, gone("switch.pump"));
    await p.idle(conn);
    expect(await entries(conn)).toEqual(["appeared:switch.pump", "removed:switch.pump"]);
  });

  // Kept: no clock decides. Home Assistant's time going back changes nothing about the order.
  it("Home Assistant's clock steps back between two changes: both are written, in the order they came", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("cover.gate", "closed", at(100))], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    await p.onEvent(conn, changed(st("cover.gate", "open", at(5))));
    await p.onEvent(conn, changed(st("cover.gate", "closed", at(2))));
    await p.idle(conn);
    expect(await entries(conn)).toEqual(["appeared:cover.gate", "changed:cover.gate closed->open", "changed:cover.gate open->closed"]);
  });
});

// ── Attack 10, and the erase cases the last round closed ────────────────────────────────────────────

describe.skipIf(!HAS_DB)("one writer: erase", () => {
  const ctxA = (): AuthContext => ({ userId: USER, agentId: "ha-one-writer", grantedSectors: new Set(["home"]) });

  // Attack 10. Mutation: the first-load check does not read the list.
  it("an erase and an immediate reconnect in a reader while another process writes: quiet, then one entry", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("lock.a", "locked"), st("light.b", "on")], registry: [], coreState: "RUNNING" };
    const writer = await proc(conn, ha);
    const reader = await proc(conn, ha);
    await pool.query(`delete from change_log where connection_id = $1`, [conn]);
    await eraseData(ctxA(), { scope: "connection", connectionId: conn });
    await reader.onWsReconnect(conn);
    await writer.onEvent(conn, changed(st("light.b", "off"))); // a stream write in the quiet
    ha.states = [st("lock.a", "locked"), st("light.b", "off")];
    await writer.checkFullRead(conn);
    await writer.idle(conn);
    expect(await entries(conn)).toEqual([]);
    expect((await rowOf(conn, "lock.a"))?.state).toBe("locked");
    await writer.onEvent(conn, changed(st("lock.a", "unlocked")));
    await writer.idle(conn);
    expect(await entries(conn)).toEqual(["changed:lock.a locked->unlocked"]);
  });

  // Kept. Mutation: the list's first-load end is not bound to the epoch it started in.
  it("an erase while a list travels, then the check and an immediate reconnect: quiet, then news", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("lock.a", "locked"), st("light.b", "on")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    await pool.query(`delete from change_log where connection_id = $1`, [conn]);
    ha.duringList = async () => {
      await eraseData(ctxA(), { scope: "connection", connectionId: conn });
    };
    await p.onWsReconnect(conn);
    await p.onEvent(conn, changed(st("light.b", "off")));
    ha.states = [st("lock.a", "locked"), st("light.b", "off")];
    await p.onWsReconnect(conn);
    await p.checkFullRead(conn);
    await p.idle(conn);
    expect(await entries(conn)).toEqual([]);
    await p.onEvent(conn, changed(st("lock.a", "unlocked")));
    await p.idle(conn);
    expect(await entries(conn)).toEqual(["changed:lock.a locked->unlocked"]);
  });

  // Kept: an erase while Home Assistant starts and the backoff read is pending.
  it("an erase while Home Assistant starts: the starting lists end nothing; the list at RUNNING is quiet; then news", async () => {
    const { eraseData } = await import("../core/erase.js");
    const { firstLoadDone } = await import("../changes/first-load.js");
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("lock.a", "locked"), st("light.b", "on")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    await pool.query(`delete from change_log where connection_id = $1`, [conn]);
    ha.coreState = "STARTING";
    ha.states = [st("light.b", "on")];
    await p.onWsReconnect(conn);
    expect(connOf(p, conn).readDue).not.toBeNull();
    await eraseData(ctxA(), { scope: "connection", connectionId: conn });
    await p.checkFullRead(conn); // a read is pending: the check adds no second reader
    await p.onEvent(conn, changed(st("light.b", "off")));
    connOf(p, conn).readDue = null;
    await p.fullRead(conn, p.connections.get(conn)); // the backoff read, still STARTING
    expect(await firstLoadDone(pool, conn)).toBe(false);
    ha.coreState = "RUNNING";
    ha.states = [st("lock.a", "locked"), st("light.b", "off")];
    await p.onEvent(conn, RUN_STATE_MOVED);
    await p.idle(conn);
    expect(await entries(conn)).toEqual([]);
    await p.onEvent(conn, changed(st("lock.a", "unlocked")));
    await p.idle(conn);
    expect(await entries(conn)).toEqual(["changed:lock.a locked->unlocked"]);
  });

  // Kept: an erase queued behind a stream write on the row, then a reconnect at once.
  it("an erase behind a stream write on the row, then an immediate reconnect: quiet", async () => {
    const { eraseData } = await import("../core/erase.js");
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("lock.a", "locked")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    await pool.query(`delete from change_log where connection_id = $1`, [conn]);
    let erased: Promise<unknown> = Promise.resolve();
    await holdingRow(conn, "lock.a", async () => {
      void p.onEvent(conn, changed(st("lock.a", "unlocked")));
      await waitFor("the stream write waiting", async () => (await lockWaiters()) >= 1);
      erased = eraseData(ctxA(), { scope: "connection", connectionId: conn });
      await waitFor("the erase waiting", async () => (await lockWaiters()) >= 2);
    });
    await erased;
    ha.states = [st("lock.a", "unlocked")];
    await p.onWsReconnect(conn);
    await p.idle(conn);
    expect(await entries(conn)).toEqual([]);
  });

  it("a loaded connection's check reads nothing", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("lock.a", "locked")], registry: [], coreState: "RUNNING", asked: {} };
    const p = await proc(conn, ha);
    const lists = ha.asked!["get_states"];
    await p.checkFullRead(conn);
    expect(ha.asked!["get_states"]).toBe(lists);
  });
});

// ── Attack 11, the run state, placeholders, unload, actions ───────────────────────────────────────────

describe.skipIf(!HAS_DB)("one writer: Home Assistant's run state", () => {
  // Attack 11. Mutations: a list removes while not running; a placeholder held whatever the run state.
  it("Home Assistant goes NOT_RUNNING and back on one socket: the list between removes nothing and holds placeholders; the list at RUNNING sweeps and writes them", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("light.a", "on"), st("light.b", "on"), st("light.c", "on")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    ha.coreState = "NOT_RUNNING";
    await p.onEvent(conn, RUN_STATE_MOVED); // Home Assistant says its run state moved
    ha.states = [st("light.a", "on"), placeholder("light.b")]; // c not loaded, b a placeholder
    await p.fullRead(conn, p.connections.get(conn));
    await p.idle(conn);
    expect(await entries(conn)).toEqual(["appeared:light.a", "appeared:light.b", "appeared:light.c"]);
    expect(connOf(p, conn).readDue).not.toBeNull(); // read again by its one reader
    ha.coreState = "RUNNING";
    await p.onEvent(conn, RUN_STATE_MOVED);
    await p.idle(conn);
    expect((await entries(conn)).slice(3)).toEqual(["changed:light.b on->unavailable", "removed:light.c"]);
    expect(connOf(p, conn).readDue).toBeNull(); // the whole list made the backoff moot
  });

  // Mutations: a placeholder never held; held whatever the run state.
  it("while Home Assistant starts its placeholder never replaces a real value; once it runs, a placeholder is the truth", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("lock.front", "locked")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    ha.coreState = "STARTING";
    await p.onWsReconnect(conn); // the socket comes back while Home Assistant starts
    await p.onEvent(conn, changed(placeholder("lock.front")));
    await p.onEvent(conn, changed(placeholder("lock.new"))); // nothing stored: inserted
    await p.idle(conn);
    expect((await rowOf(conn, "lock.front"))?.state).toBe("locked");
    expect(await entries(conn)).toEqual(["appeared:lock.front", "appeared:lock.new"]);
    ha.coreState = "RUNNING";
    await p.onEvent(conn, RUN_STATE_MOVED);
    await p.onEvent(conn, changed(placeholder("lock.front"))); // its integration did not load
    await p.idle(conn);
    expect((await entries(conn)).slice(-1)).toEqual(["changed:lock.front locked->unavailable"]);
  });

  it("a real 'unavailable' and back is two recorded changes, even while Home Assistant starts", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("sensor.door", "closed")], registry: [], coreState: "STARTING" };
    const p = await proc(conn, ha);
    await p.onEvent(conn, changed(st("sensor.door", "unavailable")));
    await p.onEvent(conn, changed(st("sensor.door", "closed")));
    await p.idle(conn);
    expect(await entries(conn)).toEqual(["appeared:sensor.door", "changed:sensor.door closed->unavailable", "changed:sensor.door unavailable->closed"]);
  });

  // Mutations: anything but STARTING counts as running; a failed get_config counts as running; no state
  // counts as not running.
  it("which answers count as running: only RUNNING, or no state at all; NOT_RUNNING, STOPPING, STARTING and a failed ask do not", async () => {
    for (const [coreState, sweeps] of [
      ["RUNNING", true],
      ["NOT_RUNNING", false],
      ["STOPPING", false],
      ["STARTING", false],
      ["throws", false],
    ] as const) {
      const conn = await makeConn(true);
      const ha: FakeHa = { states: [st("light.x", "on"), st("light.y", "on")], registry: [], coreState: "RUNNING" };
      const p = await proc(conn, ha);
      ha.coreState = coreState;
      ha.states = [st("light.x", "on")];
      await p.onWsReconnect(conn);
      await p.idle(conn);
      expect([coreState, (await rowOf(conn, "light.y"))?.deleted]).toEqual([coreState, sweeps]);
    }
    const { runningFromConfig } = await import("./homeassistant.js");
    expect(runningFromConfig({ version: "0.110" })).toBe(true);
    expect(runningFromConfig({ state: "running" })).toBe(false);
  });

  // Mutation: the list's run state is the answer after it only.
  it("a list that starts before Home Assistant runs (STARTING before, RUNNING after) removes nothing", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("light.x", "on"), st("light.y", "on")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    ha.coreState = "STARTING";
    ha.states = [st("light.x", "on")];
    ha.duringList = async () => {
      ha.coreState = "RUNNING";
    };
    await p.onWsReconnect(conn);
    await p.idle(conn);
    expect((await rowOf(conn, "light.y"))?.deleted).toBe(false);
  });

  it("a first list read while Home Assistant starts does not end the first load; the one at RUNNING does, quietly", async () => {
    const { firstLoadDone } = await import("../changes/first-load.js");
    const conn = await makeConn(false);
    const ha: FakeHa = { states: [st("light.x", "on")], registry: [], coreState: "STARTING" };
    const p = await proc(conn, ha);
    expect(await firstLoadDone(pool, conn)).toBe(false);
    ha.coreState = "RUNNING";
    await p.onEvent(conn, RUN_STATE_MOVED);
    await p.idle(conn);
    expect(await firstLoadDone(pool, conn)).toBe(true);
    expect(await entries(conn)).toEqual([]);
  });

  it("a disabled registered entity is not live: a whole list without it removes it; an enabled one is kept", async () => {
    const conn = await makeConn(true);
    const registry = [
      { entity_id: "light.off", device_id: null, area_id: null, disabled_by: "user" },
      { entity_id: "light.slow", device_id: null, area_id: null, disabled_by: null },
    ];
    const ha: FakeHa = { states: [st("light.off", "on"), st("light.slow", "on"), st("light.z", "on")], registry, coreState: "RUNNING" };
    const p = await proc(conn, ha);
    ha.states = [st("light.z", "on")];
    await p.onWsReconnect(conn);
    await p.idle(conn);
    expect((await rowOf(conn, "light.off"))?.deleted).toBe(true);
    expect((await rowOf(conn, "light.slow"))?.deleted).toBe(false);
  });

  it("an entity with no registry entry that reloads reads as removed, then returned (cannot be told apart)", async () => {
    const conn = await makeConn(true);
    const ha: FakeHa = { states: [st("sensor.template", "7")], registry: [], coreState: "RUNNING" };
    const p = await proc(conn, ha);
    await p.onEvent(conn, gone("sensor.template"));
    await p.onEvent(conn, changed(st("sensor.template", "7")));
    await p.idle(conn);
    expect(await entries(conn)).toEqual(["appeared:sensor.template", "removed:sensor.template", "returned:sensor.template"]);
  });

  // Mutation: a reader asks Home Assistant for a list after its action anyway.
  it("an action from a reader writes nothing itself; the writer's stream records its effect", async () => {
    const conn = await makeConn(true);
    await pool.query(
      `insert into home_entities (connection_id, user_id, source_object_id, entity_id, domain, state) values ($1, $2, 'light.k', 'light.k', 'light', 'off')`,
      [conn, USER],
    );
    const ha: FakeHa = { states: [st("light.k", "off")], registry: [], coreState: "RUNNING", asked: {} };
    const writer = await proc(conn, ha);
    const reader = await proc(conn, ha);
    const base = (await entries(conn)).length;
    const lists = ha.asked!["get_states"];
    const r = await reader.execute("home.light.turn_on", { entityId: "light.k" }, { userId: USER, connectionId: conn, agentId: "a" });
    expect(r.ok).toBe(true);
    await reader.idle(conn);
    expect(ha.asked!["get_states"]).toBe(lists); // the reader lists nothing
    ha.states = [st("light.k", "on")];
    await writer.onEvent(conn, changed(st("light.k", "on")));
    await writer.idle(conn);
    expect((await entries(conn)).slice(base)).toEqual(["changed:light.k off->on"]);
  });
});

// ── The read: what an agent gets ──────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("one writer: through get_changes", () => {
  // A start from now begins at the oldest transaction still open, and that gate is CLUSTER-WIDE
  // (pg_snapshot_xmin; know-what-changed.design.md, "the read gate is cluster-wide"). So a start taken
  // while any write is open anywhere on the Postgres repeats the changes made just before it (here: the
  // entity's appearance in the first list), and a read is held back while such a write stays open. Both
  // are the read's stated contract (GET_CHANGES_DESCRIPTION: "a start can repeat changes from just before
  // it"; held_back: "ask again later"). The test used to assert neither could happen, which held only on a
  // Postgres that nobody else was writing to at that instant: on a throwaway cluster shared with another
  // suite it failed about one run in three (small-debts item 4). It now allows exactly the repeat the
  // contract allows, waits out a hold against a deadline instead of a count of 50 ms naps, and proves both
  // with a transaction of its own held open across the start and the first read.
  //
  // Mutation: the leading repeat not allowed → the "open" variant goes red. (This test's old note named
  // "every process writes" as its mutation; it never went red here, because both processes write the same
  // values in the same order. Attacks 1, 5 and 6 above are the tests that catch it.)
  for (const variant of ["as it comes", "with a write open across the start"] as const) {
    it(`after a burst that both processes' streams carry, the read's entries for one entity replay to the row's value (${variant})`, async () => {
      const { getChanges } = await import("../core/changes.js");
      // The open write: another session's transaction with a transaction id, opened before the first list.
      const holder = variant === "as it comes" ? null : new pg.Client({ connectionString: process.env.DATABASE_URL });
      let holding = false;
      const release = async (): Promise<void> => {
        if (holder && holding) {
          holding = false;
          await holder.query("commit");
        }
      };
      if (holder) {
        await holder.connect();
        await holder.query("begin");
        await holder.query("select pg_current_xact_id()");
        holding = true;
      }
      try {
        const conn = await makeConn(true);
        const ha: FakeHa = { states: [st("sensor.meter", "0")], registry: [], coreState: "RUNNING" };
        const writer = await proc(conn, ha);
        const reader = await proc(conn, ha);
        const ctx: AuthContext = { userId: USER, agentId: "ha-one-writer", grantedSectors: new Set(["home"]) };
        let cursor = (await getChanges(ctx, { sectors: ["home"] })).cursor; // from now
        const burst: Promise<void>[] = [];
        for (let i = 1; i <= 200; i++) for (const p of [writer, reader]) burst.push(p.onEvent(conn, changed(st("sensor.meter", String(i)))));
        await Promise.all(burst);
        await Promise.all([writer.idle(conn), reader.idle(conn)]);

        const seen: { kind: string; fields?: Record<string, unknown>; current?: Record<string, unknown> | null }[] = [];
        const mine = (c: { connection_id: string; source_object_id?: string }) => c.connection_id === conn && c.source_object_id === "sensor.meter";
        if (holder) {
          // While the write is open, nothing after it can be read: the read says so and gives nothing.
          const held = await getChanges(ctx, { cursor, limit: 50, includeCurrent: true });
          expect(held.held_back).toBe(true);
          expect(held.changes.filter(mine)).toEqual([]);
          cursor = held.cursor;
          await release();
        }
        const deadline = Date.now() + 20_000;
        let done = false;
        while (!done) {
          const r = await getChanges(ctx, { cursor, limit: 50, includeCurrent: true });
          seen.push(...r.changes.filter(mine));
          cursor = r.cursor;
          done = !r.has_more && !r.held_back && seen.filter((c) => c.kind === "changed").length >= 200;
          if (!done && Date.now() > deadline) {
            throw new Error(`the read had ${seen.length} entries after 20 s (held_back ${r.held_back}, held_since ${r.held_since ?? "none"})`);
          }
          if (!done && !r.has_more) await new Promise((res) => setTimeout(res, 50)); // nothing more yet: ask again soon
        }

        // The one repeat the contract allows: the change made just before the start, i.e. the appearance.
        if (holder) expect(seen[0]?.kind).toBe("appeared"); // the start began before the open write
        const after = seen[0]?.kind === "appeared" && seen[0].fields === undefined ? seen.slice(1) : seen;
        let value = "0";
        for (const c of after) {
          expect(c.kind).toBe("changed");
          const [before, next] = (c.fields as { state: [string, string] }).state;
          expect(before).toBe(value);
          value = next;
        }
        expect(after).toHaveLength(200);
        expect(value).toBe((await rowOf(conn, "sensor.meter"))?.state);
        expect(value).toBe("200");
        expect(after[after.length - 1].current?.state).toBe("200");
      } finally {
        await release();
        await holder?.end();
      }
    }, 30_000);
  }
});
