// The client departures of design note §7, each with its fixture and its test, against a real Postgres: run
// only through `npm run test:db` / `npm run test:db:file`. A fixture is what a client's own documentation or
// source says it does, restated here with invented values (clients are named by letter, as in the note).

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { pool } from "../db.js";
import { startHttpEdge } from "../mcp/http.js";
import { getChanges } from "../core/changes.js";
import { resolveBearer } from "../auth/index.js";
import { __setWakeNetworkForTests } from "./network.js";
import { tick } from "./matcher.js";
import { sendDue } from "./queue.js";
import { __setAttemptMsForTests } from "./sender.js";
import { __setWakeClockForTests } from "./deliver.js";
import { CHANGE_BOUNDS } from "../changes/bounds.js";
import { LIFETIME_MS } from "./requests.js";
import { ACCEPT, NAMES, PUBLIC_A, startReceiver, TestNet, type Receiver, type Seen } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";
import { ENVELOPE, fakeSecret, NAME, rpc, Seeds, sleep } from "../test-support/wake-db.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";
import { postedBodyErrors } from "../test-support/schema-check.js";
import { WAKE_PAYLOAD_SCHEMA } from "../mcp/events.js";
import { lockTestResource } from "../test-support/advisory-lock.js";

const HAS_DB = !!process.env.DATABASE_URL;
const CERTS = testCerts(NAMES, [PUBLIC_A]);
const seeds = new Seeds(pool, randomBytes(4).toString("hex"));
let edge: ReturnType<typeof startHttpEdge>;
let base = "";
let receiver: Receiver;
let net: TestNet;
let releaseLock: (() => Promise<void>) | undefined;

// ── The fixtures (invented values) ─────────────────────────────────────────────────────────────────

/** B refuses a server whose `server/discover` lacks a top-level `events` capability. */
const B_DISCOVER_CHECK = (caps: Record<string, unknown>): boolean => typeof caps.events === "object" && caps.events !== null;
/** A reads the top-level `events` capability object. */
const A_CAPABILITY = (caps: Record<string, unknown>): unknown => caps.events;
/** The package's client and G read only `extensions["io.modelcontextprotocol/events"]`. */
const PACKAGE_CAPABILITY = (caps: Record<string, unknown>): unknown => (caps.extensions as Record<string, unknown> | undefined)?.["io.modelcontextprotocol/events"];
/** A's page: the delivery id is the event's id. (The specification: never derived from it. Postern follows it.) */
const A_EXPECTS_ID_IS_EVENT_ID = (seen: Seen): boolean => seen.headers["webhook-id"] === (JSON.parse(seen.body) as { eventId?: string }).eventId;
/** B dedupes deliveries on `eventId`, and accepts any `webhook-id`. */
const B_DEDUPE_KEY = (seen: Seen): string => (JSON.parse(seen.body) as { eventId: string }).eventId;
/** B answers 400 to every control body (`gap`, `terminated`). */
const B_CONTROL_ANSWER = (seen: Seen): number | null => (/"type":"(gap|terminated)"/.test(seen.body) ? 400 : null);
/** B answers 400 to an event unless its `cursor` is a string or null. */
const B_EVENT_CHECK = (seen: Seen): boolean => {
  const b = JSON.parse(seen.body) as { cursor?: unknown };
  return typeof b.cursor === "string" || b.cursor === null;
};
/** A documents `-32015` for a failed endpoint verification. */
const A_VERIFICATION_ERROR = { code: -32015 };
/** The lifetimes clients ask for: B one hour (and renews), C a day; others none, too short, too long. */
const ASKED_TTL: [string, number | null, number][] = [
  ["B: one hour", 3_600_000, 3_600_000],
  ["C: a day", 86_400_000, 86_400_000],
  ["none (null)", null, LIFETIME_MS.max],
  ["30 seconds (raised)", 30_000, LIFETIME_MS.min],
  ["30 days (cut)", 30 * 86_400_000, LIFETIME_MS.max],
];
/** F can allow plain-http loopback callbacks for development. Postern never does. */
const F_DEV_ORIGIN = "http://127.0.0.1:8443";
/**
 * A client on the package one minor version older than Postern's: the methods its header table gives an `Mcp-Name`
 * row. The four Events methods are not among them, so it sends them with `Mcp-Method` and without `Mcp-Name`.
 */
const OLDER_PACKAGE_NAME_ROWS: Record<string, string> = { "tools/call": "name", "prompts/get": "name", "resources/read": "uri", "tasks/get": "taskId", "tasks/update": "taskId", "tasks/cancel": "taskId" };
/** The headers that client sends for one request (every value in these tests is a plain field value). */
function olderPackageHeaders(key: string, method: string, params: Record<string, unknown>): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method, authorization: `Bearer ${key}` };
  const field = Object.hasOwn(OLDER_PACKAGE_NAME_ROWS, method) ? OLDER_PACKAGE_NAME_ROWS[method] : undefined;
  if (field !== undefined && typeof params[field] === "string") h["mcp-name"] = params[field];
  return h;
}
/** One request of that client; a stream is read up to its first frame, then hung up. */
async function olderPackageRpc(key: string, method: string, params: Record<string, unknown>): Promise<{ status: number; result?: Record<string, unknown>; error?: { code: number }; method?: string }> {
  const ac = new AbortController();
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    signal: ac.signal,
    headers: olderPackageHeaders(key, method, params),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }),
  });
  let text = "";
  if (method === "events/stream" && (r.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    for (let i = 0; i < 200 && !text.includes("\n\n"); i++) {
      const x = await reader.read();
      if (x.done) break;
      text += dec.decode(x.value, { stream: true });
    }
    ac.abort();
  } else {
    text = await r.text();
  }
  const data = text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? text;
  return { status: r.status, ...(JSON.parse(data) as object) };
}

const events = (r: Receiver): Seen[] => r.seen.filter((s) => !/"type":"(verification|terminated)"/.test(s.body));

beforeAll(async () => {
  if (!HAS_DB) return;
  releaseLock = await lockTestResource("wake_settings");
  edge = startHttpEdge({ port: 0, audit: () => {}, bridge: null });
  for (let i = 0; i < 200 && edge.port === 0; i++) await sleep(5);
  base = `http://127.0.0.1:${edge.port}`;
}, 60_000);
beforeEach(async () => {
  if (!HAS_DB) return;
  receiver = await startReceiver(ACCEPT, CERTS);
  net = new TestNet(CERTS);
  for (const n of NAMES) net.answer(n, [PUBLIC_A]);
  net.route(PUBLIC_A, receiver.port);
  __setWakeNetworkForTests(net);
});
afterEach(async () => {
  __setAttemptMsForTests(null);
  __setWakeClockForTests(null);
  if (!HAS_DB) return;
  // Every body posted in the test holds to what is published (a wake-up's data to the payload schema).
  for (const s of receiver.seen) expect(postedBodyErrors(s.body, WAKE_PAYLOAD_SCHEMA), s.body.slice(0, 120)).toEqual([]);
  await seeds.dropRequests();
  __setWakeNetworkForTests(null);
  await receiver.close();
  await pool.query(`update wake_settings set private_origins = '{}'`);
});
afterAll(async () => {
  if (!HAS_DB) return;
  await edge.close();
  await seeds.cleanup();
  await releaseLock?.();
  await assertNoOpenSessions(pool, "clients.db.test.ts");
  await pool.end();
}, 60_000);

async function wokenOnce(key: string, u: string, mc: string, args: Record<string, unknown> = { sectors: ["mail"], intervalSeconds: 10 }) {
  const s = await rpc(base, key, "events/subscribe", { name: NAME, arguments: args, delivery: { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("client") } });
  expect(s.error).toBeUndefined();
  await seeds.mail(u, mc, 2);
  let t = Date.now();
  for (let i = 0; i < 40 && events(receiver).length === 0; i++) {
    t += 5_000;
    await tick(new Date(t));
    await sendDue(new Date(t));
    await sleep(30);
  }
  return { sub: s.result!, t };
}

describe.skipIf(!HAS_DB)("each client departure of §7, by its fixture", () => {
  it("capability key: one discover answer passes B's check, A's object and the package's key; a session's initialize has neither", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    const d = await rpc(base, grant.key, "server/discover");
    const caps = d.result!.capabilities as Record<string, unknown>;
    expect(B_DISCOVER_CHECK(caps)).toBe(true);
    expect(A_CAPABILITY(caps)).toEqual({});
    expect(PACKAGE_CAPABILITY(caps)).toEqual({});
    const init = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${grant.key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "A", version: "0" } } }),
    });
    const text = await init.text();
    const initCaps = (JSON.parse(text.split("\n").filter((l) => l.startsWith("data: ")).pop()?.slice(6) ?? text) as { result: { capabilities: Record<string, unknown> } }).result.capabilities;
    expect(B_DISCOVER_CHECK(initCaps)).toBe(false);
    expect(PACKAGE_CAPABILITY(initCaps)).toBeUndefined();
    // And events/list offers webhook to a modern caller with a key: the one thing old and tools-only clients do not see.
    const listed = await rpc(base, grant.key, "events/list");
    expect((listed.result!.events as { delivery: string[] }[])[0].delivery).toEqual(["poll", "push", "webhook"]);
  });

  it("initialize-era servers: on a session (A documents Events there), events/subscribe is an unknown method", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${grant.key}` };
    const init = await fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "A", version: "0" } } }) });
    const sid = init.headers.get("mcp-session-id")!;
    await init.text();
    await (await fetch(`${base}/mcp`, { method: "POST", headers: { ...headers, "mcp-session-id": sid, "mcp-protocol-version": "2025-11-25" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).text();
    const sub = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...headers, "mcp-session-id": sid, "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "events/subscribe", params: { name: NAME, delivery: { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("a") } } }),
    });
    const t = await sub.text();
    const body = JSON.parse(t.split("\n").filter((l) => l.startsWith("data: ")).pop()?.slice(6) ?? t) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32601);
    expect(receiver.seen).toEqual([]);
  });

  it("delivery id: random, kept on a real retry with a new timestamp, never the event's id, never shared by two wake-ups (A's page is not met: the specification is followed); B dedupes on eventId alone", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    let failFirst = true;
    receiver.behave = (seen, res) => {
      if (seen.body.includes('"verification"') || !failFirst) return ACCEPT(seen, res);
      failFirst = false;
      res.writeHead(503).end();
    };
    let calls = 0;
    __setWakeClockForTests(() => Date.now() + ++calls * 1_000); // each attempt in a new second, without waiting
    const { t } = await wokenOnce(grant.key, u, mc);
    await sendDue(new Date(t + 6_000)); // the first retry, 5 s on
    const [first, retry] = events(receiver);
    expect(retry.headers["webhook-id"]).toBe(first.headers["webhook-id"]);
    expect(retry.headers["webhook-timestamp"]).not.toBe(first.headers["webhook-timestamp"]);
    expect(retry.body).toBe(first.body);
    expect(A_EXPECTS_ID_IS_EVENT_ID(first)).toBe(false);
    expect(first.headers["webhook-id"]).toMatch(/^msg_[A-Za-z0-9_-]{20,}$/);
    expect(B_DEDUPE_KEY(first)).toMatch(/^wk_/);
    // A second wake-up: a new delivery id.
    await seeds.mail(u, mc, 1);
    for (let i = 1; i < 40 && events(receiver).length < 3; i++) {
      await tick(new Date(t + 6_000 + i * 5_000));
      await sendDue(new Date(t + 6_000 + i * 5_000));
      await sleep(30);
    }
    expect(events(receiver)).toHaveLength(3);
    expect(events(receiver)[2].headers["webhook-id"]).not.toBe(first.headers["webhook-id"]);
    expect(B_DEDUPE_KEY(events(receiver)[2])).not.toBe(B_DEDUPE_KEY(first));
  });

  it("control bodies: B answers 400 to them; it gets one terminated and never a gap", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    receiver.behave = (seen, res) => {
      const code = B_CONTROL_ANSWER(seen);
      return code ? res.writeHead(code).end() : ACCEPT(seen, res);
    };
    const { t } = await wokenOnce(grant.key, u, mc);
    await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
    for (const step of [5_000, 60_000, 600_000]) {
      await tick(new Date(t + step));
      await sendDue(new Date(t + step));
    }
    expect(receiver.seen.filter((s) => s.body.includes('"terminated"'))).toHaveLength(1);
    expect(receiver.seen.filter((s) => s.body.includes('"gap"'))).toHaveLength(0);
  });

  it("an event without a cursor: B refuses it; every kind of event body Postern posts (ok, more, too old) carries a string cursor", async () => {
    const kinds: Record<string, unknown>[] = [];
    // ok
    {
      const u = await seeds.user();
      const mc = await seeds.conn(u, "mail");
      await wokenOnce((await seeds.grant(u, ["mail"])).key, u, mc);
    }
    // more: past the walk's budget, the count is a lower bound
    const bounds = CHANGE_BOUNDS as { readScanEntries: number };
    const was = bounds.readScanEntries;
    bounds.readScanEntries = 3;
    try {
      const u = await seeds.user();
      const mc = await seeds.conn(u, "mail");
      const grant = await seeds.grant(u, ["mail"]);
      const before = events(receiver).length;
      const s = await rpc(base, grant.key, "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("more") } });
      expect(s.error).toBeUndefined();
      await seeds.mail(u, mc, 5);
      let t = Date.now();
      for (let i = 0; i < 40 && events(receiver).length === before; i++) {
        t += 5_000;
        await tick(new Date(t));
        await sendDue(new Date(t));
        await sleep(30);
      }
    } finally {
      bounds.readScanEntries = was;
    }
    // too old: the record no longer reaches back to the request's position (a prune planted far ahead)
    {
      const u = await seeds.user();
      const mc = await seeds.conn(u, "mail");
      const grant = await seeds.grant(u, ["mail"]);
      const before = events(receiver).length;
      const s = await rpc(base, grant.key, "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("old") } });
      expect(s.error).toBeUndefined();
      await seeds.mail(u, mc, 1);
      await pool.query(
        `insert into change_log_horizon (user_id, sector, txid, seq, seen_at, moved_by)
         values ($1, 'mail', (pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000000)::text::xid8, 1, now(), pg_current_xact_id())`,
        [u],
      );
      let t = Date.now();
      for (let i = 0; i < 40 && events(receiver).length === before; i++) {
        t += 5_000;
        await tick(new Date(t));
        await sendDue(new Date(t));
        await sleep(30);
      }
    }
    for (const e of events(receiver)) kinds.push((JSON.parse(e.body) as { data: Record<string, unknown> }).data);
    expect(kinds.map((d) => [d.status, d.more])).toEqual([
      ["ok", false],
      ["ok", true],
      ["too_old", false],
    ]);
    for (const e of events(receiver)) expect(B_EVENT_CHECK(e)).toBe(true);
    for (const e of events(receiver)) expect(typeof (JSON.parse(e.body) as { cursor: unknown }).cursor).toBe("string");
  });

  it("error codes: a failed verification is -32027 and says nothing more (A's -32015 is not sent; A's subscribe fails either way)", async () => {
    __setAttemptMsForTests(200);
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    receiver.behave = (_s, res) => res.writeHead(200).end("{}");
    const r = await rpc(base, grant.key, "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("a") } });
    expect(r.error).toEqual({ code: -32027, message: "The callback could not be verified" });
    expect(r.error?.code).not.toBe(A_VERIFICATION_ERROR.code);
  });

  it("payload dropped: a woken agent with no data and no position reads get_changes with since set to the event's timestamp, and finds the changes", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await wokenOnce(grant.key, u, mc);
    const ev = JSON.parse(events(receiver)[0].body) as { timestamp: string };
    const read = await getChanges(await resolveBearer(grant.key), { since: ev.timestamp });
    expect(read.changes).toHaveLength(2); // exactly the two mails, nothing before them
  });

  it("requested lifetimes: one hour, a day, none, too short, too long; each granted within 60 s to 7 days, durable", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    for (const [label, ttlMs, granted] of ASKED_TTL) {
      const t0 = Date.now();
      const r = await rpc(base, grant.key, "events/subscribe", {
        name: NAME,
        arguments: { intervalSeconds: 10 + ASKED_TTL.findIndex((x) => x[0] === label) },
        delivery: { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("ttl") },
        ttlMs,
      });
      expect(r.error, label).toBeUndefined();
      const got = Date.parse(r.result!.refreshBefore as string) - t0;
      expect(Math.abs(got - granted), label).toBeLessThan(5_000);
    }
    // B renews: the same request, a later expiry.
    const again = await rpc(base, grant.key, "events/subscribe", { name: NAME, arguments: { intervalSeconds: 10 }, delivery: { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("ttl") }, ttlMs: 3_600_000 });
    expect(again.result?.deliveryStatus).toMatchObject({ active: true });
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(ASKED_TTL.length);
  });

  it("public https receivers: F's plain-http loopback origin is refused, also when listed; an https loopback entry calls nothing", async () => {
    __setAttemptMsForTests(200);
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    await pool.query(`update wake_settings set private_origins = $1`, [[F_DEV_ORIGIN, "https://127.0.0.1:8443"]]);
    const http = await rpc(base, grant.key, "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: `${F_DEV_ORIGIN}/in`, secret: fakeSecret("f") } });
    expect(http.error?.code).toBe(-32602);
    const https = await rpc(base, grant.key, "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: "https://127.0.0.1:8443/in", secret: fakeSecret("f") } });
    expect(https.error).toEqual({ code: -32027, message: "The callback could not be verified" });
    expect(net.dials).toEqual([]);
  });

  it("name header on event methods: a client on the older package sends all four without Mcp-Name; it saves its requests and is woken, it polls and streams, it removes a request", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const delivery = { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("older") };
    for (const method of ["events/subscribe", "events/poll", "events/stream", "events/unsubscribe"]) expect(olderPackageHeaders(grant.key, method, { name: NAME })["mcp-name"], method).toBeUndefined();
    // The call seen on a real install: a saved request for connections.health. And one for changes.
    const health = await olderPackageRpc(grant.key, "events/subscribe", { name: "connections.health", arguments: { sectors: ["mail"] }, delivery });
    expect(health.status).toBe(200);
    expect(health.error).toBeUndefined();
    const changes = await olderPackageRpc(grant.key, "events/subscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery });
    expect(changes.error).toBeUndefined();
    const saved = await pool.query<{ name: string }>(`select name from wake_requests where user_id = $1 order by name`, [u]);
    expect(saved.rows.map((r) => r.name)).toEqual(["changes.matched", "connections.health"]);
    // Woken by the saved request, as any client is.
    await seeds.mail(u, mc, 2);
    let t = Date.now();
    for (let i = 0; i < 40 && events(receiver).filter((e) => e.body.includes(`"name":"${NAME}"`)).length === 0; i++) {
      t += 5_000;
      await tick(new Date(t));
      await sendDue(new Date(t));
      await sleep(30);
    }
    expect(events(receiver).filter((e) => e.body.includes(`"name":"${NAME}"`))).toHaveLength(1);
    // Poll and push, the same way.
    const polled = await olderPackageRpc(grant.key, "events/poll", { name: NAME, arguments: { sectors: ["mail"] }, cursor: null });
    expect(polled.status).toBe(200);
    expect(typeof polled.result?.cursor).toBe("string");
    const streamed = await olderPackageRpc(grant.key, "events/stream", { name: NAME, arguments: { sectors: ["mail"] }, cursor: null });
    expect(streamed.status).toBe(200);
    expect(streamed.method).toBe("notifications/events/active");
    // Removed: only the request it named.
    const removed = await olderPackageRpc(grant.key, "events/unsubscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery: { url: delivery.url } });
    expect(removed.error).toBeUndefined();
    const left = await pool.query<{ name: string }>(`select name from wake_requests where user_id = $1`, [u]);
    expect(left.rows.map((r) => r.name)).toEqual(["connections.health"]);
  });
});

