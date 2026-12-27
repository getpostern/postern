// The Console's wake-up routes (design note §17) over the REAL REST app on real HTTP, against a real Postgres:
// run only through `npm run test:db` / `npm run test:db:file`. Every saved request here is made through the
// real `events/subscribe` path of a real MCP edge, verified by a receiver over real TLS on loopback, with a
// network the test controls (src/test-support/wake-net.ts: no packet can leave for a real address). The
// matcher and the sender run on a clock the test moves. All agents, origins and data are invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events";
import { pool } from "../db.js";
import { startAuditWriter } from "../audit/index.js";
import { startHttpEdge } from "../mcp/http.js";
import { LOCAL_USER_ID } from "../auth/sectors.js";
import { createRestApp } from "./index.js";
import { __setWakeNetworkForTests } from "../wake/network.js";
import { __setOwnInterfacesForTests } from "../wake/address.js";
import { __setListenersForTests } from "../gateway/listeners.js";
import { __setAttemptMsForTests } from "../wake/sender.js";
import { __betweenCountAndQueueForTests, tick } from "../wake/matcher.js";
import { __beforePostForTests, __setRetryDelaysForTests, MAX_ATTEMPTS, sendDue } from "../wake/queue.js";
import { REMOVED_MESSAGE, type WakeUpRequest } from "../wake/console.js";
import { sweep } from "../wake/requests.js";
import { rejudgeRefusedByRule } from "../wake/rejudge.js";
import { startWakeUps } from "../wake/index.js";
import { lookupListed } from "../wake/sender.js";
import { onNudge } from "../wake/nudge.js";
import { __setStreamTimingForTests, openStreamCount, streamsSettled } from "../mcp/events.js";
import { ENVELOPE } from "../test-support/wake-db.js";
import { MAX_PRIVATE_ORIGINS } from "../wake/origins.js";
import { ACCEPT, NAMES, PUBLIC_A, PUBLIC_B, PUBLIC_C, startReceiver, TestNet, type Receiver, type Seen } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";
import { fakeSecret, NAME, rpc, Seeds, sha256Hex, sleep } from "../test-support/wake-db.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";
import { lockTestResource } from "../test-support/advisory-lock.js";

const HAS_DB = !!process.env.DATABASE_URL;
const RUN = randomBytes(4).toString("hex");
const CERTS = testCerts(NAMES, [PUBLIC_A, PUBLIC_B, PUBLIC_C]);
const SECRET = fakeSecret("console");
const TOKEN_PATH = "/in/invented-token-path";
const hookUrl = (name = "hooks.test") => `https://${name}${TOKEN_PATH}`;
/** The one answer to a verification that failed, whatever happened. */
const NOT_VERIFIED = { code: -32027, message: "The callback could not be verified" };

let edge: ReturnType<typeof startHttpEdge>;
let base = "";
let rest: Server;
let restPort = 0;
let net: TestNet;
let receiver: Receiver;
let releaseLock: (() => Promise<void>) | undefined;
let stopAudit: (() => Promise<void>) | undefined;
const seeds = new Seeds(pool, RUN); // users of OTHER installations' data: requests that must never be reachable
/** Grants of this installation's one user, made by this file (deleted at the end, with what hangs off them). */
const localGrants: string[] = [];
const localConnections: string[] = [];
/** Every answer the REST routes gave in this file, to grep for what must never be in one. */
const answers: string[] = [];

/** One request to the REST app with full control over the headers (fetch forbids setting Host). */
function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: string; json: any }> {
  return new Promise((resolve, reject) => {
    const h: Record<string, string> = { host: `127.0.0.1:${restPort}`, ...headers };
    const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    if (text !== undefined) {
      h["content-type"] ??= "application/json";
      h["content-length"] = String(Buffer.byteLength(text));
    }
    const req = httpRequest({ host: "127.0.0.1", port: restPort, method, path, headers: h, setHost: false }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        answers.push(data);
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, body: data, json });
      });
    });
    req.on("error", reject);
    if (text !== undefined) req.write(text);
    req.end();
  });
}

const list = async (agent?: string): Promise<WakeUpRequest[]> => {
  const r = await call("GET", `/api/wake-ups${agent ? `?agent=${encodeURIComponent(agent)}` : ""}`);
  expect(r.status).toBe(200);
  return (r.json as { requests: WakeUpRequest[] }).requests;
};

/** A key of this installation's one user (the Console's user), with the sectors given. */
async function localGrant(sectors: string[], label = "study-helper"): Promise<{ id: string; agentId: string; key: string }> {
  const agentId = `${label}-${RUN}-${randomBytes(3).toString("hex")}`;
  const key = randomBytes(32).toString("base64url");
  const r = await pool.query(
    `insert into agent_grants (user_id, agent_id, key_hash, sectors, expires_at) values ($1, $2, $3, $4, now() + interval '30 days') returning id`,
    [LOCAL_USER_ID, agentId, sha256Hex(key), sectors],
  );
  localGrants.push(r.rows[0].id as string);
  return { id: r.rows[0].id as string, agentId, key };
}

/** A mail connection of this installation's user whose first load is over, so its writes are news. */
async function localMail(): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id) values ($1, 'wake_test', 'static_token', $2) returning id`,
    [LOCAL_USER_ID, randomUUID()],
  );
  const k = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'mail', 'wake_test', 'active') returning id`,
    [LOCAL_USER_ID, cred.rows[0].id],
  );
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [k.rows[0].id]);
  localConnections.push(k.rows[0].id as string);
  return k.rows[0].id as string;
}

async function mail(userId: string, connectionId: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await pool.query(
      `insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw)
       values ($1, $2, $3, 'invented subject', 'sender@example.test', now(), '{}')`,
      [connectionId, userId, `mail-${randomUUID()}`],
    );
  }
}

async function subscribe(key: string, opts: { url?: string; args?: Record<string, unknown> } = {}) {
  return rpc(base, key, "events/subscribe", {
    name: NAME,
    arguments: opts.args ?? { sectors: ["mail"], intervalSeconds: 10 },
    delivery: { mode: "webhook", url: opts.url ?? hookUrl(), secret: SECRET },
  });
}

/** A saved request of this installation, made through the real subscribe path: its wire id. */
async function saved(key: string, opts: { url?: string; args?: Record<string, unknown> } = {}): Promise<string> {
  const r = await subscribe(key, opts);
  expect(r.error).toBeUndefined();
  return r.result!.id as string;
}

/** The matcher and the sender, on a clock the test moves. */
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
  /** Steps until `pred` holds (a write held open elsewhere on the shared cluster can hold the gate). */
  async until(pred: () => boolean | Promise<boolean>, steps = 40, ms = 5_000): Promise<void> {
    for (let i = 0; i < steps; i++) {
      if (await pred()) return;
      await this.step(ms);
      await sleep(30);
    }
  }
}

const events = (r: Receiver): Seen[] => r.seen.filter((s) => !/"type":"(verification|terminated)"/.test(s.body));
const terminations = (r: Receiver): Seen[] => r.seen.filter((s) => s.body.includes(`"type":"terminated"`));
const queued = async (id: string): Promise<number> => (await pool.query(`select count(*)::int as n from wake_deliveries where request_id = $1`, [id])).rows[0].n;
const rowOf = async (id: string) => (await pool.query(`select * from wake_requests where id = $1`, [id])).rows[0];
const countOf = (s: Seen): number => (JSON.parse(s.body) as { data: { count: number } }).data.count;

/** Ticks only, no sender, until the request's wake-up is queued: it waits there, unsent. */
async function tickUntilQueued(clock: Clock, id: string): Promise<void> {
  for (let i = 0; i < 40 && (await queued(id)) === 0; i++) {
    clock.t += 5_000;
    await tick(clock.at());
    await sleep(30);
  }
  expect(await queued(id)).toBe(1);
}

beforeAll(async () => {
  if (!HAS_DB) return;
  releaseLock = await lockTestResource("wake_settings");
  edge = startHttpEdge({ port: 0, audit: () => {}, bridge: null });
  for (let i = 0; i < 200 && edge.port === 0; i++) await sleep(5);
  base = `http://127.0.0.1:${edge.port}`;
  rest = createServer(createRestApp({ staticDir: "/nonexistent-console" }));
  await new Promise<void>((resolve) => rest.listen(0, "127.0.0.1", resolve));
  restPort = (rest.address() as AddressInfo).port;
  stopAudit = startAuditWriter({ intervalMs: 50 });
}, 60_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  net = new TestNet(CERTS);
  __setWakeNetworkForTests(net);
  receiver = await startReceiver(ACCEPT, CERTS);
  for (const a of [PUBLIC_A, PUBLIC_B, PUBLIC_C]) net.route(a, receiver.port);
  for (const n of NAMES) net.answer(n, [PUBLIC_A]);
  await pool.query(`update wake_settings set private_origins = '{}'`);
});

afterEach(async () => {
  if (!HAS_DB) return;
  // Every request of this file goes, with its vault rows: one test's requests never wake the next.
  const refs = (
    await pool.query(
      `delete from wake_requests where agent_grant_id = any($1::uuid[]) or user_id = any($2::uuid[]) returning secret_ref, url_ref, prev_secret_ref`,
      [localGrants, seeds.users],
    )
  ).rows.flatMap((r) => [r.secret_ref, r.url_ref, r.prev_secret_ref].filter(Boolean));
  if (refs.length > 0) await pool.query(`delete from secrets where ref = any($1::text[])`, [refs]);
  __setWakeNetworkForTests(null);
  __setAttemptMsForTests(null);
  __betweenCountAndQueueForTests(null);
  __beforePostForTests(null);
  __setRetryDelaysForTests(null);
  net.endHangingLookups();
  __setOwnInterfacesForTests(null);
  __setListenersForTests(null);
  await receiver.close();
  await pool.query(`update wake_settings set private_origins = '{}'`);
});

afterAll(async () => {
  if (!HAS_DB) return;
  await edge.close();
  await new Promise<void>((resolve) => rest.close(() => resolve()));
  await stopAudit?.();
  // Nothing a REST answer of this file carried may be a secret, a callback path, a position or a vault ref.
  const all = answers.join("\n");
  expect(all).not.toContain(SECRET);
  expect(all).not.toContain("invented-token-path");
  expect(all).not.toMatch(/"(sec_|ref_)[A-Za-z0-9]/);
  for (const k of ["position", "examined_to", "url_ref", "secret_ref", "prev_secret_ref", "key_hash", "life"]) expect(all).not.toContain(`"${k}"`);
  await pool.query(`delete from audit_log where user_id = $1 and (agent_id like $2 or (agent_id = 'operator' and tool in ('wake_pause','wake_resume','wake_remove','wake_end_stream','set_private_origins')))`, [LOCAL_USER_ID, `%-${RUN}-%`]);
  await pool.query(`delete from wake_attempts where agent_grant_id = any($1::uuid[])`, [localGrants]);
  await pool.query(`delete from connectors where id = any($1::uuid[])`, [localConnections]);
  await pool.query(`delete from provider_credentials where user_id = $1 and provider = 'wake_test'`, [LOCAL_USER_ID]);
  await pool.query(`delete from agent_grants where id = any($1::uuid[])`, [localGrants]);
  await seeds.cleanup();
  await releaseLock?.();
  await assertNoOpenSessions(pool, "wake-routes.db.test.ts");
  await pool.end();
}, 60_000);

// ── 1. What the person sees ────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("GET /api/wake-ups lists what agents asked for, and nothing it may not show", () => {
  it("a request saved through events/subscribe: its agent, its arguments, its origin, and never its path", async () => {
    const g = await localGrant(["mail", "contacts"]);
    const id = await saved(g.key, { args: { sectors: ["mail"], kinds: ["appeared"], intervalSeconds: 60 } });
    const rows = await list();
    const mine = rows.filter((r) => r.agentId === g.agentId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      id,
      agentId: g.agentId,
      via: "key",
      delivery: { mode: "webhook", origin: "https://hooks.test" },
      arguments: { sectors: ["mail"], kinds: ["appeared"], intervalSeconds: 60 },
      lastMatchAt: null,
      lastDeliveryAt: null,
      pausedAt: null,
      suspended: false,
      failing: null,
    });
    expect(Date.parse(mine[0].expiresAt)).toBeGreaterThan(Date.now());
    // The answer carries none of the request's sealed or internal values.
    const row = await rowOf(id);
    const text = answers.at(-1)!;
    for (const v of [row.position, row.examined_to, row.url_ref, row.secret_ref, row.life, row.key_hash, SECRET, TOKEN_PATH]) expect(text).not.toContain(String(v));
  });

  it("?agent= lists that agent's requests only; another installation's user is never listed", async () => {
    const a = await localGrant(["mail"], "study-helper");
    const b = await localGrant(["mail"], "trip-planner");
    await saved(a.key);
    await saved(b.key, { url: hookUrl("b.hooks.test") });
    const other = await seeds.grant(await seeds.user(), ["mail"]);
    await saved(other.key);
    expect((await list(a.agentId)).map((r) => r.agentId)).toEqual([a.agentId]);
    expect((await list(b.agentId)).map((r) => r.delivery.origin)).toEqual(["https://b.hooks.test"]);
    const all = await list();
    expect(all.map((r) => r.agentId)).toEqual(expect.arrayContaining([a.agentId, b.agentId]));
    expect(all.map((r) => r.agentId)).not.toContain(other.agentId);
    expect(await list("no-such-agent")).toEqual([]);
  });

  it("an ended request is not listed and cannot be acted on: its end is already being told", async () => {
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [g.id]);
    await tick(new Date());
    expect((await rowOf(id)).ended_at).not.toBeNull(); // ended by the matcher, its terminated queued
    expect((await list(g.agentId)).map((r) => r.id)).toEqual([]);
    for (const [m, p] of [["POST", `/api/wake-ups/${id}/pause`], ["POST", `/api/wake-ups/${id}/resume`], ["DELETE", `/api/wake-ups/${id}`]] as const) {
      expect((await call(m, p)).status).toBe(404);
    }
    expect((await rowOf(id)).paused_at).toBeNull();
  });

  it("every wake-up route refuses a Host that is not loopback (the rebinding guard), before any work", async () => {
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    for (const [m, p, b] of [
      ["GET", "/api/wake-ups", undefined],
      ["POST", `/api/wake-ups/${id}/pause`, undefined],
      ["POST", `/api/wake-ups/${id}/resume`, undefined],
      ["DELETE", `/api/wake-ups/${id}`, undefined],
      ["GET", "/api/private-origins", undefined],
      ["POST", "/api/private-origins", { origins: ["https://10.0.0.1"] }],
    ] as const) {
      const r = await call(m, p, b, { host: "gate.example" });
      expect([m, p, r.status, r.json]).toEqual([m, p, 403, { error: "forbidden host" }]);
    }
    expect((await rowOf(id)).paused_at).toBeNull();
    expect(terminations(receiver)).toEqual([]);
    expect((await call("GET", "/api/private-origins")).json.origins).toEqual([]);
  });

  it("a key the arguments gain later (a condition) reaches the Console as it is stored", async () => {
    const g = await localGrant(["finance"]);
    const id = await saved(g.key, { args: { sectors: ["finance"] } });
    // The next step adds keys of its own to a request's arguments; the list passes whatever is stored.
    await pool.query(`update wake_requests set arguments = arguments || $2::jsonb where id = $1`, [id, JSON.stringify({ object: "finance.transaction", where: { amount: { lt: -500 } }, future: [1, "two"] })]);
    const [r] = await list(g.agentId);
    expect(r.arguments).toEqual({ sectors: ["finance"], kinds: null, intervalSeconds: 60, object: "finance.transaction", where: { amount: { lt: -500 } }, future: [1, "two"] });
  });

  it("a request saved with a condition is listed with its arguments as saved; no value of where is logged or audited by the route", async () => {
    const g = await localGrant(["mail"]);
    const where = { from_address: "watched-xq7@example.test", subject: { contains: "invoice-zk3" } };
    const id = await saved(g.key, { args: { object: "mail", where, intervalSeconds: 20 } });
    const logged: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      logged.push(String(chunk));
      return (realWrite as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    let r: WakeUpRequest | undefined;
    try {
      r = (await list(g.agentId)).find((x) => x.id === id);
    } finally {
      process.stderr.write = realWrite;
    }
    expect(r?.arguments).toEqual({ sectors: ["mail"], kinds: null, intervalSeconds: 20, object: "mail", where: { from_address: "watched-xq7@example.test", subject: { contains: "invoice-zk3" } } });
    await sleep(300); // the audit writer's flush
    const audits = await pool.query(`select args::text as a, deny_reason from audit_log where user_id = $1 and agent_id in ('operator', $2) and created_at > now() - interval '1 minute' and tool not in ('events_subscribe')`, [LOCAL_USER_ID, g.agentId]);
    for (const row of audits.rows) expect(`${row.a} ${row.deny_reason ?? ""}`).not.toMatch(/watched-xq7|invoice-zk3/);
    expect(logged.join("")).not.toMatch(/watched-xq7|invoice-zk3/);
  });

  it("paused, then its condition is one this build refuses, then its agent renews: ended with terminated, and the renewal saves a new life", async () => {
    const g = await localGrant(["mail"]);
    const args = { object: "mail", where: { from_address: "watched@example.test" }, intervalSeconds: 20 };
    const id = await saved(g.key, { args });
    expect((await call("POST", `/api/wake-ups/${encodeURIComponent(id)}/pause`)).status).toBe(200);
    // As if saved by another build: a value this one refuses.
    await pool.query(`update wake_requests set arguments = jsonb_set(arguments, '{where}', '{"received_at": {"gt": "2026-02-30T00:00:00Z"}}') where id = $1`, [id]);
    const clock = new Clock();
    await clock.until(() => receiver.seen.some((x) => x.body.includes('"terminated"')));
    const ended = receiver.seen.find((x) => x.body.includes('"terminated"'));
    expect(JSON.parse(ended!.body).error.code).toBe(-32602);
    const renewed = await subscribe(g.key, { args });
    expect(renewed.error).toBeUndefined();
    expect(renewed.result?.id).toBe(id);
    const row = (await pool.query(`select arguments, paused_at, ended_at from wake_requests where id = $1`, [id])).rows[0];
    expect(row).toMatchObject({ ended_at: null, paused_at: null, arguments: { object: "mail", where: { from_address: "watched@example.test" } } });
  });

  it("failing: the category and since when, from the real sender's failure; never a status or a message", async () => {
    const g = await localGrant(["mail"]);
    const conn = await localMail();
    const id = await saved(g.key);
    receiver.behave = (_seen, res) => void res.writeHead(503, { "content-type": "text/plain" }).end("invented upstream message");
    await mail(LOCAL_USER_ID, conn, 2);
    const clock = new Clock();
    await clock.until(async () => (await rowOf(id)).failing_since !== null);
    const [r] = await list(g.agentId);
    expect(r.failing).toEqual({ category: "http_5xx", since: (await rowOf(id)).failing_since.toISOString(), notAllowed: null });
    expect(r.lastMatchAt).not.toBeNull();
    expect(answers.at(-1)).not.toContain("invented upstream message");
  }, 60_000);
});

// ── 1b. Refused by the address rules (docs/specs/an-agent-on-the-same-machine-is-told.design.md, tests 9 and 11) ─

/** A port on loopback that nothing listens on: a connection to it is refused. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe.skipIf(!HAS_DB)("a delivery the address rules refuse: the person sees not allowed, the agent sees a closed port", () => {
  // MUTATIONS: write the word into last_error, or map it into the agent's renewal answer → RED (the agent's
  // answers differ); do not write it, or do not read it in the list → RED (the Console's word).
  it("not listed, never and a closed port: the Console tells them apart; the agent's renewal answers and the retry times are the same", async () => {
    const [ga, gb, gc] = [await localGrant(["mail"]), await localGrant(["mail"]), await localGrant(["mail"])];
    const conn = await localMail();
    net.answer("b.hooks.test", [PUBLIC_B]);
    net.answer("c.hooks.test", [PUBLIC_C]);
    const ids = {
      notListed: await saved(ga.key, { url: hookUrl("a.hooks.test") }),
      closed: await saved(gb.key, { url: hookUrl("b.hooks.test") }),
      never: await saved(gc.key, { url: hookUrl("c.hooks.test") }),
    };
    // After the save: one name moves to a private address that is not listed, one to loopback; one address stops answering.
    net.answer("a.hooks.test", ["10.20.30.40"]);
    net.answer("c.hooks.test", ["127.0.0.1"]);
    net.route(PUBLIC_B, await closedPort());
    await mail(LOCAL_USER_ID, conn, 2);
    const clock = new Clock();
    await clock.until(async () => {
      for (const id of Object.values(ids)) if ((await rowOf(id)).failing_since === null) return false;
      return true;
    });
    const rows = await list();
    const view = (id: string) => rows.find((r) => r.id === id)!.failing;
    expect(view(ids.notListed)).toMatchObject({ category: "connection_refused", notAllowed: "not_listed" });
    expect(view(ids.never)).toMatchObject({ category: "connection_refused", notAllowed: "never" });
    expect(view(ids.closed)).toMatchObject({ category: "connection_refused", notAllowed: null });
    // Only a call that went out and failed marks the streak as the receiver's: the refusals by rule do not.
    // MUTATION: never set receiver_failed → RED.
    expect((await rowOf(ids.closed)).receiver_failed).toBe(true);
    expect((await rowOf(ids.notListed)).receiver_failed).toBe(false);
    expect((await rowOf(ids.never)).receiver_failed).toBe(false);
    // The queue treats them alike: the same attempt count and the same next attempt, in the same round.
    const delivery = async (id: string) => (await pool.query(`select attempts, next_attempt_at, last_error from wake_deliveries where request_id = $1`, [id])).rows[0];
    const [dn, dc, dv] = [await delivery(ids.notListed), await delivery(ids.closed), await delivery(ids.never)];
    expect(dn).toEqual(dc);
    expect(dv).toEqual(dc);
    // The agent's renewal answer: field by field the same as for the closed port (only its own times differ).
    const renewed = async (key: string, name: string) => (await subscribe(key, { url: hookUrl(name) })).result!.deliveryStatus as Record<string, unknown>;
    const [rn, rc, rv] = [await renewed(ga.key, "a.hooks.test"), await renewed(gb.key, "b.hooks.test"), await renewed(gc.key, "c.hooks.test")];
    const shape = (d: Record<string, unknown>) => ({ ...d, failedSince: typeof d.failedSince });
    expect(shape(rn)).toEqual(shape(rc));
    expect(shape(rv)).toEqual(shape(rc));
    expect(rc).toMatchObject({ active: true, lastError: "connection_refused", failedSince: expect.any(String) });
    expect(JSON.stringify([rn, rv])).not.toMatch(/not_listed|never|refused_by_rule/);
    // The person's audit line of each refused delivery names why; the closed port's names nothing.
    // MUTATION: drop `refused` from the delivery's audit line → RED.
    await sleep(200); // the audit writer flushes every 50 ms
    const audited = async (agentId: string) =>
      (
        await pool.query(`select args->>'refused' as refused, args->>'result' as result from audit_log where tool = 'events_deliver' and agent_id = $1`, [agentId])
      ).rows;
    expect((await audited(ga.agentId)).length).toBeGreaterThan(0);
    for (const r of await audited(ga.agentId)) expect(r).toEqual({ refused: "not_listed", result: "connection_refused" });
    for (const r of await audited(gc.agentId)) expect(r).toEqual({ refused: "never", result: "connection_refused" });
    for (const r of await audited(gb.agentId)) expect(r).toEqual({ refused: null, result: "connection_refused" });
    // A 410 or a 413 is an answer of the receiver, not a refusal: the word goes with it (S4 of the review).
    // MUTATION: keep the word on a declined delivery → RED.
    net.answer("c.hooks.test", [PUBLIC_C]);
    receiver.behave = (seen, res) => (seen.headers.host?.startsWith("c.hooks.test") ? void res.writeHead(410).end() : ACCEPT(seen, res));
    await clock.until(async () => (await rowOf(ids.never)).refused_by_rule === null, 120, 60_000);
    expect((await rowOf(ids.never)).refused_by_rule).toBeNull();
    receiver.behave = ACCEPT;
    // And the words are gone once a delivery goes through again.
    net.answer("a.hooks.test", [PUBLIC_A]);
    await clock.until(async () => (await rowOf(ids.notListed)).last_delivery_at !== null, 120, 60_000);
    expect((await rowOf(ids.notListed)).refused_by_rule).toBeNull();
  }, 120_000);

  // A new agent on this computer asks to be told before its origin is listed: it hears only "could not be
  // verified", and no request is saved. The person sees who asked, where and when, and what helps, until the
  // agent asks again and is saved; at most 3 per key. MUTATIONS: do not keep the attempt → RED; keep it after the
  // agent is saved → RED; keep more than 3 per key → RED.
  it("a refused first attempt is shown to the person, bounded, and goes once the agent is saved", async () => {
    __setAttemptMsForTests(200);
    __setOwnInterfacesForTests(() => [
      { address: "127.0.0.1", cidr: "127.0.0.1/8" },
      { address: "192.168.7.20", cidr: "192.168.7.20/24" },
    ]);
    net.route("192.168.7.20", receiver.port);
    const g = await localGrant(["mail"]);
    const attempts = async () => ((await call("GET", `/api/wake-ups?agent=${encodeURIComponent(g.agentId)}`)).json.refusedAttempts as { agentId: string; origin: string; refused: string; listedNow: boolean }[]);
    for (const n of ["c", "a", "b", "slow"]) net.answer(`${n}.hooks.test`, ["192.168.7.20"]);
    net.answer("rebind.hooks.test", ["127.0.0.1"]);
    expect((await subscribe(g.key, { url: hookUrl("c.hooks.test") })).error).toEqual(NOT_VERIFIED);
    expect((await subscribe(g.key, { url: hookUrl("rebind.hooks.test") })).error).toEqual(NOT_VERIFIED);
    await sleep(100); // kept off the answer's path
    expect(await attempts()).toEqual([
      expect.objectContaining({ agentId: g.agentId, origin: "https://rebind.hooks.test", refused: "never", listedNow: false }),
      expect.objectContaining({ agentId: g.agentId, origin: "https://c.hooks.test", refused: "not_listed", listedNow: false }),
    ]);
    // At most 3 per key, the newest.
    for (const n of ["a", "b", "slow"]) {
      expect((await subscribe(g.key, { url: hookUrl(`${n}.hooks.test`) })).error).toEqual(NOT_VERIFIED);
      await sleep(20);
    }
    await sleep(100);
    expect((await attempts()).map((x) => x.origin)).toEqual(["https://slow.hooks.test", "https://b.hooks.test", "https://a.hooks.test"]);
    // The person lists one: the row says the agent can ask again. The agent asks, is saved, and the row goes.
    expect((await call("POST", "/api/private-origins", { origins: ["https://a.hooks.test"], confirmed: ["https://a.hooks.test"] })).status).toBe(200);
    expect((await attempts()).find((x) => x.origin === "https://a.hooks.test")?.listedNow).toBe(true);
    __setAttemptMsForTests(null);
    expect((await subscribe(g.key, { url: hookUrl("a.hooks.test") })).error).toBeUndefined();
    expect((await attempts()).map((x) => x.origin)).toEqual(["https://slow.hooks.test", "https://b.hooks.test"]);
    // Nothing of it in what the agent can read: the answer above was the one answer, and no row holds a path.
    expect(JSON.stringify(await attempts())).not.toContain("invented-token-path");
  }, 120_000);

  /** A request saved in the container shape (the host's address not its own), its origin listed, then moved. */
  async function movedRequest(): Promise<{ id: string; conn: string }> {
    const g = await localGrant(["mail"]);
    const conn = await localMail();
    __setOwnInterfacesForTests(() => [
      { address: "127.0.0.1", cidr: "127.0.0.1/8" },
      { address: "172.17.0.2", cidr: "172.17.0.2/16" },
    ]);
    net.answer("c.hooks.test", ["192.168.7.20"]);
    net.route("192.168.7.20", receiver.port);
    await pool.query(`update wake_settings set private_origins = $1`, [["https://c.hooks.test"]]);
    const id = await saved(g.key, { url: hookUrl("c.hooks.test") });
    // The move: the same address is this machine's own now.
    __setOwnInterfacesForTests(() => [
      { address: "127.0.0.1", cidr: "127.0.0.1/8" },
      { address: "192.168.7.20", cidr: "192.168.7.20/24" },
    ]);
    return { id, conn };
  }
  /** The state that hours of refusals by the old rule left: rounds given up, a long wait, no word, no real call. */
  async function oldRuleFailures(id: string, opts: { hours: number; rounds: number; waitMin: number; suspended: boolean; receiverFailed?: boolean }, now: number) {
    await pool.query(
      `update wake_requests set failing_since = $2, last_error = 'connection_refused', failed_rounds = $3, waiting_since = $2,
              next_round_at = $4, suspended = $5, refused_by_rule = null, receiver_failed = $6 where id = $1`,
      [id, new Date(now - opts.hours * 3_600_000), opts.rounds, new Date(now + opts.waitMin * 60_000), opts.suspended, opts.receiverFailed ?? false],
    );
  }

  // The moved install (plan, acceptance 1): saved in the container with its origin listed, then about three hours
  // of refusals by the old rule on this machine (six rounds given up, the next one 50 minutes away). The upgrade is
  // the process start, which judges such a request again (src/wake/rejudge.ts): it delivers within two ticks,
  // with no renewal and no act by the person. MUTATION: the judgement at start does nothing → RED (50 minutes).
  it("the moved install, after hours of refusals by the old rule: the first start delivers at once, with no act by anyone", async () => {
    const { id, conn } = await movedRequest();
    const clock = new Clock();
    await oldRuleFailures(id, { hours: 3, rounds: 6, waitMin: 50, suspended: false }, clock.t);
    const refreshed = (await rowOf(id)).refreshed_at;
    const seen = events(receiver).length;
    await mail(LOCAL_USER_ID, conn, 1);
    // The upgrade: a process starts. Its loops are slow here, so the clock below drives the tick and the sender.
    // MUTATION: the start does not judge refused requests → RED.
    const stop = startWakeUps({ tickMs: 600_000, sendMs: 600_000 });
    for (let i = 0; i < 100 && (await rowOf(id)).failing_since !== null; i++) await sleep(20);
    await stop();
    await clock.until(async () => events(receiver).length > seen, 4, 15_000);
    expect(events(receiver).length).toBe(seen + 1);
    expect(await rowOf(id)).toMatchObject({ suspended: false, failing_since: null, last_error: null, refused_by_rule: null, failed_rounds: 0 });
    expect((await rowOf(id)).refreshed_at).toEqual(refreshed);
    const [r] = (await list()).filter((x) => x.id === id);
    expect(r.failing).toBeNull();
  }, 120_000);

  // A day of refusals by the old rule suspended it. No call was made to that address in all that time, and it had
  // answered the challenge when it was saved: the start lifts the suspension, no renewal needed. MUTATION: clear
  // the failing state but keep the suspension → RED.
  it("suspended by refusals by rule only: the first start lifts it and delivers, with no renewal", async () => {
    const { id, conn } = await movedRequest();
    const clock = new Clock();
    await oldRuleFailures(id, { hours: 25, rounds: 25, waitMin: 60, suspended: true }, clock.t);
    const seen = events(receiver).length;
    await mail(LOCAL_USER_ID, conn, 1);
    await rejudgeRefusedByRule({ now: clock.at() });
    await clock.until(async () => events(receiver).length > seen, 4, 15_000);
    expect(events(receiver).length).toBe(seen + 1);
    expect(await rowOf(id)).toMatchObject({ suspended: false, failing_since: null });
  }, 120_000);

  // A receiver that really failed is not lifted: only its own renewal confirms it again. MUTATION: judge a request
  // whose receiver failed like one refused only by rule → RED.
  it("suspended after a receiver really failed: the start leaves it as it is", async () => {
    const { id, conn } = await movedRequest();
    const clock = new Clock();
    await oldRuleFailures(id, { hours: 25, rounds: 25, waitMin: 60, suspended: true, receiverFailed: true }, clock.t);
    const seen = events(receiver).length;
    await mail(LOCAL_USER_ID, conn, 1);
    expect(await rejudgeRefusedByRule({ now: clock.at() })).toEqual([]);
    for (let i = 0; i < 4; i++) await clock.step(15_000);
    expect(events(receiver).length).toBe(seen);
    expect(await rowOf(id)).toMatchObject({ suspended: true, receiver_failed: true });
  }, 120_000);

  // The person follows the row's advice and lists the origin: the word goes at once and the request is told at
  // once, not after its back-off. Only the origin just added is judged: another request refused by rule at another
  // origin, whose name now answers a public address, is left alone (an agent learns nothing of other changes).
  // MUTATIONS: no judgement after a save → RED; judge every origin after a save → RED.
  it("listing the origin after refusals clears the word and tells the request at once; only the added origin is judged", async () => {
    __setRetryDelaysForTests([10, 10, 10, 10]);
    const { id, conn } = await movedRequest();
    await pool.query(`update wake_settings set private_origins = '{}'`); // taken off the list
    const other = await saved((await localGrant(["mail"])).key, { url: hookUrl("b.hooks.test") });
    net.answer("b.hooks.test", ["10.0.0.9"]); // its name moves to a private address that is not listed
    await mail(LOCAL_USER_ID, conn, 1);
    const clock = new Clock();
    await clock.until(async () => (await rowOf(id)).failed_rounds >= 2 && (await rowOf(other)).failed_rounds >= 2, 80, 15_000);
    expect(await rowOf(id)).toMatchObject({ refused_by_rule: "not_listed", receiver_failed: false });
    expect((await rowOf(id)).next_round_at.getTime()).toBeGreaterThan(clock.t + 60_000); // a back-off of minutes
    net.answer("b.hooks.test", [PUBLIC_B]); // the other one could be called now
    const otherBefore = await rowOf(other);
    const seen = events(receiver).length;
    const r = await call("POST", "/api/private-origins", { origins: ["https://c.hooks.test"], confirmed: ["https://c.hooks.test"] });
    expect(r.status).toBe(200);
    // At once: the person's word is gone in the answer's wake, before any tick.
    const [v] = (await list()).filter((x) => x.id === id);
    expect(v.failing).toBeNull();
    await clock.until(async () => events(receiver).length > seen, 4, 5_000);
    expect(events(receiver).some((s) => s.headers["x-mcp-subscription-id"] === id)).toBe(true);
    // The other origin was not judged: its back-off and word stand.
    expect(await rowOf(other)).toMatchObject({ refused_by_rule: otherBefore.refused_by_rule, next_round_at: otherBefore.next_round_at, failed_rounds: otherBefore.failed_rounds });
  }, 180_000);
});

// ── 2. Pause and resume ────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("pause stops delivery and keeps the request; resume tells what matched meanwhile", () => {
  it("paused: nothing is sent, the agent's refresh says active:false and keeps the pause; resumed: one wake-up counts all of it", async () => {
    const g = await localGrant(["mail"]);
    const conn = await localMail();
    const id = await saved(g.key);
    const paused = await call("POST", `/api/wake-ups/${id}/pause`);
    expect(paused.status).toBe(200);
    expect(paused.json).toMatchObject({ id, agentId: g.agentId });
    expect(Date.parse(paused.json.pausedAt)).toBeGreaterThan(0);
    await mail(LOCAL_USER_ID, conn, 3);
    const clock = new Clock();
    for (let i = 0; i < 6; i++) await clock.step();
    expect(events(receiver)).toEqual([]);
    // The agent renews: the pause stays, and its own deliveryStatus tells it so.
    const refreshed = await subscribe(g.key);
    expect(refreshed.result?.deliveryStatus).toMatchObject({ active: false });
    expect((await rowOf(id)).paused_at).not.toBeNull();
    // A second pause keeps the first time.
    const again = await call("POST", `/api/wake-ups/${id}/pause`);
    expect(again.json.pausedAt).toBe(paused.json.pausedAt);
    const resumed = await call("POST", `/api/wake-ups/${id}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.json.pausedAt).toBeNull();
    await clock.until(() => events(receiver).length > 0);
    expect(events(receiver)).toHaveLength(1);
    expect(countOf(events(receiver)[0])).toBe(3);
    expect((await subscribe(g.key)).result?.deliveryStatus).toMatchObject({ active: true });
  }, 60_000);

  it("a queued wake-up is dropped by the pause, and what it counted is told after the resume", async () => {
    const g = await localGrant(["mail"]);
    const conn = await localMail();
    const id = await saved(g.key);
    await mail(LOCAL_USER_ID, conn, 2);
    const clock = new Clock();
    await tickUntilQueued(clock, id);
    expect((await call("POST", `/api/wake-ups/${id}/pause`)).status).toBe(200);
    expect(await queued(id)).toBe(0);
    expect((await rowOf(id)).waiting_since).not.toBeNull(); // re-armed
    for (let i = 0; i < 4; i++) await clock.step();
    expect(events(receiver)).toEqual([]);
    await call("POST", `/api/wake-ups/${id}/resume`);
    await clock.until(() => events(receiver).length > 0);
    expect(countOf(events(receiver)[0])).toBe(2);
  }, 60_000);

  it("a wake-up queued by a tick that read the row just before the pause is not sent either", async () => {
    const g = await localGrant(["mail"]);
    const conn = await localMail();
    const id = await saved(g.key);
    // The pause lands between the tick's count and its queueing: the tick queues it for a paused request.
    let pausedOnce = false;
    __betweenCountAndQueueForTests(async () => {
      if (pausedOnce) return;
      pausedOnce = true;
      expect((await call("POST", `/api/wake-ups/${id}/pause`)).status).toBe(200);
    });
    await mail(LOCAL_USER_ID, conn, 1);
    const clock = new Clock();
    await clock.until(() => pausedOnce);
    for (let i = 0; i < 3; i++) await clock.step();
    expect(events(receiver)).toEqual([]);
    expect(await queued(id)).toBe(0); // dropped by the sender
    expect((await rowOf(id)).waiting_since).not.toBeNull(); // and re-armed
    __betweenCountAndQueueForTests(null);
    await call("POST", `/api/wake-ups/${id}/resume`);
    await clock.until(() => events(receiver).length > 0);
    expect(countOf(events(receiver)[0])).toBe(1);
  }, 60_000);

  it("a pause between the sender's claim and its post stops that post (the last look)", async () => {
    const g = await localGrant(["mail"]);
    const conn = await localMail();
    const id = await saved(g.key);
    __beforePostForTests(async () => {
      // The person pauses while the sender is about to call: straight on the row, as the route's own
      // transaction would land, without the route's deletion of the queued wake-up.
      await pool.query(`update wake_requests set paused_at = now() where id = $1`, [id]);
    });
    await mail(LOCAL_USER_ID, conn, 1);
    const clock = new Clock();
    await clock.until(async () => (await rowOf(id)).paused_at !== null);
    __beforePostForTests(null);
    for (let i = 0; i < 3; i++) await clock.step(31_000); // past the claim's lease
    expect(events(receiver)).toEqual([]);
  }, 60_000);

  it("resume does not lift a suspension: only the agent's renewal confirms its address again", async () => {
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    await pool.query(`update wake_requests set suspended = true, failing_since = now() - interval '25 hours', last_error = 'timeout' where id = $1`, [id]);
    await call("POST", `/api/wake-ups/${id}/pause`);
    const r = await call("POST", `/api/wake-ups/${id}/resume`);
    expect(r.json).toMatchObject({ suspended: true, pausedAt: null, failing: { category: "timeout" } });
    expect((await rowOf(id)).suspended).toBe(true);
  });
});

// ── 3. Remove ──────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("remove ends the request at once, on the road every end takes", () => {
  const vaultLeft = async (row: { secret_ref: string; url_ref: string; prev_secret_ref: string | null }) =>
    (await pool.query(`select count(*)::int as n from secrets where ref = any($1::text[])`, [[row.secret_ref, row.url_ref, row.prev_secret_ref].filter(Boolean)])).rows[0].n as number;
  const kinds = async (id: string) => (await pool.query(`select kind from wake_deliveries where request_id = $1`, [id])).rows.map((r) => r.kind as string);
  const heard = () => receiver.seen.map((x) => (JSON.parse(x.body) as { type?: string }).type ?? "event");

  it("ended at once (not listed, its queued wake-up dropped, its end queued); the sender tells it, signed; then the row and its vault rows go", async () => {
    const g = await localGrant(["mail"]);
    const conn = await localMail();
    const id = await saved(g.key);
    const row = await rowOf(id);
    await mail(LOCAL_USER_ID, conn, 1);
    const clock = new Clock();
    await tickUntilQueued(clock, id);
    let nudged = 0;
    onNudge(() => void nudged++);
    const r = await call("DELETE", `/api/wake-ups/${id}`);
    onNudge(null);
    expect([r.status, r.json]).toEqual([200, { removed: true }]);
    expect(nudged).toBe(1); // this process's sender is woken to tell the end now
    expect(await rowOf(id)).toMatchObject({ end_reason: "removed" });
    expect((await rowOf(id)).ended_at).not.toBeNull();
    expect(await kinds(id)).toEqual(["terminated"]); // the wake-up that waited is gone
    expect((await list(g.agentId)).map((x) => x.id)).not.toContain(id);
    await sendDue(clock.at());
    const ends = terminations(receiver);
    expect(ends).toHaveLength(1);
    expect(ends[0].url).toBe(TOKEN_PATH);
    expect(ends[0].headers["x-mcp-subscription-id"]).toBe(id);
    expect(JSON.parse(ends[0].body)).toEqual({ type: "terminated", error: { code: -32024, message: REMOVED_MESSAGE } });
    const verified = await verifyWebhookRequest(
      new Request(`https://hooks.test${ends[0].url}`, { method: "POST", headers: ends[0].headers as Record<string, string>, body: ends[0].body }),
      { forSubscription: (s) => (s === id ? [SECRET] : undefined), pending: () => [] },
    );
    expect(verified).toMatchObject({ kind: "terminated", subscriptionId: id });
    expect(await rowOf(id)).toBeUndefined();
    expect(await vaultLeft(row)).toBe(0);
    for (let i = 0; i < 3; i++) await clock.step();
    expect(events(receiver)).toEqual([]);
  }, 60_000);

  it("a receiver that does not accept the end: tried again as every end is, then given up; the row and its secrets go", async () => {
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    const row = await rowOf(id);
    receiver.behave = (_s, res) => void res.writeHead(500).end();
    __setRetryDelaysForTests([1, 1, 1, 1]);
    expect((await call("DELETE", `/api/wake-ups/${id}`)).status).toBe(200);
    const clock = new Clock();
    for (let i = 0; i < 20 && (await rowOf(id)) !== undefined; i++) {
      clock.t += 1_000;
      await sendDue(clock.at());
    }
    expect(terminations(receiver)).toHaveLength(MAX_ATTEMPTS);
    expect(await rowOf(id)).toBeUndefined();
    expect(await vaultLeft(row)).toBe(0);
  });

  it("a renewal that lands before the end is sent: the end is cancelled, and the client hears only its new life's verification", async () => {
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    const lifeBefore = (await rowOf(id)).life;
    expect((await call("DELETE", `/api/wake-ups/${id}`)).status).toBe(200);
    // A sender looks while the renewal's address is being verified: the end it would have sent is cancelled.
    let looked = false;
    receiver.behave = (seen, res) => {
      if (!looked && seen.body.includes(`"type":"verification"`)) {
        looked = true;
        void sendDue(new Date()).then(() => ACCEPT(seen, res));
        return;
      }
      ACCEPT(seen, res);
    };
    const renewed = await subscribe(g.key); // the agent's renewal, before any sender ran
    expect(looked).toBe(true);
    expect(renewed.result?.id).toBe(id);
    expect(renewed.result?.deliveryStatus).toBeUndefined(); // a new save, not a refresh of the ended life
    expect((await rowOf(id)).life).not.toBe(lifeBefore);
    expect((await rowOf(id)).ended_at).toBeNull();
    await sendDue(new Date());
    expect(heard()).toEqual(["verification", "verification"]); // never told that the life it now holds ended
    expect(await kinds(id)).toEqual([]);
    expect((await list(g.agentId)).map((x) => x.id)).toEqual([id]); // the agent asked again; it is listed
  });

  it("a renewal while the end is on the wire waits for its answer: the client hears the end, then its new life's verification", async () => {
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    const lifeBefore = (await rowOf(id)).life;
    expect((await call("DELETE", `/api/wake-ups/${id}`)).status).toBe(200);
    let renewal: ReturnType<typeof subscribe> | undefined;
    __beforePostForTests(async () => {
      renewal = subscribe(g.key); // the renewal starts while the sender holds the end, claimed
      await sleep(300);
    });
    await sendDue(new Date());
    __beforePostForTests(null);
    const renewed = await renewal!;
    expect(renewed.error).toBeUndefined();
    expect(heard()).toEqual(["verification", "terminated", "verification"]);
    expect((await rowOf(id)).life).not.toBe(lifeBefore);
    expect((await rowOf(id)).ended_at).toBeNull();
  }, 30_000);

  it("the process dies before the end is told: the end is durable, the next sender tells it, and only then the row and its secrets go", async () => {
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    const row = await rowOf(id);
    expect((await call("DELETE", `/api/wake-ups/${id}`)).status).toBe(200);
    // No sender ran (the process is gone). What tells the end later is all in the database, and the
    // sweep of a new process's first tick leaves it alone.
    await sweep(new Date(Date.now() + 120_000));
    expect(await kinds(id)).toEqual(["terminated"]);
    expect(await vaultLeft(row)).toBe(3 - (row.prev_secret_ref ? 0 : 1));
    // A sender that claimed it and died: its lease runs out, and the next one sends it.
    const now = new Date();
    await pool.query(`update wake_deliveries set claimed_until = $2, attempts = 1 where request_id = $1`, [id, new Date(now.getTime() + 30_000)]);
    await sendDue(now);
    expect(terminations(receiver)).toEqual([]);
    await sendDue(new Date(now.getTime() + 31_000));
    expect(terminations(receiver)).toHaveLength(1);
    expect(await rowOf(id)).toBeUndefined();
    expect(await vaultLeft(row)).toBe(0);
  });

  it("an end cancelled by a renewal that then failed leaves nothing for long: the sweep deletes the ended life and its secrets", async () => {
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    const row = await rowOf(id);
    expect((await call("DELETE", `/api/wake-ups/${id}`)).status).toBe(200);
    __setAttemptMsForTests(300);
    receiver.behave = (_s, res) => void res.writeHead(500).end(); // the renewal's address does not confirm
    expect((await subscribe(g.key)).error).toMatchObject({ code: -32027 });
    expect((await rowOf(id)).ended_at).not.toBeNull();
    expect(await kinds(id)).toEqual([]); // the end was cancelled, and nothing will send for it
    await sweep(new Date(Date.now() + 120_000));
    expect(await rowOf(id)).toBeUndefined();
    expect(await vaultLeft(row)).toBe(0);
  }, 30_000);

  it("an id that is not a live request of this installation: 404 with one answer, and nothing is touched", async () => {
    const other = await seeds.grant(await seeds.user(), ["mail"]);
    const theirs = await saved(other.key);
    const g = await localGrant(["mail"]);
    const mine = await saved(g.key);
    const answersFor = async (id: string) =>
      Promise.all([call("DELETE", `/api/wake-ups/${id}`), call("POST", `/api/wake-ups/${id}/pause`), call("POST", `/api/wake-ups/${id}/resume`)]);
    for (const id of [theirs, "sub_unknown", encodeURIComponent("' or 1=1 --")]) {
      for (const r of await answersFor(id)) expect([r.status, r.json]).toEqual([404, { error: "no such saved request: it may have ended or been removed" }]);
    }
    expect(await rowOf(theirs)).toMatchObject({ paused_at: null, ended_at: null });
    expect(terminations(receiver)).toEqual([]);
    // Removed once, it is gone: a second removal is the same 404.
    expect((await call("DELETE", `/api/wake-ups/${mine}`)).status).toBe(200);
    expect((await call("DELETE", `/api/wake-ups/${mine}`)).status).toBe(404);
  });
});

// ── 4. The private callback origins ────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("the private callback origins: off by default, exact origins, and never what is never called", () => {
  const save = (origins: unknown) => call("POST", "/api/private-origins", { origins });
  const read = async () => (await call("GET", "/api/private-origins")).json.origins as string[];

  it("empty by default; an exact https origin is saved as the URL standard writes it", async () => {
    expect(await read()).toEqual([]);
    net.answer("c.hooks.test", ["10.20.30.40"]);
    const r = await save(["https://C.Hooks.test:443/", "https://c.hooks.test:8443", "https://10.1.2.3:8443"]);
    expect([r.status, r.json]).toEqual([200, { origins: ["https://c.hooks.test", "https://c.hooks.test:8443", "https://10.1.2.3:8443"] }]);
    expect(await read()).toEqual(["https://c.hooks.test", "https://c.hooks.test:8443", "https://10.1.2.3:8443"]);
    expect((await pool.query(`select private_origins from wake_settings`)).rows[0].private_origins).toEqual(await read());
  });

  const refusals: [string, unknown, RegExp][] = [
    ["plain http", "http://hooks.test", /plain http\. Postern calls only https addresses, listed or not\.$/],
    ["a path", "https://hooks.test/in", /no path or query/],
    ["a query", "https://hooks.test?x=1", /no path or query/],
    ["credentials", "https://user:pass@hooks.test", /no user name or password/],
    ["not an address", "hooks dot test", /is not an address/],
    ["another scheme", "ftp://hooks.test", /is not an https address/],
    ["localhost", "https://localhost:8443", /^https:\/\/localhost:8443 is this machine\. Postern never calls one, listed or not\.$/],
    ["a name under localhost", "https://agent.localhost", /is this machine/],
    ["localhost with a trailing dot", "https://LOCALHOST.", /is this machine/],
    ["a name under localhost, with a trailing dot", "https://a.localhost.", /is this machine/],
    ["localhost.localdomain", "https://localhost.localdomain", /is this machine/],
    ["a pattern", "https://*.home.test", /is a pattern\. Patterns are not supported: list each exact origin/],
    ["loopback", "https://127.0.0.1:8443", /is this machine \(loopback\)\. Postern never calls one, listed or not\.$/],
    ["IPv6 loopback", "https://[::1]:8443", /this machine \(loopback\)/],
    ["IPv4-mapped loopback", "https://[::ffff:127.0.0.1]", /this machine \(loopback\)/],
    ["link-local metadata", "https://169.254.169.254", /link-local address, where cloud metadata lives/],
    ["IPv6 link-local", "https://[fe80::1]", /link-local address/],
    ["metadata in a private range", "https://100.100.100.200", /a cloud metadata address/],
    ["metadata in public space", "https://168.63.129.16", /a cloud metadata address/],
    ["unspecified", "https://0.0.0.0", /the unspecified address/],
    ["multicast", "https://224.0.0.1", /a multicast address/],
    ["reserved", "https://240.0.0.1", /a reserved address/],
    ["not text", 42, /must be an address/],
  ];
  for (const [what, entry, words] of refusals) {
    it(`refuses ${what}, with a sentence, and changes nothing`, async () => {
      await save(["https://b.hooks.test"]);
      const r = await save(["https://b.hooks.test", entry]);
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(words);
      expect(await read()).toEqual(["https://b.hooks.test"]);
    });
  }

  it("refuses a name that resolves to loopback or to metadata, at save; one that does not resolve is kept", async () => {
    net.answer("a.hooks.test", ["127.0.0.1"]);
    expect((await save(["https://a.hooks.test"])).json.error).toBe("https://a.hooks.test resolves to 127.0.0.1, this machine (loopback). Postern never calls one, listed or not.");
    net.answer("b.hooks.test", ["10.0.0.9", "127.0.0.1"]);
    expect((await save(["https://b.hooks.test"])).json.error).toMatch(/resolves to 127\.0\.0\.1, this machine \(loopback\)/);
    net.answer("c.hooks.test", ["169.254.169.254"]);
    expect((await save(["https://c.hooks.test"])).json.error).toMatch(/resolves to 169\.254\.169\.254, a link-local address/);
    expect(await read()).toEqual([]);
    // Looked up by the system resolver, as a listed origin's call is.
    expect(net.lookupCalls.get("a.hooks.test")).toBe(1);
    expect(net.resolvesOf("a.hooks.test")).toBe(0);
    // A name that does not resolve now is kept: the call-time check decides.
    net.answer("slow.hooks.test", []);
    expect((await save(["https://slow.hooks.test"])).json).toEqual({ origins: ["https://slow.hooks.test"] });
    // An entry already listed is not looked up again when the list changes.
    net.answer("rebind.hooks.test", ["10.0.0.7"]);
    await save(["https://slow.hooks.test", "https://rebind.hooks.test"]);
    await save(["https://slow.hooks.test", "https://rebind.hooks.test", "https://10.9.9.9"]);
    expect(net.lookupCalls.get("rebind.hooks.test")).toBe(1);
  });

  // Test 8 of docs/specs/an-agent-on-the-same-machine-is-told.design.md. MUTATIONS: store a new entry of this
  // computer without its confirmation → RED; let a confirmation lift loopback or an edge's port → RED; check an
  // entry already listed again → RED (the moved install).
  it("an entry that is this computer is told first and stored only once confirmed; loopback and an edge's own port never, confirmed or not", async () => {
    __setOwnInterfacesForTests(() => [
      { address: "127.0.0.1", cidr: "127.0.0.1/8" },
      { address: "192.168.7.20", cidr: "192.168.7.20/24" },
    ]);
    const post = (origins: string[], confirmed?: string[]) => call("POST", "/api/private-origins", confirmed ? { origins, confirmed } : { origins });
    net.answer("a.hooks.test", ["192.168.7.20"]);
    // A name of this computer: the entry and its address, a sentence, and nothing stored.
    let r = await post(["https://a.hooks.test"]);
    expect(r.status).toBe(409);
    expect(r.json.confirm).toEqual([{ origin: "https://a.hooks.test", address: "192.168.7.20" }]);
    expect(r.json.error).toMatch(/^https:\/\/a\.hooks\.test is this computer \(192\.168\.7\.20\)\./);
    expect(await read()).toEqual([]);
    // A confirmation of another origin confirms nothing.
    expect((await post(["https://a.hooks.test"], ["https://b.hooks.test"])).status).toBe(409);
    expect(await read()).toEqual([]);
    // Confirmed, in any spelling of its origin: stored.
    r = await post(["https://a.hooks.test"], ["https://A.hooks.test:443/"]);
    expect([r.status, r.json]).toEqual([200, { origins: ["https://a.hooks.test"] }]);
    // A literal address of this computer, and an IPv6 form that carries one, are asked about too.
    r = await post(["https://a.hooks.test", "https://192.168.7.20:8443", "https://[::ffff:192.168.7.20]:8444"]);
    expect(r.status).toBe(409);
    expect(r.json.confirm).toEqual([
      { origin: "https://192.168.7.20:8443", address: "192.168.7.20" },
      { origin: "https://[::ffff:c0a8:714]:8444", address: "::ffff:c0a8:714" },
    ]);
    expect(await read()).toEqual(["https://a.hooks.test"]);
    // Loopback, confirmed: never.
    r = await post(["https://127.0.0.1:8443"], ["https://127.0.0.1:8443"]);
    expect([r.status, r.json.error]).toEqual([400, "https://127.0.0.1:8443 is this machine (loopback). Postern never calls one, listed or not."]);
    // An address of this computer at a port where an edge of this process listens: never, confirmed or not.
    __setListenersForTests([{ address: "0.0.0.0", port: 9443 }]);
    r = await post(["https://192.168.7.20:9443"], ["https://192.168.7.20:9443"]);
    expect([r.status, r.json.error]).toEqual([400, "https://192.168.7.20:9443 is Postern's own port on this computer. Postern never calls one, listed or not."]);
    net.answer("b.hooks.test", ["192.168.7.20"]);
    r = await post(["https://b.hooks.test:9443"], ["https://b.hooks.test:9443"]);
    expect([r.status, r.json.error]).toEqual([400, "https://b.hooks.test:9443 resolves to 192.168.7.20, Postern's own port on this computer. Postern never calls one, listed or not."]);
    expect(await read()).toEqual(["https://a.hooks.test"]);
    // The moved install: an entry listed while its address was not this computer's own stays, with no new
    // confirmation and no new lookup, when the list changes.
    const lookups = net.lookupCalls.get("a.hooks.test");
    net.answer("c.hooks.test", ["10.0.0.9"]);
    r = await post(["https://a.hooks.test", "https://c.hooks.test"]);
    expect([r.status, r.json]).toEqual([200, { origins: ["https://a.hooks.test", "https://c.hooks.test"] }]);
    expect(net.lookupCalls.get("a.hooks.test")).toBe(lookups);
  });

  // A listed name is trusted by its text: one listed while its address was another machine's is called with
  // no new confirmation when its address becomes this computer's. The list says so, as it is read.
  // MUTATIONS: never mark an entry → RED; mark one whose name is not this computer → RED; let a lookup that
  // hangs hold the list → RED (the answer comes within the save's own bound).
  it("the list marks an entry that is this computer now, as it is read; a lookup that hangs marks nothing and holds nothing", async () => {
    __setOwnInterfacesForTests(() => [
      { address: "127.0.0.1", cidr: "127.0.0.1/8" },
      { address: "192.168.7.20", cidr: "192.168.7.20/24" },
    ]);
    // Listed while each name was another machine (the moved install), written as the backup carries it.
    await pool.query(`update wake_settings set private_origins = $1`, [["https://a.hooks.test", "https://b.hooks.test", "https://192.168.7.20:8443", "https://hang.hooks.test"]]);
    net.answer("a.hooks.test", ["192.168.7.20"]); // now this computer
    net.answer("b.hooks.test", ["10.0.0.9"]); // another machine
    net.hangingLookups.add("hang.hooks.test");
    const t0 = performance.now();
    const r = await call("GET", "/api/private-origins");
    expect(performance.now() - t0).toBeLessThan(3_000);
    expect([r.status, r.json]).toEqual([
      200,
      {
        origins: ["https://a.hooks.test", "https://b.hooks.test", "https://192.168.7.20:8443", "https://hang.hooks.test"],
        thisComputer: [
          { origin: "https://a.hooks.test", address: "192.168.7.20" },
          { origin: "https://192.168.7.20:8443", address: "192.168.7.20" },
        ],
      },
    ]);
  });

  it("a save waits 2 s in all for name lookups, on the sender's own bound, and says what to do", async () => {
    const names = ["h1", "h2", "h3", "h4", "h5", "h6"].map((h) => `${h}.hooks.test`);
    for (const n of names) net.hangingLookups.add(n);
    const t0 = performance.now();
    const r = await save(names.map((n) => `https://${n}`));
    const ms = performance.now() - t0;
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("The name of https://h1.hooks.test did not answer in time, so it could not be checked. Check the name, or try again.");
    expect(ms).toBeGreaterThan(1_900);
    expect(ms).toBeLessThan(3_500);
    expect([...net.lookupCalls.values()].reduce((a, b) => a + b, 0)).toBe(1); // one lookup hangs, not six
    // The bound is the sender's: with all its places taken, a save says so at once and looks nothing up.
    for (const n of ["slow.hooks.test", "rebind.hooks.test", "mixed.hooks.test"]) {
      net.hangingLookups.add(n);
      expect(lookupListed(n)).not.toBeNull();
    }
    const t1 = performance.now();
    const busy = await save(["https://c.hooks.test"]);
    expect(busy.json.error).toBe("Postern is still waiting for other name lookups, so https://c.hooks.test could not be checked. Try again in a minute.");
    expect(performance.now() - t1).toBeLessThan(500);
    expect(net.lookupCalls.get("c.hooks.test")).toBeUndefined();
    net.endHangingLookups();
    await sleep(20);
    net.answer("c.hooks.test", ["10.20.30.40"]);
    expect((await save(["https://c.hooks.test"])).status).toBe(200);
    expect(await read()).toEqual(["https://c.hooks.test"]);
  }, 15_000);

  it(`at most ${MAX_PRIVATE_ORIGINS} entries; a body that is not {origins: [...]} is refused`, async () => {
    const many = Array.from({ length: MAX_PRIVATE_ORIGINS + 1 }, (_, i) => `https://10.0.0.${i + 1}`);
    expect((await save(many)).json.error).toBe(`At most ${MAX_PRIVATE_ORIGINS} origins can be listed.`);
    expect((await save(many.slice(0, MAX_PRIVATE_ORIGINS))).status).toBe(200);
    expect((await call("POST", "/api/private-origins", { origins: "https://10.0.0.1" })).status).toBe(400);
    expect((await call("POST", "/api/private-origins", { origins: [], extra: true })).status).toBe(400);
    expect((await call("POST", "/api/private-origins", [])).status).toBe(400);
    // A body that is not declared JSON is never read (ADR 0044).
    const typed = await call("POST", "/api/private-origins", JSON.stringify({ origins: [] }), { "content-type": "text/plain" });
    expect(typed.status).toBe(415);
    expect(await read()).toHaveLength(MAX_PRIVATE_ORIGINS);
  });

  it("removing an origin from the list stops calls to it at the next attempt (the real sender)", async () => {
    net.answer("c.hooks.test", ["10.20.30.40"]);
    net.route("10.20.30.40", receiver.port);
    expect((await save(["https://c.hooks.test"])).status).toBe(200);
    const g = await localGrant(["mail"]);
    const conn = await localMail();
    const id = await saved(g.key, { url: hookUrl("c.hooks.test") });
    await mail(LOCAL_USER_ID, conn, 1);
    const clock = new Clock();
    await clock.until(() => events(receiver).length > 0);
    const dialled = net.dials.length;
    expect((await save([])).json).toEqual({ origins: [] });
    await mail(LOCAL_USER_ID, conn, 1);
    await clock.until(async () => (await rowOf(id)).failing_since !== null);
    expect(events(receiver)).toHaveLength(1);
    expect(net.dials.length).toBe(dialled); // refused before any connection
    expect((await list(g.agentId))[0].failing).toMatchObject({ category: "connection_refused" });
  }, 60_000);
});

// ── 5. The audit ───────────────────────────────────────────────────────────────────────────────────

// ── 4b. Open streams (design note §19) ─────────────────────────────────────────────────────────────

/** A raw `events/stream` to this file's MCP edge, with a request id of our own choosing; every frame it gets. */
async function rawStream(key: string, args: Record<string, unknown>, requestId = `stream-req-${randomBytes(3).toString("hex")}`) {
  const ac = new AbortController();
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    signal: ac.signal,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "events/stream", "mcp-name": NAME, authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "events/stream", params: { name: NAME, arguments: args, _meta: ENVELOPE } }),
  });
  const frames: Record<string, unknown>[] = [];
  const done = (async () => {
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
      // aborted by the test
    }
  })();
  const until = async (method: string, ms = 5_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
      const f = frames.find((x) => x.method === method);
      if (f) return f;
    }
    throw new Error(`no ${method} within ${ms} ms: ${JSON.stringify(frames.map((x) => x.method))}`);
  };
  return { frames, until, done, close: () => ac.abort(), requestId };
}

type StreamRow = { id: string; agentId: string; via: string; name: string; arguments: Record<string, unknown>; openedAt: string; endsAt: string; lastMatchAt: string | null; lastWakeAt: string | null; wakeUps: number };
const streamsOf = async (agent?: string): Promise<StreamRow[]> => {
  const r = await call("GET", `/api/wake-ups${agent ? `?agent=${encodeURIComponent(agent)}` : ""}`);
  expect(r.status).toBe(200);
  return (r.json as { streams: StreamRow[] }).streams;
};

describe.skipIf(!HAS_DB)("open streams: listed when this process holds them, and ended from the admin API", () => {
  beforeAll(() => __setStreamTimingForTests({ checkMs: 100, heartbeatMinMs: 300, heartbeatMaxMs: 1_000, secondMs: 50 }));
  afterAll(async () => {
    __setStreamTimingForTests(null);
    await streamsSettled();
  });

  // Mutations: put the cursor, the request id or the key in the view; list another user's; drop the condition.
  it("listed beside the requests, with its agent, its condition and its times; never its cursor, its request id, its key or an address", async () => {
    const g = await localGrant(["mail"]);
    const s = await rawStream(g.key, { object: "mail", where: { from_address: { eq: "sender@example.test" } }, intervalSeconds: 10 });
    const active = await s.until("notifications/events/active");
    const other = await seeds.grant(await seeds.user(), ["mail"]);
    const theirs = await rawStream(other.key, {});
    await theirs.until("notifications/events/active");
    const r = await call("GET", `/api/wake-ups?agent=${g.agentId}`);
    expect(r.json.requests).toEqual([]);
    const [v] = r.json.streams as StreamRow[];
    expect(r.json.streams).toHaveLength(1);
    expect(v).toMatchObject({ agentId: g.agentId, via: "key", name: "changes.matched", arguments: { sectors: ["mail"], kinds: null, intervalSeconds: 10, object: "mail", where: { from_address: { eq: "sender@example.test" } } }, lastMatchAt: null, lastWakeAt: null, wakeUps: 0 });
    expect(Object.keys(v).sort()).toEqual(["agentId", "arguments", "endsAt", "id", "lastMatchAt", "lastWakeAt", "name", "openedAt", "via", "wakeUps"]);
    for (const secret of [String((active.params as { cursor: string }).cursor), s.requestId, g.key, "127.0.0.1", "Bearer"]) expect(r.body).not.toContain(secret);
    expect((await streamsOf()).map((x) => x.agentId)).not.toContain(other.agentId);
    for (const x of [s, theirs]) x.close();
    await Promise.all([s.done, theirs.done]);
  });

  // Mutations: end without `terminated`, keep the entry, end another user's, answer ended and unknown differently.
  it("End: the stream gets terminated with the removal's words and is gone at once; ending it again, an unknown id, or another user's: one 404", async () => {
    const g = await localGrant(["mail"]);
    const s = await rawStream(g.key, {});
    await s.until("notifications/events/active");
    const other = await seeds.grant(await seeds.user(), ["mail"]);
    const theirs = await rawStream(other.key, {});
    await theirs.until("notifications/events/active");
    const [v] = await streamsOf(g.agentId);
    const held = openStreamCount();
    const ended = await call("DELETE", `/api/wake-ups/streams/${v.id}`);
    expect([ended.status, ended.json]).toEqual([200, { ended: true }]);
    expect(openStreamCount()).toBe(held - 1); // its place is free when the answer comes
    expect(await streamsOf(g.agentId)).toEqual([]);
    const end = await s.until("notifications/events/terminated");
    expect((end.params as { error: unknown }).error).toEqual({ code: -32024, message: REMOVED_MESSAGE });
    await s.done;
    const answers = [
      await call("DELETE", `/api/wake-ups/streams/${v.id}`),
      await call("DELETE", `/api/wake-ups/streams/str_${"x".repeat(22)}`),
    ];
    for (const a of answers) expect([a.status, a.body]).toEqual([404, JSON.stringify({ error: "no such open stream here: it may have ended" })]);
    expect(theirs.frames.some((f) => f.method === "notifications/events/terminated")).toBe(false);
    // The agent can open it again: a new stream with a new id.
    const again = await rawStream(g.key, {});
    await again.until("notifications/events/active");
    const [w] = await streamsOf(g.agentId);
    expect(w.id).not.toBe(v.id);
    // The audit line: as the operator, the stream's id and agent only.
    for (let i = 0; i < 100; i++) {
      const rows = (await pool.query(`select agent_id, args from audit_log where tool = 'wake_end_stream' and args->>'stream' = $1`, [v.id])).rows;
      if (rows.length > 0) {
        expect(rows).toEqual([{ agent_id: "operator", args: { stream: v.id, agent: g.agentId } }]);
        break;
      }
      if (i === 99) throw new Error("no audit line for the end");
      await sleep(30);
    }
    for (const x of [again, theirs]) x.close();
    await Promise.all([again.done, theirs.done]);
  });

  it("the stream route refuses a Host that is not loopback, and is guarded like the others", async () => {
    const g = await localGrant(["mail"]);
    const s = await rawStream(g.key, {});
    await s.until("notifications/events/active");
    const [v] = await streamsOf(g.agentId);
    const r = await call("DELETE", `/api/wake-ups/streams/${v.id}`, undefined, { host: "gate.example" });
    expect([r.status, r.json]).toEqual([403, { error: "forbidden host" }]);
    const x = await call("DELETE", `/api/wake-ups/streams/${v.id}`, undefined, { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    expect(x.status).toBe(403);
    expect(await streamsOf(g.agentId)).toHaveLength(1);
    s.close();
    await s.done;
  });
});

describe.skipIf(!HAS_DB)("every action of the person is in the audit log, with the origin only", () => {
  it("pause, resume, remove and a change of the list, as the operator; the end message as a delivery of the agent", async () => {
    await sleep(200); // what earlier tests audited has been written
    const since = (await pool.query(`select coalesce(max(id), 0)::bigint as m from audit_log`)).rows[0].m as string;
    const g = await localGrant(["mail"]);
    const id = await saved(g.key);
    await call("POST", `/api/wake-ups/${id}/pause`);
    await call("POST", `/api/wake-ups/${id}/resume`);
    await call("DELETE", `/api/wake-ups/${id}`);
    await sendDue(new Date()); // the sender tells the end, and records it as a delivery of the agent
    net.answer("c.hooks.test", ["10.20.30.40"]);
    await call("POST", "/api/private-origins", { origins: ["https://c.hooks.test"] });
    await call("POST", "/api/private-origins", { origins: ["https://c.hooks.test"] }); // no change: no line
    await call("POST", "/api/private-origins", { origins: [] });
    const lines = async () =>
      (
        await pool.query<{ tool: string; agent_id: string; decision: string; outcome: string; args: Record<string, unknown> }>(
          `select tool, agent_id, decision, outcome, args from audit_log
            where user_id = $1 and id > $3::bigint
              and ((agent_id = 'operator' and tool in ('wake_pause','wake_resume','wake_remove','set_private_origins')) or (agent_id = $2 and tool = 'events_deliver'))
            order by id`,
          [LOCAL_USER_ID, g.agentId, since],
        )
      ).rows;
    for (let i = 0; i < 100 && (await lines()).filter((l) => l.tool !== "events_deliver").length < 5; i++) await sleep(50);
    const mine = await lines();
    const all = mine;
    expect(mine.map((l) => [l.tool, l.agent_id, l.decision, l.outcome])).toEqual([
      ["wake_pause", "operator", "allow", "ok"],
      ["wake_resume", "operator", "allow", "ok"],
      ["wake_remove", "operator", "allow", "ok"],
      ["events_deliver", g.agentId, "allow", "ok"],
      ["set_private_origins", "operator", "allow", "ok"],
      ["set_private_origins", "operator", "allow", "ok"],
    ]);
    expect(mine[0].args).toEqual({ request: id, agent: g.agentId, origin: "https://hooks.test" });
    expect(mine[2].args).toEqual({ request: id, agent: g.agentId, origin: "https://hooks.test" });
    expect(mine[3].args).toMatchObject({ kind: "terminated", origin: "https://hooks.test", result: "delivered" });
    expect(mine[4].args).toEqual({ added: ["https://c.hooks.test"], removed: [] });
    expect(mine[5].args).toEqual({ added: [], removed: ["https://c.hooks.test"] });
    expect(JSON.stringify(all)).not.toContain("invented-token-path");
    expect(JSON.stringify(all)).not.toContain(SECRET);
  }, 30_000);
});
