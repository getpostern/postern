// The webhook way across processes and restarts (design note §5, §14), against a real Postgres: run only
// through `npm run test:db` / `npm run test:db:file`. Real child processes run the real matcher and sender
// (src/test-support/wake-child.ts) against the test database, on the test's network: a receiver on
// loopback. All data is invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { pool } from "../db.js";
import { resolveBearer } from "../auth/index.js";
import { getChanges } from "../core/changes.js";
import { startHttpEdge } from "../mcp/http.js";
import { __setWakeNetworkForTests } from "./network.js";
import { __resetVerificationLimitsForTests } from "./requests.js";
import { ACCEPT, NAMES, PUBLIC_A, PUBLIC_B, PUBLIC_C, startReceiver, TestNet, type Receiver, type Seen } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";
import { fakeSecret, NAME, rpc, Seeds, sleep } from "../test-support/wake-db.js";
import { assertNoOpenSessions } from "../test-support/sessions.js";
import { lockTestResource } from "../test-support/advisory-lock.js";

const HAS_DB = !!process.env.DATABASE_URL;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CERTS = testCerts(NAMES, [PUBLIC_A, PUBLIC_B, PUBLIC_C]);
const seeds = new Seeds(pool, randomBytes(4).toString("hex"));
let edge: ReturnType<typeof startHttpEdge>;
let base = "";
let receiver: Receiver;
const children = new Set<ChildProcess>();
let releaseLock: (() => Promise<void>) | undefined;

/** A second Postern process: the real tick and sender, until it is killed. */
async function child(leaseMs?: number): Promise<ChildProcess> {
  const p = spawn(process.execPath, ["--import", "tsx", "src/test-support/wake-child.ts"], {
    cwd: ROOT,
    env: { ...process.env, WAKE_CHILD_PORT: String(receiver.port), WAKE_CHILD_CA: CERTS.ca, ...(leaseMs ? { WAKE_CHILD_LEASE_MS: String(leaseMs) } : {}) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.add(p);
  p.once("exit", () => children.delete(p));
  await new Promise<void>((ok, fail) => {
    p.stdout!.on("data", (c: Buffer) => c.toString().includes("ready") && ok());
    p.once("exit", (code) => fail(new Error(`child exited ${code}`)));
  });
  return p;
}
const kill = async (p: ChildProcess, signal: NodeJS.Signals = "SIGKILL") => {
  if (p.exitCode !== null || p.signalCode !== null) return;
  const gone = new Promise((r) => p.once("exit", r));
  p.kill(signal);
  await gone;
};
const events = (r: Receiver): Seen[] => r.seen.filter((s) => !/"type":"(verification|terminated)"/.test(s.body));
async function waitFor(pred: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await pred()) return;
    await sleep(50);
  }
  throw new Error("not in time");
}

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
  __resetVerificationLimitsForTests();
});
afterEach(async () => {
  if (!HAS_DB) return;
  await seeds.dropRequests();
  for (const p of [...children]) await kill(p);
  __setWakeNetworkForTests(null);
  await receiver.close();
});
afterAll(async () => {
  if (!HAS_DB) return;
  for (const p of [...children]) await kill(p);
  await edge.close();
  await seeds.cleanup();
  await releaseLock?.();
  await assertNoOpenSessions(pool, "processes.db.test.ts");
  await pool.end();
}, 60_000);

async function saved(): Promise<{ u: string; mc: string; key: string }> {
  const u = await seeds.user();
  const mc = await seeds.conn(u, "mail");
  const grant = await seeds.grant(u, ["mail"]);
  const r = await rpc(base, grant.key, "events/subscribe", {
    name: NAME,
    arguments: { sectors: ["mail"], intervalSeconds: 10 },
    delivery: { mode: "webhook", url: "https://hooks.test/in", secret: fakeSecret("procs") },
  });
  expect(r.error).toBeUndefined();
  return { u, mc, key: grant.key };
}

describe.skipIf(!HAS_DB)("several processes, one database", () => {
  it("two processes run the tick and the sender: a wake-up is sent once", async () => {
    const { u, mc } = await saved();
    await Promise.all([child(), child()]);
    await seeds.mail(u, mc, 3);
    await waitFor(() => events(receiver).length > 0);
    await sleep(2_000); // both processes keep running: nothing more comes
    expect(events(receiver)).toHaveLength(1);
    expect(JSON.parse(events(receiver)[0].body).data.count).toBe(3);
    await waitFor(async () => (await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n === 0);
  }, 60_000);

  it("while one process's call is in flight, the other does not send the same wake-up (the lease holds it)", async () => {
    const { u, mc } = await saved();
    receiver.behave = (seen, res) => {
      if (seen.body.includes('"verification"')) return ACCEPT(seen, res);
      setTimeout(() => res.writeHead(200).end(), 2_500); // a slow receiver: both processes run meanwhile
    };
    await Promise.all([child(), child()]);
    await seeds.mail(u, mc, 1);
    await waitFor(() => events(receiver).length > 0);
    await waitFor(async () => (await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n === 0);
    expect(events(receiver)).toHaveLength(1);
  }, 60_000);

  it("the process that claimed a delivery dies mid-call: another sends it again after the lease, under the same id; nothing is lost or held for ever", async () => {
    const { u, mc } = await saved();
    let answered = 0;
    receiver.behave = (seen, res) => {
      if (seen.body.includes('"verification"')) return ACCEPT(seen, res);
      if (events(receiver).length === 1) return; // the first call is never answered: its process dies
      answered++;
      res.writeHead(200).end();
    };
    const a = await child(2_000);
    await seeds.mail(u, mc, 2);
    await waitFor(() => events(receiver).length === 1);
    await kill(a);
    const held = (await pool.query(`select claimed_until, attempts from wake_deliveries where user_id = $1`, [u])).rows[0];
    expect(held.attempts).toBe(1);
    await child(2_000);
    await waitFor(() => answered === 1);
    const [first, second] = events(receiver);
    expect(second.headers["webhook-id"]).toBe(first.headers["webhook-id"]);
    expect(second.body).toBe(first.body);
    await waitFor(async () => (await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n === 0);
    const r = (await pool.query(`select last_delivery_at from wake_requests where user_id = $1`, [u])).rows[0];
    expect(r.last_delivery_at).not.toBeNull();
  }, 60_000);

  it("a restart loses nothing: the request, its positions and a queued wake-up survive the process, and the next process delivers it", async () => {
    const { u, mc, key } = await saved();
    receiver.behave = (seen, res) => (seen.body.includes('"verification"') ? ACCEPT(seen, res) : res.writeHead(503).end());
    const a = await child();
    await seeds.mail(u, mc, 4);
    await waitFor(() => events(receiver).length === 1);
    await kill(a);
    const before = (await pool.query(`select r.position, r.examined_to, d.webhook_id, d.attempts, d.body from wake_requests r join wake_deliveries d on d.request_id = r.id where r.user_id = $1`, [u])).rows[0];
    expect(before.attempts).toBe(1);
    receiver.behave = ACCEPT;
    await child();
    await waitFor(() => events(receiver).length === 2, 30_000);
    expect(events(receiver)[1].headers["webhook-id"]).toBe(before.webhook_id);
    expect(events(receiver)[1].body).toBe(before.body);
    await waitFor(async () => (await pool.query(`select count(*)::int as n from wake_deliveries where user_id = $1`, [u])).rows[0].n === 0);
    // The position survived the first process (a read from it holds the four), and moved past them once the
    // receiver accepted the wake-up (a read from the new one holds none). Positions are read, never compared.
    const ctx = await resolveBearer(key);
    const after = (await pool.query(`select position from wake_requests where user_id = $1`, [u])).rows[0];
    expect((await getChanges(ctx, { cursor: before.position })).changes).toHaveLength(4);
    expect((await getChanges(ctx, { cursor: after.position })).changes).toHaveLength(0);
  }, 60_000);
});
