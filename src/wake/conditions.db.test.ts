// Conditions on values through the real ways (design note §15): a saved request woken by its callback (the
// real matcher and sender), and a poll, over the real HTTP edge. Run only through `npm run test:db` /
// `npm run test:db:file`. All data is invented; every call goes to a receiver on loopback.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { pool } from "../db.js";
import { startHttpEdge } from "../mcp/http.js";
import { getChanges } from "../core/changes.js";
import { resolveBearer } from "../auth/index.js";
import { __setWakeNetworkForTests } from "./network.js";
import { tick } from "./matcher.js";
import { sendDue } from "./queue.js";
import { ACCEPT, NAMES, PUBLIC_A, startReceiver, TestNet, type Receiver, type Seen } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";
import { fakeSecret, NAME, rpc, Seeds, sleep } from "../test-support/wake-db.js";
import { postedBodyErrors } from "../test-support/schema-check.js";
import { WAKE_PAYLOAD_SCHEMA } from "../mcp/events.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";
import { lockTestResource } from "../test-support/advisory-lock.js";

const HAS_DB = !!process.env.DATABASE_URL;
const CERTS = testCerts(NAMES, [PUBLIC_A]);
const seeds = new Seeds(pool, randomBytes(4).toString("hex"));
let edge: ReturnType<typeof startHttpEdge>;
let base = "";
let receiver: Receiver;
let releaseLock: (() => Promise<void>) | undefined;
const WATCHED = { object: "mail", where: { from_address: "watched@example.test" } };

const events = (r: Receiver): Seen[] => r.seen.filter((s) => !/"type":"(verification|terminated)"/.test(s.body));
const mail = (u: string, c: string, from: string) =>
  pool.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, $3, 'invented', $4, now(), '{}')`, [
    c,
    u,
    `m-${randomBytes(6).toString("hex")}`,
    from,
  ]);
const subscribe = (key: string, args: Record<string, unknown>, url = "https://hooks.test/in") =>
  rpc(base, key, "events/subscribe", { name: NAME, arguments: args, delivery: { mode: "webhook", url, secret: fakeSecret("cond") } });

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
  const net = new TestNet(CERTS);
  for (const n of NAMES) net.answer(n, [PUBLIC_A]);
  net.route(PUBLIC_A, receiver.port);
  __setWakeNetworkForTests(net);
});
afterEach(async () => {
  if (!HAS_DB) return;
  for (const s of receiver.seen) expect(postedBodyErrors(s.body, WAKE_PAYLOAD_SCHEMA)).toEqual([]);
  await seeds.dropRequests();
  __setWakeNetworkForTests(null);
  await receiver.close();
});
afterAll(async () => {
  if (!HAS_DB) return;
  await edge.close();
  await seeds.cleanup();
  await releaseLock?.();
  await assertNoOpenSessions(pool, "conditions.db.test.ts");
  await pool.end();
}, 60_000);

describe.skipIf(!HAS_DB)("a saved request with a condition", () => {
  // Mutations: drop the condition from the matcher's examine, from the exact count, or from the arguments saved.
  it("is woken only by a matching change, counts what get_changes returns with the same condition from data.from, and is its own request", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const s = await subscribe(grant.key, { ...WATCHED, intervalSeconds: 10 });
    expect(s.error).toBeUndefined();
    // The same arguments but another where: another request, another id.
    const other = await subscribe(grant.key, { object: "mail", where: { from_address: "nobody@example.test" }, intervalSeconds: 10 });
    expect(other.result?.id).not.toBe(s.result?.id);
    const plain = await subscribe(grant.key, { sectors: ["mail"], intervalSeconds: 10 });
    expect(new Set([s.result?.id, other.result?.id, plain.result?.id]).size).toBe(3);
    const saved = (await pool.query(`select arguments from wake_requests where id = $1`, [s.result?.id])).rows[0].arguments;
    expect(saved).toEqual({ sectors: ["mail"], kinds: null, intervalSeconds: 10, object: "mail", where: { from_address: "watched@example.test" } });
    await seeds.dropRequests();
    receiver.seen.length = 0;
    expect((await subscribe(grant.key, { ...WATCHED, intervalSeconds: 10 })).error).toBeUndefined();
    await mail(u, mc, "someone@example.test");
    await mail(u, mc, "someone@example.test");
    let t = Date.now();
    for (let i = 0; i < 6; i++) {
      t += 5_000;
      await tick(new Date(t));
      await sendDue(new Date(t));
      await sleep(30);
    }
    expect(events(receiver)).toHaveLength(0); // nothing that matches
    await mail(u, mc, "watched@example.test");
    for (let i = 0; i < 40 && events(receiver).length === 0; i++) {
      t += 5_000;
      await tick(new Date(t));
      await sendDue(new Date(t));
      await sleep(30);
    }
    const ev = JSON.parse(events(receiver)[0].body) as { data: { count: number; from: string; objects: string[] }; cursor: string };
    expect(ev.data.count).toBe(1);
    expect(ev.data.objects).toEqual(["mail"]);
    const read = await getChanges(await resolveBearer(grant.key), { cursor: ev.data.from, ...WATCHED });
    expect(read.changes.map((x) => x.kind)).toEqual(["appeared"]);
    // A refresh says its status truthfully, and keeps the condition.
    const r = await subscribe(grant.key, { ...WATCHED, intervalSeconds: 10 });
    expect(r.result?.deliveryStatus).toMatchObject({ active: true, lastError: null });
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(1);
  });

  it("a condition it cannot have is refused at subscribe, before anything is saved or called", async () => {
    const u = await seeds.user();
    const grant = await seeds.grant(u, ["mail"]);
    for (const [args, code] of [
      [{ object: "finance.transaction", where: { amount: { lt: -500 } } }, -32024],
      [{ object: "mail", where: { raw: "x" } }, -32602],
      [{ object: "mail", where: { from_address: { regex: ".*" } } }, -32602],
    ] as const) {
      const r = await subscribe(grant.key, args);
      expect(r.error?.code, JSON.stringify(args)).toBe(code);
    }
    expect(receiver.seen).toEqual([]);
    expect((await pool.query(`select count(*)::int as n from wake_requests where user_id = $1`, [u])).rows[0].n).toBe(0);
  });
});

describe.skipIf(!HAS_DB)("a poll with a condition", () => {
  it("tells only the matching change, and its cursor binds the condition", async () => {
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const poll = (cursor: string | null) => rpc(base, grant.key, "events/poll", { name: NAME, arguments: { ...WATCHED, intervalSeconds: 10 }, cursor });
    let cursor = (await poll(null)).result?.cursor as string;
    expect(cursor.length).toBeGreaterThan(100); // a cursor that binds a condition
    await mail(u, mc, "someone@example.test");
    await mail(u, mc, "watched@example.test");
    let seen: Record<string, unknown>[] = [];
    for (let i = 0; i < 50 && seen.length === 0; i++) {
      const r = await poll(cursor);
      seen = (r.result?.events as Record<string, unknown>[]) ?? [];
      cursor = (r.result?.cursor as string) ?? cursor;
      if (seen.length === 0) await sleep(200);
    }
    expect((seen[0].data as { count: number }).count).toBe(1);
    // The cursor without the condition is refused: it would skip what the condition left out.
    const plain = await rpc(base, grant.key, "events/poll", { name: NAME, arguments: { intervalSeconds: 10 }, cursor });
    expect(plain.error?.code).toBe(-32602);
    expect(plain.error?.message).toMatch(/made for a condition/);
  });
});

describe.skipIf(!HAS_DB)("one request's failure never costs another; a request that cannot be evaluated ends", () => {
  // Mutations: run a condition's probe without its savepoint; leave an invalid request alive and silent.
  it("a stored condition that no longer validates, and one whose SQL fails, end with terminated; the user's other request is still woken", async () => {
    const { REGISTRY } = await import("../core/schema.js");
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const [a, b, c, d] = [await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"]), await seeds.grant(u, ["mail"])];
    const stale = await subscribe(b.key, { object: "mail", where: { subject: "x" }, intervalSeconds: 10 }, "https://hooks.test/stale");
    const failing = await subscribe(c.key, { object: "mail", where: { from_address: "x@example.test" }, intervalSeconds: 10 }, "https://hooks.test/failing");
    // Saved after the failing one, so its probe runs after it, in the same snapshot.
    expect((await subscribe(d.key, { object: "mail", where: { from_address: "someone@example.test" }, intervalSeconds: 10 }, "https://hooks.test/conditioned")).error).toBeUndefined();
    expect((await subscribe(a.key, { sectors: ["mail"], intervalSeconds: 10 }, "https://hooks.test/plain")).error).toBeUndefined();
    // As if saved by another build: a value this one refuses, and a field whose column the database lacks.
    await pool.query(`update wake_requests set arguments = jsonb_set(arguments, '{where}', '{"received_at": {"gt": "2026-02-30T00:00:00Z"}}') where id = $1`, [stale.result?.id]);
    await pool.query(`update wake_requests set arguments = jsonb_set(arguments, '{where}', '{"zz_gone": "x"}') where id = $1`, [failing.result?.id]);
    const fields = REGISTRY.mail.fields as Record<string, string>;
    fields.zz_gone = "text"; // the REGISTRY of this build knows it; the table does not
    try {
      await mail(u, mc, "someone@example.test");
      let t = Date.now();
      for (let i = 0; i < 40 && (events(receiver).length < 2 || receiver.seen.filter((x) => x.body.includes('"terminated"')).length < 2); i++) {
        t += 5_000;
        await tick(new Date(t));
        await sendDue(new Date(t));
        await sleep(30);
      }
    } finally {
      delete fields.zz_gone;
    }
    expect(events(receiver).map((x) => x.url).sort()).toEqual(["/conditioned", "/plain"]);
    const ended = receiver.seen.filter((x) => x.body.includes('"terminated"'));
    expect(ended.map((x) => x.url).sort()).toEqual(["/failing", "/stale"]);
    for (const x of ended) expect(JSON.parse(x.body).error.code).toBe(-32602);
  });
});

describe.skipIf(!HAS_DB)("a stream with a condition counts once, from its position, when it sends", () => {
  // Mutation: the stream adds up its checks' counts under a condition (it then says what no read returns).
  it("a record that enters the condition between two checks, and one that leaves it: each wake-up equals the read from data.from", async () => {
    const { __setStreamTimingForTests } = await import("../mcp/events.js");
    __setStreamTimingForTests({ checkMs: 100, heartbeatMinMs: 300, heartbeatMaxMs: 1_000, secondMs: 50 });
    const u = await seeds.user();
    const mc = await seeds.conn(u, "mail");
    const grant = await seeds.grant(u, ["mail"]);
    const ac = new AbortController();
    const frames: Record<string, unknown>[] = [];
    try {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        signal: ac.signal,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "events/stream", "mcp-name": NAME, authorization: `Bearer ${grant.key}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "s1",
          method: "events/stream",
          params: { name: NAME, arguments: { ...WATCHED, intervalSeconds: 10 }, cursor: null, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "modern", version: "0" }, "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } } } },
        }),
      });
      void (async () => {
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
              if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
            }
          }
        } catch {
          // aborted
        }
      })();
      const wakeups = () => frames.filter((f) => f.method === "notifications/events/event");
      const waitFor = async (pred: () => boolean, ms = 8_000) => {
        const end = Date.now() + ms;
        while (!pred() && Date.now() < end) await sleep(20);
      };
      await waitFor(() => frames.some((f) => f.method === "notifications/events/active"));
      const id = (await pool.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, 'm-enter', 'x', 'someone@example.test', now(), '{}') returning id`, [mc, u])).rows[0].id;
      await sleep(400); // counted as not matching at a check
      await pool.query(`update mail_messages set from_address = 'watched@example.test' where id = $1`, [id]); // now it matches
      await mail(u, mc, "watched@example.test");
      await waitFor(() => wakeups().length > 0);
      expect(wakeups().length, JSON.stringify(frames.map((f) => [f.method, JSON.stringify(f.params ?? f.result ?? f.error).slice(0, 160)]))).toBeGreaterThan(0);
      const ctx = await resolveBearer(grant.key);
      const first = (wakeups()[0].params as { data: { count: number; from: string } }).data;
      expect(first.count).toBe((await getChanges(ctx, { cursor: first.from, ...WATCHED, limit: 500 })).changes.length);
      // A record that leaves the condition before the next wake-up is sent.
      const leaving = (await pool.query(`insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw) values ($1, $2, 'm-leave', 'x', 'watched@example.test', now(), '{}') returning id`, [mc, u])).rows[0].id;
      await sleep(150);
      await pool.query(`update mail_messages set from_address = 'gone@example.test' where id = $1`, [leaving]);
      await sleep(1_500);
      for (const w of wakeups().slice(1)) {
        const d = (w.params as { data: { count: number; from: string } }).data;
        expect(d.count).toBe((await getChanges(ctx, { cursor: d.from, ...WATCHED, limit: 500 })).changes.length);
      }
    } finally {
      ac.abort();
      __setStreamTimingForTests(null);
      await sleep(200);
    }
  }, 30_000);
});
