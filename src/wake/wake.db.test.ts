// The webhook way end to end (ADR 0046; design note §4 to §8 and §14), against a real Postgres: run only
// through `npm run test:db` / `npm run test:db:file`. A real HTTP edge, the real matcher and the real
// sender, over real sockets on loopback, with a resolver the test controls (src/test-support/wake-net.ts)
// and a driven clock: each test calls the tick and the sender itself. All data is invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernHttpTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension, verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events";
import { pool } from "../db.js";
import { startAuditWriter } from "../audit/index.js";
import { startHttpEdge } from "../mcp/http.js";
import type { EdgeAudit } from "../mcp/server.js";
import { getChanges } from "../core/changes.js";
import { resolveBearer } from "../auth/index.js";
import { seal } from "../secrets/index.js";
import { __setWakeNetworkForTests } from "./network.js";
import { __setWakeClockForTests } from "./deliver.js";
import { __setAttemptMsForTests } from "./sender.js";
import { tick } from "./matcher.js";
import { sendDue, MAX_ATTEMPTS, RETRY_DELAYS_MS, SUSPEND_AFTER_MS, __setRetryDelaysForTests } from "./queue.js";
import { __resetVerificationLimitsForTests, REQUESTS_PER_KEY, REQUESTS_TOTAL, ROTATION_GRACE_MS, sweep, WAKE_SECRET_AAD_SUFFIX } from "./requests.js";
import { forgetChanges } from "../changes/forget.js";
import { ACCEPT, NAMES, PUBLIC_A, PUBLIC_B, PUBLIC_C, startCounter, startReceiver, TestNet, type Receiver, type Seen } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";
import { fakeSecret, NAME, rpc, Seeds, sleep } from "../test-support/wake-db.js";
import { assertNoOpenSessions, openSessions } from "../test-support/sessions.js";
import { lockTestResource } from "../test-support/advisory-lock.js";

const HAS_DB = !!process.env.DATABASE_URL;
const RUN = randomBytes(4).toString("hex");
const CERTS = testCerts(NAMES, [PUBLIC_A, PUBLIC_B, PUBLIC_C]);
const seeds = new Seeds(pool, RUN);
let edge: ReturnType<typeof startHttpEdge>;
let base = "";
let net: TestNet;
let receiver: Receiver;
const edgeAudits: Parameters<EdgeAudit>[0][] = [];
const logged: string[] = [];
let releaseLock: (() => Promise<void>) | undefined;
let stopAudit: (() => Promise<void>) | undefined;
const realStderr = process.stderr.write.bind(process.stderr);
const realError = console.error;

/** The tick and the sender, on a clock the test moves. */
class Clock {
  t = Date.now();
  at(): Date {
    return new Date(this.t);
  }
  async step(ms = 5_000): Promise<void> {
    this.t += ms;
    await tick(this.at());
    await sendDue(this.at());
  }
  /** Steps until `until` holds (a write held open elsewhere on the shared cluster can hold the gate). */
  async until(pred: () => boolean | Promise<boolean>, steps = 40, ms = 5_000): Promise<void> {
    for (let i = 0; i < steps; i++) {
      if (await pred()) return;
      await this.step(ms);
      await sleep(30);
    }
  }
}

const events = (r: Receiver): Seen[] => r.seen.filter((s) => !/"type":"(verification|terminated)"/.test(s.body));
const controls = (r: Receiver, type: string): Seen[] => r.seen.filter((s) => s.body.includes(`"type":"${type}"`));
const hookUrl = (name = "hooks.test", path = "/in/invented-token-path") => `https://${name}${path}`;

async function subscribe(key: string, opts: { url?: string; secret?: string; args?: Record<string, unknown>; ttlMs?: number | null; cursor?: string | null } = {}) {
  return rpc(base, key, "events/subscribe", {
    name: NAME,
    arguments: opts.args ?? { sectors: ["mail"], intervalSeconds: 10 },
    delivery: { mode: "webhook", url: opts.url ?? hookUrl(), secret: opts.secret ?? fakeSecret("one") },
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
  });
}

beforeAll(async () => {
  if (!HAS_DB) return;
  releaseLock = await lockTestResource("wake_settings");
  // Every line written to stderr or console.error during this file, to grep for the secret and the path.
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    logged.push(String(chunk));
    return (realStderr as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  console.error = (...a: unknown[]) => {
    logged.push(a.map(String).join(" "));
    realError(...a);
  };
  edge = startHttpEdge({ port: 0, audit: (e) => void edgeAudits.push(e), bridge: null });
  for (let i = 0; i < 200 && edge.port === 0; i++) await sleep(5);
  base = `http://127.0.0.1:${edge.port}`;
  stopAudit = startAuditWriter({ intervalMs: 50 }); // the sender's own audit rows are written, so they can be read
}, 60_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  net = new TestNet(CERTS);
  __setWakeNetworkForTests(net);
  __resetVerificationLimitsForTests();
  receiver = await startReceiver(ACCEPT, CERTS);
  for (const a of [PUBLIC_A, PUBLIC_B, PUBLIC_C]) net.route(a, receiver.port);
  for (const n of NAMES) net.answer(n, [PUBLIC_A]);
  net.answer("b.hooks.test", [PUBLIC_B]);
});

afterEach(async () => {
  if (!HAS_DB) return;
  await seeds.dropRequests();
  __setWakeNetworkForTests(null);
  __setAttemptMsForTests(null);
  __setRetryDelaysForTests(null);
  __setWakeClockForTests(null);
  await receiver.close();
  await pool.query(`update wake_settings set private_origins = '{}'`);
});

afterAll(async () => {
  if (!HAS_DB) return;
  process.stderr.write = realStderr;
  console.error = realError;
  await edge.close();
  await stopAudit?.();
  await seeds.cleanup();
  await releaseLock?.();
  await assertNoOpenSessions(pool, "wake.db.test.ts");
  await pool.end();
}, 120_000);

// ── 1. The life of one saved request, with the package's own client ────────────────────────────────

describe.skipIf(!HAS_DB)("the package's 2.x client is woken by a webhook", () => {
  it("subscribes, is verified first, gets one wake-up of three, reads exactly those three, and unsubscribes", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail", "contacts"]);
    const ce = new EventsClientExtension({ webhook: { url: hookUrl() } });
    const handler = ce.createWebhookHandler();
    // The receiver hands each POST to the package's own handler, as a fetch-style server would.
    receiver.behave = (seen, res) => {
      const request = new Request(`https://hooks.test${seen.url}`, { method: "POST", headers: seen.headers as Record<string, string>, body: seen.body });
      void handler(request).then(async (answer) => {
        res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
      });
    };
    const client = new ModernClient({ name: "woken", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [ce] });
    await client.connect(new ModernHttpTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${grant.key}` } } }));
    const listed = await ce.list();
    expect(listed.events.map((e) => e.delivery)).toEqual([["poll", "push", "webhook"]]);
    const sub = await ce.subscribe({ name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery: "webhook" });
    expect(sub.deliveryMode).toBe("webhook");
    expect(receiver.seen.map((s) => JSON.parse(s.body).type)).toEqual(["verification"]); // nothing before the echo
    const row = (await pool.query(`select id, origin, url from wake_requests where user_id = $1`, [u])).rows[0];
    expect(row.origin).toBe("https://hooks.test");
    const it = sub[Symbol.asyncIterator]();
    await seeds.mail(u, mc, 3);
    const clock = new Clock();
    await clock.until(() => events(receiver).length > 0);
    const next = (await Promise.race([it.next(), sleep(5_000).then(() => null)])) as IteratorResult<{ eventId: string; data: Record<string, unknown> }> | null;
    expect(next?.value.data).toMatchObject({ status: "ok", count: 3, kinds: { appeared: 3 }, sectors: ["mail"], objects: ["mail"] });
    const posted = events(receiver)[0];
    expect(posted.headers["webhook-id"]).not.toBe(next?.value.eventId); // never the event's id
    expect(posted.headers["x-mcp-subscription-id"]).toBe(row.id);
    expect(posted.url).toBe("/in/invented-token-path"); // only to the URL that echoed
    const ctx = await resolveBearer(grant.key);
    const read = await getChanges(ctx, { cursor: next!.value.data.from as string });
    expect(read.changes).toHaveLength(3);
    await sub.cancel();
    await client.close();
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(0);
    expect((await pool.query(`select count(*)::int as n from secrets where user_id = $1`, [u])).rows[0].n).toBe(0);
  }, 60_000);
});

// ── 2. Consent: nothing before the echo, and the limits on knocking ────────────────────────────────

describe.skipIf(!HAS_DB)("nothing is delivered before the challenge is echoed, and verification cannot knock on a third party", () => {
  it("no echo, a wrong echo, a 302 and a 500: refused with -32027 and the category; no row, no further POST", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    const cases: [Receiver["behave"], string][] = [
      [(_s, res) => res.writeHead(200).end("{}"), "challenge_failed"],
      [(_s, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ challenge: "not it" })), "challenge_failed"],
      [(_s, res) => res.writeHead(302, { location: "https://127.0.0.1/" }).end(), "http_4xx"],
      [(_s, res) => res.writeHead(500).end("an invented message"), "http_5xx"],
    ];
    for (const [behave, reason] of cases) {
      receiver.behave = behave;
      const r = await subscribe(grant.key, { args: { sectors: ["mail"], intervalSeconds: 10 + receiver.seen.length } });
      expect(r.error).toEqual({ code: -32027, message: `Webhook endpoint verification failed: ${reason}`, data: { reason } });
    }
    expect(receiver.seen.every((s) => JSON.parse(s.body).type === "verification")).toBe(true);
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(0);
    expect((await pool.query(`select count(*)::int as n from secrets where user_id = $1`, [u])).rows[0].n).toBe(0);
  });

  it("10 verifications a minute per host, 3 at once per key; a caller without a key causes nothing", async () => {
    const u = await seeds.user();
    const [g1, g2] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    for (let i = 0; i < 10; i++) expect((await subscribe(i % 2 ? g1.key : g2.key, { args: { intervalSeconds: 10 + i } })).error, `#${i}`).toBeUndefined();
    const eleventh = await subscribe(g1.key, { args: { intervalSeconds: 100 } });
    expect(eleventh.error).toMatchObject({ code: -32025, data: { limit: "verification" } });
    expect(typeof eleventh.error?.data?.retryAfterMs).toBe("number");
    expect(receiver.seen).toHaveLength(10); // the 11th knocked on nothing
    // Another host is not held by that one; three at once per key, the fourth refused before a call.
    __resetVerificationLimitsForTests();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    receiver.behave = (seen, res) => void gate.then(() => ACCEPT(seen, res));
    const before = receiver.seen.length;
    // (three hosts: one origin has at most two calls at once, whatever the key)
    const at = ["a.hooks.test", "b.hooks.test", "c.hooks.test"].map((h, i) => subscribe(g1.key, { url: hookUrl(h), args: { intervalSeconds: 200 + i } }));
    await sleep(300);
    const fourth = await subscribe(g1.key, { url: hookUrl("slow.hooks.test"), args: { intervalSeconds: 300 } });
    expect(fourth.error).toMatchObject({ code: -32025, data: { limit: "verification" } });
    release();
    expect((await Promise.all(at)).map((r) => r.error)).toEqual([undefined, undefined, undefined]);
    expect(receiver.seen.length - before).toBe(3);
    // Without a key: 401, and nothing is called.
    const anon = await rpc(base, null, "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: hookUrl(), secret: fakeSecret("x") } });
    expect(anon.status).toBe(401);
    const wrong = await rpc(base, randomBytes(32).toString("base64url"), "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: hookUrl(), secret: fakeSecret("x") } });
    expect(wrong.status).toBe(401);
    expect(receiver.seen.length - before).toBe(3);
  });

  it("a private name and a name that does not resolve are refused alike, before any connection", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    net.answer("private.hooks.test", ["10.9.8.7"]);
    const counter = await startCounter();
    try {
      net.answer("loop.hooks.test", ["127.0.0.1"]);
      const a = await subscribe(grant.key, { url: `https://private.hooks.test:${counter.port}/in` });
      const b = await subscribe(grant.key, { url: `https://nowhere.hooks.test:${counter.port}/in` });
      const c = await subscribe(grant.key, { url: `https://loop.hooks.test:${counter.port}/in` });
      expect(a.error).toEqual({ code: -32027, message: "Webhook endpoint verification failed: connection_refused", data: { reason: "connection_refused" } });
      expect(b.error).toEqual(a.error);
      expect(c.error).toEqual(a.error);
      expect(net.dials).toEqual([]);
      expect(counter.connections).toBe(0);
      // plain http and credentials: invalid arguments, before anything; the same words.
      for (const url of ["http://hooks.test/in", "https://user:pass@hooks.test/in", "not a url"]) {
        const r = await subscribe(grant.key, { url });
        expect(r.error, url).toEqual({ code: -32602, message: "delivery.url must be an https URL with no user name or password" });
      }
      expect(receiver.seen).toEqual([]);
    } finally {
      await counter.close();
    }
  });

  it("a listed private origin is called; an entry for loopback, a plain-http entry, or a name of this machine is never", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    net.answer("c.hooks.test", ["10.20.30.40"]);
    net.route("10.20.30.40", receiver.port);
    expect((await subscribe(grant.key, { url: hookUrl("c.hooks.test") })).error).toMatchObject({ data: { reason: "connection_refused" } });
    // An entry that is not an exact origin (a path) lists nothing.
    await pool.query(`update wake_settings set private_origins = $1`, [["https://c.hooks.test/a/path"]]);
    expect((await subscribe(grant.key, { url: hookUrl("c.hooks.test") })).error).toMatchObject({ data: { reason: "connection_refused" } });
    await pool.query(`update wake_settings set private_origins = $1`, [["https://c.hooks.test", "http://hooks.test", "https://127.0.0.1:443", "https://loop.hooks.test"]]);
    // A listed origin is exact: the same name on another port is not listed.
    expect((await subscribe(grant.key, { url: "https://c.hooks.test:8443/in" })).error).toMatchObject({ data: { reason: "connection_refused" } });
    expect((await subscribe(grant.key, { url: hookUrl("c.hooks.test") })).error).toBeUndefined();
    net.answer("loop.hooks.test", ["127.0.0.1"]);
    expect((await subscribe(grant.key, { url: hookUrl("loop.hooks.test") })).error).toMatchObject({ data: { reason: "connection_refused" } });
    expect((await subscribe(grant.key, { url: "https://127.0.0.1/in" })).error).toMatchObject({ data: { reason: "connection_refused" } });
    expect((await subscribe(grant.key, { url: "http://hooks.test/in" })).error).toMatchObject({ code: -32602 });
    expect(net.dials.map((d) => d.address)).toEqual(["10.20.30.40"]);
    // The list is read again at every call: an origin taken off it is called no more, from the next attempt.
    const mc = await seeds.conn(u, "mail");
    await pool.query(`update wake_settings set private_origins = '{}'`);
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    await clock.until(async () => (await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1 and attempts > 0`, [u])).rows[0].n > 0);
    expect(net.dials.map((d) => d.address)).toEqual(["10.20.30.40"]);
    expect((await pool.query(`select last_error from wake_requests where user_id = $1`, [u])).rows[0].last_error).toBe("connection_refused");
  });
});

// ── 3. Matching: the burst rule, the count's equality, another user's changes ──────────────────────

describe.skipIf(!HAS_DB)("matching: one wake-up per burst and per interval, counting what get_changes returns", () => {
  it("a burst gives one wake-up; it equals what get_changes returns from data.from; at most one per interval", async () => {
    const u = await seeds.user();
    const [mc, cc] = [await seeds.conn(u, "mail"), await seeds.conn(u, "contacts")];
    const grant = await seeds.grant(u, ["mail", "contacts"]);
    const s = await subscribe(grant.key, { args: { sectors: ["mail"], intervalSeconds: 60 } });
    expect(s.error).toBeUndefined();
    const other = await seeds.user();
    await seeds.mail(other, await seeds.conn(other, "mail"), 4); // another user's changes never count
    await seeds.mail(u, mc, 5);
    await seeds.contact(u, cc); // not asked for
    const clock = new Clock();
    await clock.until(() => events(receiver).length > 0);
    const first = JSON.parse(events(receiver)[0].body) as { data: Record<string, unknown>; cursor: string; eventId: string };
    expect(first.data).toMatchObject({ count: 5, sectors: ["mail"], kinds: { appeared: 5 } });
    expect(typeof first.cursor).toBe("string"); // every body carries a string cursor
    const ctx = await resolveBearer(grant.key);
    const read = await getChanges(ctx, { cursor: first.data.from as string, limit: 500 });
    const after = await getChanges(ctx, { cursor: first.cursor, limit: 500 });
    const inRange = read.changes.filter((c) => !after.changes.some((x) => x.change_id === c.change_id));
    expect(inRange).toHaveLength(5);
    // More while the interval runs: nothing before it, then one wake-up for all of it.
    await seeds.mail(u, mc, 2);
    await clock.step(20_000);
    await clock.step(20_000);
    expect(events(receiver)).toHaveLength(1);
    await clock.until(() => events(receiver).length > 1, 10, 10_000);
    expect(JSON.parse(events(receiver)[1].body).data).toMatchObject({ count: 2 });
    const ids = events(receiver).map((s) => s.headers["webhook-id"]);
    expect(new Set(ids).size).toBe(2); // two wake-ups never share an id
  });

  it("a burst that commits over several ticks waits until it pauses for a tick, then gives one wake-up of all of it", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key, { args: { sectors: ["mail"], intervalSeconds: 600 } });
    const clock = new Clock();
    for (let i = 0; i < 4; i++) {
      await seeds.mail(u, mc, 2);
      await sleep(50);
      await clock.step(5_000); // a tick that sees new matches: the burst goes on, nothing is told
    }
    expect(events(receiver)).toHaveLength(0);
    await clock.until(() => events(receiver).length > 0); // a quiet tick: told, once, for all of it
    expect(events(receiver)).toHaveLength(1);
    expect(JSON.parse(events(receiver)[0].body).data.count).toBe(8);
  });

  it("the tick runs in one process at a time: while another holds its lock, a tick does nothing", async () => {
    const other = await pool.connect();
    try {
      expect((await other.query(`select pg_try_advisory_lock(hashtext('postern'), hashtext('wake tick')) as ok`)).rows[0].ok).toBe(true);
      expect((await tick()).ran).toBe(false);
      await other.query(`select pg_advisory_unlock(hashtext('postern'), hashtext('wake tick'))`);
      expect((await tick()).ran).toBe(true);
    } finally {
      other.release();
    }
  });

  it("410 and 413 end that wake-up only: the position moves and the request goes on", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    const clock = new Clock();
    for (const status of [410, 413]) {
      receiver.behave = (seen, res) => (seen.body.includes('"verification"') ? ACCEPT(seen, res) : res.writeHead(status).end());
      const n = events(receiver).length;
      await seeds.mail(u, mc, 1);
      await clock.until(() => events(receiver).length > n);
      await clock.step(30_000);
      expect(events(receiver).length, `${status}: one attempt only`).toBe(n + 1);
    }
    receiver.behave = ACCEPT;
    await seeds.mail(u, mc, 1);
    await clock.until(() => events(receiver).length > 2);
    expect(JSON.parse(events(receiver)[2].body).data.count).toBe(1); // the declined ones are not told again
    expect((await pool.query(`select ended_at from wake_requests where user_id = $1`, [u])).rows[0].ended_at).toBeNull();
  });
});

// ── 4. Retries, signatures, suspension, `terminated` ───────────────────────────────────────────────

describe.skipIf(!HAS_DB)("retries keep the id and renew the timestamp; failing for a day suspends; terminated once; never gap", () => {
  it("one attempt and four retries at 5 s, 30 s, 2 min, 5 min, under one id with new timestamps; each verifies; then given up, the position kept", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const secret = fakeSecret("retry");
    const s = await subscribe(grant.key, { secret });
    receiver.behave = (seen, res) => (seen.body.includes('"verification"') ? ACCEPT(seen, res) : res.writeHead(500).end());
    await seeds.mail(u, mc, 2);
    const clock = new Clock();
    // Each attempt in a new second, without waiting for one: the timestamps' clock moves a second a call.
    let calls = 0;
    __setWakeClockForTests(() => Date.now() + ++calls * 1_000);
    await clock.until(() => events(receiver).length > 0);
    for (const wait of RETRY_DELAYS_MS) {
      const n = events(receiver).length;
      clock.t += wait - 1_000;
      await sendDue(clock.at());
      expect(events(receiver).length, `not before ${wait} ms`).toBe(n);
      clock.t += 1_000;
      await sendDue(clock.at());
      expect(events(receiver).length, `at ${wait} ms`).toBe(n + 1);
    }
    const posts = events(receiver);
    expect(posts).toHaveLength(MAX_ATTEMPTS);
    expect(new Set(posts.map((p) => p.headers["webhook-id"])).size).toBe(1);
    expect(new Set(posts.map((p) => p.headers["webhook-timestamp"])).size).toBe(MAX_ATTEMPTS);
    for (const p of posts) {
      const v = await verifyWebhookRequest(new Request("https://hooks.test/in", { method: "POST", headers: p.headers as Record<string, string>, body: p.body }), { forSubscription: () => [secret], pending: () => [] });
      expect(v.kind).toBe("event");
    }
    expect((await pool.query(`select count(*)::int as n from wake_deliveries d join wake_requests r on r.id = d.request_id where r.user_id = $1`, [u])).rows[0].n).toBe(0);
    // Given up, the position stays: the next wake-up covers the range again, and more.
    receiver.behave = ACCEPT;
    await seeds.mail(u, mc, 1);
    await clock.until(() => events(receiver).length > MAX_ATTEMPTS);
    expect(JSON.parse(events(receiver).at(-1)!.body).data.count).toBe(3);
    expect(s.error).toBeUndefined();
  }, 60_000);

  it("failing for 24 hours suspends; a refresh resumes it, rotates the secret with a grace, and says the status in categories", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const [oldSecret, newSecret] = [fakeSecret("old"), fakeSecret("new")];
    await subscribe(grant.key, { secret: oldSecret });
    __setRetryDelaysForTests([1, 1, 1, 1]);
    receiver.behave = (seen, res) => (seen.body.includes('"verification"') ? ACCEPT(seen, res) : res.writeHead(503).end("an invented message"));
    await pool.query(`update wake_requests set failing_since = now() - make_interval(secs => $2) where user_id = $1`, [u, SUSPEND_AFTER_MS / 1000]);
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    await clock.until(async () => (await pool.query(`select suspended from wake_requests where user_id = $1`, [u])).rows[0].suspended === true, 40, 1_000);
    const n = events(receiver).length;
    await seeds.mail(u, mc, 1);
    await clock.step();
    await clock.step();
    expect(events(receiver).length).toBe(n); // suspended: nothing
    receiver.behave = ACCEPT;
    const r = await subscribe(grant.key, { secret: newSecret });
    expect(r.result?.deliveryStatus).toEqual({ active: false, lastDeliveryAt: null, lastError: "http_5xx", failedSince: expect.any(String) });
    expect(JSON.stringify(r.result)).not.toContain("503");
    expect(JSON.stringify(r.result)).not.toContain("invented message");
    await clock.until(() => events(receiver).length > n);
    const p = events(receiver).at(-1)!;
    expect(String(p.headers["webhook-signature"]).split(" ")).toHaveLength(2); // both secrets sign during the grace
    for (const secret of [oldSecret, newSecret]) {
      const v = await verifyWebhookRequest(new Request("https://hooks.test/in", { method: "POST", headers: p.headers as Record<string, string>, body: p.body }), { forSubscription: () => [secret], pending: () => [] });
      expect(v.kind).toBe("event");
    }
    const refs = await pool.query(`select secret_ref, prev_secret_ref from wake_requests where user_id = $1`, [u]);
    expect(refs.rows[0].prev_secret_ref).toBeTruthy();
    await sweep(new Date(Date.now() + ROTATION_GRACE_MS + 1_000));
    expect((await pool.query(`select count(*)::int as n from secrets where ref = $1`, [refs.rows[0].prev_secret_ref])).rows[0].n).toBe(0);
    expect((await pool.query(`select prev_secret_ref from wake_requests where user_id = $1`, [u])).rows[0].prev_secret_ref).toBeNull();
    await seeds.mail(u, mc, 1);
    const m = events(receiver).length;
    await clock.until(() => events(receiver).length > m);
    expect(String(events(receiver).at(-1)!.headers["webhook-signature"]).split(" ")).toHaveLength(1);
  }, 60_000);

  it("terminated: sent once; a receiver that answers 400 to it gets it once; no gap is ever posted", async () => {
    const u = await seeds.user();
    await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    receiver.behave = (seen, res) => (seen.body.includes('"terminated"') ? res.writeHead(400).end() : ACCEPT(seen, res));
    await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
    const clock = new Clock();
    await clock.step();
    await clock.step(60_000);
    await clock.step(600_000);
    expect(controls(receiver, "terminated")).toHaveLength(1);
    expect(JSON.parse(controls(receiver, "terminated")[0].body)).toEqual({ type: "terminated", error: { code: -32024, message: "The key of this subscription is no longer valid" } });
    expect(controls(receiver, "gap")).toHaveLength(0);
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(0);
    expect((await pool.query(`select count(*)::int as n from secrets where user_id = $1`, [u])).rows[0].n).toBe(0);
  });
});

// ── 5. Authorization at every tick and before every attempt; the ends ──────────────────────────────

describe.skipIf(!HAS_DB)("a match is authorized at every tick and before every attempt", () => {
  for (const change of ["revoked", "rotated", "expired", "sector", "deleted"] as const) {
    it(`${change} between the match and the send: the queued wake-up is dropped before any byte is sent`, async () => {
      const u = await seeds.user();
      const mc = await seeds.conn(u, "mail");
      const grant = await seeds.grant(u, ["mail", "contacts"]);
      await subscribe(grant.key, { args: change === "sector" ? { sectors: ["mail", "contacts"], intervalSeconds: 10 } : { sectors: ["mail"], intervalSeconds: 10 } });
      await seeds.mail(u, mc, 1);
      const clock = new Clock();
      // Tick only, until the wake-up is queued; the sender has not run.
      for (let i = 0; i < 40; i++) {
        clock.t += 5_000;
        await tick(clock.at());
        if ((await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1 and kind = 'event'`, [u])).rows[0].n > 0) break;
        await sleep(30);
      }
      if (change === "revoked") await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
      if (change === "rotated") await pool.query(`update agent_grants set key_hash = $2 where id = $1`, [grant.id, randomUUID()]);
      if (change === "expired") await pool.query(`update agent_grants set expires_at = now() - interval '1 second' where id = $1`, [grant.id]);
      if (change === "sector") await pool.query(`update agent_grants set sectors = '{contacts}' where id = $1`, [grant.id]);
      if (change === "deleted") await pool.query(`delete from agent_grants where id = $1`, [grant.id]);
      await sendDue(clock.at());
      expect(events(receiver)).toHaveLength(0);
      const left = await pool.query(`select ended_at, end_reason from wake_requests where user_id = $1`, [u]);
      if (change === "deleted") expect(left.rows).toHaveLength(0);
      else if (change === "sector") expect(left.rows[0].ended_at).toBeNull(); // one of two sectors: it narrows
      else expect(left.rows[0].end_reason).toBe(change);
      await sendDue(clock.at());
      expect(controls(receiver, "terminated")).toHaveLength(change === "deleted" || change === "sector" ? 0 : 1);
      if (change === "sector") {
        // Narrowed, it goes on with contacts; mail is never told again.
        const cc = await seeds.conn(u, "contacts");
        await seeds.contact(u, cc);
        await clock.until(() => events(receiver).length > 0);
        expect(JSON.parse(events(receiver)[0].body).data).toMatchObject({ count: 1, sectors: ["contacts"] });
      }
    });
  }

  it("each end of a request: lifetime (terminated, then gone), the last named sector (terminated), unsubscribe (gone at once)", async () => {
    const u = await seeds.user();
    await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail", "contacts"]);
    await subscribe(grant.key, { ttlMs: 60_000, args: { sectors: ["mail"], intervalSeconds: 10 } });
    await subscribe(grant.key, { args: { sectors: ["contacts"], intervalSeconds: 10 } });
    await subscribe(grant.key, { args: { sectors: ["mail"], intervalSeconds: 20 } });
    const clock = new Clock();
    clock.t += 61_000;
    await tick(clock.at()); // the first one's lifetime has passed
    await pool.query(`update agent_grants set sectors = '{mail}' where id = $1`, [grant.id]);
    await tick(clock.at()); // the second named only contacts
    await sendDue(clock.at());
    const reasons = (await pool.query(`select end_reason from wake_requests where user_id = $1 order by end_reason`, [u])).rows.map((r) => r.end_reason);
    expect(reasons).toEqual([null]); // the two ended ones are gone after their terminated
    expect(controls(receiver, "terminated").map((s) => JSON.parse(s.body).error.code).sort()).toEqual([-32023, -32024]);
    const un = await rpc(base, grant.key, "events/unsubscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 20 }, delivery: { url: hookUrl() } });
    expect(un.error).toBeUndefined();
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(0);
    expect((await pool.query(`select count(*)::int as n from secrets where user_id = $1`, [u])).rows[0].n).toBe(0);
    const again = await rpc(base, grant.key, "events/unsubscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 20 }, delivery: { url: hookUrl() } });
    expect(again.error?.code).toBe(-32023);
  });

  it("unsubscribe removes only the caller's own: another key of the same user with the same arguments is refused", async () => {
    const u = await seeds.user();
    const [g1, g2] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    await subscribe(g1.key);
    const r = await rpc(base, g2.key, "events/unsubscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery: { url: hookUrl() } });
    expect(r.error?.code).toBe(-32023);
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(1);
  });

  it("erase and disconnect drop the queued wake-ups about that data; the request stays", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    await seeds.mail(u, mc, 2);
    const clock = new Clock();
    for (let i = 0; i < 40; i++) {
      clock.t += 5_000;
      await tick(clock.at());
      if ((await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n > 0) break;
      await sleep(30);
    }
    await forgetChanges(pool, u, { kind: "connection", connectionId: mc, sector: "mail" });
    expect((await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n).toBe(0);
    await sendDue(clock.at());
    expect(events(receiver)).toHaveLength(0);
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1 and ended_at is null`, [u])).rows[0].n).toBe(1);
  });
});

// ── 6. Caps ────────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("the caps, each a clear resourceExhausted", () => {
  it(`the ${REQUESTS_PER_KEY + 1}th request of a key is refused, another key still saves; the ${REQUESTS_TOTAL + 1}th in all is refused`, async () => {
    const u = await seeds.user();
    const [g1, g2] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    for (let i = 0; i < REQUESTS_PER_KEY; i++) {
      if (i > 0 && i % 9 === 0) __resetVerificationLimitsForTests();
      expect((await subscribe(g1.key, { args: { intervalSeconds: 10 + i } })).error, `#${i}`).toBeUndefined();
    }
    __resetVerificationLimitsForTests();
    const over = await subscribe(g1.key, { args: { intervalSeconds: 99 } });
    expect(over.error).toEqual({ code: -32025, message: `Subscription limit reached: at most ${REQUESTS_PER_KEY} saved requests per key`, data: { limit: "keySubscriptions", max: REQUESTS_PER_KEY } });
    expect((await subscribe(g2.key)).error).toBeUndefined();
    // The total: planted rows up to the cap, then one more is refused for any key.
    const have = (await pool.query(`select count(*)::int as n from wake_requests where ended_at is null`)).rows[0].n as number;
    const g3 = await seeds.grant(u, ["mail"]);
    const ref = await seal({ userId: u, provider: "wake", purpose: "webhook secret" }, fakeSecret("planted"));
    await pool.query(
      `insert into wake_requests (id, user_id, agent_grant_id, key_hash, name, arguments, url, origin, secret_ref, position, examined_to, expires_at, verified_at)
       select 'sub_planted_' || g, $1, $2, 'h', 'changes.matched', '{}', 'https://hooks.test/x', 'https://hooks.test', $3, 'c', 'c', now() + interval '1 day', now()
         from generate_series(1, $4::int) g`,
      [u, g3.id, ref, Math.max(0, REQUESTS_TOTAL - have)],
    );
    const total = await subscribe((await seeds.grant(u, ["mail"])).key);
    expect(total.error).toMatchObject({ code: -32025, data: { limit: "subscriptions", max: REQUESTS_TOTAL } });
    await pool.query(`delete from wake_requests where agent_grant_id = $1`, [g3.id]);
  });
});

// ── 7. The secret, the path, and what is left ──────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("the secret and the callback path are nowhere but where they must be", () => {
  it("a full life (subscribe, deliver, retry, refresh, end): no row of any table, no audit row, no log line holds the secret or the path", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const secret = fakeSecret("grep-me");
    const path = `/in/${randomBytes(12).toString("hex")}`;
    await subscribe(grant.key, { secret, url: hookUrl("hooks.test", path) });
    await seeds.mail(u, mc, 1);
    let fail = true;
    receiver.behave = (seen, res) => (seen.body.includes('"verification"') || !fail ? ACCEPT(seen, res) : res.writeHead(500).end());
    const clock = new Clock();
    await clock.until(() => events(receiver).length > 0);
    fail = false;
    clock.t += 6_000;
    await sendDue(clock.at());
    await subscribe(grant.key, { secret: fakeSecret("grep-me-2"), url: hookUrl("hooks.test", path) });
    await sleep(1_000); // the audit writer's flush (every 50 ms here)
    const tables = (await pool.query<{ t: string }>(`select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`)).rows.map((r) => r.t);
    const found: string[] = [];
    for (const t of tables) {
      const rows = await pool.query(`select row_to_json(x)::text as j from ${t.replace(/[^a-z0-9_]/g, "")} x`);
      for (const r of rows.rows) {
        const j = t === "wake_requests" ? (r.j as string).replace(/"url":"[^"]*"/, '"url":""') : (r.j as string);
        if (j.includes(secret) || j.includes(fakeSecret("grep-me-2")) || j.includes(path)) found.push(t);
      }
    }
    expect(found).toEqual([]);
    expect((await pool.query(`select url from wake_requests where user_id = $1`, [u])).rows[0].url).toBe(`https://hooks.test${path}`); // the one place
    // The deliveries' own audit rows name the origin only.
    const delivered = await pool.query(`select args from audit_log where user_id = $1 and tool = 'events_deliver'`, [u]);
    expect(delivered.rows.length).toBeGreaterThan(0);
    for (const r of delivered.rows) expect(r.args.origin).toBe("https://hooks.test");
    expect(JSON.stringify(edgeAudits)).not.toContain(path);
    expect(JSON.stringify(edgeAudits)).not.toContain(secret);
    expect(logged.join("\n")).not.toContain(path);
    expect(logged.join("\n")).not.toContain(secret);
  });

  it("a grant deleted by cascade leaves vault rows only until the sweep, which deletes only those sealed for wake-ups", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    const credential = await seal({ userId: u, provider: "simplefin", purpose: "access_url" }, "https://invented.example.test/access");
    await pool.query(`delete from agent_grants where id = $1`, [grant.id]);
    const orphans = await pool.query(`select count(*)::int as n from secrets where user_id = $1 and right(aad, length($2::text)) = $2::text`, [u, WAKE_SECRET_AAD_SUFFIX]);
    expect(orphans.rows[0].n).toBe(1);
    await sweep();
    expect((await pool.query(`select count(*)::int as n from secrets where user_id = $1 and right(aad, length($2::text)) = $2::text`, [u, WAKE_SECRET_AAD_SUFFIX])).rows[0].n).toBe(0);
    expect((await pool.query(`select count(*)::int as n from secrets where ref = $1`, [credential])).rows[0].n).toBe(1);
  });
});

// ── 8. No transaction is held while calling out ────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("the tick and the sender hold no transaction while a receiver is called", () => {
  it("during a slow call, no session of this database is in a transaction; after it, none is left", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    let inCall = false;
    receiver.behave = (seen, res) => {
      if (seen.body.includes('"verification"')) return ACCEPT(seen, res);
      inCall = true;
      void held.then(() => res.writeHead(200).end());
    };
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    for (let i = 0; i < 40; i++) {
      clock.t += 5_000;
      await tick(clock.at());
      if ((await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n > 0) break;
      await sleep(30);
    }
    const sending = sendDue(clock.at());
    for (let i = 0; i < 100 && !inCall; i++) await sleep(20);
    expect(inCall).toBe(true);
    const during = (await openSessions(pool)).filter((s) => s.backend_type === "client backend");
    expect(during).toEqual([]);
    answer();
    await sending;
    expect(events(receiver)).toHaveLength(1);
    // The suite's advisory lock pins one client for the whole file; nothing else is taken.
    expect(pool.totalCount - pool.idleCount).toBe(1);
    await assertNoOpenSessions(pool, "after the call");
  });
});
