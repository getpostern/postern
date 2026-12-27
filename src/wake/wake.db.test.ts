// The webhook way end to end (ADR 0046; design note §4 to §8 and §14), against a real Postgres: run only
// through `npm run test:db` / `npm run test:db:file`. A real HTTP edge, the real matcher and the real
// sender, over real sockets on loopback, with a resolver the test controls (src/test-support/wake-net.ts)
// and a driven clock: each test calls the tick and the sender itself. All data is invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernHttpTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension, verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events";
import { pool } from "../db.js";
import { startAuditWriter } from "../audit/index.js";
import { startHttpEdge } from "../mcp/http.js";
import type { EdgeAudit } from "../mcp/server.js";
import { getChanges } from "../core/changes.js";
import { resolveBearer, resolveGrant } from "../auth/index.js";
import { examineChanges } from "../core/changes.js";
import { __forgetBridgeMountForTests, noteBridgeMount } from "../mcp/oauth-bridge.js";
import { postCredential } from "../rest/admin.js";
import type { Connector, RawRecord } from "../connectors/types.js";
import { seal } from "../secrets/index.js";
import { __setWakeNetworkForTests } from "./network.js";
import { __setOwnInterfacesForTests } from "./address.js";
import { __setListenersForTests } from "../gateway/listeners.js";
import { __setWakeClockForTests } from "./deliver.js";
import { __setAttemptMsForTests, CALLS_PER_PROCESS, callsInFlight, takeSlot } from "./sender.js";
import { __betweenCountAndQueueForTests, PASSED_WRITE_ENTRIES, PASSED_WRITE_MS, tick } from "./matcher.js";
import { __beforePostForTests, inFlightByKey, sendDue, startDue, MAX_ATTEMPTS, RETRY_DELAYS_MS, ROUND_BACKOFF_MS, SUSPEND_AFTER_MS, __setRetryDelaysForTests } from "./queue.js";
import { endRequest, REQUESTS_PER_KEY, REQUESTS_TOTAL, ROTATION_GRACE_MS, spendAttempt, subscribe as saveRequest, sweep, UNVERIFIED_MARGIN_MS, VERIFICATIONS, WAKE_SECRET_AAD_SUFFIX } from "./requests.js";
import { forgetChanges } from "../changes/forget.js";
import { ACCEPT, NAMES, PUBLIC_A, PUBLIC_B, PUBLIC_C, startCounter, startReceiver, TestNet, type Receiver, type Seen } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";
import { fakeSecret, NAME, rpc, Seeds, sleep, type Rpc } from "../test-support/wake-db.js";
import { assertNoOpenSessions, openSessions } from "../test-support/sessions.js";
import { postedBodyErrors } from "../test-support/schema-check.js";
import { WAKE_PAYLOAD_SCHEMA } from "../mcp/events.js";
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
  receiver = await startReceiver(ACCEPT, CERTS);
  for (const a of [PUBLIC_A, PUBLIC_B, PUBLIC_C]) net.route(a, receiver.port);
  for (const n of NAMES) net.answer(n, [PUBLIC_A]);
  net.answer("b.hooks.test", [PUBLIC_B]);
});

afterEach(async () => {
  if (!HAS_DB) return;
  // Every body posted in the test holds to what is published (a wake-up's data to the payload schema).
  for (const s of receiver.seen) expect(postedBodyErrors(s.body, WAKE_PAYLOAD_SCHEMA), s.body.slice(0, 120)).toEqual([]);
  await seeds.dropRequests();
  __setWakeNetworkForTests(null);
  __setAttemptMsForTests(null);
  __setRetryDelaysForTests(null);
  __setWakeClockForTests(null);
  __betweenCountAndQueueForTests(null);
  __beforePostForTests(null);
  __forgetBridgeMountForTests();
  __setOwnInterfacesForTests(null);
  __setListenersForTests(null);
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
    expect(listed.events.map((e) => e.delivery)).toEqual([["poll", "push", "webhook"], ["poll", "push", "webhook"]]);
    const sub = await ce.subscribe({ name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery: "webhook" });
    expect(sub.deliveryMode).toBe("webhook");
    expect(receiver.seen.map((s) => JSON.parse(s.body).type)).toEqual(["verification"]); // nothing before the echo
    const row = (await pool.query(`select id, origin, url_ref from wake_requests where user_id = $1`, [u])).rows[0];
    expect(row.url_ref).toMatch(/^sec_/); // the URL is sealed; only its origin is in the row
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

const NOT_VERIFIED = { code: -32027, message: "The callback could not be verified" };
/** Forget a key's verification attempts (where a test saves more requests than the budget, to test something else). */
const spentNothing = (grantId: string) => pool.query(`delete from wake_attempts where agent_grant_id = $1`, [grantId]);

describe.skipIf(!HAS_DB)("nothing is delivered before the challenge is echoed, and verification cannot knock on a third party", () => {
  it("before an address has agreed, every failure is one answer, after one attempt's deadline, whatever happened (real time)", async () => {
    __setAttemptMsForTests(1_000); // the deadline is the constant; 1 s here, 5 s in Postern
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    net.answer("private.hooks.test", ["10.9.8.7"]);
    net.answer("loop.hooks.test", ["127.0.0.1"]);
    const counter = await startCounter();
    net.ownLoopback(counter.port);
    // This machine's own address (an invented one): refused when not listed, and at an edge's own port when
    // listed (docs/specs/an-agent-on-the-same-machine-is-told.design.md, test 10). And a port nothing answers on.
    __setOwnInterfacesForTests(() => [
      { address: "127.0.0.1", cidr: "127.0.0.1/8" },
      { address: "192.168.7.20", cidr: "192.168.7.20/24" },
    ]);
    net.answer("own.hooks.test", ["192.168.7.20"]);
    net.answer("edge.hooks.test", ["192.168.7.20"]);
    __setListenersForTests([{ address: "0.0.0.0", port: counter.port }]);
    await pool.query(`update wake_settings set private_origins = $1`, [[`https://edge.hooks.test:${counter.port}`]]);
    const closed = await new Promise<number>((resolve) => {
      const s = createNetServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    net.answer("closed.hooks.test", [PUBLIC_C]);
    net.route(PUBLIC_C, closed);
    try {
      const cases: [string, Receiver["behave"] | null][] = [
        [hookUrl(), (_s, res) => res.writeHead(200).end("{}")], // no echo
        [hookUrl("a.hooks.test"), (_s, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ challenge: "not it" }))],
        [hookUrl("b.hooks.test"), (_s, res) => res.writeHead(302, { location: "https://127.0.0.1/" }).end()],
        [hookUrl("c.hooks.test"), (_s, res) => res.writeHead(500).end("an invented message")],
        [`https://private.hooks.test:${counter.port}/in`, null], // refused by rule
        [`https://nowhere.hooks.test:${counter.port}/in`, null], // does not resolve
        [`https://loop.hooks.test:${counter.port}/in`, null], // loopback
        [hookUrl("own.hooks.test"), null], // this machine, not listed (not at the edge's port)
        [`https://edge.hooks.test:${counter.port}/in`, null], // this machine, listed, at an edge's own port
        [hookUrl("closed.hooks.test"), null], // nothing answers there
      ];
      const times: number[] = [];
      for (const [url, behave] of cases) {
        if (behave) receiver.behave = behave;
        const t0 = Date.now();
        const r = await subscribe(grant.key, { url, args: { sectors: ["mail"], intervalSeconds: 10 + times.length } });
        times.push(Date.now() - t0);
        expect(r.error, url).toEqual(NOT_VERIFIED); // no category, no status, no address
      }
      for (const ms of times) expect(ms).toBeGreaterThanOrEqual(990);
      // Only the person's audit line of a failed verification says why the rules refused it; the caller's
      // answer is the same one answer. MUTATION: drop `refused` from that audit line → RED.
      const why = (origin: string) =>
        edgeAudits
          .filter((e) => e.tool === "events_subscribe" && (e.args as { origin?: string } | undefined)?.origin === origin)
          .map((e) => (e.args as { refused?: string }).refused ?? null);
      expect(why("https://own.hooks.test")).toEqual(["not_listed"]);
      expect(why(`https://edge.hooks.test:${counter.port}`)).toEqual(["never"]);
      expect(why(`https://private.hooks.test:${counter.port}`)).toEqual(["not_listed"]);
      expect(why(`https://loop.hooks.test:${counter.port}`)).toEqual(["never"]);
      expect(why("https://closed.hooks.test")).toEqual([null]);
      expect(why(`https://nowhere.hooks.test:${counter.port}`)).toEqual([null]);
      expect(Math.max(...times) - Math.min(...times)).toBeLessThan(300);
      expect(counter.connections).toBe(0);
      expect(net.dials.every((d) => d.address !== "127.0.0.1" && d.address !== "10.9.8.7" && d.address !== "192.168.7.20")).toBe(true);
      expect(net.dials.some((d) => d.address === PUBLIC_C)).toBe(true); // the closed port was dialled, and refused
      expect(receiver.seen.every((x) => JSON.parse(x.body).type === "verification")).toBe(true);
      expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(0);
      expect((await pool.query(`select count(*)::int as n from secrets where user_id = $1`, [u])).rows[0].n).toBe(0);
      // plain http and credentials: invalid arguments, at once (they say nothing about any network).
      for (const url of ["http://hooks.test/in", "https://user:pass@hooks.test/in", "not a url"]) {
        const r = await subscribe(grant.key, { url });
        expect(r.error, url).toEqual({ code: -32602, message: "delivery.url must be an https URL with no user name or password" });
      }
    } finally {
      await counter.close();
    }
  }, 30_000);

  it("the budget is the key's: its 11th attempt in a minute is refused, whatever the names; another key and another user are not touched", async () => {
    __setAttemptMsForTests(200);
    const u = await seeds.user();
    const other = await seeds.user();
    const [a, b, c] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"]), await seeds.grant(other, ["mail"])];
    receiver.behave = (_s, res) => res.writeHead(404).end(); // every verification of key A fails
    for (let i = 0; i < 10; i++) {
      // Names in turn, a name that does not resolve among them: the budget counts attempts, whatever the target.
      const name = i === 5 ? "nowhere.hooks.test" : NAMES[i % NAMES.length];
      expect((await subscribe(a.key, { url: `https://${name}/in`, args: { intervalSeconds: 10 + i } })).error, `#${i}`).toEqual(NOT_VERIFIED);
    }
    const posted = receiver.seen.length;
    expect(posted).toBe(9);
    const eleventh = await subscribe(a.key, { url: "https://b.hooks.test/in", args: { intervalSeconds: 99 } });
    expect(eleventh.error).toMatchObject({ code: -32025, data: { limit: "verification" } });
    expect(typeof eleventh.error?.data?.retryAfterMs).toBe("number");
    expect(receiver.seen.length).toBe(posted); // the 11th knocked on nothing
    receiver.behave = ACCEPT;
    for (const [k, label] of [[b.key, "another key of the same user"], [c.key, "another user's key"]] as const) {
      expect((await subscribe(k, { url: "https://b.hooks.test/in" })).error, label).toBeUndefined();
    }
    // The day: a few hundred attempts in all, then refused until the oldest is a day old.
    await pool.query(`insert into wake_attempts (agent_grant_id, at) select $1, now() - interval '2 hours' from generate_series(1, 300)`, [b.id]);
    const day = await subscribe(b.key, { url: "https://hooks.test/day", args: { intervalSeconds: 77 } });
    expect(day.error).toMatchObject({ code: -32025, data: { limit: "verification" } });
    expect(Number(day.error?.data?.retryAfterMs)).toBeGreaterThan(20 * 3_600_000);
    // Without a key: 401, and nothing is called.
    const before = receiver.seen.length;
    expect((await rpc(base, null, "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: hookUrl(), secret: fakeSecret("x") } })).status).toBe(401);
    expect((await rpc(base, randomBytes(32).toString("base64url"), "events/subscribe", { name: NAME, delivery: { mode: "webhook", url: hookUrl(), secret: fakeSecret("x") } })).status).toBe(401);
    expect(receiver.seen.length).toBe(before);
  });

  it("2 calls at once per key: a key's third verification at once is refused on its own share, at a failure's time, spending nothing; another key's is not held", async () => {
    __setAttemptMsForTests(1_000);
    const u = await seeds.user();
    const [a, b] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    receiver.behave = (seen, res) => (seen.headers.host?.startsWith("slow.") || seen.headers.host?.startsWith("a.") ? void sleep(600).then(() => ACCEPT(seen, res)) : ACCEPT(seen, res));
    const held = ["slow.hooks.test", "a.hooks.test"].map((h, i) => subscribe(a.key, { url: hookUrl(h), args: { intervalSeconds: 200 + i } }));
    await sleep(100);
    const t1 = Date.now();
    const third = await subscribe(a.key, { url: hookUrl("b.hooks.test"), args: { intervalSeconds: 300 } });
    expect(third.error).toMatchObject({ code: -32025, data: { limit: "verification" } });
    expect(Date.now() - t1).toBeGreaterThanOrEqual(1_000 + UNVERIFIED_MARGIN_MS - 10); // when a failed attempt answers
    const t0 = Date.now();
    expect((await subscribe(b.key, { url: hookUrl("c.hooks.test") })).error).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(500);
    expect((await Promise.all(held)).map((r) => r.error)).toEqual([undefined, undefined]);
    expect(receiver.seen.filter((x) => x.headers.host?.startsWith("b."))).toHaveLength(0); // the refused one called nothing
    expect((await pool.query(`select count(*)::int as n from wake_attempts where agent_grant_id = $1`, [a.id])).rows[0].n).toBe(2); // and spent nothing
  });

  it("deliveries filling their pool, and other keys' verifications, never hold a verification back", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    const held: (() => void)[] = [];
    for (let i = 0; callsInFlight("deliver").total < CALLS_PER_PROCESS; i++) {
      const t = takeSlot("deliver", `other-key-${i % 4}`, i < 2 ? "https://hooks.test" : `https://o${i}.hooks.test`);
      if (typeof t === "function") held.push(t);
    }
    for (let i = 0; i < 20; i++) {
      const t = takeSlot("verify", `other-key-v${i}`, "https://hooks.test");
      if (typeof t === "function") held.push(t);
    }
    try {
      const t0 = Date.now();
      expect((await subscribe(grant.key)).error).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(1_000); // no wait at all
    } finally {
      for (const h of held) h();
    }
  });

  it("a listed private origin is called; an entry for loopback, a plain-http entry, or a name of this machine is never", async () => {
    __setAttemptMsForTests(200);
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    net.answer("c.hooks.test", ["10.20.30.40"]);
    net.route("10.20.30.40", receiver.port);
    expect((await subscribe(grant.key, { url: hookUrl("c.hooks.test") })).error).toEqual(NOT_VERIFIED);
    // An entry that is not an exact origin (a path) lists nothing.
    await pool.query(`update wake_settings set private_origins = $1`, [["https://c.hooks.test/a/path"]]);
    expect((await subscribe(grant.key, { url: hookUrl("c.hooks.test") })).error).toEqual(NOT_VERIFIED);
    await pool.query(`update wake_settings set private_origins = $1`, [["https://c.hooks.test", "http://hooks.test", "https://127.0.0.1:443", "https://loop.hooks.test"]]);
    // A listed origin is exact: the same name on another port is not listed.
    expect((await subscribe(grant.key, { url: "https://c.hooks.test:8443/in" })).error).toEqual(NOT_VERIFIED);
    __setAttemptMsForTests(null);
    expect((await subscribe(grant.key, { url: hookUrl("c.hooks.test") })).error).toBeUndefined();
    __setAttemptMsForTests(200);
    net.answer("loop.hooks.test", ["127.0.0.1"]);
    expect((await subscribe(grant.key, { url: hookUrl("loop.hooks.test") })).error).toEqual(NOT_VERIFIED);
    expect((await subscribe(grant.key, { url: "https://127.0.0.1/in" })).error).toEqual(NOT_VERIFIED);
    expect((await subscribe(grant.key, { url: "http://hooks.test/in" })).error).toMatchObject({ code: -32602 });
    expect(net.dials.map((d) => d.address)).toEqual(["10.20.30.40"]);
    __setAttemptMsForTests(null);
    // The list is read again at every call: an origin taken off it is called no more, from the next attempt.
    const mc = await seeds.conn(u, "mail");
    await pool.query(`update wake_settings set private_origins = '{}'`);
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    await clock.until(async () => (await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1 and attempts > 0`, [u])).rows[0].n > 0);
    expect(net.dials.map((d) => d.address)).toEqual(["10.20.30.40"]);
    // A verified address: its failures have categories (deliveryStatus), and only it.
    expect((await pool.query(`select last_error from wake_requests where user_id = $1`, [u])).rows[0].last_error).toBe("connection_refused");
  });

  it("a named sector the key is not granted is refused at subscribe, as the read refuses it, before any call", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    const r = await subscribe(grant.key, { args: { sectors: ["mail", "contacts"], intervalSeconds: 10 } });
    expect(r.error?.code).toBe(-32024);
    expect(receiver.seen).toEqual([]);
  });

  it("the secret must be the specification's form: whsec_ and base64 of 24 to 64 random bytes", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    for (const secret of ["whsec_" + Buffer.from("x").toString("base64"), "whsec_" + Buffer.alloc(65, 1).toString("base64"), "whsec_not base64!", Buffer.alloc(32, 1).toString("base64"), ""]) {
      const r = await subscribe(grant.key, { secret });
      expect(r.error?.code, secret).toBe(-32602);
    }
    expect((await subscribe(grant.key, { secret: "whsec_" + Buffer.alloc(24, 7).toString("base64") })).error).toBeUndefined();
    expect(receiver.seen).toHaveLength(1);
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
    const u = await seeds.user();
    await subscribe((await seeds.grant(u, ["mail"])).key);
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
    // Given up, the position stays: the next wake-up, after its back-off, covers the range again, and more.
    receiver.behave = ACCEPT;
    await seeds.mail(u, mc, 1);
    clock.t += ROUND_BACKOFF_MS.first;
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
    await clock.step(60_000);
    await clock.step(60_000);
    expect(events(receiver).length).toBe(n); // suspended: nothing
    // A resume asks the address again first, with the new secret, and spends one attempt; refused, it stays suspended.
    const spent = async () => (await pool.query(`select count(*)::int as n from wake_attempts where agent_grant_id = $1`, [grant.id])).rows[0].n as number;
    const before = await spent();
    __setAttemptMsForTests(300);
    receiver.behave = (_s, res) => res.writeHead(500).end();
    expect((await subscribe(grant.key, { secret: newSecret })).error).toEqual(NOT_VERIFIED);
    expect((await pool.query(`select suspended from wake_requests where user_id = $1`, [u])).rows[0].suspended).toBe(true);
    expect(await spent()).toBe(before + 1);
    __setAttemptMsForTests(null);
    receiver.behave = ACCEPT;
    const verifications = controls(receiver, "verification").length;
    const r = await subscribe(grant.key, { secret: newSecret });
    expect(controls(receiver, "verification")).toHaveLength(verifications + 1);
    expect(await spent()).toBe(before + 2);
    const v = controls(receiver, "verification").at(-1)!;
    expect((await verifyWebhookRequest(new Request("https://hooks.test/in", { method: "POST", headers: v.headers as Record<string, string>, body: v.body }), { forSubscription: () => [newSecret], pending: () => [newSecret] })).kind).toBe("verification");
    // The state after the refresh: delivering again; the last failure's category is still said.
    expect(r.result?.deliveryStatus).toEqual({ active: true, lastDeliveryAt: null, lastError: "http_5xx" });
    expect(JSON.stringify(r.result)).not.toContain("503");
    expect(JSON.stringify(r.result)).not.toContain("invented message");
    // What it missed is told, with no new change: one wake-up of the one mail it never had accepted.
    await clock.until(() => events(receiver).length > n);
    expect(JSON.parse(events(receiver).at(-1)!.body).data.count).toBe(1);
    const p = events(receiver).at(-1)!;
    expect(String(p.headers["webhook-signature"]).split(" ")).toHaveLength(2); // both secrets sign during the grace
    for (const secret of [oldSecret, newSecret]) {
      const v = await verifyWebhookRequest(new Request("https://hooks.test/in", { method: "POST", headers: p.headers as Record<string, string>, body: p.body }), { forSubscription: () => [secret], pending: () => [] });
      expect(v.kind).toBe("event");
    }
    const refs = await pool.query(`select secret_ref, prev_secret_ref from wake_requests where user_id = $1`, [u]);
    expect(refs.rows[0].prev_secret_ref).toBeTruthy();
    // Past the grace, before any sweep: the old secret signs no more.
    clock.t = Date.now() + ROTATION_GRACE_MS + 1_000;
    await seeds.mail(u, mc, 1);
    const m = events(receiver).length;
    await clock.until(() => events(receiver).length > m);
    expect(String(events(receiver).at(-1)!.headers["webhook-signature"]).split(" ")).toHaveLength(1);
    expect((await pool.query(`select prev_secret_ref from wake_requests where user_id = $1`, [u])).rows[0].prev_secret_ref).toBeTruthy(); // not swept yet
    await sweep(clock.at());
    expect((await pool.query(`select count(*)::int as n from secrets where ref = $1`, [refs.rows[0].prev_secret_ref])).rows[0].n).toBe(0);
    expect((await pool.query(`select prev_secret_ref from wake_requests where user_id = $1`, [u])).rows[0].prev_secret_ref).toBeNull();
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
    // Idempotent: the caller's own request, already gone, is answered as removed.
    const again = await rpc(base, grant.key, "events/unsubscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 20 }, delivery: { url: hookUrl() } });
    expect(again.error).toBeUndefined();
  });

  it("unsubscribe removes only the caller's own: another key of the same user with the same arguments removes nothing", async () => {
    const u = await seeds.user();
    const [g1, g2] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    await subscribe(g1.key);
    const r = await rpc(base, g2.key, "events/unsubscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery: { url: hookUrl() } });
    expect(r.error).toBeUndefined(); // idempotent, and it says nothing about another key's requests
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
    // Re-armed, it counts again from its position: nothing is left there, so nothing is posted (a wake-up
    // never counts zero), and its position moves past what was erased.
    for (let i = 0; i < 6; i++) await clock.step();
    expect(events(receiver)).toHaveLength(0);
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1 and ended_at is null and waiting_since is null`, [u])).rows[0].n).toBe(1);
  });
});

// ── 6. Caps ────────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("the caps, each a clear resourceExhausted", () => {
  it(`the ${REQUESTS_PER_KEY + 1}th request of a key is refused, another key still saves; the ${REQUESTS_TOTAL + 1}th in all is refused`, async () => {
    const u = await seeds.user();
    const [g1, g2] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    for (let i = 0; i < REQUESTS_PER_KEY; i++) {
      if (i > 0 && i % 9 === 0) await spentNothing(g1.id); // the verification budget is not what is tested here
      expect((await subscribe(g1.key, { args: { intervalSeconds: 10 + i } })).error, `#${i}`).toBeUndefined();
    }
    await spentNothing(g1.id);
    const over = await subscribe(g1.key, { args: { intervalSeconds: 99 } });
    expect(over.error).toEqual({ code: -32025, message: `Subscription limit reached: at most ${REQUESTS_PER_KEY} saved requests per key`, data: { limit: "keySubscriptions", max: REQUESTS_PER_KEY } });
    expect((await subscribe(g2.key)).error).toBeUndefined();
    // The total: planted rows up to the cap, then one more is refused for any key.
    const have = (await pool.query(`select count(*)::int as n from wake_requests where ended_at is null`)).rows[0].n as number;
    const g3 = await seeds.grant(u, ["mail"]);
    const ref = await seal({ userId: u, provider: "wake", purpose: "webhook secret" }, fakeSecret("planted"));
    await pool.query(
      `insert into wake_requests (id, user_id, agent_grant_id, key_hash, name, arguments, url_ref, origin, secret_ref, position, examined_to, expires_at, verified_at)
       select 'sub_planted_' || g, $1, $2, 'h', 'changes.matched', '{}', $3, 'https://hooks.test', $3, 'c', 'c', now() + interval '1 day', now()
         from generate_series(1, $4::int) g`,
      [u, g3.id, ref, Math.max(0, REQUESTS_TOTAL - have)],
    );
    const total = await subscribe((await seeds.grant(u, ["mail"])).key);
    expect(total.error).toMatchObject({ code: -32025, data: { limit: "subscriptions", max: REQUESTS_TOTAL } });
    await pool.query(`delete from wake_requests where agent_grant_id = $1`, [g3.id]);
  });

  it("the cap holds against saves at once: a key with 15 saved and 3 subscribes at once ends with 16", async () => {
    __setAttemptMsForTests(1_000);
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail"]);
    const ref = await seal({ userId: u, provider: "wake", purpose: "webhook secret" }, fakeSecret("planted"));
    await pool.query(
      `insert into wake_requests (id, user_id, agent_grant_id, key_hash, name, arguments, url_ref, origin, secret_ref, position, examined_to, expires_at, verified_at)
       select 'sub_race_' || g || '_' || $4, $1, $2, 'h', 'changes.matched', '{}', $3, 'https://hooks.test', $3, 'c', 'c', now() + interval '1 day', now()
         from generate_series(1, $5::int) g`,
      [u, g.id, ref, RUN, REQUESTS_PER_KEY - 1],
    );
    // The three verify at once (three origins, so no origin's share holds one back); all pass the first look.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    receiver.behave = (seen, res) => void gate.then(() => ACCEPT(seen, res));
    const at = ["a.hooks.test", "b.hooks.test", "c.hooks.test"].map((h, i) => subscribe(g.key, { url: hookUrl(h), args: { intervalSeconds: 400 + i } }));
    await sleep(300);
    release();
    const errors = (await Promise.all(at)).map((r) => r.error?.data?.limit ?? null);
    expect(errors.filter((e) => e === null)).toHaveLength(1);
    expect((await pool.query(`select count(*)::int as n from wake_requests where agent_grant_id = $1 and ended_at is null`, [g.id])).rows[0].n).toBe(REQUESTS_PER_KEY);
    expect((await pool.query(`select count(*)::int as n from secrets where user_id = $1`, [u])).rows[0].n).toBe(1 + 2); // the planted one, and one request's secret and URL
    await pool.query(`delete from wake_requests where agent_grant_id = $1`, [g.id]);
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
        const j = r.j as string; // no column of any table holds the path, the saved request's own included
        if (j.includes(secret) || j.includes(fakeSecret("grep-me-2")) || j.includes(path)) found.push(t);
      }
    }
    expect(found).toEqual([]);
    expect((await pool.query(`select origin from wake_requests where user_id = $1`, [u])).rows[0].origin).toBe("https://hooks.test");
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

// ── 9. Told without a new change; a change in flight; each life its own; quiet requests ─────────────

/** Tick only (the sender does not run) until a wake-up of `kind` is queued for `u`. */
async function tickUntilQueued(clock: Clock, u: string, kind = "event"): Promise<void> {
  for (let i = 0; i < 40; i++) {
    clock.t += 5_000;
    await tick(clock.at());
    if ((await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1 and kind = $2`, [u, kind])).rows[0].n > 0) return;
    await sleep(30);
  }
  throw new Error("nothing was queued");
}
const count = (s: Seen) => (JSON.parse(s.body) as { data: { count: number } }).data.count;
const liveRows = async (u: string) => (await pool.query(`select life::text as life, ended_at from wake_requests where user_id = $1`, [u])).rows as { life: string; ended_at: Date | null }[];

describe.skipIf(!HAS_DB)("what was examined and not accepted is told, with no new change", () => {
  it("given up, it is told again with no new change, after a back-off that doubles from 5 minutes: never a tight loop", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key, { args: { sectors: ["mail"], intervalSeconds: 10 } });
    __setRetryDelaysForTests([1, 1, 1, 1]);
    receiver.behave = (seen, res) => (seen.body.includes('"verification"') ? ACCEPT(seen, res) : res.writeHead(503).end());
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    await clock.until(() => events(receiver).length > 0);
    const first = events(receiver)[0];
    for (const [round, wait] of [[1, 5], [2, 10], [3, 20]] as const) {
      await clock.until(() => events(receiver).length >= round * MAX_ATTEMPTS); // one attempt a step, then given up
      expect(events(receiver)).toHaveLength(round * MAX_ATTEMPTS);
      const gaveUp = clock.t;
      const next = (await pool.query(`select next_round_at, failed_rounds from wake_requests where user_id = $1`, [u])).rows[0];
      expect(next.failed_rounds).toBe(round);
      expect(new Date(next.next_round_at).getTime() - gaveUp).toBe(wait * 60_000);
      clock.t = gaveUp + wait * 60_000 - 10_000;
      await clock.step(5_000);
      expect(events(receiver), `nothing before the back-off of round ${round}`).toHaveLength(round * MAX_ATTEMPTS);
      await clock.step(5_000);
      expect(events(receiver), `the next round after ${wait} min`).toHaveLength(round * MAX_ATTEMPTS + 1);
    }
    const again = events(receiver).at(-1)!;
    expect(count(again)).toBe(1);
    expect(JSON.parse(again.body).eventId).toBe(JSON.parse(first.body).eventId); // the same range, the same event
    expect(again.headers["webhook-id"]).not.toBe(first.headers["webhook-id"]); // a new delivery
    // Accepted at last: the back-off is forgotten, the position moves, and nothing more is sent.
    receiver.behave = ACCEPT;
    await clock.until(async () => (await pool.query(`select failed_rounds from wake_requests where user_id = $1`, [u])).rows[0].failed_rounds === 0);
    const n = events(receiver).length;
    for (let i = 0; i < 15; i++) await clock.step();
    expect(events(receiver)).toHaveLength(n);
  }, 60_000);

  it("an erase or a lost sector drops a queued wake-up of two sectors: the other sector's change is told at the next interval, with no new change", async () => {
    for (const drop of ["erase", "sector"] as const) {
      const u = await seeds.user();
      const [mc, cc] = [await seeds.conn(u, "mail"), await seeds.conn(u, "contacts")];
      const grant = await seeds.grant(u, ["mail", "contacts"]);
      await subscribe(grant.key, { args: { sectors: ["mail", "contacts"], intervalSeconds: 10 } });
      await seeds.mail(u, mc, 1);
      await seeds.contact(u, cc);
      const clock = new Clock();
      await tickUntilQueued(clock, u);
      if (drop === "erase") await forgetChanges(pool, u, { kind: "connection", connectionId: mc, sector: "mail" });
      else await pool.query(`update agent_grants set sectors = '{contacts}' where id = $1`, [grant.id]);
      const before = events(receiver).length;
      await clock.until(() => events(receiver).length > before);
      const told = events(receiver).slice(before);
      expect(told, drop).toHaveLength(1);
      expect(JSON.parse(told[0].body).data, drop).toMatchObject({ count: 1, sectors: ["contacts"] });
    }
  }, 60_000);

  it("a change while a wake-up is in flight is told after it, by itself: wake-ups of 1 and 1, the first never counted again", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    await tickUntilQueued(clock, u);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    receiver.behave = (seen, res) => (seen.body.includes('"verification"') ? ACCEPT(seen, res) : void gate.then(() => ACCEPT(seen, res)));
    const sending = sendDue(clock.at());
    for (let i = 0; i < 100 && events(receiver).length === 0; i++) await sleep(20);
    expect(events(receiver)).toHaveLength(1); // in flight
    await seeds.mail(u, mc, 1);
    // Were the in-flight one looked past, a count would be made now and the first answered right after it.
    __betweenCountAndQueueForTests(async () => {
      release();
      await sending;
    });
    for (let i = 0; i < 4; i++) {
      clock.t += 5_000;
      await tick(clock.at());
    }
    release();
    await sending;
    await clock.until(() => events(receiver).length > 1);
    expect(events(receiver).map(count)).toEqual([1, 1]);
  });

  it("the last look before a post: an erase or an unsubscribe after the claim, and nothing is sent", async () => {
    for (const what of ["erase", "unsubscribe"] as const) {
      const u = await seeds.user();
      const mc = await seeds.conn(u, "mail");
      const grant = await seeds.grant(u, ["mail"]);
      await subscribe(grant.key);
      await seeds.mail(u, mc, 1);
      const clock = new Clock();
      await tickUntilQueued(clock, u);
      __beforePostForTests(async () => {
        if (what === "erase") await forgetChanges(pool, u, { kind: "connection", connectionId: mc, sector: "mail" });
        else await rpc(base, grant.key, "events/unsubscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery: { url: hookUrl() } });
      });
      await sendDue(clock.at());
      __beforePostForTests(null);
      expect(events(receiver), what).toHaveLength(0);
    }
  });

  it("a first load, driven through the sync runner, wakes nobody; the next sync's new mail wakes once", async () => {
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    const u = await seeds.user();
    const provider = `wake_first_${RUN}`;
    let feed: RawRecord[] = [];
    const connector: Connector = {
      provider,
      sector: "mail",
      objectType: "message",
      policy: { mode: "poll", defaultIntervalSec: 3600, freshnessToleranceSec: 3600, supportsIncremental: true },
      actions: [],
      async *sync() {
        for (const r of feed) yield r;
      },
      normalize: (raw) => ({ source_object_id: raw.externalId, subject: "invented subject", from_address: "sender@example.test", received_at: (raw.raw as { at: string }).at, is_read: false, folder: "inbox" }),
      strongKeys: () => ({}),
      execute: async () => ({ ok: true }),
    };
    registerConnector(connector);
    const cred = await pool.query(`insert into provider_credentials (user_id, provider, custody, external_item_id) values ($1, $2, 'static_token', $3) returning id`, [u, provider, randomUUID()]);
    const conn = (await pool.query(`insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'mail', $3, 'active') returning id`, [u, cred.rows[0].id, provider])).rows[0].id as string;
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    const at = new Date().toISOString(); // the same instant at every sync: an unchanged record is no change
    const rec = (id: string): RawRecord => ({ externalId: id, raw: { at }, cursor: `c-${id}` });
    feed = [rec("m1"), rec("m2"), rec("m3")];
    expect((await syncConnection(conn, { attempts: 1 })).ok).toBe(true); // the first load
    const clock = new Clock();
    for (let i = 0; i < 6; i++) await clock.step();
    expect(events(receiver)).toHaveLength(0);
    feed = [...feed, rec("m4")];
    expect((await syncConnection(conn, { attempts: 1 })).ok).toBe(true);
    await clock.until(() => events(receiver).length > 0);
    expect(events(receiver).map(count)).toEqual([1]);
  });
});

describe.skipIf(!HAS_DB)("a step of the clock, and a fault of one request", () => {
  it("the clock steps back an hour: the next wake-up comes within its interval, and a retry within its delay, never an hour later", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    const ahead = new Clock();
    ahead.t += 3_600_000;
    await seeds.mail(u, mc, 1);
    await ahead.until(() => events(receiver).length > 0); // sent with the clock an hour ahead
    // A failure an hour ahead leaves a retry due an hour ahead.
    receiver.behave = (seen, res) => (seen.body.includes('"verification"') ? ACCEPT(seen, res) : res.writeHead(503).end());
    await seeds.mail(u, mc, 1);
    ahead.t += 10_000;
    await ahead.until(() => events(receiver).length > 1);
    // The clock is set back to the true time.
    receiver.behave = ACCEPT;
    const back = new Clock();
    const n = events(receiver).length;
    await back.until(() => events(receiver).length > n, 4); // the retry: at once, not in an hour
    expect(events(receiver).length).toBe(n + 1);
    await seeds.mail(u, mc, 1);
    const m = events(receiver).length;
    await back.until(() => events(receiver).length > m, 6); // the next wake-up: within its 10 s interval
    expect(events(receiver).length).toBe(m + 1);
  });

  it("a fault in one user's request, or its unsubscribe racing the tick, never costs another user its wake-up", async () => {
    const users = [await seeds.user(), await seeds.user()].sort();
    const keys: string[] = [];
    for (const u of users) {
      const mc = await seeds.conn(u, "mail");
      const g = await seeds.grant(u, ["mail"]);
      keys.push(g.key);
      await subscribe(g.key);
      await seeds.mail(u, mc, 1);
    }
    const queued = async (u: string) => (await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n as number;
    const clock = new Clock();
    for (const race of ["fault", "unsubscribe"] as const) {
      const target = (await pool.query(`select id from wake_requests where user_id = $1`, [users[0]])).rows[0]?.id as string;
      let calls = 0;
      __betweenCountAndQueueForTests(async (requestId) => {
        if (requestId !== target || calls++ > 0) return;
        if (race === "fault") throw new Error("an invented fault");
        await rpc(base, keys[0], "events/unsubscribe", { name: NAME, arguments: { sectors: ["mail"], intervalSeconds: 10 }, delivery: { url: hookUrl() } });
      });
      const before = logged.length;
      for (let i = 0; i < 20 && (await queued(users[1])) === 0; i++) {
        clock.t += 5_000;
        await tick(clock.at());
        await sleep(30);
      }
      __betweenCountAndQueueForTests(null);
      expect(await queued(users[1]), race).toBe(1);
      expect(await queued(users[0]), race).toBe(0);
      const faults = logged.slice(before).filter((l) => l.includes("the tick skipped"));
      expect(faults.length, race).toBe(race === "fault" ? 1 : 0); // an unsubscribe is no fault at all
      await pool.query(`delete from wake_deliveries where user_id = any($1::uuid[])`, [users]);
      if (race === "fault") {
        const mc = (await pool.query(`select id from connectors where user_id = $1`, [users[1]])).rows[0].id as string;
        await seeds.mail(users[1], mc, 1);
      }
    }
  });
});

describe.skipIf(!HAS_DB)("a terminated ends the life it was queued for, and nothing else", () => {
  it("a subscribe while its ended request's terminated is in flight waits for that answer: the client hears the end first, then gets its new request, which lives on", async () => {
    const u = await seeds.user();
    await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key, { ttlMs: 60_000 });
    const clock = new Clock();
    clock.t += 61_000;
    await tick(clock.at()); // its lifetime has passed: ended, its terminated queued
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    receiver.behave = (seen, res) => (seen.body.includes('"terminated"') ? void gate.then(() => res.writeHead(200).end()) : ACCEPT(seen, res));
    const sending = sendDue(clock.at());
    for (let i = 0; i < 100 && controls(receiver, "terminated").length === 0; i++) await sleep(20);
    const again = subscribe(grant.key);
    await sleep(400);
    expect(controls(receiver, "verification")).toHaveLength(1); // the new one waits for the old one's answer
    release();
    await sending;
    const r = await again;
    expect(r.error).toBeUndefined();
    const order = receiver.seen.map((x) => JSON.parse(x.body).type ?? "event");
    expect(order).toEqual(["verification", "terminated", "verification"]);
    for (let i = 0; i < 3; i++) await clock.step(60_000);
    expect((await liveRows(u)).map((x) => x.ended_at)).toEqual([null]);
    expect(controls(receiver, "terminated")).toHaveLength(1);
  });

  it("a subscribe before its ended request's terminated is sent cancels it: the client is never told that its new request ended", async () => {
    const u = await seeds.user();
    await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key, { ttlMs: 60_000 });
    const clock = new Clock();
    clock.t += 61_000;
    await tick(clock.at());
    expect((await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1 and kind = 'terminated'`, [u])).rows[0].n).toBe(1);
    expect((await subscribe(grant.key)).error).toBeUndefined();
    for (let i = 0; i < 3; i++) await clock.step(60_000);
    expect(controls(receiver, "terminated")).toHaveLength(0);
    expect((await liveRows(u)).map((x) => x.ended_at)).toEqual([null]);
  });

  it("a terminated answered after a new life began (a sender whose clock runs behind) ends only its own life", async () => {
    const u = await seeds.user();
    await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key, { ttlMs: 60_000 });
    const clock = new Clock();
    clock.t += 61_000;
    await tick(clock.at());
    const old = (await liveRows(u))[0].life;
    __setRetryDelaysForTests([1, 1, 1, 1]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    receiver.behave = (seen, res) => (seen.body.includes('"terminated"') ? void gate.then(() => res.writeHead(200).end()) : ACCEPT(seen, res));
    // The other process's clock is two minutes behind: its lease looks long over to this one.
    const sending = sendDue(new Date(Date.now() - 120_000));
    for (let i = 0; i < 100 && controls(receiver, "terminated").length === 0; i++) await sleep(20);
    expect(controls(receiver, "terminated")).toHaveLength(1);
    expect((await subscribe(grant.key)).error).toBeUndefined(); // a new life, saved while the old terminated is out
    const now = await liveRows(u);
    expect(now).toHaveLength(1);
    expect(now[0].life).not.toBe(old);
    release();
    await sending;
    expect((await liveRows(u)).map((x) => [x.life, x.ended_at])).toEqual([[now[0].life, null]]);
    expect((await pool.query(`select count(*)::int as n from secrets where user_id = $1`, [u])).rows[0].n).toBe(2); // the new life's secret and URL
  });

  it("a lifetime lengthened by a refresh is not ended by an end decided before it", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    const r = await subscribe(grant.key, { ttlMs: 60_000 });
    await subscribe(grant.key, { ttlMs: null }); // the refresh: seven days
    expect(await endRequest(r.result!.id as string, "lifetime", new Date(Date.now() + 61_000))).toBe(false);
    expect((await liveRows(u)).map((x) => x.ended_at)).toEqual([null]);
  });
});

describe.skipIf(!HAS_DB)("a request on a quiet sector is moved on behind a busy one", () => {
  it(`its examined position is written when the walk passed it, at most once a minute (${PASSED_WRITE_MS / 1000} s), or at ${PASSED_WRITE_ENTRIES} entries passed`, async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail", "contacts"]);
    await subscribe(grant.key, { args: { sectors: ["mail"], intervalSeconds: 10 } }); // busy
    await subscribe(grant.key, { args: { sectors: ["contacts"], intervalSeconds: 10 } }); // quiet
    const quiet = async () =>
      (await pool.query(`select examined_at, examined_to from wake_requests where user_id = $1 and arguments->'sectors' = '["contacts"]'::jsonb`, [u])).rows[0] as { examined_at: Date | null; examined_to: string };
    // What the matcher's next walk passes the quiet one by: one walk for both, as the tick makes it.
    const passed = async () => {
      const ctx = await resolveBearer(grant.key);
      const busy = (await pool.query(`select examined_to from wake_requests where user_id = $1 and arguments->'sectors' = '["mail"]'::jsonb`, [u])).rows[0].examined_to as string;
      const [, r] = await examineChanges(u, [
        { ctx, cursor: busy, sectors: ["mail"] },
        { ctx, cursor: (await quiet()).examined_to, sectors: ["contacts"] },
      ]);
      return r.status === "ok" ? r.passed : -1;
    };
    const t = Date.now();
    await seeds.mail(u, mc, 3);
    await tick(new Date(t));
    const first = (await quiet()).examined_at;
    expect(first).not.toBeNull(); // never written before: written now
    await seeds.mail(u, mc, 3);
    await tick(new Date(t + 5_000));
    expect((await quiet()).examined_at).toEqual(first); // 3 passed, 5 s later: not yet
    expect(await passed()).toBe(3); // the next walk starts past what was written
    await tick(new Date(t + 5_000 + PASSED_WRITE_MS));
    expect((await quiet()).examined_at!.getTime()).toBe(t + 5_000 + PASSED_WRITE_MS);
    expect(await passed()).toBe(0);
    // Many at once: written at the next tick, whatever the time.
    await pool.query(
      `insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw)
       select $1, $2, 'mail-bulk-' || g || '-' || $3, 'invented subject', 'sender@example.test', now(), '{}' from generate_series(1, $4::int) g`,
      [mc, u, RUN, PASSED_WRITE_ENTRIES],
    );
    await tick(new Date(t + 10_000 + PASSED_WRITE_MS));
    expect((await quiet()).examined_at!.getTime()).toBe(t + 10_000 + PASSED_WRITE_MS);
    expect(await passed()).toBe(0);
  }, 60_000);
});

// ── 10. The OAuth bridge's own authorization; the per-key shares; the vault's marks ──────────────────

describe.skipIf(!HAS_DB)("a request saved through the OAuth bridge belongs to the bridge's own authorization", () => {
  async function bridgeCaller(grant: { id: string }, refreshEndsMs: number) {
    const keyHash = (await pool.query(`select key_hash from agent_grants where id = $1`, [grant.id])).rows[0].key_hash as string;
    const token = (
      await pool.query(
        `insert into oauth_bridge_tokens (agent_grant_id, client_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at)
         values ($1, 'client-a', $2, $3, now() + interval '1 hour', $4) returning id::text as id`,
        [grant.id, randomBytes(16).toString("hex"), randomBytes(16).toString("hex"), new Date(Date.now() + refreshEndsMs)],
      )
    ).rows[0].id as string;
    return { token, keyHash, ctx: await resolveGrant({ id: grant.id, keyHash, bridgeTokenId: token }) };
  }
  const save = (ctx: Awaited<ReturnType<typeof resolveGrant>>, tag: string) =>
    saveRequest(ctx, { name: NAME, args: { sectors: ["mail"], intervalSeconds: 10 }, url: hookUrl("hooks.test", `/in/${tag}`), secret: fakeSecret(tag), ttlMs: null });

  it("it outlives each new access token of its family, its lifetime never passes the family's, and it ends when the family is killed", async () => {
    noteBridgeMount({ publicUrl: "https://gateway.example.test" } as Parameters<typeof noteBridgeMount>[0]);
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const b = await bridgeCaller(grant, 2 * 86_400_000);
    const saved = await save(b.ctx, "family");
    expect(new Date(saved.refreshBefore).getTime()).toBeLessThanOrEqual(Date.now() + 2 * 86_400_000); // not seven days
    // The client refreshes: a new pair from the old one; the old access token expires.
    const next = (
      await pool.query(
        `insert into oauth_bridge_tokens (agent_grant_id, client_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, rotated_from)
         values ($1, 'client-a', $2, $3, now() + interval '1 hour', now() + interval '30 days', $4) returning id::text as id`,
        [grant.id, randomBytes(16).toString("hex"), randomBytes(16).toString("hex"), b.token],
      )
    ).rows[0].id as string;
    await pool.query(`update oauth_bridge_tokens set access_expires_at = now() - interval '1 second', refresh_hash = null where id = $1`, [b.token]);
    // The family's window shrinks (its grant ends sooner): the request's lifetime follows it down at the next tick.
    await pool.query(`update oauth_bridge_tokens set refresh_expires_at = now() + interval '1 hour' where id = $1`, [next]);
    await tick(new Date(Date.now() + 5_000));
    expect(new Date((await pool.query(`select expires_at from wake_requests where user_id = $1`, [u])).rows[0].expires_at).getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000 + 1_000);
    await pool.query(`update oauth_bridge_tokens set refresh_expires_at = now() + interval '30 days' where id = $1`, [next]);
    // The client then sleeps for more than an hour: no live access token at all, the family still open.
    await pool.query(`update oauth_bridge_tokens set access_expires_at = now() - interval '1 second' where id = $1`, [next]);
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    await clock.until(() => events(receiver).length > 0);
    expect(events(receiver)).toHaveLength(1); // delivered after its access token was replaced
    expect((await pool.query(`select bridge_token_id::text as t from wake_requests where user_id = $1`, [u])).rows[0].t).toBe(next);
    // Reuse detection kills the family: it ends, told once.
    await pool.query(`delete from oauth_bridge_tokens where agent_grant_id = $1`, [grant.id]);
    await clock.step();
    await clock.step();
    expect(controls(receiver, "terminated")).toHaveLength(1);
    expect(await liveRows(u)).toEqual([]);
  });

  it("it ends when the family's refresh window ends, or when the bridge is turned off; a queued wake-up is not sent then", async () => {
    noteBridgeMount({ publicUrl: "https://gateway.example.test" } as Parameters<typeof noteBridgeMount>[0]);
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const a = await bridgeCaller(grant, 86_400_000);
    const savedA = await save(a.ctx, "window");
    const b = await bridgeCaller(grant, 86_400_000);
    const savedB = await save(b.ctx, "off");
    const posted = (id: string) => events(receiver).filter((x) => x.headers["x-mcp-subscription-id"] === id).length;
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    for (let i = 0; i < 40; i++) {
      clock.t += 5_000;
      await tick(clock.at());
      if ((await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n >= 2) break;
      await sleep(30);
    }
    // The bridge on, A's family past its refresh window: A's queued wake-up is not sent, B's is.
    await pool.query(`update oauth_bridge_tokens set refresh_expires_at = now() - interval '1 second' where id = $1`, [a.token]);
    await sendDue(clock.at());
    expect([posted(savedA.id), posted(savedB.id)]).toEqual([0, 1]);
    const endedA = (await pool.query(`select ended_at, end_reason from wake_requests where id = $1`, [savedA.id])).rows[0];
    expect(endedA === undefined || endedA.end_reason === "bridge").toBe(true); // ended at the send, by its family
    // B's next wake-up is queued; then the bridge is turned off: it is not sent, and B ends.
    await seeds.mail(u, mc, 1);
    await tickUntilQueued(clock, u);
    noteBridgeMount(null);
    await sendDue(clock.at());
    expect(posted(savedB.id)).toBe(1);
    await clock.step();
    await clock.step();
    expect(await liveRows(u)).toEqual([]);
  });
});

describe.skipIf(!HAS_DB)("what one key does never refuses another key", () => {
  it("key A's receivers stall: A holds only its own two calls; key B's wake-up goes out in the same round, at once", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const [a, b] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    for (let i = 0; i < 6; i++) {
      if (i > 0 && i % 5 === 0) await spentNothing(a.id);
      expect((await subscribe(a.key, { url: hookUrl("slow.hooks.test", `/in/${i}`) })).error).toBeUndefined();
    }
    expect((await subscribe(b.key, { url: hookUrl("b.hooks.test") })).error).toBeUndefined();
    receiver.behave = (seen, res) => (seen.body.includes('"verification"') || !seen.headers.host?.startsWith("slow.") ? ACCEPT(seen, res) : undefined); // A's never answer
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    for (let i = 0; i < 40; i++) {
      clock.t += 5_000;
      await tick(clock.at());
      if ((await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n >= 7) break;
      await sleep(30);
    }
    // A's six are older than B's one.
    await pool.query(`update wake_deliveries d set next_attempt_at = d.next_attempt_at - interval '1 minute' from wake_requests r where r.id = d.request_id and r.agent_grant_id = $1`, [a.id]);
    __setAttemptMsForTests(1_500);
    const t0 = performance.now();
    const round = await startDue(clock.at());
    expect(round.claimed).toBe(3); // A's two and B's one
    expect(inFlightByKey()).toEqual({ [a.id]: 2, [b.id]: 1 });
    for (let i = 0; i < 100 && !events(receiver).some((x) => x.headers.host?.startsWith("b.")); i++) await sleep(10);
    const waited = performance.now() - t0;
    expect(waited).toBeLessThan(1_000); // B's delay while A stalls: no wait for A at all
    // Another round while A's calls are out: A gets none more; nothing else is held.
    expect((await startDue(clock.at())).claimed).toBe(0);
    await round.done;
    expect(inFlightByKey()).toEqual({});
  });
});

describe.skipIf(!HAS_DB)("the sweep can never touch a credential", () => {
  it("the credentials route refuses the wake-ups' mark; a look-alike and a credential's row beside a real request's rows are kept", async () => {
    for (const body of [
      { provider: "wake", secret: "x", purpose: "webhook secret" },
      { provider: "WAKE", secret: "x" },
      { provider: "simplefin", secret: "x", purpose: "access|wake|webhook secret" },
      { provider: "a|wake", secret: "x", purpose: "webhook secret" },
    ]) {
      await expect(postCredential({} as Parameters<typeof postCredential>[0], body), JSON.stringify(body)).rejects.toThrow("invalid request body");
    }
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    await subscribe(grant.key);
    // As if written by some older or other path: one whose context ends like a wake-up secret's, and one with
    // a wake-up secret's exact context that a credential points at.
    const lookAlike = await seal({ userId: u, provider: "simplefin", purpose: "access|wake|webhook secret" }, "https://invented.example.test/a");
    const exact = await seal({ userId: u, provider: "wake", purpose: "webhook secret" }, "an invented token");
    await pool.query(`insert into provider_credentials (user_id, provider, custody, secret_ref, external_item_id) values ($1, 'invented', 'static_token', $2, $3)`, [u, exact, randomUUID()]);
    await pool.query(`delete from agent_grants where id = $1`, [grant.id]); // the request's own rows are orphans now
    await sweep();
    const left = (await pool.query(`select ref from secrets where user_id = $1 order by ref`, [u])).rows.map((r) => r.ref);
    expect(left.sort()).toEqual([lookAlike, exact].sort());
    await pool.query(`delete from provider_credentials where user_id = $1 and provider = 'invented'`, [u]);
    await pool.query(`delete from secrets where ref = any($1)`, [[lookAlike, exact]]);
  });
});

// ── 11. What a caller can learn before an address agreed: contention, the budget, the pools ─────────

describe.skipIf(!HAS_DB)("before an address agreed, a caller learns nothing of the home network or this machine", () => {
  const D = 800;
  async function closedPort(): Promise<number> {
    const { createServer } = await import("node:net");
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    await new Promise<void>((r) => srv.close(() => r()));
    return port;
  }
  /** Every kind of target: public ones that stall, refuse or answer wrongly, and ones the rules refuse. */
  async function targets(): Promise<Record<string, string>> {
    __setOwnInterfacesForTests(() => [
      { address: "127.0.0.1", cidr: "127.0.0.1/8" },
      { address: "81.2.69.10", cidr: "81.2.69.10/24" },
    ]);
    const closed = await closedPort();
    net.route("198.20.0.40", receiver.port); // stalls
    net.route("198.20.0.41", closed); // refuses the connection
    net.route("198.20.0.42", receiver.port); // answers without the echo
    const map: Record<string, string[]> = {
      "public-stall": ["198.20.0.40"],
      "public-closed": ["198.20.0.41"],
      "public-no-echo": ["198.20.0.42"],
      private: ["10.9.8.7"],
      loopback: ["127.0.0.1"],
      "on-link": ["81.2.69.20"],
      own: ["81.2.69.10"],
      "metadata-mapped": ["::ffff:169.254.169.254"],
    };
    const urls: Record<string, string> = {};
    for (const [k, ips] of Object.entries(map)) {
      net.answer(`${k}.hooks.test`, ips);
      urls[k] = `https://${k}.hooks.test/in`;
    }
    receiver.behave = (seen, res) => {
      if (seen.headers.host?.startsWith("public-stall.")) return; // never answers
      if (seen.headers.host?.startsWith("public-no-echo.")) return void res.writeHead(200).end("{}");
      ACCEPT(seen, res);
    };
    return urls;
  }
  const timed = async (p: Promise<Rpc>) => {
    const t0 = performance.now();
    const r = await p;
    return { ms: performance.now() - t0, code: r.error?.code ?? 0, data: JSON.stringify(r.error?.data ?? null) };
  };

  it("one key: two attempts at X, a third 150 ms later; two keys: key 2 at X while key 1 holds two: the same answers at the same times, whatever X is", async () => {
    __setAttemptMsForTests(D);
    const urls = await targets();
    const u = await seeds.user();
    const [k1, k2] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    const rows: Record<string, { first: number; third: { ms: number; code: number; data: string }; other: { ms: number; code: number; data: string } }> = {};
    for (const [kind, url] of Object.entries(urls)) {
      await spentNothing(k1.id);
      await spentNothing(k2.id);
      const t0 = performance.now();
      const a = timed(subscribe(k1.key, { url: `${url}/a`, args: { intervalSeconds: 11 } }));
      const b = timed(subscribe(k1.key, { url: `${url}/b`, args: { intervalSeconds: 12 } }));
      await sleep(150);
      const third = timed(subscribe(k1.key, { url: `${url}/c`, args: { intervalSeconds: 13 } }));
      const other = timed(subscribe(k2.key, { url: `${url}/d`, args: { intervalSeconds: 14 } }));
      const [ra, rb, rc, rd] = await Promise.all([a, b, third, other]);
      expect([ra.code, rb.code], kind).toEqual([-32027, -32027]);
      rows[kind] = { first: Math.max(ra.ms, rb.ms) - Math.min(ra.ms, rb.ms) + (performance.now() - t0) * 0, third: rc, other: rd };
      expect(rc.code, kind).toBe(-32025); // the key's own two are taken: its own limit, whatever X is
      expect(rd.code, kind).toBe(-32027);
      expect(Math.abs(ra.ms - (D + UNVERIFIED_MARGIN_MS)), `${kind}: first`).toBeLessThan(60);
      expect(Math.abs(rc.ms - (D + UNVERIFIED_MARGIN_MS)), `${kind}: third`).toBeLessThan(60);
      expect(Math.abs(rd.ms - (D + UNVERIFIED_MARGIN_MS)), `${kind}: key 2`).toBeLessThan(60);
      expect((await pool.query(`select count(*)::int as n from wake_attempts where agent_grant_id = $1`, [k1.id])).rows[0].n, kind).toBe(2); // the refusal spent nothing; a refusal by rule spends like any attempt
    }
    const spread = (f: (r: (typeof rows)[string]) => number) => Math.max(...Object.values(rows).map(f)) - Math.min(...Object.values(rows).map(f));
    expect(new Set(Object.values(rows).map((r) => `${r.third.code}${r.third.data}`)).size).toBe(1);
    expect(new Set(Object.values(rows).map((r) => `${r.other.code}${r.other.data}`)).size).toBe(1);
    expect(spread((r) => r.third.ms)).toBeLessThan(60);
    expect(spread((r) => r.other.ms)).toBeLessThan(60);
    realStderr(`PROBE contention ${JSON.stringify(Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, [Math.round(r.third.ms), Math.round(r.other.ms)]])))}\n`);
    expect(net.dials.every((d) => d.address.startsWith("198.20.0."))).toBe(true); // nothing refused by rule was dialled
  }, 60_000);
});

describe.skipIf(!HAS_DB)("the budget: only an attempt that goes ahead spends", () => {
  it("60 attempts at once on one key spend exactly 10, under the lock; a refresh spends nothing; the sweep forgets attempts older than a day", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail"]);
    const res = await Promise.allSettled(Array.from({ length: 60 }, () => spendAttempt(g.id)));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(VERIFICATIONS.perMinute);
    expect((await pool.query(`select count(*)::int as n from wake_attempts where agent_grant_id = $1`, [g.id])).rows[0].n).toBe(VERIFICATIONS.perMinute);
    // A refresh: no call, nothing spent.
    const h = await seeds.grant(u, ["mail"]);
    expect((await subscribe(h.key)).error).toBeUndefined();
    for (let i = 0; i < 25; i++) expect((await subscribe(h.key)).error).toBeUndefined();
    expect((await pool.query(`select count(*)::int as n from wake_attempts where agent_grant_id = $1`, [h.id])).rows[0].n).toBe(1);
    expect(controls(receiver, "verification")).toHaveLength(1);
    // The sweep: older than a day goes, the rest stays.
    await pool.query(`insert into wake_attempts (agent_grant_id, at) select $1, now() - interval '25 hours' from generate_series(1, 5)`, [h.id]);
    await sweep();
    expect((await pool.query(`select count(*)::int as n from wake_attempts where agent_grant_id = $1`, [h.id])).rows[0].n).toBe(1);
  });

  it("verifications that stall, of many keys, never hold a wake-up back: the two pools never take from each other", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const g = await seeds.grant(u, ["mail"]);
    await subscribe(g.key);
    const held: (() => void)[] = [];
    for (let i = 0; i < 20; i++) {
      const t = takeSlot("verify", `stalling-key-${i}`, "https://hooks.test");
      if (typeof t === "function") held.push(t);
    }
    try {
      await seeds.mail(u, mc, 1);
      const clock = new Clock();
      await tickUntilQueued(clock, u);
      const t0 = performance.now();
      await sendDue(clock.at());
      expect(events(receiver)).toHaveLength(1);
      expect(performance.now() - t0).toBeLessThan(1_000);
    } finally {
      for (const h of held) h();
    }
  });
});

describe.skipIf(!HAS_DB)("the bridge: judged only where it can be, one family for ever, ends for suspended requests, the last look", () => {
  async function bridgeToken(grantId: string, client = "client-a", from: string | null = null) {
    const keyHash = (await pool.query(`select key_hash from agent_grants where id = $1`, [grantId])).rows[0].key_hash as string;
    const token = (
      await pool.query(
        `insert into oauth_bridge_tokens (agent_grant_id, client_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, rotated_from)
         values ($1, $2, $3, $4, now() + interval '1 hour', now() + interval '2 days', $5) returning id::text as id`,
        [grantId, client, randomBytes(16).toString("hex"), randomBytes(16).toString("hex"), from],
      )
    ).rows[0].id as string;
    return { token, ctx: await resolveGrant({ id: grantId, keyHash, bridgeTokenId: token }) };
  }
  const saveVia = (ctx: Awaited<ReturnType<typeof resolveGrant>>, tag: string, path = "/in/shared") =>
    saveRequest(ctx, { name: NAME, args: { sectors: ["mail"], intervalSeconds: 10 }, url: hookUrl("hooks.test", path), secret: fakeSecret(tag), ttlMs: null });
  const rowOf = async (id: string) => (await pool.query(`select via_bridge, bridge_token_id::text as t, ended_at, end_reason from wake_requests where id = $1`, [id])).rows[0];

  it("a process that runs no MCP edge cannot judge the bridge: it never ends a bridge request nor sends for one; one that runs the edge without the bridge ends it", async () => {
    noteBridgeMount({ publicUrl: "https://gateway.example.test" } as Parameters<typeof noteBridgeMount>[0]);
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const g = await seeds.grant(u, ["mail"]);
    const b = await bridgeToken(g.id);
    const saved = await saveVia(b.ctx, "unknown");
    __forgetBridgeMountForTests(); // as in a stdio process beside the server
    await seeds.mail(u, mc, 1);
    const clock = new Clock();
    for (let i = 0; i < 6; i++) await clock.step();
    expect((await rowOf(saved.id)).ended_at).toBeNull();
    expect(events(receiver)).toHaveLength(0);
    noteBridgeMount(null); // the server process, serving no bridge
    await clock.step();
    await clock.step();
    expect((await rowOf(saved.id))?.end_reason ?? "gone").toMatch(/bridge|gone/);
    expect(controls(receiver, "terminated")).toHaveLength(1);
  });

  it("the kind of authorization is part of the identity: a key and its bridge, and two clients, save two requests; a new sign-in of a client never takes the old one's request", async () => {
    noteBridgeMount({ publicUrl: "https://gateway.example.test" } as Parameters<typeof noteBridgeMount>[0]);
    const u = await seeds.user();
    await seeds.conn(u, "mail");
    const g = await seeds.grant(u, ["mail"]);
    const statik = await saveVia(await resolveBearer(g.key), "static", "/in/one");
    const one = await bridgeToken(g.id, "client-1");
    const viaOne = await saveVia(one.ctx, "one", "/in/one");
    const two = await bridgeToken(g.id, "client-2");
    const viaTwo = await saveVia(two.ctx, "two", "/in/one");
    expect(new Set([statik.id, viaOne.id, viaTwo.id]).size).toBe(3);
    expect([viaOne.created, viaTwo.created]).toEqual([true, true]);
    expect((await rowOf(statik.id)).via_bridge).toBe(false);
    // A refresh within the family (a new pair from the old) is a refresh.
    const next = await bridgeToken(g.id, "client-1", one.token);
    expect((await saveVia(next.ctx, "one-again", "/in/one")).created).toBe(false);
    // A new sign-in of client 1 (its old family gone, a new one): the old request ends, a new one begins.
    await pool.query(`delete from oauth_bridge_tokens where agent_grant_id = $1 and client_id = 'client-1'`, [g.id]);
    const fresh = await bridgeToken(g.id, "client-1");
    const anew = await saveVia(fresh.ctx, "fresh", "/in/one");
    expect(anew.created).toBe(true);
    expect((await rowOf(anew.id)).t).toBe(fresh.token);
    // The static request and client 2's are untouched; the bridge off and the families deleted end only the bridge's.
    noteBridgeMount(null);
    await pool.query(`delete from oauth_bridge_tokens where agent_grant_id = $1`, [g.id]);
    const clock = new Clock();
    await clock.step();
    expect((await rowOf(statik.id)).ended_at).toBeNull();
    expect((await rowOf(viaTwo.id))?.end_reason ?? "gone").toMatch(/bridge|gone/); // ended, its terminated sent
    expect(controls(receiver, "terminated").length).toBeGreaterThanOrEqual(2); // client 1's old one, and client 2's
  });

  it("a suspended request ends like any other: its key revoked, its family killed", async () => {
    noteBridgeMount({ publicUrl: "https://gateway.example.test" } as Parameters<typeof noteBridgeMount>[0]);
    const u = await seeds.user();
    await seeds.conn(u, "mail");
    const g = await seeds.grant(u, ["mail"]);
    const h = await seeds.grant(u, ["mail"]);
    const b = await bridgeToken(h.id);
    const viaBridge = await saveVia(b.ctx, "suspended-bridge");
    const statik = await saveVia(await resolveBearer(g.key), "suspended-static");
    await pool.query(`update wake_requests set suspended = true where id = any($1)`, [[viaBridge.id, statik.id]]);
    await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [g.id]);
    await pool.query(`delete from oauth_bridge_tokens where agent_grant_id = $1`, [h.id]);
    await tick(new Date(Date.now() + 5_000));
    expect((await rowOf(statik.id)).end_reason).toBe("revoked");
    expect((await rowOf(viaBridge.id)).end_reason).toBe("bridge");
  });

  it("the last look before a POST: the family killed and the key revoked after the re-authorization, and nothing is sent", async () => {
    noteBridgeMount({ publicUrl: "https://gateway.example.test" } as Parameters<typeof noteBridgeMount>[0]);
    for (const kill of ["family", "key"] as const) {
      const u = await seeds.user();
      const mc = await seeds.conn(u, "mail");
      const g = await seeds.grant(u, ["mail"]);
      const b = await bridgeToken(g.id);
      await saveVia(b.ctx, `last-${kill}`);
      await seeds.mail(u, mc, 1);
      const clock = new Clock();
      await tickUntilQueued(clock, u);
      __beforePostForTests(async () => {
        if (kill === "family") await pool.query(`delete from oauth_bridge_tokens where agent_grant_id = $1`, [g.id]);
        else await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [g.id]);
      });
      await sendDue(clock.at());
      __beforePostForTests(null);
      expect(events(receiver), kill).toHaveLength(0);
    }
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
