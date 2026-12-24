// `connections.health` by poll and by stream (ADR 0047), end to end against a real Postgres — run only through
// `npm run test:db` / `npm run test:db:file` (a throwaway Postgres). The words are recorded by the real check
// (src/wake/health-check.ts), scripted per connection except where the production derivation is the point; the
// real core read answers (src/core/health.ts); the stateless HTTP edge and the stdio edge serve. Raw requests read
// every frame. Each test has its own invented user, key and connections. All data is invented.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { createServer as createNetServer } from "node:net";
import { PassThrough } from "node:stream";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { Client as ModernClient } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { ReadBuffer, serializeMessage, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { pool } from "../db.js";
import { startHttpEdge } from "./http.js";
import { startStdioEdge } from "./stdio.js";
import { endAgentSessions } from "./bearer.js";
import { __resetRecentWakesForTests, __setStreamTimingForTests, openStreamCount, streamsSettled } from "./events.js";
import { parseTrustedProxies } from "./oauth-bridge.js";
import { decodeCursor } from "../core/changes.js";
import { decodeHealthCursor } from "../core/health.js";
import { HEALTH_WORDS, type HealthWord } from "../core/health-word.js";
import { ALL_SECTORS } from "../auth/index.js";
import { checkHealth, deriveHealthWord, type HealthRow } from "../wake/health-check.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";
import type { EdgeAudit } from "./server.js";

const HAS_DB = !!process.env.DATABASE_URL;
const LOCAL_USER = "00000000-0000-0000-0000-000000000001";
const RUN = randomBytes(4).toString("hex");
const HEALTH = "connections.health";
const CHANGES = "changes.matched";
const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The streams' clock in this file, as in events.db.test.ts: a look every 100 ms, a second of an interval 50 ms. */
const DRIVEN = { checkMs: 100, heartbeatMinMs: 300, heartbeatMaxMs: 1_000, secondMs: 50 };
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
};

type AuditEvent = Parameters<EdgeAudit>[0];
let base = "";
let edge: ReturnType<typeof startHttpEdge>;
const auditEvents: AuditEvent[] = [];
const users: string[] = [];
const localConnectors: string[] = [];

/** The word each of this file's connections has now; every other connection in the database reads delivering. */
const script = new Map<string, HealthWord>();
const scripted = (row: HealthRow): HealthWord => script.get(row.id) ?? "delivering";
const run = () => checkHealth({ derive: scripted });

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function newUser(): Promise<string> {
  const id = randomUUID();
  users.push(id);
  await pool.query(`insert into users (id, label) values ($1, 'events-health-test')`, [id]);
  return id;
}

async function seedGrant(userId: string, sectors: string[]): Promise<{ id: string; agentId: string; key: string }> {
  const agentId = `events-health-${RUN}-${randomBytes(4).toString("hex")}`;
  const key = randomBytes(32).toString("base64url");
  const r = await pool.query(`insert into agent_grants (user_id, agent_id, key_hash, sectors, expires_at) values ($1, $2, $3, $4, $5) returning id`, [
    userId,
    agentId,
    sha256Hex(key),
    sectors,
    new Date(Date.now() + 30 * 86_400_000),
  ]);
  return { id: r.rows[0].id as string, agentId, key };
}

async function conn(userId: string, sector: string, provider = "events_test"): Promise<string> {
  const cred = await pool.query(`insert into provider_credentials (user_id, provider, custody, external_item_id) values ($1, $2, 'static_token', $3) returning id`, [
    userId,
    provider,
    randomUUID(),
  ]);
  const k = await pool.query(`insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, $3, $4, 'active') returning id`, [
    userId,
    cred.rows[0].id,
    sector,
    provider,
  ]);
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [k.rows[0].id]);
  if (userId === LOCAL_USER) localConnectors.push(k.rows[0].id as string);
  return k.rows[0].id as string;
}

async function addMail(userId: string, c: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await pool.query(
      `insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw)
       values ($1, $2, $3, 'invented subject', 'sender@example.test', now(), '{}')`,
      [c, userId, `mail-${randomUUID()}`],
    );
  }
}

const setSectors = async (grant: { id: string; agentId: string }, userId: string, sectors: string[]) => {
  await pool.query(`update agent_grants set sectors = $2 where id = $1`, [grant.id, sectors]);
  endAgentSessions(userId, grant.agentId);
};

// ── Raw requests ─────────────────────────────────────────────────────────────────────────────────────

function headersFor(token: string | null, method: string, name?: string): Record<string, string> {
  const h: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (name) h["mcp-name"] = name;
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } };
async function rpc(token: string | null, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; body: Rpc; text: string }> {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: headersFor(token, method, typeof params.name === "string" ? params.name : undefined),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }),
  });
  const text = await r.text();
  const data = (r.headers.get("content-type") ?? "").includes("text/event-stream") ? text.split("\n").filter((l) => l.startsWith("data: ")).pop()!.slice(6) : text;
  return { status: r.status, body: JSON.parse(data) as Rpc, text };
}
const poll = (token: string, name: string, args: Record<string, unknown>, cursor: string | null) => rpc(token, "events/poll", { name, arguments: args, cursor });

interface Frame {
  at: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
async function openStream(token: string, name: string, args: Record<string, unknown>, cursor: string | null = null) {
  const ac = new AbortController();
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    signal: ac.signal,
    headers: headersFor(token, "events/stream", name),
    body: JSON.stringify({ jsonrpc: "2.0", id: "s1", method: "events/stream", params: { name, arguments: args, cursor, _meta: ENVELOPE } }),
  });
  const frames: Frame[] = [];
  let closed = false;
  const done = (async () => {
    if (!(r.headers.get("content-type") ?? "").includes("text/event-stream")) {
      frames.push({ at: Date.now(), ...(JSON.parse(await r.text()) as object) });
      closed = true;
      return;
    }
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const x = await reader.read();
        if (x.done) break;
        buf += dec.decode(x.value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.startsWith("data: ")) frames.push({ at: Date.now(), ...(JSON.parse(line.slice(6)) as object) });
        }
      }
    } catch {
      // aborted by the test
    }
    closed = true;
  })();
  const until = async (pred: (f: Frame) => boolean, ms = 10_000): Promise<Frame> => {
    const end = Date.now() + ms;
    for (;;) {
      const f = frames.find(pred);
      if (f) return f;
      if (Date.now() > end || closed) throw new Error(`no such frame in ${ms} ms; got ${JSON.stringify(frames.map((x) => x.method ?? "result"))}`);
      await sleep(20);
    }
  };
  return { status: r.status, frames, until, close: () => ac.abort(), done, isClosed: () => closed };
}
const isEvent = (f: Frame) => f.method === "notifications/events/event";
type Data = { connections: { connection_id: string; sector: string; word: string; at: string }[]; baseline: string[] };
const dataOf = (f: Frame | Record<string, unknown>): Data => (("params" in f ? f.params : f) as { data: Data }).data;
/** The entries of `d` for these connections, as [id, word], sorted. */
const mine = (d: Data, ids: string[]) =>
  d.connections
    .filter((c) => ids.includes(c.connection_id))
    .map((c) => [c.connection_id, c.word])
    .sort();

/** A wake-up's `data` is exactly the published shape: the four facts per connection and the baseline, nothing else. */
function expectClosedPayload(d: unknown): void {
  const x = d as Record<string, unknown>;
  expect(Object.keys(x).sort()).toEqual(["baseline", "connections"]);
  for (const s of x.baseline as string[]) expect(ALL_SECTORS).toContain(s);
  for (const c of x.connections as Record<string, unknown>[]) {
    expect(Object.keys(c).sort()).toEqual(["at", "connection_id", "sector", "word"]);
    expect(HEALTH_WORDS).toContain(c.word);
    expect(ALL_SECTORS).toContain(c.sector);
    expect(new Date(c.at as string).toISOString()).toBe(c.at);
  }
}

/** Every frame this file reads: an event always carries a string cursor, and a `gap` is never sent. */
function expectFramesHold(frames: Frame[]): void {
  for (const f of frames) {
    expect(f.method).not.toBe("notifications/events/gap");
    if (isEvent(f)) expect(typeof f.params?.cursor).toBe("string");
  }
}

beforeAll(async () => {
  if (!HAS_DB) return;
  const port = await getFreePort();
  base = `http://127.0.0.1:${port}`;
  process.env.MCP_PUBLIC_URL = base;
  edge = startHttpEdge({ port, audit: (e) => auditEvents.push(e), bridge: { publicUrl: base, trustedProxies: parseTrustedProxies("127.0.0.1") } });
  for (let i = 0; i < 200 && edge.port === 0; i++) await sleep(5);
  __setStreamTimingForTests(DRIVEN);
}, 120_000);

afterEach(() => {
  __setStreamTimingForTests(DRIVEN);
  __resetRecentWakesForTests();
  script.clear();
});

afterAll(async () => {
  if (!HAS_DB) return;
  __setStreamTimingForTests(null);
  const closing = edge.close();
  await Promise.race([closing, sleep(5_000)]);
  const left = openStreamCount();
  await pool.query(`delete from agent_grants where agent_id like $1`, [`events-health-${RUN}-%`]);
  for (const u of users) {
    await pool.query(`delete from change_log where user_id = $1`, [u]);
    await pool.query(`delete from connectors where user_id = $1`, [u]);
    await pool.query(`delete from provider_credentials where user_id = $1`, [u]);
    await pool.query(`delete from agent_grants where user_id = $1`, [u]);
    await pool.query(`delete from users where id = $1`, [u]); // its health rows and horizons go with it
  }
  for (const c of localConnectors) {
    await pool.query(`delete from connectors where id = $1`, [c]);
    await pool.query(`delete from connection_health where connection_id = $1`, [c]);
  }
  delete process.env.MCP_PUBLIC_URL;
  await closing;
  await streamsSettled();
  await assertNoOpenSessions(pool, "events-health.db.test.ts");
  await pool.end();
  expect(left).toBe(0);
}, 120_000);

// ── Requests that exist are unchanged ─────────────────────────────────────────────────────────────────

/**
 * A value with every sealed position replaced by what it holds, so that two answers can be compared byte for
 * byte: a position is sealed afresh at every answer (a random nonce), so its text never repeats, but what it holds
 * does. One field of a changes position is set aside: `txid`, the cluster's transaction horizon at the moment of
 * the answer, which every write anywhere in the database moves (another user's sync, an audit line, the health
 * check's commit); it is not a fact of the request. A frame loses the time it arrived.
 */
function opened(v: unknown, userId: string): unknown {
  if (typeof v === "string") {
    const c = decodeCursor(v, userId);
    if (c) {
      const held = JSON.parse(JSON.stringify(c, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x))) as { position: Record<string, unknown> };
      return { changesPosition: { ...held, position: { ...held.position, txid: "(the cluster's horizon)" } } };
    }
    const h = decodeHealthCursor(v, userId);
    if (h) return { healthPosition: h };
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => opened(x, userId));
  if (v && typeof v === "object") {
    const isFrame = "method" in v || "result" in v || "error" in v;
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !(isFrame && k === "at"))
        .map(([k, x]) => [k, opened(x, userId)]),
    );
  }
  return v;
}

describe.skipIf(!HAS_DB)("requests that exist are unchanged", () => {
  // MUTATION: a health stream shares the changes stream's reconnect memory (its wake-up holds back the changes backlog) → red.
  it("what a changes.matched poll and stream get is byte for byte the same with health streams and polls beside them", async () => {
    const u = await newUser();
    const g = await seedGrant(u, ["mail", "calendar"]);
    const mc = await conn(u, "mail");
    const cal = await conn(u, "calendar");
    // An interval long enough that a backlog held back by the reconnect bound would show as heartbeats first.
    const args = { sectors: ["mail"], intervalSeconds: 60 };
    const c0 = (await poll(g.key, CHANGES, args, null)).body.result!.cursor as string;
    await addMail(u, mc, 3);
    await sleep(200);

    const observe = async () => {
      const p = (await poll(g.key, CHANGES, args, c0)).body;
      const s = await openStream(g.key, CHANGES, args, c0);
      await s.until(isEvent);
      s.close();
      await s.done;
      const upToEvent = s.frames.slice(0, s.frames.findIndex(isEvent) + 1);
      return JSON.stringify(opened({ poll: p, stream: upToEvent }, u));
    };
    const alone = await observe();
    expect((JSON.parse(alone) as { poll: { result: { events: unknown[] } } }).poll.result.events).toHaveLength(1);
    __resetRecentWakesForTests();

    // Beside them: health streams of the same key and the same arguments (one of them tells a baseline at its
    // open), health polls, and words recorded for connections of the key.
    script.set(cal, "stopped");
    script.set(mc, "needs_person");
    await run();
    const healthStreams = [await openStream(g.key, HEALTH, args), await openStream(g.key, HEALTH, {})];
    await healthStreams[0].until(isEvent);
    const hp = await poll(g.key, HEALTH, {}, null);
    await poll(g.key, HEALTH, {}, hp.body.result!.cursor as string);
    const beside = await observe();
    for (const s of healthStreams) s.close();
    await Promise.all(healthStreams.map((s) => s.done));
    expect(beside).toBe(alone);
  }, 60_000);
});

// ── The baseline ───────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("a start answers nothing and owes the baseline", () => {
  // MUTATION: the stream reads no baseline at its open (the unit tests hold the poll's half) → red.
  it("by poll: the next answer is the baseline; by stream: the first frame after `active` is it; both list what is not delivering, of the sectors followed", async () => {
    const u = await newUser();
    const g = await seedGrant(u, ["mail", "calendar"]);
    const fine = await conn(u, "mail");
    const needs = await conn(u, "mail");
    const stops = await conn(u, "calendar");
    script.set(needs, "needs_person");
    script.set(stops, "stopped");
    await run();
    const ids = [fine, needs, stops];
    const want = [
      [needs, "needs_person"],
      [stops, "stopped"],
    ].sort();

    const start = (await poll(g.key, HEALTH, {}, null)).body.result!;
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 60 * DRIVEN.secondMs });
    const next = (await poll(g.key, HEALTH, {}, start.cursor as string)).body.result!;
    const [ev] = next.events as Record<string, unknown>[];
    expect(ev).toMatchObject({ name: HEALTH, eventId: expect.stringMatching(/^hl_/) as unknown });
    expect(mine(dataOf(ev), ids)).toEqual(want);
    expect(dataOf(ev).baseline).toEqual(["calendar", "mail"]);
    expectClosedPayload(dataOf(ev));

    // No look comes within this test (checks a minute apart): only the open itself can tell the baseline.
    __setStreamTimingForTests({ ...DRIVEN, checkMs: 60_000 });
    const s = await openStream(g.key, HEALTH, {});
    await s.until(isEvent, 3_000);
    expect(s.frames.slice(0, 2).map((f) => f.method)).toEqual(["notifications/events/active", "notifications/events/event"]);
    expect(s.frames[0].params).toMatchObject({ truncated: false });
    expect(mine(dataOf(s.frames[1]), ids)).toEqual(want);
    expect(dataOf(s.frames[1]).baseline).toEqual(["calendar", "mail"]);
    expectClosedPayload(dataOf(s.frames[1]));
    s.close();
    await s.done;
    expectFramesHold(s.frames);
  }, 60_000);
});

// ── A sector given back ──────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("a sector given back after a look without it gets the baseline only (ADR 0047 decision 8)", () => {
  async function scene() {
    const u = await newUser();
    const g = await seedGrant(u, ["mail", "calendar"]);
    const mailOne = await conn(u, "mail");
    const calGone = await conn(u, "calendar");
    const calStops = await conn(u, "calendar");
    await run();
    /** While the key cannot see calendar: one calendar connection is removed, another stops. */
    const gap = async () => {
      await pool.query(`delete from connectors where id = $1`, [calGone]);
      script.set(calStops, "stopped");
      await run();
    };
    return { u, g, ids: [mailOne, calGone, calStops], calStops, gap };
  }

  // MUTATION: the poll hands back the cursor it was given, not the read's narrowed one → red.
  it("by poll, through the real key: the look without calendar narrows the position, and calendar comes back as a baseline with no removal", async () => {
    const { u, g, ids, calStops, gap } = await scene();
    const start = (await poll(g.key, HEALTH, {}, null)).body.result!.cursor as string;
    const p1 = (await poll(g.key, HEALTH, {}, start)).body.result!.cursor as string; // the baseline: nothing to tell
    await setSectors(g, u, ["mail"]);
    const look = (await poll(g.key, HEALTH, {}, p1)).body.result!;
    expect(look.events).toEqual([]);
    expect(decodeHealthCursor(look.cursor, u)?.answered).toEqual(["mail"]);
    await gap();
    await setSectors(g, u, ["mail", "calendar"]);
    const back = (await poll(g.key, HEALTH, {}, look.cursor as string)).body.result!;
    const [ev] = back.events as Record<string, unknown>[];
    expect(dataOf(ev).baseline).toEqual(["calendar"]);
    expect(mine(dataOf(ev), ids)).toEqual([[calStops, "stopped"]]);
  }, 60_000);

  // MUTATION: the stream keeps its own position, not the one its look hands back → red.
  it("by stream, through the real key: its own look without calendar narrows it, and calendar comes back as a baseline with no removal", async () => {
    const { u, g, ids, calStops, gap } = await scene();
    const s = await openStream(g.key, HEALTH, { intervalSeconds: 10 });
    await s.until((f) => f.method === "notifications/events/active");
    await sleep(3 * DRIVEN.checkMs);
    await setSectors(g, u, ["mail"]);
    // The stream's own look, with nothing to tell: the position its heartbeat carries is answered for mail only.
    await s.until((f) => f.method === "notifications/events/heartbeat" && decodeHealthCursor(f.params?.cursor, u)?.answered.join() === "mail", 5_000);
    await gap();
    await setSectors(g, u, ["mail", "calendar"]);
    const ev = await s.until(isEvent);
    expect(dataOf(ev).baseline).toEqual(["calendar"]);
    expect(mine(dataOf(ev), ids)).toEqual([[calStops, "stopped"]]);
    s.close();
    await s.done;
    expectFramesHold(s.frames);
  }, 60_000);
});

// ── Nothing but the four facts ──────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("a wake-up carries only a connection id, a sector, a word and a time", () => {
  it("text planted on the rows reaches no poll answer, no stream frame, no audit line and no log line (the production derivation)", async () => {
    const u = await newUser();
    const g = await seedGrant(u, ["mail"]);
    const plant = {
      provider: `planted-provider-${RUN}`,
      error: `planted error text ${RUN}`,
      stream: `planted stream error ${RUN}`,
      host: `planted-host-${RUN}.example.test`,
      item: `planted-item-${RUN}`,
      code: `PLANTED_CODE_${RUN}`,
    };
    const c = await conn(u, "mail", plant.provider);
    await pool.query(`update connectors set status = 'error', last_error = $2, last_error_at = now(), stream_error = $3 where id = $1`, [c, plant.error, plant.stream]);
    await pool.query(`update provider_credentials set instance_url = $2, external_item_id = $3, item_error_code = $4 where id = (select credential_id from connectors where id = $1)`, [
      c,
      `https://${plant.host}/`,
      plant.item,
      plant.code,
    ]);
    const logged: string[] = [];
    const realErr = process.stderr.write.bind(process.stderr);
    const realOut = process.stdout.write.bind(process.stdout);
    const tap = (real: typeof realErr) =>
      ((chunk: unknown, ...rest: unknown[]) => {
        logged.push(String(chunk));
        return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stderr.write;
    process.stderr.write = tap(realErr);
    process.stdout.write = tap(realOut);
    const heard: string[] = [];
    try {
      await checkHealth({ derive: deriveHealthWord });
      const start = await poll(g.key, HEALTH, {}, null);
      heard.push(start.text);
      const next = await poll(g.key, HEALTH, {}, start.body.result!.cursor as string);
      heard.push(next.text);
      const [ev] = next.body.result!.events as Record<string, unknown>[];
      expect(mine(dataOf(ev), [c])).toEqual([[c, "needs_person"]]); // not vacuous: the planted connection is told
      expectClosedPayload(dataOf(ev));
      const s = await openStream(g.key, HEALTH, {});
      await s.until(isEvent);
      s.close();
      await s.done;
      heard.push(JSON.stringify(s.frames));
    } finally {
      process.stderr.write = realErr;
      process.stdout.write = realOut;
    }
    const audits = JSON.stringify(auditEvents.filter((a) => a.userId === u));
    expect(audits).toContain(HEALTH);
    for (const text of Object.values(plant)) {
      for (const [where, body] of [
        ["wire", heard.join("\n")],
        ["audit", audits],
        ["log", logged.join("")],
      ] as const) {
        expect(body.includes(text), `${where} carries ${text}`).toBe(false);
      }
    }
  }, 60_000);
});

// ── Refusals and ends, as for changes.matched ───────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("refusals and ends are those of changes.matched", () => {
  it("an unknown or ungranted sector is refused in the read's own words, by poll and by stream; an unknown key in the parser's", async () => {
    const u = await newUser();
    const g = await seedGrant(u, ["mail"]);
    const refusal = async (name: string, how: "poll" | "stream", args: Record<string, unknown>) => {
      if (how === "poll") return (await poll(g.key, name, args, null)).body.error;
      const s = await openStream(g.key, name, args);
      await s.done;
      return s.frames[0].error;
    };
    for (const how of ["poll", "stream"] as const) {
      for (const sectors of [["calendar"], ["bogus"], ["mail", "finance"]]) {
        const mineIs = await refusal(HEALTH, how, { sectors });
        expect(mineIs?.code, `${how} ${sectors.join()}`).toBe(-32024);
        expect(mineIs).toEqual(await refusal(CHANGES, how, { sectors }));
      }
      expect(await refusal(HEALTH, how, { kinds: ["appeared"] })).toEqual({ code: -32602, message: "unknown argument: kinds (allowed: sectors, intervalSeconds)" });
    }
    expect((await poll(g.key, "connections.healthy", {}, null)).body.error).toMatchObject({ code: -32023 });
    expect(openStreamCount()).toBe(0);
  }, 60_000);

  it("a health stream ends when its key is revoked or rotated, once, with forbidden; and narrows, then ends, as its sectors are taken away", async () => {
    for (const change of ["revoked", "rotated"] as const) {
      const u = await newUser();
      const g = await seedGrant(u, ["mail"]);
      const s = await openStream(g.key, HEALTH, {});
      await s.until((f) => f.method === "notifications/events/active");
      if (change === "revoked") await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [g.id]);
      else await pool.query(`update agent_grants set key_hash = $2 where id = $1`, [g.id, sha256Hex(randomUUID())]);
      endAgentSessions(u, g.agentId);
      await s.done;
      const ends = s.frames.filter((f) => f.method === "notifications/events/terminated");
      expect(ends, change).toHaveLength(1);
      expect(ends[0].params).toMatchObject({ error: { code: -32024 } });
      expectFramesHold(s.frames);
    }
    const u = await newUser();
    const g = await seedGrant(u, ["mail", "calendar"]);
    const s = await openStream(g.key, HEALTH, { sectors: ["mail", "calendar"] });
    await s.until((f) => f.method === "notifications/events/active");
    await setSectors(g, u, ["mail"]);
    await sleep(5 * DRIVEN.checkMs);
    expect(s.isClosed()).toBe(false); // narrowed, not ended
    await setSectors(g, u, ["finance"]);
    await s.done;
    expect(s.frames.filter((f) => f.method === "notifications/events/terminated").map((f) => (f.params as { error: { code: number } }).error.code)).toEqual([-32024]);
  }, 60_000);
});

// ── Over stdio, with the package's own client ───────────────────────────────────────────────────────

function stdioTransport(toEdge: PassThrough, fromEdge: PassThrough) {
  const buffer = new ReadBuffer();
  const t: { onmessage?: (m: JSONRPCMessage) => void; onclose?: () => void; onerror?: (e: Error) => void; start(): Promise<void>; send(m: JSONRPCMessage): Promise<void>; close(): Promise<void> } = {
    async start() {
      fromEdge.on("data", (chunk: Buffer) => {
        buffer.append(chunk);
        for (let m = buffer.readMessage(); m !== null; m = buffer.readMessage()) t.onmessage?.(m);
      });
    },
    async send(m) {
      toEdge.write(serializeMessage(m));
    },
    async close() {
      toEdge.end();
      t.onclose?.();
    },
  };
  return t;
}

async function nextWithin<T>(it: AsyncIterator<T>, ms: number): Promise<T> {
  const r = await Promise.race([it.next(), sleep(ms).then(() => null)]);
  if (!r || r.done) throw new Error(`no event within ${ms} ms`);
  return r.value;
}

describe.skipIf(!HAS_DB)("over stdio, as the operator, with the package's own client", () => {
  for (const delivery of ["push", "poll"] as const) {
    it(`by ${delivery}: the baseline names the connection that needs the person, then its word when it delivers again`, async () => {
      const c = await conn(LOCAL_USER, "home");
      script.set(c, "needs_person");
      await run();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stdio = await startStdioEdge({ stdin, stdout });
      const ce = new EventsClientExtension({ pollIntervalFloorMs: 100 });
      const client = new ModernClient({ name: "local", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [ce] });
      await client.connect(stdioTransport(stdin, stdout) as never);
      const sub = await ce.subscribe({ name: HEALTH, arguments: { sectors: ["home"], intervalSeconds: 10 }, delivery });
      const it = sub[Symbol.asyncIterator]();
      const first = (await nextWithin(it, 20_000)) as unknown as { name: string; data: Data };
      expect(first.name).toBe(HEALTH);
      expect(first.data.baseline).toEqual(["home"]);
      expect(mine(first.data, [c])).toEqual([[c, "needs_person"]]);
      script.set(c, "delivering");
      await run();
      for (;;) {
        const ev = (await nextWithin(it, 20_000)) as unknown as { data: Data };
        if (mine(ev.data, [c]).length > 0) {
          expect(mine(ev.data, [c])).toEqual([[c, "delivering"]]);
          expect(ev.data.baseline).toEqual([]);
          break;
        }
      }
      await sub.cancel();
      stdin.end();
      await stdio.closed;
      await stdio.close();
    }, 60_000);
  }
});
