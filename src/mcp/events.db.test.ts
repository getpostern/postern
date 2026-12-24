// Wake-ups by poll and by stream (ADR 0046), end to end against a real Postgres — run only through
// `npm run test:db` / `npm run test:db:file` (a throwaway Postgres). Changes are made by real writes through
// the generated capture triggers. The package's own 2.x client drives the stateless HTTP edge and the stdio
// edge; raw requests drive the authorization paths, so that every frame and every refusal can be read.
// Each test has its own invented user, keys and connections. All data is invented.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createServer as createNetServer } from "node:net";
import { PassThrough } from "node:stream";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernHttpTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { ReadBuffer, serializeMessage, type JSONRPCMessage } from "@modelcontextprotocol/server";
import pg from "pg";
import { pool } from "../db.js";
import { startHttpEdge } from "./http.js";
import { startStdioEdge } from "./stdio.js";
import { endAgentSessions } from "./bearer.js";
import { __resetRecentWakesForTests, __setStreamTimingForTests, endStream, listStreams, openStreamCount, recentWakeCount, streamsSettled, unsettledStreamCount } from "./events.js";
import { REMOVED_MESSAGE } from "../wake/requests.js";
import { parseTrustedProxies } from "./oauth-bridge.js";
import { lockTestResource } from "../test-support/advisory-lock.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";
import type { EdgeAudit } from "./server.js";

const HAS_DB = !!process.env.DATABASE_URL;
const LOCAL_USER = "00000000-0000-0000-0000-000000000001";
const REDIRECT = "https://client.test/cb"; // never dialed
const RUN = randomBytes(4).toString("hex");
const NAME = "changes.matched";
const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * The streams' clock in this file: a check every 100 ms, heartbeats within a second, and one second of
 * `intervalSeconds` lasting 50 ms (so the shortest interval, 10 s, is half a second). Driven, not waited for;
 * the arguments are still checked against the real bounds. ONE test runs on the real second (REAL_SECOND):
 * the package's client polling at the interval Postern answers.
 */
const DRIVEN = { checkMs: 100, heartbeatMinMs: 300, heartbeatMaxMs: 1_000, secondMs: 50 };
const REAL_SECOND = { ...DRIVEN, secondMs: 1_000 };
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
let releaseClientsLock: (() => Promise<void>) | undefined;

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
  await pool.query(`insert into users (id, label) values ($1, 'events-test')`, [id]);
  return id;
}

async function seedGrant(userId: string, sectors: string[], expiresAt?: Date): Promise<{ id: string; agentId: string; key: string }> {
  const agentId = `events-${RUN}-${randomBytes(4).toString("hex")}`;
  const key = randomBytes(32).toString("base64url");
  const r = await pool.query(
    `insert into agent_grants (user_id, agent_id, key_hash, sectors, expires_at) values ($1, $2, $3, $4, $5) returning id`,
    [userId, agentId, sha256Hex(key), sectors, expiresAt ?? new Date(Date.now() + 30 * 86_400_000)],
  );
  return { id: r.rows[0].id as string, agentId, key };
}

/** A connection whose first load is over, so its writes are news (the fact the record reads). */
async function conn(userId: string, sector: string): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id) values ($1, 'events_test', 'static_token', $2) returning id`,
    [userId, randomUUID()],
  );
  const k = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, $3, 'events_test', 'active') returning id`,
    [userId, cred.rows[0].id, sector],
  );
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [k.rows[0].id]);
  if (userId === LOCAL_USER) localConnectors.push(k.rows[0].id as string);
  return k.rows[0].id as string;
}

/** `n` new mails, through the capture trigger (one `appeared` each). Returns their row ids. */
async function addMail(userId: string, c: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await pool.query(
      `insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw)
       values ($1, $2, $3, 'invented subject', 'sender@example.test', now(), '{}') returning id`,
      [c, userId, `mail-${randomUUID()}`],
    );
    ids.push(r.rows[0].id as string);
  }
  return ids;
}
const addContact = async (userId: string, c: string): Promise<string> =>
  (await pool.query(
    `insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, $3, 'Invented Person', '{}') returning id`,
    [c, userId, `contact-${randomUUID()}`],
  )).rows[0].id as string;

/** A bridge token pair for a grant, through the real /token endpoint (a planted, single-use code). */
async function mintPair(grantId: string): Promise<{ access_token: string }> {
  const clientId = `pcgcl_dir_events_${randomBytes(4).toString("hex")}`;
  await pool.query(`insert into oauth_bridge_clients (client_id, client_name, redirect_uris) values ($1, $2, $3)`, [clientId, "events test client", [REDIRECT]]);
  const verifier = randomBytes(32).toString("base64url");
  const code = "pcgac_" + randomBytes(32).toString("base64url");
  await pool.query(
    `insert into oauth_bridge_codes (code_hash, client_id, agent_grant_id, code_challenge, redirect_uri, resource, expires_at) values ($1, $2, $3, $4, $5, $6, $7)`,
    [sha256Hex(code), clientId, grantId, createHash("sha256").update(verifier).digest("base64url"), REDIRECT, `${base}/mcp`, new Date(Date.now() + 5 * 60_000)],
  );
  const res = await fetch(`${base}/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string };
}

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
async function rpc(token: string | null, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; body: Rpc }> {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: headersFor(token, method, typeof params.name === "string" ? params.name : undefined),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }),
  });
  const text = await r.text();
  const data = (r.headers.get("content-type") ?? "").includes("text/event-stream") ? text.split("\n").filter((l) => l.startsWith("data: ")).pop()!.slice(6) : text;
  return { status: r.status, body: JSON.parse(data) as Rpc };
}
const poll = (token: string, args: Record<string, unknown>, cursor: string | null) => rpc(token, "events/poll", { name: NAME, arguments: args, cursor });

interface Frame {
  at: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
/** A raw stream: every frame it sends, with the time it came. */
async function openStream(token: string, args: Record<string, unknown>, cursor: string | null = null, at = base) {
  const ac = new AbortController();
  const r = await fetch(`${at}/mcp`, {
    method: "POST",
    signal: ac.signal,
    headers: headersFor(token, "events/stream", NAME),
    body: JSON.stringify({ jsonrpc: "2.0", id: "s1", method: "events/stream", params: { name: NAME, arguments: args, cursor, _meta: ENVELOPE } }),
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
const isTerminated = (f: Frame) => f.method === "notifications/events/terminated";

/** A poll that starts from now, past this user's own earlier writes (the gate is the cluster's). */
async function pollFromNow(token: string, args: Record<string, unknown>): Promise<string> {
  const r = await poll(token, args, null);
  expect(r.body.result?.events).toEqual([]);
  return r.body.result!.cursor as string;
}
/** Poll until an event comes (a write held open elsewhere on the shared cluster can hold the gate). */
async function pollUntilEvent(token: string, args: Record<string, unknown>, cursor: string, ms = 15_000): Promise<Rpc["result"]> {
  const end = Date.now() + ms;
  for (;;) {
    const r = await poll(token, args, cursor);
    const evs = (r.body.result?.events ?? []) as unknown[];
    if (evs.length > 0 || Date.now() > end) return r.body.result;
    await sleep(100);
  }
}

beforeAll(async () => {
  if (!HAS_DB) return;
  releaseClientsLock = await lockTestResource("oauth_bridge_clients");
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
});

afterAll(async () => {
  if (!HAS_DB) return;
  __setStreamTimingForTests(null);
  // The rows go first: a run that fails with streams still held must leave no user behind (every user left
  // makes the record's prune, which walks every user, slower for every suite). The close ends the streams at
  // once; the server itself then waits for the clients' idle connections, as it always has.
  const closing = edge.close();
  await Promise.race([closing, sleep(5_000)]);
  const left = openStreamCount(); // said after the cleanup
  await pool.query(`delete from agent_grants where agent_id like $1`, [`events-${RUN}-%`]);
  await pool.query(`delete from oauth_bridge_clients where client_name = 'events test client'`);
  for (const u of users) {
    await pool.query(`delete from change_log where user_id = $1`, [u]); // by its index, before the cascade would scan for it
    await pool.query(`delete from connectors where user_id = $1`, [u]);
    await pool.query(`delete from provider_credentials where user_id = $1`, [u]);
    await pool.query(`delete from agent_grants where user_id = $1`, [u]);
    await pool.query(`delete from users where id = $1`, [u]);
  }
  for (const c of localConnectors) await pool.query(`delete from connectors where id = $1`, [c]);
  delete process.env.MCP_PUBLIC_URL;
  await releaseClientsLock?.();
  await closing;
  // Every stream's last check is over: no session of this file is left working or in a transaction.
  await streamsSettled();
  await assertNoOpenSessions(pool, "events.db.test.ts");
  await pool.end();
  expect(left).toBe(0);
}, 120_000);

// ── 1. The package's own client, end to end ─────────────────────────────────────────────────────────

/** A client-side transport over the stdio edge's streams, framed as the stdio binding frames it. */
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

type Occurrence = { eventId: string; name: string; timestamp: string; data: Record<string, unknown> };

/**
 * What a woken agent with no position yet does, as the description says: read from `data.from` (its first
 * wake-up). And an agent whose client dropped `data`: `since` set to the wake-up's `timestamp`. Both hold
 * the writes.
 */
async function readAsWoken(call: (args: Record<string, unknown>) => Promise<Record<string, unknown>>, ev: Occurrence, written: string[]): Promise<void> {
  const fromRead = await call({ cursor: ev.data.from });
  const records = (fromRead.changes as { record_id: string; kind: string }[]).map((c) => c.record_id);
  expect(records.sort()).toEqual([...written].sort());
  const sinceRead = await call({ since: ev.timestamp });
  const sinceRecords = (sinceRead.changes as { record_id: string }[]).map((c) => c.record_id);
  for (const id of written) expect(sinceRecords).toContain(id);
}

describe.skipIf(!HAS_DB)("the package's 2.x client is woken by Postern, and reads what the wake-up points at", () => {
  for (const delivery of ["push", "poll"] as const) {
    it(`over HTTP, by ${delivery}: list, start from now, three new mails, one wake-up of three, get_changes from data.from returns those three`, async () => {
      // The one real-time case: the client polls at the `nextPollMs` Postern answers, 10 real seconds.
      if (delivery === "poll") __setStreamTimingForTests(REAL_SECOND);
      const u = await newUser();
      const mc = await conn(u, "mail");
      const grant = await seedGrant(u, ["mail", "contacts"]);
      const ce = new EventsClientExtension({ pollIntervalFloorMs: 100 });
      const client = new ModernClient({ name: "woken", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [ce] });
      await client.connect(new ModernHttpTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${grant.key}` } } }));
      expect(ce.supported).toBe(true);
      const listed = await ce.list();
      expect(listed.events.map((e) => [e.name, e.delivery])).toEqual([
        [NAME, ["poll", "push", "webhook"]], // webhook: a caller with a key
        ["connections.health", ["poll", "push", "webhook"]],
      ]);
      const sub = await ce.subscribe({ name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery });
      expect(sub.deliveryMode).toBe(delivery);
      const it = sub[Symbol.asyncIterator]();
      await sleep(300);
      const written = await addMail(u, mc, 3);
      const ev = (await nextWithin(it, delivery === "poll" ? 20_000 : 10_000)) as Occurrence;
      expect(ev.name).toBe(NAME);
      expect(ev.data).toEqual({ status: "ok", count: 3, more: false, kinds: { appeared: 3 }, sectors: ["mail"], objects: ["mail"], from: expect.any(String) });
      const call = async (args: Record<string, unknown>) => {
        const r = (await client.callTool({ name: "get_changes", arguments: args })) as { content: { text: string }[] };
        return JSON.parse(r.content[0].text) as Record<string, unknown>;
      };
      await readAsWoken(call, ev, written);
      await sub.cancel();
      await client.close();
    }, 40_000);
  }

  it("over stdio, by push and by poll, as the operator", async () => {
    const mc = await conn(LOCAL_USER, "mail");
    for (const delivery of ["push", "poll"] as const) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stdio = await startStdioEdge({ stdin, stdout });
      const ce = new EventsClientExtension({ pollIntervalFloorMs: 100 });
      const client = new ModernClient({ name: "local", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [ce] });
      await client.connect(stdioTransport(stdin, stdout) as never);
      expect(client.getServerCapabilities()?.extensions).toEqual({ "io.modelcontextprotocol/events": {} });
      const sub = await ce.subscribe({ name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery });
      const it = sub[Symbol.asyncIterator]();
      await sleep(300);
      const written = await addMail(LOCAL_USER, mc, 2);
      const ev = (await nextWithin(it, delivery === "poll" ? 20_000 : 10_000)) as Occurrence;
      expect(ev.data).toMatchObject({ count: 2, kinds: { appeared: 2 } });
      const call = async (args: Record<string, unknown>) => {
        const r = (await client.callTool({ name: "get_changes", arguments: args })) as { content: { text: string }[] };
        return JSON.parse(r.content[0].text) as Record<string, unknown>;
      };
      const fromRead = await call({ cursor: ev.data.from });
      expect((fromRead.changes as { record_id: string }[]).map((c) => c.record_id).sort()).toEqual([...written].sort());
      await sub.cancel();
      stdin.end();
      await stdio.closed;
      await stdio.close();
    }
    expect(openStreamCount()).toBe(0);
  }, 60_000);
});

// ── 1b. An agent that does what the description says ────────────────────────────────────────────────

type ChangeRow = { change_id: string; record_id: string };
async function getChanges(token: string, args: Record<string, unknown>): Promise<{ changes: ChangeRow[]; cursor: string; has_more: boolean; status: string }> {
  const r = await rpc(token, "tools/call", { name: "get_changes", arguments: args });
  const text = (r.body.result as { content: { text: string }[] }).content[0].text;
  return JSON.parse(text) as { changes: ChangeRow[]; cursor: string; has_more: boolean; status: string };
}

/**
 * An agent that follows WAKE_EVENT_DESCRIPTION to the letter: it keeps its own position (the cursor its last
 * get_changes call returned) and reads from it, following has_more. With no position yet it starts from
 * `data.from`, or, when its client dropped `data`, from `since` set to the wake-up's timestamp.
 */
function describedAgent(token: string, dropsData: boolean) {
  let position: string | null = null;
  const read: string[] = [];
  let counted = 0;
  return {
    read,
    counted: () => counted,
    async woken(ev: Occurrence): Promise<void> {
      counted += Number(ev.data.count ?? 0);
      let args: Record<string, unknown> = position ? { cursor: position } : dropsData ? { since: ev.timestamp } : { cursor: ev.data.from };
      for (;;) {
        const r = await getChanges(token, { ...args, limit: 25 });
        read.push(...r.changes.map((c) => c.change_id));
        position = r.cursor;
        if (!r.has_more) break;
        args = { cursor: position };
      }
    },
  };
}

/** Concurrent writers over two sectors: inserts, updates, and one writer that holds its transaction open. */
async function busyWriters(u: string, mc: string, cc: string): Promise<void> {
  const contacts = await Promise.all([addContact(u, cc), addContact(u, cc)]);
  const held = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await held.connect();
  await held.query("begin");
  await held.query(
    `insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw)
     values ($1, $2, $3, 'held subject', 'sender@example.test', now(), '{}')`,
    [mc, u, `mail-${randomUUID()}`],
  );
  const writer = async (w: number) => {
    for (let i = 0; i < 15; i++) {
      if (i % 3 === 0) {
        await pool.query(`update contacts set display_name = $2 where id = $1`, [contacts[w % 2], `Invented ${w}-${i}`]);
      } else {
        await addMail(u, mc, 1);
      }
      await sleep(Math.floor(Math.random() * 60));
    }
  };
  const writers = Promise.all([0, 1, 2, 3].map(writer));
  try {
    await sleep(1_500);
  } finally {
    await held.query("commit"); // the lowest transaction id, committed in the middle of the others
    await held.end();
  }
  await writers;
}

describe.skipIf(!HAS_DB)("an agent that does what the event's description says reads every change exactly once", () => {
  // D1. Mutations: tell `data.from` as the probe (a wake-up's range would start past what it counts); count a
  // regained or reset range twice; any change of the description's model (from data.from at every wake-up
  // reads past a wake-up's range; since from the agent's own clock misses a write that began before it).
  it("over a busy record with concurrent writers, by push with data, by push without data, and by poll", async () => {
    const u = await newUser();
    const [mc, cc] = [await conn(u, "mail"), await conn(u, "contacts")];
    const grant = await seedGrant(u, ["mail", "contacts"]);
    const pushAgent = describedAgent(grant.key, false);
    const bareAgent = describedAgent(grant.key, true);
    const pollAgent = describedAgent(grant.key, false);
    const push = await openStream(grant.key, { intervalSeconds: 10 });
    const bare = await openStream(grant.key, { intervalSeconds: 11 });
    await push.until((f) => f.method === "notifications/events/active");
    await bare.until((f) => f.method === "notifications/events/active");
    let pollCursor = await pollFromNow(grant.key, { intervalSeconds: 10 });
    let stop = false;
    const handled = new Set<Frame>();
    const follow = async (st: typeof push, agent: ReturnType<typeof describedAgent>) => {
      while (!stop) {
        const f = st.frames.find((x) => isEvent(x) && !handled.has(x));
        if (f) {
          handled.add(f);
          await agent.woken(f.params as unknown as Occurrence);
        } else await sleep(50);
      }
    };
    const polling = (async () => {
      while (!stop) {
        const r = (await poll(grant.key, { intervalSeconds: 10 }, pollCursor)).body.result!;
        expect((r.events as unknown[]).length).toBeLessThanOrEqual(1);
        for (const ev of r.events as Occurrence[]) await pollAgent.woken(ev);
        pollCursor = r.cursor as string;
        await sleep(Math.min(Number(r.nextPollMs), 1_000)); // sooner than asked, as a client may: still once each
      }
    })();
    const agents = [follow(push, pushAgent), follow(bare, bareAgent)];
    const truthFrom = (await getChanges(grant.key, {})).cursor; // "now", before any write
    await busyWriters(u, mc, cc);
    // The truth: every change this user has, read in one go after the writers are done.
    let truth: string[] = [];
    for (const end = Date.now() + 40_000; Date.now() < end; ) {
      truth = [];
      let args: Record<string, unknown> = { cursor: truthFrom };
      for (;;) {
        const r = await getChanges(grant.key, { ...args, limit: 500 });
        truth.push(...r.changes.map((c) => c.change_id));
        if (!r.has_more) break;
        args = { cursor: r.cursor };
      }
      if (truth.length === 2 + 1 + 60 && [pushAgent, bareAgent, pollAgent].every((a) => a.read.length >= truth.length)) break;
      await sleep(250);
    }
    stop = true;
    await Promise.all([...agents, polling]);
    expect(truth).toHaveLength(63);
    for (const [name, agent] of [["push", pushAgent], ["push without data", bareAgent], ["poll", pollAgent]] as const) {
      expect(new Set(agent.read).size, `${name}: read twice`).toBe(agent.read.length);
      expect([...agent.read].sort(), `${name}: read all`).toEqual([...truth].sort());
      expect(agent.counted(), `${name}: the wake-ups' counts`).toBe(truth.length);
    }
    for (const st of [push, bare]) {
      expect(st.frames.filter((f) => f.method === "notifications/events/error" || isTerminated(f))).toEqual([]);
      st.close();
      await st.done;
    }
  }, 90_000);
});

// ── 2. Authorization on every path ──────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("authorization: a wake-up never shows more than the key may read now", () => {
  it("no bearer and a refused bearer get 401 on every events method, and read nothing", async () => {
    for (const [method, params] of [["events/list", {}], ["events/poll", { name: NAME, cursor: null }], ["events/stream", { name: NAME, cursor: null }]] as const) {
      expect((await rpc(null, method, params)).status, method).toBe(401);
      expect((await rpc(randomBytes(32).toString("base64url"), method, params)).status, method).toBe(401);
    }
    expect(openStreamCount()).toBe(0);
  });

  it("a sector the key is not granted is refused (forbidden) for a poll and for a stream", async () => {
    const u = await newUser();
    const grant = await seedGrant(u, ["contacts"]);
    const p = await poll(grant.key, { sectors: ["mail"] }, null);
    expect(p.body.error?.code).toBe(-32024);
    const s = await openStream(grant.key, { sectors: ["mail"] });
    const refused = await s.until(() => true);
    expect(refused.error?.code).toBe(-32024);
    expect(openStreamCount()).toBe(0);
  });

  it("a sector taken away between two polls is no longer counted by default; named, alone or with another, it is refused as get_changes refuses it", async () => {
    const u = await newUser();
    const [mc, cc] = [await conn(u, "mail"), await conn(u, "contacts")];
    const grant = await seedGrant(u, ["mail", "contacts"]);
    const cursor = await pollFromNow(grant.key, {});
    const named = await pollFromNow(grant.key, { sectors: ["contacts", "mail"] });
    await pool.query(`update agent_grants set sectors = $2 where id = $1`, [grant.id, ["contacts"]]);
    await addMail(u, mc, 2);
    await addContact(u, cc);
    const r = await pollUntilEvent(grant.key, {}, cursor);
    expect((r!.events as Occurrence[])[0].data).toMatchObject({ count: 1, sectors: ["contacts"] });
    expect((await poll(grant.key, { sectors: ["contacts", "mail"] }, named)).body.error?.code).toBe(-32024);
    expect((await poll(grant.key, { sectors: ["mail"] }, cursor)).body.error?.code).toBe(-32024);
  });

  // B1. Mutations: refuse a wider sector under a cursor at a poll (the poll would be deaf for good); keep
  // `covered` from the open (a stream would not follow the regained sector); end the stream at a narrowing.
  it("a sector taken away and given back is followed again from then, by a poll with its old cursor and by a held stream; nothing else is lost or counted twice", async () => {
    const u = await newUser();
    const [mc, cc] = [await conn(u, "mail"), await conn(u, "contacts")];
    const grant = await seedGrant(u, ["mail", "contacts"]);
    const named = await pollFromNow(grant.key, { sectors: ["contacts", "mail"] });
    const all = await pollFromNow(grant.key, {});
    const s = await openStream(grant.key, { sectors: ["contacts", "mail"], intervalSeconds: 10 });
    const d = await openStream(grant.key, { intervalSeconds: 10 });
    await s.until((f) => f.method === "notifications/events/active");
    await d.until((f) => f.method === "notifications/events/active");
    // Taken away.
    await pool.query(`update agent_grants set sectors = $2 where id = $1`, [grant.id, ["contacts"]]);
    endAgentSessions(u, grant.agentId);
    await sleep(300);
    await addMail(u, mc, 2); // in the gap: not this key's to be told
    await addContact(u, cc);
    const gapNamed = await poll(grant.key, { sectors: ["contacts", "mail"] }, named);
    expect(gapNamed.body.error?.code).toBe(-32024);
    expect(gapNamed.body.error?.message).toContain("mail");
    const gapAll = await pollUntilEvent(grant.key, {}, all);
    expect((gapAll!.events as Occurrence[])[0].data).toMatchObject({ count: 1, sectors: ["contacts"] });
    const [e1, e2] = [await s.until(isEvent, 15_000), await d.until(isEvent, 15_000)];
    for (const e of [e1, e2]) expect((e.params as unknown as Occurrence).data).toMatchObject({ count: 1, sectors: ["contacts"] });
    // Given back: followed again from then.
    await pool.query(`update agent_grants set sectors = $2 where id = $1`, [grant.id, ["mail", "contacts"]]);
    endAgentSessions(u, grant.agentId);
    await sleep(500);
    await addMail(u, mc, 3);
    const back = await pollUntilEvent(grant.key, { sectors: ["contacts", "mail"] }, named);
    // The old cursor (from before the gap) is answered: the contact of the gap, and the mail of the gap and
    // after, are what a get_changes call with that cursor's sectors returns from it now.
    expect((back!.events as Occurrence[])[0].data).toMatchObject({ status: "ok", count: 6, sectors: ["contacts", "mail"] });
    const backAll = await pollUntilEvent(grant.key, {}, gapAll!.cursor as string);
    expect((backAll!.events as Occurrence[])[0].data).toMatchObject({ count: 3, sectors: ["mail"] });
    for (const [st, before] of [[s, e1], [d, e2]] as const) {
      const next = await st.until((f) => isEvent(f) && f !== before, 25_000);
      expect((next.params as unknown as Occurrence).data).toMatchObject({ count: 3, sectors: ["mail"] });
      expect(st.frames.filter((f) => f.method === "notifications/events/error" || isTerminated(f))).toEqual([]);
      st.close();
      await st.done;
    }
  }, 60_000);

  // Fix 1. Mutation: drop the named sectors of a later poll that are unknown or not granted (a silent drop).
  it("every poll refuses a named sector that is unknown or not granted, as get_changes does, and a list too long before it is walked", async () => {
    const u = await newUser();
    await conn(u, "mail");
    const grant = await seedGrant(u, ["mail"]);
    const cursor = await pollFromNow(grant.key, { sectors: ["mail"] });
    // A name is the caller's own text: it comes back to the caller, and goes into an audit row as a value
    // (as get_changes's does), never into a log line.
    const logged: string[] = [];
    const spies = (["error", "log", "warn", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" "))));
    try {
      for (const sectors of [["mail", "contacts"], ["mail", "no-such-sector"], ["mail", "x\n[audit] forged line"]]) {
        const r = await poll(grant.key, { sectors }, cursor);
        expect(r.body.error?.code, JSON.stringify(sectors)).toBe(-32024);
        const g = await rpc(grant.key, "tools/call", { name: "get_changes", arguments: { cursor, sectors } });
        expect(JSON.stringify(g.body)).toContain(JSON.stringify(r.body.error!.message).slice(1, -1)); // the same words as get_changes
        const row = auditEvents.filter((e) => e.agentId === grant.agentId && e.tool === "events_poll").at(-1)!;
        expect(row.denyReason).toBe(r.body.error!.message);
      }
    } finally {
      for (const sp of spies) sp.mockRestore();
    }
    expect(logged.filter((l) => l.includes("forged"))).toEqual([]);
    const long = await poll(grant.key, { sectors: Array.from({ length: 10_000 }, (_, i) => `s${i}`) }, cursor);
    expect(long.body.error?.code).toBe(-32602);
  });

  // Point 6 of the sealed position (plan, "A position tells nothing about what the caller may not read").
  // Mutations: the event id made from cursor text (every answer's cursor is sealed afresh, so a replay would
  // get a new id); anything of another sector or user in the event.
  it("a wake-up tells nothing of what the key may not read: the same range gives the same event, whatever other sectors and users write", async () => {
    const [u, x] = [await newUser(), await newUser()];
    const [mc, cc, xm] = [await conn(u, "mail"), await conn(u, "contacts"), await conn(x, "mail")];
    const grant = await seedGrant(u, ["mail"]);
    const cursor = await pollFromNow(grant.key, {});
    await addMail(u, mc, 2);
    const first = await pollUntilEvent(grant.key, {}, cursor);
    const e1 = (first!.events as Occurrence[])[0];
    // The same user's contacts (not granted to this key) and another user's mail, many of them.
    for (let i = 0; i < 20; i++) await addContact(u, cc);
    await addMail(x, xm, 30);
    const again = (await poll(grant.key, {}, cursor)).body.result!;
    const e2 = (again.events as Occurrence[])[0];
    expect(again.cursor).not.toBe(first!.cursor); // sealed afresh
    expect(e2.eventId).toBe(e1.eventId);
    expect({ ...e2, data: { ...e2.data, from: "" } }).toEqual({ ...e1, data: { ...e1.data, from: "" } });
    expect(e1.data).toEqual({ status: "ok", count: 2, more: false, kinds: { appeared: 2 }, sectors: ["mail"], objects: ["mail"], from: expect.any(String) });
    // Another range with the same counts is another event: the id names the changes, not only how many.
    const next = (await poll(grant.key, {}, first!.cursor as string)).body.result!;
    expect(next.events).toEqual([]);
    await addMail(u, mc, 2);
    const twin = (await pollUntilEvent(grant.key, {}, next.cursor as string))!;
    const e3 = (twin.events as Occurrence[])[0];
    expect({ ...e3.data, from: "" }).toEqual({ ...e1.data, from: "" });
    expect(e3.eventId).not.toBe(e1.eventId);
    // Another range is another event.
    await addMail(u, mc, 1);
    const later = (await pollUntilEvent(grant.key, {}, cursor))!;
    for (let i = 0; i < 50 && (later.events as Occurrence[])[0].data.count !== 5; i++) Object.assign(later, (await poll(grant.key, {}, cursor)).body.result);
    expect((later.events as Occurrence[])[0].data.count).toBe(5);
    expect((later.events as Occurrence[])[0].eventId).not.toBe(e1.eventId);
  });

  it("another user's changes never count; a position is shared by the keys of one user, each counting what it may read; another user's key is told to start again", async () => {
    const [ux, uy] = [await newUser(), await newUser()];
    const [mx, cx, my] = [await conn(ux, "mail"), await conn(ux, "contacts"), await conn(uy, "mail")];
    const a = await seedGrant(ux, ["mail", "contacts"]);
    const b = await seedGrant(ux, ["contacts"]);
    const c = await seedGrant(uy, ["mail", "contacts"]);
    const cursor = await pollFromNow(a.key, {});
    await addMail(ux, mx, 3);
    await addContact(ux, cx);
    await addMail(uy, my, 5); // another user's mail: never counted for X
    const asA = await pollUntilEvent(a.key, {}, cursor);
    expect((asA!.events as Occurrence[])[0].data).toMatchObject({ count: 4 });
    const asB = await pollUntilEvent(b.key, {}, cursor);
    expect((asB!.events as Occurrence[])[0].data).toMatchObject({ count: 1, sectors: ["contacts"] });
    // Another user with X's position: a position is sealed for its user, so it is not one Postern gave this
    // caller. The one answer: start again (truncated, a fresh position, no event), as the read answers it.
    const asC = (await poll(c.key, {}, cursor)).body.result!;
    expect(asC).toMatchObject({ events: [], truncated: true, hasMore: false });
    const read = await rpc(c.key, "tools/call", { name: "get_changes", arguments: { cursor } });
    expect(JSON.parse((read.body.result as { content: { text: string }[] }).content[0].text)).toMatchObject({ status: "reset", truncated: true, count: 0 });
  });

  it("revoked, rotated, expired between two polls: the next poll is refused", async () => {
    const u = await newUser();
    for (const change of ["revoked", "rotated", "expired"] as const) {
      const grant = await seedGrant(u, ["mail"]);
      const cursor = await pollFromNow(grant.key, {});
      if (change === "revoked") await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
      if (change === "rotated") await pool.query(`update agent_grants set key_hash = $2 where id = $1`, [grant.id, sha256Hex(randomUUID())]);
      if (change === "expired") await pool.query(`update agent_grants set expires_at = now() - interval '1 second' where id = $1`, [grant.id]);
      expect((await poll(grant.key, {}, cursor)).status, change).toBe(401);
    }
  });

  for (const [change, reason] of [["revoked", "revoked"], ["rotated", "rotated"], ["expired", "expired"]] as const) {
    it(`a stream ends when its key is ${change}: at once in this process with the operator verb's sweep, and at its next check without it`, async () => {
      const u = await newUser();
      for (const sweep of [true, false]) {
        const grant = await seedGrant(u, ["mail"]);
        const s = await openStream(grant.key, {});
        await s.until((f) => f.method === "notifications/events/active");
        if (change === "revoked") await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
        if (change === "rotated") await pool.query(`update agent_grants set key_hash = $2 where id = $1`, [grant.id, sha256Hex(randomUUID())]);
        if (change === "expired") await pool.query(`update agent_grants set expires_at = now() - interval '1 second' where id = $1`, [grant.id]);
        if (!sweep) __setStreamTimingForTests({ checkMs: 5_000 }); // the production check, as in another process
        const t0 = Date.now();
        if (sweep) endAgentSessions(u, grant.agentId);
        const end = await s.until(isTerminated, 8_000);
        const ms = end.at - t0;
        expect(end.params?.error).toMatchObject({ code: -32024 });
        expect(ms, `${change}, sweep ${sweep}`).toBeLessThan(sweep ? 1_000 : 5_500);
        await s.done;
        expect(auditEvents.filter((e) => e.agentId === grant.agentId && e.tool === "events_stream").map((e) => e.decision)).toEqual(["allow", "deny"]);
        expect(auditEvents.find((e) => e.agentId === grant.agentId && e.decision === "deny")?.denyReason).toBe(reason);
        __setStreamTimingForTests(DRIVEN);
      }
      expect(openStreamCount()).toBe(0);
    }, 30_000);
  }

  it("a stream narrows when one of its named sectors is taken away, and ends when the last one is", async () => {
    const u = await newUser();
    const [mc, cc] = [await conn(u, "mail"), await conn(u, "contacts")];
    const grant = await seedGrant(u, ["mail", "contacts"]);
    const s = await openStream(grant.key, { sectors: ["contacts", "mail"], intervalSeconds: 10 });
    await s.until((f) => f.method === "notifications/events/active");
    await pool.query(`update agent_grants set sectors = $2 where id = $1`, [grant.id, ["contacts"]]);
    endAgentSessions(u, grant.agentId);
    await addMail(u, mc, 2);
    await addContact(u, cc);
    const ev = await s.until(isEvent);
    expect((ev.params as unknown as Occurrence).data).toMatchObject({ count: 1, sectors: ["contacts"] });
    await pool.query(`update agent_grants set sectors = $2 where id = $1`, [grant.id, []]);
    endAgentSessions(u, grant.agentId);
    expect((await s.until(isTerminated, 2_000)).params?.error).toMatchObject({ code: -32024 });
    await s.done;
  });

  it("a bridge token: polled and streamed as its agent; the stream ends when its token row goes, and when the grant is revoked", async () => {
    const u = await newUser();
    const mc = await conn(u, "mail");
    const grant = await seedGrant(u, ["mail"]);
    const { access_token } = await mintPair(grant.id);
    const cursor = await pollFromNow(access_token, {});
    await addMail(u, mc, 1);
    expect(((await pollUntilEvent(access_token, {}, cursor))!.events as Occurrence[])[0].data.count).toBe(1);
    const s = await openStream(access_token, {});
    await s.until((f) => f.method === "notifications/events/active");
    await pool.query(`delete from oauth_bridge_tokens where access_hash = $1`, [sha256Hex(access_token)]);
    expect((await s.until(isTerminated, 2_000)).params?.error).toMatchObject({ code: -32024 });
    await s.done;
    const second = await mintPair(grant.id);
    const s2 = await openStream(second.access_token, {});
    await s2.until((f) => f.method === "notifications/events/active");
    await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
    expect((await s2.until(isTerminated, 2_000)).params?.error).toMatchObject({ code: -32024 });
    await s2.done;
    expect(auditEvents.filter((e) => e.agentId === grant.agentId && e.tool === "events_poll").length).toBeGreaterThan(0);
  });
});

// ── 3. What is left, and hygiene ────────────────────────────────────────────────────────────────────

/**
 * Hold every read of the record: a session of its own takes the record's table in ACCESS EXCLUSIVE mode, so a
 * stream's next check waits inside its transaction, with its pool client. Resolves once a check waits.
 */
async function holdTheRecord(): Promise<() => Promise<void>> {
  const blocker = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await blocker.connect();
  await blocker.query("begin");
  await blocker.query("lock table change_log in access exclusive mode");
  const release = async () => {
    await blocker.query("rollback").catch(() => {});
    await blocker.end();
  };
  for (const end = Date.now() + 5_000; ; ) {
    const n = (await pool.query(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0].n as number;
    if (n > 0) return release;
    if (Date.now() > end) {
      await release();
      throw new Error("no check came to wait on the record");
    }
    await sleep(20);
  }
}

/** Pool clients taken now (the suite's advisory lock pins one for the whole file). */
const takenClients = (): number => pool.totalCount - pool.idleCount;

/** Nothing of the streams is left: no pool client taken beyond `before`, no session working or in a transaction. */
async function expectNothingHeld(label: string, before: number): Promise<void> {
  await streamsSettled();
  expect(unsettledStreamCount(), label).toBe(0);
  expect(takenClients(), `${label}: pool clients still taken`).toBe(before);
  await assertNoOpenSessions(pool, label);
}

describe.skipIf(!HAS_DB)("a stream that ends, for any reason, holds no database session", () => {
  // Mutation: the answer ends without waiting for the check that is running (its transaction and its pool
  // client then outlive the stream). Each end comes while a check waits inside its transaction.
  for (const end of ["client", "revoked", "lifetime", "shutdown", "removed"] as const) {
    it(`ended by ${end} while a check waits inside its transaction: its place is free at once, and once over it holds no client and no transaction`, async () => {
      const u = await newUser();
      await conn(u, "mail");
      const grant = await seedGrant(u, ["mail"]);
      const before = takenClients();
      let own: ReturnType<typeof startHttpEdge> | null = null;
      let at = base;
      if (end === "shutdown") {
        const port = await getFreePort();
        own = startHttpEdge({ port, audit: () => {}, bridge: null });
        for (let i = 0; i < 200 && own.port === 0; i++) await sleep(5);
        at = `http://127.0.0.1:${port}`;
      }
      if (end === "lifetime") __setStreamTimingForTests({ ...DRIVEN, lifetimeMs: 1_500 });
      const s = await openStream(grant.key, {}, null, at);
      await s.until((f) => f.method === "notifications/events/active");
      const release = await holdTheRecord();
      let closing: Promise<void> | null = null;
      try {
        if (end === "client") s.close();
        if (end === "revoked") {
          await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
          endAgentSessions(u, grant.agentId);
        }
        if (end === "shutdown") closing = own!.close();
        if (end === "removed") {
          // The person ends it from the Console: the same end as every other, by the registry's own id.
          const [held] = listStreams(u);
          expect(endStream(u, held.id)).toBe(true);
        }
        if (end !== "revoked") {
          // The place is given up at once; the work is over only when the waiting check has finished.
          for (const stop = Date.now() + 3_000; openStreamCount() > 0 && Date.now() < stop; ) await sleep(20);
          expect(openStreamCount()).toBe(0);
          expect(unsettledStreamCount()).toBe(1);
          // Not over while its check still waits inside its transaction (nor is the edge's close).
          const over = Promise.all([streamsSettled(), closing]).then(() => true);
          expect(await Promise.race([over, sleep(300).then(() => false)])).toBe(false);
          expect(takenClients()).toBe(before + 1);
        }
      } finally {
        await release();
      }
      await closing;
      await s.done;
      if (end === "revoked") expect(s.frames.find(isTerminated)?.params?.error).toMatchObject({ code: -32024 });
      if (end === "removed") expect(s.frames.find(isTerminated)?.params?.error).toEqual({ code: -32024, message: REMOVED_MESSAGE });
      await expectNothingHeld(end, before);
    }, 20_000);
  }
});

describe.skipIf(!HAS_DB)("the registry as the Console reads it (design note §19)", () => {
  // Mutations: list another user's streams; take the id from the request or the cursor; send the id to the client;
  // keep the entry after an end; end another user's stream.
  it("by the 2.x client in push mode over HTTP: listed with its agent and arguments, by an id no client ever sees", async () => {
    const u = await newUser();
    const mc = await conn(u, "mail");
    const grant = await seedGrant(u, ["mail"]);
    const ou = await newUser();
    const other = await seedGrant(ou, ["mail"]);
    const theirs = await openStream(other.key, {});
    await theirs.until((f) => f.method === "notifications/events/active");
    const ce = new EventsClientExtension({});
    const client = new ModernClient({ name: "woken", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [ce] });
    await client.connect(new ModernHttpTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${grant.key}` } } }));
    const args = { object: "mail", where: { from_address: { eq: "sender@example.test" } }, intervalSeconds: 10 };
    const sub = await ce.subscribe({ name: NAME, arguments: args, delivery: "push" });
    expect(sub.deliveryMode).toBe("push");
    const it = sub[Symbol.asyncIterator]();
    for (let i = 0; i < 100 && listStreams(u).length === 0; i++) await sleep(20);
    const [v] = listStreams(u);
    expect(v).toMatchObject({ agentId: grant.agentId, via: "key", arguments: { sectors: ["mail"], kinds: null, intervalSeconds: 10, object: "mail", where: { from_address: { eq: "sender@example.test" } } }, lastMatchAt: null, lastWakeAt: null, wakeUps: 0 });
    expect(v.id).toMatch(/^str_[A-Za-z0-9_-]{22}$/);
    expect(Date.parse(v.endsAt) - Date.parse(v.openedAt)).toBe(60 * 60_000);
    expect(listStreams(u, grant.agentId)).toHaveLength(1);
    expect(listStreams(u, "another-agent")).toEqual([]);
    expect(listStreams(u).map((x) => x.agentId)).not.toContain(other.agentId); // another user's stream is not this user's
    await addMail(u, mc, 2);
    const ev = (await nextWithin(it, 10_000)) as Occurrence;
    expect(ev.data).toMatchObject({ count: 2 });
    const [after] = listStreams(u);
    expect(after.wakeUps).toBe(1);
    expect(Date.parse(after.lastMatchAt!)).toBeGreaterThan(0);
    expect(Date.parse(after.lastWakeAt!)).toBeGreaterThanOrEqual(Date.parse(after.lastMatchAt!));
    // The id is the registry's own: nothing the client was sent carries it (its subscriptionId is its request's id).
    expect(JSON.stringify(ev)).not.toContain(v.id);
    expect(endStream(u, "str_" + "x".repeat(22))).toBe(false);
    const [tv] = listStreams(ou);
    expect(endStream(u, tv.id)).toBe(false); // one user's id never ends another user's stream
    expect(listStreams(ou)).toHaveLength(1);
    expect(endStream(ou, v.id)).toBe(false);
    expect(listStreams(u)).toHaveLength(1);
    expect(endStream(u, v.id)).toBe(true);
    expect(listStreams(u)).toEqual([]); // its place is free at once
    expect(endStream(u, v.id)).toBe(false); // ended: the same answer as an id that never was
    await sub.cancel().catch(() => {});
    await client.close();
    theirs.close();
    await theirs.done;
  }, 30_000);

  it("a raw stream: its frames carry the request's id as subscriptionId, never the registry's id; the end is told with its words", async () => {
    const u = await newUser();
    const grant = await seedGrant(u, ["mail"]);
    const s = await openStream(grant.key, {});
    await s.until((f) => f.method === "notifications/events/active");
    const [v] = listStreams(u);
    expect(endStream(u, v.id)).toBe(true);
    const end = await s.until(isTerminated, 3_000);
    expect(end.params?.error).toEqual({ code: -32024, message: REMOVED_MESSAGE });
    await s.done;
    for (const f of s.frames) if (f.params?._meta) expect((f.params._meta as Record<string, unknown>)["io.modelcontextprotocol/subscriptionId"]).toBe("s1");
    expect(JSON.stringify(s.frames)).not.toContain(v.id);
    // The agent can open it again: a new stream, a new id.
    const again = await openStream(grant.key, {});
    await again.until((f) => f.method === "notifications/events/active");
    expect(listStreams(u).map((x) => x.id)).not.toContain(v.id);
    expect(listStreams(u)).toHaveLength(1);
    again.close();
    await again.done;
  });

  it("an ended stream gives its key's place up at once: a key at its cap opens another, and replaces none", async () => {
    const u = await newUser();
    const grant = await seedGrant(u, ["mail"]);
    const held = [];
    for (let i = 0; i < 4; i++) {
      const s = await openStream(grant.key, {});
      await s.until((f) => f.method === "notifications/events/active");
      held.push(s);
    }
    expect(endStream(u, listStreams(u)[0].id)).toBe(true);
    const fifth = await openStream(grant.key, {});
    await fifth.until((f) => f.method === "notifications/events/active");
    await sleep(200);
    const replaced = held.filter((h) => h.frames.some((f) => isTerminated(f) && (f.params?.error as { code: number }).code === -32025));
    expect(replaced).toEqual([]);
    expect(listStreams(u)).toHaveLength(4);
    for (const h of [...held, fifth]) h.close();
    await Promise.all([...held, fifth].map((h) => h.done));
  });

  it("over stdio, as the operator: listed as local (there is no key), and ended like any other", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stdio = await startStdioEdge({ stdin, stdout });
    const ce = new EventsClientExtension({});
    const client = new ModernClient({ name: "local", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [ce] });
    await client.connect(stdioTransport(stdin, stdout) as never);
    const before = listStreams(LOCAL_USER).length;
    const sub = await ce.subscribe({ name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery: "push" });
    void sub;
    for (let i = 0; i < 100 && listStreams(LOCAL_USER).length === before; i++) await sleep(20);
    const local = listStreams(LOCAL_USER).find((x) => x.via === "local");
    expect(local).toMatchObject({ agentId: "operator", via: "local" });
    expect(endStream(LOCAL_USER, local!.id)).toBe(true);
    expect(listStreams(LOCAL_USER).find((x) => x.id === local!.id)).toBeUndefined();
    stdin.end();
    await stdio.closed;
    await stdio.close();
  }, 30_000);
});

describe.skipIf(!HAS_DB)("nothing is left behind, and nothing secret is said", () => {
  it("a stream whose client goes away is removed from every structure; the edge keeps no session or context", async () => {
    const u = await newUser();
    const grant = await seedGrant(u, ["mail"]);
    for (let i = 0; i < 20; i++) {
      const s = await openStream(grant.key, {});
      await s.until((f) => f.method === "notifications/events/active");
      s.close();
      await s.done;
    }
    for (let i = 0; i < 100 && openStreamCount() > 0; i++) await sleep(20);
    expect(openStreamCount()).toBe(0);
    expect(edge.diagnostics()).toEqual({ sessions: 0, boundContexts: 0 });
  });

  // Fix 2 and M11. Mutations: count the cap per bearer token in place of per grant; refuse the fifth in place
  // of replacing; replace the newest in place of the least recently active.
  it("4 streams per grant, across its bridge tokens: a fifth replaces the least recently active one, which is told why", async () => {
    const u = await newUser();
    const grant = await seedGrant(u, ["mail"]);
    const [t1, t2] = [(await mintPair(grant.id)).access_token, (await mintPair(grant.id)).access_token];
    const held = [];
    for (const token of [t1, t2, t1, t2]) {
      const s = await openStream(token, {});
      await s.until((f) => f.method === "notifications/events/active");
      held.push(s);
      await sleep(20);
    }
    const fifth = await openStream(grant.key, {});
    await fifth.until((f) => f.method === "notifications/events/active");
    const end = await held[0].until(isTerminated, 3_000);
    expect(end.params?.error).toMatchObject({ code: -32025, data: { limit: "keyStreams", max: 4 } });
    await held[0].done;
    for (const h of held.slice(1)) expect(h.isClosed()).toBe(false);
    expect(openStreamCount()).toBe(4);
    // Another grant of the same user has its own 4.
    const other = await seedGrant(u, ["mail"]);
    const s = await openStream(other.key, {});
    await s.until((f) => f.method === "notifications/events/active");
    expect(openStreamCount()).toBe(5);
    for (const h of [...held.slice(1), fifth, s]) h.close();
    await Promise.all([...held, fifth, s].map((h) => h.done));
    for (let i = 0; i < 100 && openStreamCount() > 0; i++) await sleep(20);
    expect(openStreamCount()).toBe(0);
  });

  it("over real counts: 50 streams ended by their client and 300 polls leave no stream, session or bound context, and a bounded reconnect memory", async () => {
    const u = await newUser();
    const mc = await conn(u, "mail");
    const grant = await seedGrant(u, ["mail"]);
    const start = await pollFromNow(grant.key, {});
    await addMail(u, mc, 2);
    for (let i = 0; i < 50; i++) {
      const s = await openStream(grant.key, {}, start);
      await s.until(i === 0 ? isEvent : (f) => f.method === "notifications/events/active"); // later ones: held to the interval
      s.close();
      await s.done;
    }
    for (let i = 0; i < 300; i++) expect((await poll(grant.key, {}, start)).status).toBe(200);
    for (let i = 0; i < 100 && openStreamCount() > 0; i++) await sleep(20);
    expect(openStreamCount()).toBe(0);
    expect(edge.diagnostics()).toEqual({ sessions: 0, boundContexts: 0 });
    expect(recentWakeCount()).toBe(1);
  }, 60_000);

  it("no key or token in an audit row, a log line or a frame; a poll is audited like get_changes; a stream's open and end are audited", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    try {
      const u = await newUser();
      const mc = await conn(u, "mail");
      const grant = await seedGrant(u, ["mail"]);
      const { access_token } = await mintPair(grant.id);
      const cursor = await pollFromNow(grant.key, { sectors: ["mail"] });
      await addMail(u, mc, 1);
      await pollUntilEvent(access_token, { sectors: ["mail"] }, cursor);
      const s = await openStream(grant.key, { sectors: ["mail"] }, cursor);
      await s.until(isEvent);
      s.close();
      await s.done;
      for (let i = 0; i < 100 && openStreamCount() > 0; i++) await sleep(20);
      const mine = auditEvents.filter((e) => e.agentId === grant.agentId);
      const polls = mine.filter((e) => e.tool === "events_poll");
      expect(polls.length).toBeGreaterThanOrEqual(2);
      expect(polls.at(-1)).toMatchObject({ decision: "allow", outcome: "ok", sector: "mail", resultCount: 1 });
      expect(mine.filter((e) => e.tool === "events_stream").map((e) => (e.args as { phase: string }).phase)).toEqual(["open", "end"]);
      const everything = JSON.stringify(mine) + logged.join("\n") + JSON.stringify(s.frames);
      for (const secret of [grant.key, access_token, sha256Hex(grant.key), sha256Hex(access_token)]) expect(everything).not.toContain(secret);
    } finally {
      spy.mockRestore();
    }
  });
});
