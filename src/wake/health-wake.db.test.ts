// `connections.health` by webhook (ADR 0047): saved requests, the tick, the queue and the sender, end to end against
// a real Postgres — run only through `npm run test:db` / `npm run test:db:file`. The words are recorded by the real
// check (src/wake/health-check.ts), scripted per connection except where the production derivation is the point.
// Calls go to a receiver on an invented public network (src/test-support/wake-net.ts), as in wake.db.test.ts. Each
// test has its own invented user, key and connections. All data is invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { startAuditWriter } from "../audit/index.js";
import { startHttpEdge } from "../mcp/http.js";
import type { EdgeAudit } from "../mcp/server.js";
import { decodeCursor } from "../core/changes.js";
import { decodeHealthCursor } from "../core/health.js";
import type { HealthWord } from "../core/health-word.js";
import { seal } from "../secrets/index.js";
import { __setWakeNetworkForTests } from "./network.js";
import { tick } from "./matcher.js";
import { sendDue } from "./queue.js";
import { REQUESTS_PER_KEY } from "./requests.js";
import { listWakeUps, pauseWakeUp, resumeWakeUp } from "./console.js";
import { checkHealth, deriveHealthWord, type HealthRow } from "./health-check.js";
import { HEALTH_PAYLOAD_SCHEMA } from "./health-event.js";
import { forgetChanges } from "../changes/forget.js";
import { ACCEPT, NAMES, PUBLIC_A, PUBLIC_B, PUBLIC_C, startReceiver, TestNet, type Receiver, type Seen } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";
import { fakeSecret, rpc, Seeds, sleep } from "../test-support/wake-db.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";
import { postedBodyErrors } from "../test-support/schema-check.js";
import { WAKE_PAYLOAD_SCHEMA } from "../mcp/events.js";
import { lockTestResource } from "../test-support/advisory-lock.js";

// The walk of the record of changes, watched: the tick must hand it only `changes.matched` requests.
const walked: number[] = [];
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  return {
    ...actual,
    examineChanges: (...a: Parameters<typeof actual.examineChanges>) => {
      walked.push(a[1].length);
      return actual.examineChanges(...a);
    },
  };
});

const HAS_DB = !!process.env.DATABASE_URL;
const RUN = randomBytes(4).toString("hex");
const CERTS = testCerts(NAMES, [PUBLIC_A, PUBLIC_B, PUBLIC_C]);
const seeds = new Seeds(pool, RUN);
const HEALTH = "connections.health";
const CHANGES = "changes.matched";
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

/** The word each of this file's connections has now; every other connection reads delivering. */
const script = new Map<string, HealthWord>();
const scripted = (row: HealthRow): HealthWord => script.get(row.id) ?? "delivering";
const record = () => checkHealth({ derive: scripted });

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
  async until(pred: () => boolean | Promise<boolean>, steps = 40): Promise<number> {
    for (let i = 0; i < steps; i++) {
      if (await pred()) return i;
      await this.step();
      await sleep(30);
    }
    throw new Error("the condition never held");
  }
}

const hookUrl = (path: string, name = "hooks.test") => `https://${name}/in/${path}`;
const bodiesAt = (path: string): Seen[] => receiver.seen.filter((s) => s.url === `/in/${path}` && !/"type":"(verification|terminated)"/.test(s.body));
const endsAt = (path: string): Seen[] => receiver.seen.filter((s) => s.url === `/in/${path}` && s.body.includes(`"type":"terminated"`));
type Body = { eventId: string; name: string; timestamp: string; cursor: string; data: { connections: { connection_id: string; sector: string; word: string; at: string }[]; baseline: string[] } };
const parsed = (s: Seen): Body => JSON.parse(s.body) as Body;
const listed = (b: Body, ids: string[]) =>
  b.data.connections
    .filter((c) => ids.includes(c.connection_id))
    .map((c) => [c.connection_id, c.word])
    .sort();

async function save(key: string, name: string, args: Record<string, unknown>, path: string): Promise<string> {
  const r = await rpc(base, key, "events/subscribe", { name, arguments: args, delivery: { mode: "webhook", url: hookUrl(path), secret: fakeSecret(path) } });
  expect(r.error, JSON.stringify(r.error)).toBeUndefined();
  return r.result!.id as string;
}
const requestRow = async (id: string) =>
  (await pool.query(`select position, examined_to, waiting_since, ended_at from wake_requests where id = $1`, [id])).rows[0] as {
    position: string;
    examined_to: string;
    waiting_since: Date | null;
    ended_at: Date | null;
  };
const queuedFor = async (id: string) => (await pool.query(`select body, sectors from wake_deliveries where request_id = $1 and kind = 'event'`, [id])).rows as { body: string; sectors: string[] }[];
const setSectors = (grantId: string, sectors: string[]) => pool.query(`update agent_grants set sectors = $2 where id = $1`, [grantId, sectors]);

beforeAll(async () => {
  if (!HAS_DB) return;
  releaseLock = await lockTestResource("wake_settings");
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
  stopAudit = startAuditWriter({ intervalMs: 50 });
}, 60_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  net = new TestNet(CERTS);
  __setWakeNetworkForTests(net);
  receiver = await startReceiver(ACCEPT, CERTS);
  for (const a of [PUBLIC_A, PUBLIC_B, PUBLIC_C]) net.route(a, receiver.port);
  for (const n of NAMES) net.answer(n, [PUBLIC_A]);
  walked.length = 0;
});

afterEach(async () => {
  if (!HAS_DB) return;
  try {
    // Every body posted holds to what its event publishes: a health wake-up to the closed health payload.
    for (const s of receiver.seen) {
      const schema = s.body.includes(`"name":"${HEALTH}"`) ? HEALTH_PAYLOAD_SCHEMA : WAKE_PAYLOAD_SCHEMA;
      expect(postedBodyErrors(s.body, schema), s.body.slice(0, 120)).toEqual([]);
    }
  } finally {
    await seeds.dropRequests();
    __setWakeNetworkForTests(null);
    await receiver.close();
    script.clear();
  }
});

afterAll(async () => {
  if (!HAS_DB) return;
  process.stderr.write = realStderr;
  console.error = realError;
  await edge.close();
  await stopAudit?.();
  await seeds.cleanup(); // the users' health rows and horizons go with them
  await releaseLock?.();
  await assertNoOpenSessions(pool, "health-wake.db.test.ts");
  await pool.end();
}, 120_000);

/** A body with every sealed position replaced by what it holds; the cluster's transaction horizon set aside. */
function opened(v: unknown, userId: string): unknown {
  if (typeof v === "string") {
    const c = decodeCursor(v, userId);
    if (c) {
      const held = JSON.parse(JSON.stringify(c, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x))) as { position: Record<string, unknown> };
      return { changesPosition: { ...held, position: { ...held.position, txid: "(the cluster's horizon)" } } };
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => opened(x, userId));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, opened(x, userId)]));
  return v;
}

// ── Requests that exist are unchanged ─────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("requests that exist are unchanged", () => {
  // MUTATION: the tick walks the record for a health request too (or reads it as a changes request) → red.
  it("a saved changes.matched request is sent the same body, after the same ticks, with saved health requests beside it; the walk takes only it", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail", "calendar"]);
    const mc = await seeds.conn(u, "mail");
    const cc = await seeds.conn(u, "calendar");
    const changes = await save(g.key, CHANGES, { sectors: ["mail"], intervalSeconds: 10 }, "changes");
    const p0 = (await requestRow(changes)).position;
    await seeds.mail(u, mc, 3);
    const clock = new Clock();
    const ticksAlone = await clock.until(() => bodiesAt("changes").length > 0);
    const alone = bodiesAt("changes")[0];
    expect(walked.every((n) => n === 1)).toBe(true);

    // Beside it: two health requests of the same key, with words that change, told meanwhile.
    script.set(cc, "stopped");
    script.set(mc, "needs_person");
    await record();
    const h1 = await save(g.key, HEALTH, {}, "health-1");
    const h2 = await save(g.key, HEALTH, { sectors: ["mail"], intervalSeconds: 10 }, "health-2");
    await clock.until(() => bodiesAt("health-1").length > 0 && bodiesAt("health-2").length > 0);
    // The changes request again from the same stored position: what it is sent, and when, is what it was alone.
    await pool.query(
      `update wake_requests set position = $2, examined_to = $2, examined_at = null, waiting_since = null, last_sent_at = null, last_match_at = null where id = $1`,
      [changes, p0],
    );
    walked.length = 0;
    const ticksBeside = await clock.until(() => bodiesAt("changes").length > 1);
    const beside = bodiesAt("changes")[1];
    expect(ticksBeside).toBe(ticksAlone);
    expect(JSON.stringify(opened(JSON.parse(beside.body), u))).toBe(JSON.stringify(opened(JSON.parse(alone.body), u)));
    expect(beside.headers["x-mcp-subscription-id"]).toBe(alone.headers["x-mcp-subscription-id"]);
    expect(walked.length).toBeGreaterThan(0);
    expect(walked.every((n) => n === 1)).toBe(true); // the walk was handed the changes request only, never h1 or h2
    expect([h1, h2].every((id) => id.startsWith("sub_"))).toBe(true);
  }, 120_000);

  // MUTATION: the tick asks the cheap question once per request → red.
  it("the tick asks the cheap question once per user with a live health request, however many it has", async () => {
    const users = [await seeds.user(), await seeds.user()];
    for (const u of users) {
      const g = await seeds.grant(u, ["mail", "calendar", "home"]);
      await seeds.conn(u, "mail");
      for (const [i, args] of [{}, { sectors: ["mail"] }, { sectors: ["home"], intervalSeconds: 30 }].entries()) await save(g.key, HEALTH, args, `many-${u}-${i}`);
    }
    await record();
    const realQuery = pool.query.bind(pool);
    let looks = 0;
    (pool as unknown as { query: unknown }).query = (...a: unknown[]) => {
      if (typeof a[0] === "string" && a[0].includes("json_object_agg(t.sector, t.top)")) looks++;
      return (realQuery as (...x: unknown[]) => unknown)(...a);
    };
    try {
      await tick(new Date(Date.now() + 5_000));
    } finally {
      (pool as unknown as { query: unknown }).query = realQuery;
    }
    expect(looks).toBe(2);
  }, 60_000);
});

// ── The baseline, the narrowing and the resume ──────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("a saved health request keeps its own position", () => {
  // MUTATION: the tick writes no narrowed position on a look with nothing to send → red.
  it("starts with the baseline; each look narrows its position, also with nothing to send; a sector given back after such a look gets the baseline only", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail", "calendar"]);
    const needs = await seeds.conn(u, "mail");
    const calGone = await seeds.conn(u, "calendar");
    const calStops = await seeds.conn(u, "calendar");
    script.set(needs, "needs_person");
    await record();
    const id = await save(g.key, HEALTH, { intervalSeconds: 10 }, "own");
    const clock = new Clock();
    await clock.until(() => bodiesAt("own").length > 0);
    const [base] = bodiesAt("own").map(parsed);
    expect([listed(base, [needs, calGone, calStops]), base.data.baseline]).toEqual([[[needs, "needs_person"]], ["calendar", "mail"]]);
    expect(base.cursor).toBe((await requestRow(id)).position); // accepted: the position moved to the wake-up's
    await setSectors(g.id, ["mail"]);
    await clock.step();
    expect(decodeHealthCursor((await requestRow(id)).position, u)?.answered).toEqual(["mail"]); // narrowed, nothing sent
    expect(bodiesAt("own")).toHaveLength(1);
    await pool.query(`delete from connectors where id = $1`, [calGone]);
    script.set(calStops, "stopped");
    await record();
    await setSectors(g.id, ["mail", "calendar"]);
    await clock.until(() => bodiesAt("own").length > 1);
    const back = parsed(bodiesAt("own")[1]);
    expect([listed(back, [needs, calGone, calStops]), back.data.baseline]).toEqual([[[calStops, "stopped"]], ["calendar"]]);
  }, 120_000);

  // MUTATION: a resume starts again from now (or owes the baseline) → red.
  it("paused, it is not looked at; resumed, it tells each connection whose word changed meanwhile, once, with its word now, and no baseline", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail"]);
    const a = await seeds.conn(u, "mail");
    const b = await seeds.conn(u, "mail");
    await record();
    const id = await save(g.key, HEALTH, { intervalSeconds: 10 }, "pause");
    const clock = new Clock();
    for (let i = 0; i < 3; i++) await clock.step(); // the baseline lists nothing: no wake-up, and the position moves
    expect(bodiesAt("pause")).toHaveLength(0);
    await pauseWakeUp(u, id);
    script.set(a, "stopped");
    await record();
    script.set(a, "needs_person");
    script.set(b, "stopped");
    await record();
    script.set(b, "delivering");
    await record();
    for (let i = 0; i < 3; i++) await clock.step();
    expect(bodiesAt("pause")).toHaveLength(0);
    await resumeWakeUp(u, id);
    await clock.until(() => bodiesAt("pause").length > 0);
    const told = parsed(bodiesAt("pause")[0]);
    expect([listed(told, [a, b]), told.data.baseline]).toEqual([
      [
        [a, "needs_person"],
        [b, "delivering"],
      ].sort(),
      [],
    ]);
  }, 120_000);
});

describe.skipIf(!HAS_DB)("an accepted wake-up never undoes a look's narrowing", () => {
  // MUTATION: the sender writes the position its delivery carried (the acceptance as it was) → red.
  it("a wake-up retried across a look without a sector, and accepted after the sector is given back, leaves the sector to its baseline, never its gap", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail", "calendar"]);
    const m = await seeds.conn(u, "mail");
    const calGone = await seeds.conn(u, "calendar");
    const calStops = await seeds.conn(u, "calendar");
    await record();
    const path = "retried";
    const id = await save(g.key, HEALTH, { intervalSeconds: 10 }, path);
    const clock = new Clock();
    for (let i = 0; i < 3; i++) await clock.step(); // the baseline lists nothing: the position moves, nothing is sent
    let refusals = 2;
    receiver.behave = (seen, res) => {
      if (!/"type":"verification"/.test(seen.body) && refusals > 0) {
        refusals--;
        res.writeHead(500).end();
        return;
      }
      ACCEPT(seen, res);
    };
    script.set(m, "stopped");
    await record();
    await clock.until(() => bodiesAt(path).length >= 2); // two attempts of the wake-up (not the verification), both refused
    expect((await queuedFor(id)).length).toBe(1); // still queued: its next attempt is 30 s away
    // Between two attempts: calendar taken away, a look without it (written), the gap, calendar given back.
    await setSectors(g.id, ["mail"]);
    await clock.step();
    expect(decodeHealthCursor((await requestRow(id)).position, u)?.answered).toEqual(["mail"]);
    await pool.query(`delete from connectors where id = $1`, [calGone]);
    script.set(calStops, "stopped");
    await record();
    await setSectors(g.id, ["mail", "calendar"]);
    await clock.until(async () => (await queuedFor(id)).length === 0); // the retried wake-up is accepted
    expect(bodiesAt(path)).toHaveLength(3); // the same wake-up, a third time: accepted, not dropped and read again
    expect(decodeHealthCursor((await requestRow(id)).position, u)?.answered).toEqual(["mail"]);
    await clock.until(() => bodiesAt(path).filter((b) => parsed(b).data.baseline.includes("calendar")).length > 0);
    const told = bodiesAt(path).map(parsed);
    const calendar = told.flatMap((b) => b.data.connections.filter((c) => c.sector === "calendar").map((c) => [c.connection_id, c.word]));
    expect(calendar).toEqual([[calStops, "stopped"]]); // the baseline of calendar: no removal of the gap
  }, 120_000);
});

describe.skipIf(!HAS_DB)("a look never writes an old position back", () => {
  // MUTATION: a look's write without its compare-and-set → red (the accepted words told twice).
  it("an acceptance that lands while a narrowing look runs is kept: the accepted wake-up is told once", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail", "calendar"]);
    const m = await seeds.conn(u, "mail");
    await record();
    const id = await save(g.key, HEALTH, { intervalSeconds: 10 }, "race");
    const clock = new Clock();
    for (let i = 0; i < 3; i++) await clock.step();
    script.set(m, "stopped");
    await record();
    for (let i = 0; i < 5 && (await queuedFor(id)).length === 0; i++) {
      clock.t += 5_000;
      await tick(clock.at());
    }
    expect((await queuedFor(id)).length).toBe(1);
    // The next tick reads the key without calendar, so its look narrows the position it read. While it asks its one
    // statement per user, calendar is given back and the sender accepts the queued wake-up (its last look sees
    // calendar granted). The look must not then write its older, narrowed position over the accepted one.
    await setSectors(g.id, ["mail"]);
    clock.t += 5_000;
    const now = clock.at();
    const realQuery = pool.query.bind(pool);
    let fired = false;
    (pool as unknown as { query: unknown }).query = async (...a: unknown[]) => {
      if (!fired && typeof a[0] === "string" && a[0].includes("json_object_agg(t.sector, t.top)")) {
        fired = true;
        (pool as unknown as { query: unknown }).query = realQuery;
        await setSectors(g.id, ["mail", "calendar"]);
        await sendDue(now);
      }
      return (realQuery as (...x: unknown[]) => unknown)(...a);
    };
    try {
      await tick(now);
    } finally {
      (pool as unknown as { query: unknown }).query = realQuery;
    }
    expect(fired).toBe(true);
    const accepted = parsed(bodiesAt("race")[0]).cursor;
    expect((await requestRow(id)).position).toBe(accepted);
    for (let i = 0; i < 4; i++) await clock.step();
    expect(bodiesAt("race")).toHaveLength(1);
  }, 60_000);
});

describe.skipIf(!HAS_DB)("another user and another sector move nothing for a saved health request", () => {
  /** Remove a connector and prune its health row at once: the horizon of its own user and sector moves. */
  async function removeAndPrune(connectorId: string): Promise<void> {
    await pool.query(`delete from connectors where id = $1`, [connectorId]);
    await record();
    await pool.query(`update connection_health set since = since - interval '400 days' where connection_id = $1`, [connectorId]);
    expect((await checkHealth({ derive: scripted, prune: true })).pruned).toBeGreaterThan(0);
  }
  const state = async (id: string) =>
    JSON.stringify((await pool.query(`select position, examined_to, waiting_since, last_sent_at, last_match_at, ended_at from wake_requests where id = $1`, [id])).rows[0]);

  // MUTATION: the cheap question reads every user's horizons, or every user's newest places → red.
  it("words that change, removals and prunes of another user, and of a sector the key does not hold, leave the request's row as it was and send nothing", async () => {
    const a = await seeds.user();
    const ga = await seeds.grant(a, ["mail"]);
    await seeds.conn(a, "mail");
    const aCal = await seeds.conn(a, "calendar");
    const b = await seeds.user();
    const bMail = await seeds.conn(b, "mail");
    const bMail2 = await seeds.conn(b, "mail");
    await record();
    const id = await save(ga.key, HEALTH, { intervalSeconds: 10 }, "isolated");
    const clock = new Clock();
    for (let i = 0; i < 3; i++) await clock.step(); // past its baseline, which lists nothing
    const before = await state(id);
    const mark = decodeHealthCursor((await requestRow(id)).position, a)?.mark ?? "0";
    for (const noise of [
      async () => (script.set(bMail, "stopped"), void (await record())),
      async () => (script.set(aCal, "needs_person"), void (await record())),
      () => removeAndPrune(bMail2),
      async () => (script.set(bMail, "delivering"), void (await record())),
      () => removeAndPrune(aCal),
    ]) {
      await noise();
      await clock.step();
    }
    expect(await state(id)).toBe(before);
    expect(bodiesAt("isolated")).toHaveLength(0);
    const horizons = (await pool.query(`select user_id, sector, place::text as place from connection_health_horizons where user_id = any($1::uuid[])`, [[a, b]])).rows as { user_id: string; sector: string; place: string }[];
    expect(horizons.some((h) => h.user_id === b && h.sector === "mail" && BigInt(h.place) > BigInt(mark))).toBe(true); // not vacuous
    expect(horizons.some((h) => h.user_id === a && h.sector === "calendar")).toBe(true);
  }, 120_000);
});

describe.skipIf(!HAS_DB)("the health tick's own rules", () => {
  /** A saved health request of a key with mail, past its baseline (which lists nothing), on its own clock. */
  async function quiet(args: Record<string, unknown>, path: string) {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail"]);
    const m = await seeds.conn(u, "mail");
    await record();
    const id = await save(g.key, HEALTH, args, path);
    const clock = new Clock();
    for (let i = 0; i < 3; i++) await clock.step();
    expect(bodiesAt(path)).toHaveLength(0);
    // MUTATION: set the last match at a look that told nothing → red. Its baseline listed nothing: nothing matched.
    expect((await pool.query(`select last_match_at from wake_requests where id = $1`, [id])).rows[0].last_match_at).toBeNull();
    return { u, g, m, id, clock };
  }
  const rowState = async (id: string) =>
    JSON.stringify((await pool.query(`select position, examined_to, examined_at, waiting_since, last_match_at, last_sent_at from wake_requests where id = $1`, [id])).rows[0]);

  // MUTATION: told at the first look (settled always) → red.
  it("a change is told at the look after it is first seen, not at that look", async () => {
    const { m, clock } = await quiet({ intervalSeconds: 10 }, "burst");
    script.set(m, "stopped");
    await record();
    await clock.step();
    expect(bodiesAt("burst")).toHaveLength(0);
    await clock.step();
    expect(bodiesAt("burst").map((b) => listed(parsed(b), [m]))).toEqual([[[m, "stopped"]]]);
  }, 60_000);

  // MUTATION: no interval between two wake-ups (spaced always) → red.
  it("never sooner than the interval after the last wake-up", async () => {
    const { m, clock } = await quiet({ intervalSeconds: 60 }, "interval");
    script.set(m, "stopped");
    await record();
    await clock.until(() => bodiesAt("interval").length === 1);
    script.set(m, "delivering");
    await record();
    for (let i = 0; i < 6; i++) await clock.step(); // 30 s: settled, not spaced
    expect(bodiesAt("interval")).toHaveLength(1);
    await clock.until(() => bodiesAt("interval").length === 2, 12);
    expect(listed(parsed(bodiesAt("interval")[1]), [m])).toEqual([[m, "delivering"]]);
  }, 60_000);

  // MUTATION: the back-off after a round given up is ignored → red.
  it("waits out the back-off of a round given up", async () => {
    const { m, id, clock } = await quiet({ intervalSeconds: 10 }, "backoff");
    await pool.query(`update wake_requests set next_round_at = $2 where id = $1`, [id, new Date(clock.t + 3_600_000)]);
    script.set(m, "stopped");
    await record();
    for (let i = 0; i < 4; i++) await clock.step();
    expect(await queuedFor(id)).toEqual([]);
    expect(bodiesAt("backoff")).toHaveLength(0);
    await pool.query(`update wake_requests set next_round_at = null where id = $1`, [id]);
    await clock.until(() => bodiesAt("backoff").length === 1);
  }, 60_000);

  // MUTATION: a look that changes nothing writes the row anyway → red.
  it("a look that narrows nothing, sees nothing new and changes no wait writes nothing", async () => {
    const { id, clock } = await quiet({ intervalSeconds: 10 }, "idle");
    const before = await rowState(id);
    for (let i = 0; i < 3; i++) await clock.step();
    expect(await rowState(id)).toBe(before);
  }, 60_000);

  // MUTATION: a paused request is looked at (the tick queues for it, and only the sender's pause check hides it) → red.
  it("a paused request is not looked at: nothing is queued for it and its row does not move", async () => {
    const { u, m, id, clock } = await quiet({ intervalSeconds: 10 }, "paused");
    await pauseWakeUp(u, id);
    const before = await rowState(id);
    script.set(m, "stopped");
    await record();
    for (let i = 0; i < 3; i++) {
      clock.t += 5_000;
      await tick(clock.at());
      expect(await queuedFor(id)).toEqual([]);
    }
    expect(await rowState(id)).toBe(before);
  }, 60_000);

  // MUTATION: where a saved request starts ignores the cursor given, or never says truncated → red.
  it("a saved request starts from the cursor given, narrowed by a look; a cursor that cannot be continued is said truncated and owes the baseline", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail"]);
    await seeds.conn(u, "mail");
    await record();
    const start = await rpc(base, g.key, "events/poll", { name: HEALTH, arguments: {}, cursor: null });
    const kept = (await rpc(base, g.key, "events/poll", { name: HEALTH, arguments: {}, cursor: start.result!.cursor })).result!.cursor as string;
    const fromKept = await rpc(base, g.key, "events/subscribe", { name: HEALTH, arguments: {}, cursor: kept, delivery: { mode: "webhook", url: hookUrl("from-kept"), secret: fakeSecret("kept") } });
    expect(fromKept.result).toMatchObject({ cursor: kept, truncated: false });
    expect((await requestRow(fromKept.result!.id as string)).position).toBe(kept);
    const fromJunk = await rpc(base, g.key, "events/subscribe", { name: HEALTH, arguments: {}, cursor: "x".repeat(76), delivery: { mode: "webhook", url: hookUrl("from-junk"), secret: fakeSecret("junk") } });
    expect(fromJunk.result).toMatchObject({ truncated: true });
    expect(decodeHealthCursor((await requestRow(fromJunk.result!.id as string)).position, u)?.answered).toEqual([]); // owes the baseline
  }, 60_000);
});

// ── Nothing but the four facts ──────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("a health wake-up carries only a connection id, a sector, a word and a time", () => {
  it("text planted on the rows reaches no body, header, log line, audit row or Console view (the production derivation)", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail"]);
    const c = await seeds.conn(u, "mail");
    const plant = { provider: `planted-provider-${RUN}`, error: `planted error text ${RUN}`, stream: `planted stream error ${RUN}`, item: `planted-item-${RUN}`, code: `PLANTED_CODE_${RUN}` };
    await pool.query(`update connectors set provider = $2, status = 'error', last_error = $3, last_error_at = now(), stream_error = $4 where id = $1`, [c, plant.provider, plant.error, plant.stream]);
    await pool.query(`update provider_credentials set provider = $2, external_item_id = $3, item_error_code = $4 where id = (select credential_id from connectors where id = $1)`, [
      c,
      plant.provider,
      plant.item,
      plant.code,
    ]);
    const before = logged.length;
    await checkHealth({ derive: deriveHealthWord });
    const id = await save(g.key, HEALTH, {}, "planted");
    const clock = new Clock();
    await clock.until(() => bodiesAt("planted").length > 0);
    const [told] = bodiesAt("planted");
    expect(listed(parsed(told), [c])).toEqual([[c, "needs_person"]]); // not vacuous: the planted connection is told
    await sleep(300); // the audit writer's interval
    const audits = JSON.stringify((await pool.query(`select * from audit_log where user_id = $1`, [u])).rows) + JSON.stringify(edgeAudits.filter((e) => e.userId === u));
    const views = JSON.stringify(await listWakeUps(u)) + JSON.stringify(await listWakeUps(u, g.agentId));
    const wire = JSON.stringify(receiver.seen.filter((s) => s.url === "/in/planted"));
    expect(views).toContain(id);
    for (const text of Object.values(plant)) {
      for (const [where, body] of [
        ["wire", wire],
        ["audit", audits],
        ["log", logged.slice(before).join("")],
        ["console", views],
      ] as const) {
        expect(body.includes(text), `${where} carries ${text}`).toBe(false);
      }
    }
  }, 120_000);
});

// ── Erase, grants and ends ──────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("erase, grants and ends act on health requests as on changes requests", () => {
  /** A saved health request of a key with mail and calendar, past its baseline, with a word to tell now. */
  async function armed(args: Record<string, unknown> = { intervalSeconds: 10 }, path = `armed-${randomUUID()}`) {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail", "calendar"]);
    const m = await seeds.conn(u, "mail");
    const cal = await seeds.conn(u, "calendar");
    await record();
    const id = await save(g.key, HEALTH, args, path);
    const clock = new Clock();
    for (let i = 0; i < 3; i++) await clock.step();
    script.set(m, "stopped");
    await record();
    return { u, g, m, cal, id, clock, path };
  }
  /** Ticks (without the sender) until the request's wake-up is queued. */
  async function queueIt(clock: Clock, id: string): Promise<{ body: string; sectors: string[] }> {
    for (let i = 0; i < 10; i++) {
      clock.t += 5_000;
      await tick(clock.at());
      const q = await queuedFor(id);
      if (q.length > 0) return q[0];
    }
    throw new Error("never queued");
  }

  // MUTATION: the erase's drop leaves the request unarmed (or the tick moves its position on a drop) → red.
  it("an erase of a sector drops the queued health wake-up; the request is re-armed and tells the same words again from its unchanged position", async () => {
    const { u, m, id, clock, path } = await armed();
    const queued = await queueIt(clock, id);
    expect(queued.sectors).toEqual(["calendar", "mail"]); // a wake-up names every sector its request follows
    const position = (await requestRow(id)).position;
    await forgetChanges(pool, u, { kind: "sector", sector: "mail" });
    expect(await queuedFor(id)).toEqual([]);
    expect((await requestRow(id)).waiting_since).not.toBeNull();
    expect((await requestRow(id)).position).toBe(position);
    await clock.until(() => bodiesAt(path).length > 0);
    const told = parsed(bodiesAt(path)[0]);
    expect(listed(told, [m])).toEqual([[m, "stopped"]]);
    expect(told.eventId).toBe((JSON.parse(queued.body) as Body).eventId); // the same words, the same telling
  }, 120_000);

  // MUTATION: the sender's last look ignores the sectors of a health wake-up → red.
  it("a queued health wake-up is dropped at the sender's last look when a sector it follows is taken away; the next one follows only what is left", async () => {
    const { g, m, cal, id, clock, path } = await armed();
    await queueIt(clock, id);
    await setSectors(g.id, ["mail"]);
    await sendDue(clock.at());
    expect(bodiesAt(path)).toHaveLength(0);
    expect(await queuedFor(id)).toEqual([]);
    await clock.until(() => bodiesAt(path).length > 0);
    const told = parsed(bodiesAt(path)[0]);
    expect(listed(told, [m, cal])).toEqual([[m, "stopped"]]);
    expect((await queuedFor(id)).length + endsAt(path).length).toBe(0);
  }, 120_000);

  it("a request whose only sector is taken away ends, told once; a revoked, rotated or expired key ends one too", async () => {
    const first = await armed({ sectors: ["calendar"], intervalSeconds: 10 }, "only-calendar");
    await setSectors(first.g.id, ["mail"]);
    await first.clock.until(() => endsAt("only-calendar").length > 0);
    await first.clock.step();
    expect(endsAt("only-calendar")).toHaveLength(1);
    for (const change of ["revoked", "rotated", "expired"] as const) {
      const r = await armed({ intervalSeconds: 10 }, `end-${change}`);
      if (change === "revoked") await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [r.g.id]);
      if (change === "rotated") await pool.query(`update agent_grants set key_hash = $2 where id = $1`, [r.g.id, randomUUID()]);
      if (change === "expired") await pool.query(`update agent_grants set expires_at = now() - interval '1 second' where id = $1`, [r.g.id]);
      await r.clock.until(() => endsAt(`end-${change}`).length > 0);
      await r.clock.step();
      expect(endsAt(`end-${change}`), change).toHaveLength(1);
      expect(bodiesAt(`end-${change}`), change).toHaveLength(0);
    }
  }, 180_000);

  // MUTATION: the health branch fails without ending a request it can no longer read → red.
  it("a stored health request this build can no longer read ends, told; another request of the same user is still told", async () => {
    const { u, g, m, id, clock, path } = await armed();
    const ref = await seal({ userId: u, provider: "wake", purpose: "webhook secret" }, fakeSecret("unreadable"));
    const urlRef = await seal({ userId: u, provider: "wake", purpose: "webhook url" }, hookUrl("unreadable"));
    const position = (await requestRow(id)).position;
    await pool.query(
      `insert into wake_requests (id, user_id, agent_grant_id, key_hash, name, arguments, url_ref, origin, secret_ref, position, examined_to, expires_at, verified_at)
       select $1, $2, $3, key_hash, $4, '{"sectors":null,"intervalSeconds":10,"window":5}', $5, 'https://hooks.test', $6, $7, $7, now() + interval '1 day', now() from agent_grants where id = $3`,
      [`sub_unreadable_${RUN}`, u, g.id, HEALTH, urlRef, ref, position],
    );
    await clock.until(() => endsAt("unreadable").length > 0 && bodiesAt(path).length > 0);
    expect(listed(parsed(bodiesAt(path)[0]), [m])).toEqual([[m, "stopped"]]);
    expect(bodiesAt("unreadable")).toHaveLength(0);
    expect(logged.join("").includes("the tick skipped")).toBe(false);
  }, 120_000);

  // MUTATION: read stored arguments that are not an object, or sectors that are not a list, as if they were → red.
  it("stored arguments that cannot be read end as invalid, for either event; a readable changes request is unchanged", async () => {
    const { u, g, m, clock, path } = await armed();
    const ref = await seal({ userId: u, provider: "wake", purpose: "webhook secret" }, fakeSecret("shapes"));
    const urlRef = await seal({ userId: u, provider: "wake", purpose: "webhook url" }, hookUrl("shapes"));
    const position = (await requestRow((await pool.query(`select id from wake_requests where user_id = $1`, [u])).rows[0].id as string)).position;
    const shapes: [string, string, string][] = [
      ["nullHealth", HEALTH, "null"],
      ["nullChanges", CHANGES, "null"],
      ["sectorsTextHealth", HEALTH, `{"sectors":"mail","intervalSeconds":10}`],
      ["sectorsTextChanges", CHANGES, `{"sectors":"mail","intervalSeconds":10}`],
      ["sectorsNumberChanges", CHANGES, `{"sectors":[1],"intervalSeconds":10}`],
      ["sectorsEmptyHealth", HEALTH, `{"sectors":[],"intervalSeconds":10}`],
    ];
    for (const [tag, name, args] of shapes) {
      await pool.query(
        `insert into wake_requests (id, user_id, agent_grant_id, key_hash, name, arguments, url_ref, origin, secret_ref, position, examined_to, expires_at, verified_at)
         select $1, $2, $3, key_hash, $4, $5::jsonb, $6, 'https://hooks.test', $7, $8, $8, now() + interval '1 day', now() from agent_grants where id = $3`,
        [`sub_${tag}_${RUN}`, u, g.id, name, args, urlRef, ref, position],
      );
    }
    const before = logged.length;
    clock.t += 5_000;
    await tick(clock.at()); // the tick alone: the sender would delete each row once its `terminated` is accepted
    const ends = (await pool.query(`select id, end_reason from wake_requests where id = any($1::text[])`, [shapes.map(([t]) => `sub_${t}_${RUN}`)])).rows as { id: string; end_reason: string }[];
    expect(ends.map((e) => e.end_reason)).toEqual(shapes.map(() => "invalid"));
    expect(logged.slice(before).join("").includes("the tick skipped")).toBe(false);
    await clock.until(() => bodiesAt(path).length > 0); // the readable request of the same user is still told
    expect(listed(parsed(bodiesAt(path)[0]), [m])).toEqual([[m, "stopped"]]);
  }, 120_000);

  it("the 17th saved request of a key is refused whatever its event", async () => {
    const u = await seeds.user();
    const g = await seeds.grant(u, ["mail"]);
    const ref = await seal({ userId: u, provider: "wake", purpose: "webhook secret" }, fakeSecret("planted"));
    await pool.query(
      `insert into wake_requests (id, user_id, agent_grant_id, key_hash, name, arguments, url_ref, origin, secret_ref, position, examined_to, expires_at, verified_at)
       select 'sub_cap_' || g || '_' || $4, $1, $2, 'h', case when g % 2 = 0 then $5 else $6 end, '{}', $3, 'https://hooks.test', $3, 'c', 'c', now() + interval '1 day', now()
         from generate_series(1, $7::int) g`,
      [u, g.id, ref, RUN, HEALTH, CHANGES, REQUESTS_PER_KEY],
    );
    for (const name of [HEALTH, CHANGES]) {
      const r = await rpc(base, g.key, "events/subscribe", { name, arguments: {}, delivery: { mode: "webhook", url: hookUrl(`cap-${name}`), secret: fakeSecret("cap") } });
      expect(r.error, name).toMatchObject({ code: -32025, data: { limit: "keySubscriptions", max: REQUESTS_PER_KEY } });
    }
    await pool.query(`delete from wake_requests where agent_grant_id = $1`, [g.id]);
  }, 60_000);
});
