// The person's acts and the clock of a connection's health, against a real Postgres (gated on DATABASE_URL, a
// *_test database). Design note docs/specs/when-a-source-goes-quiet.design.md, sections 1.4, 1.7 and 1.9:
//   * a connection that is retrying ('syncing') can be paused, and a run that ends after the pause cannot undo it;
//   * a resume and a reconnect stamp `activated_at` (migration 0027) on the database's clock, a first connect
//     does not, and a refused resume stamps nothing;
//   * describe_context, fetch_live and the Console's list judge freshness on the database's clock, never on the
//     clock of the process that serves them.
// All data is invented.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connector, RawRecord } from "../connectors/types.js";
import { ALL_SECTORS, type AuthContext } from "../auth/index.js";
import type { RouteContext } from "../rest/router.js";
import { RetryableError } from "../sync/errors.js";

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-0000000047a1";
const LOCAL_USER = "00000000-0000-0000-0000-000000000001";
const ctx: AuthContext = { userId: TEST_USER, agentId: "person-acts-test", grantedSectors: new Set(ALL_SECTORS) };

/** What the fake source does on its next run: null = a good run that reads nothing. */
let next: (() => unknown) | null = null;

const fakePoll: Connector = {
  provider: "pa-poll",
  sector: "finance",
  objectType: "transaction",
  policy: { mode: "poll", defaultIntervalSec: 600, freshnessToleranceSec: 600, supportsIncremental: true },
  actions: [],
  // eslint-disable-next-line require-yield
  async *sync(): AsyncIterable<RawRecord> {
    if (next) throw next();
  },
  normalize: (raw: RawRecord) => ({ source_object_id: raw.externalId }),
  strongKeys: () => ({}),
  execute: async () => ({ ok: true }),
};

let pool: typeof import("../db.js").pool;
const creds: string[] = [];

async function connection(status: string, lastSynced: string | null, provider = "pa-poll", userId = TEST_USER): Promise<string> {
  // An item id of its own, so one user can hold several credentials of the one fake provider.
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, status, external_item_id) values ($1, $2, 'static_token', 'active', gen_random_uuid()::text) returning id`,
    [userId, provider],
  );
  creds.push(cred.rows[0].id as string);
  const r = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, last_synced_at)
     values ($1, $2, 'finance', $3, $4, ${lastSynced === null ? "null" : lastSynced}) returning id`,
    [userId, cred.rows[0].id, provider, status],
  );
  return r.rows[0].id as string;
}

const rowOf = async (id: string) =>
  (await pool.query(`select status, activated_at, (activated_at between now() - interval '1 minute' and now()) as stamped_now from connectors where id = $1`, [id])).rows[0];

function routeCtx(): RouteContext {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.headers = { host: "127.0.0.1:8787" };
  const res = { headersSent: false, statusCode: 0, writeHead: () => res, setHeader: () => {}, end: () => {} } as unknown as ServerResponse;
  return { req, res, params: {}, query: new URLSearchParams() };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  const { registerConnector } = await import("../sync/index.js");
  registerConnector(fakePoll);
  await pool.query(`insert into users (id, label) values ($1, 'person-acts-db-test') on conflict (id) do nothing`, [TEST_USER]);
});

afterEach(() => {
  next = null;
  vi.useRealTimers();
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from provider_credentials where id = any($1)`, [creds]); // cascades the connectors
  await pool.query(`delete from provider_credentials where provider = 'pa-act' and user_id = $1`, [LOCAL_USER]);
});

describe.skipIf(!HAS_DB)("a retrying connection can be paused (design note 1.9)", () => {
  // Mutation: pause flips only 'active' and 'error' → 409 "cannot pause a syncing connection".
  it("syncing → paused, and a failed run that ends after the pause leaves it paused", async () => {
    const { pauseConnection } = await import("./lifecycle.js");
    const { syncConnection } = await import("../sync/index.js");
    const id = await connection("syncing", "now() - interval '3 hours'");
    expect(await pauseConnection(ctx, id)).toEqual({ connectionId: id, status: "paused" });
    expect((await rowOf(id)).status).toBe("paused");
    next = () => new RetryableError("pa-poll: bridge returned 503");
    await syncConnection(id, { sleep: async () => {} });
    expect((await rowOf(id)).status).toBe("paused");
  });
});

describe.skipIf(!HAS_DB)("the person's acts stamp activated_at (migration 0027)", () => {
  // Mutation: resume does not stamp activated_at → a connection paused for hours reads overdue at once.
  it("a resume stamps it on the database's clock", async () => {
    const { pauseConnection, resumeConnection } = await import("./lifecycle.js");
    const id = await connection("active", "now() - interval '30 hours'");
    await pauseConnection(ctx, id);
    expect((await rowOf(id)).activated_at).toBeNull(); // a pause is not an activation
    await resumeConnection(ctx, id);
    const r = await rowOf(id);
    expect(r.status).toBe("active");
    expect(r.stamped_now).toBe(true);
  });

  it("a resume that is refused stamps nothing", async () => {
    const { resumeConnection, ConflictError } = await import("./lifecycle.js");
    const id = await connection("active", "now() - interval '1 hour'");
    await expect(resumeConnection(ctx, id)).rejects.toBeInstanceOf(ConflictError);
    expect((await rowOf(id)).activated_at).toBeNull();
  });

  // Mutation: postConnector's upsert does not stamp activated_at on the conflict branch.
  it("re-adding a connection that exists (a reconnect) stamps it; the first add does not", async () => {
    const { postConnector } = await import("../rest/admin.js");
    const cred = await pool.query(`insert into provider_credentials (user_id, provider, custody, status) values ($1, 'pa-act', 'static_token', 'active') returning id`, [LOCAL_USER]);
    const credentialId = cred.rows[0].id as string;
    await postConnector(routeCtx(), { credentialId, sector: "finance" });
    const id = (await pool.query(`select id from connectors where credential_id = $1`, [credentialId])).rows[0].id as string;
    expect((await rowOf(id)).activated_at).toBeNull();
    await pool.query(`update connectors set status = 'error', last_error = 'invented failure' where id = $1`, [id]);
    await postConnector(routeCtx(), { credentialId, sector: "finance" });
    const r = await rowOf(id);
    expect(r.status).toBe("active");
    expect(r.stamped_now).toBe(true);
  });
});

describe.skipIf(!HAS_DB)("freshness is judged on the database's clock (design note 1.7)", () => {
  // The process clock runs three days ahead of the database's. A poll connection that synced a minute ago by the
  // database's clock is fresh. Judged on the process clock it would read "scheduled sync overdue by several cadences".
  // Mutation: `now() as db_now` left out of a select (or not passed on) → that surface reads stale with the alarm.
  const ahead = () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 3 * 86_400_000));
  };

  it("describe_context", async () => {
    const { describeContext } = await import("./context.js");
    const id = await connection("active", "now() - interval '1 minute'");
    ahead();
    const c = (await describeContext(ctx)).connections.find((x) => x.connection_id === id)!;
    expect(c.freshness.state).toBe("ok");
    expect(c.freshness.error).toBeNull();
  });

  it("the Console's list (GET /api/connectors) and its detail", async () => {
    const { listConnectorsEnriched, getConnectionDetail } = await import("./lifecycle.js");
    const id = await connection("active", "now() - interval '1 minute'");
    ahead();
    expect((await listConnectorsEnriched(ctx)).find((x) => x.connectionId === id)!.freshness.state).toBe("ok");
    expect((await getConnectionDetail(ctx, id)).freshness.state).toBe("ok");
  });

  it("fetch_live's connections after the sync", async () => {
    const { fetchLive } = await import("./context.js");
    // fetch_live syncs every active finance connection of the user: here, only this one.
    await pool.query(`update connectors set status = 'paused' where user_id = $1 and provider = 'pa-poll'`, [TEST_USER]);
    const id = await connection("active", "now() - interval '1 minute'");
    ahead();
    const out = await fetchLive(ctx, "finance");
    if (out.mode !== "sync") throw new Error("expected a sync answer");
    expect(out.connections.find((x) => x.connection_id === id)!.freshness.state).toBe("ok");
  });

  it("the same reads on the database's clock still see a real overdue connection", async () => {
    const { describeContext } = await import("./context.js");
    const id = await connection("active", "now() - interval '30 hours'");
    const c = (await describeContext(ctx)).connections.find((x) => x.connection_id === id)!;
    expect(c.freshness.state).toBe("stale");
    expect(c.freshness.error).not.toBeNull();
  });
});

describe.skipIf(!HAS_DB)("a reconnect that is held keeps the person's word (F2, after the reviews)", () => {
  // Mutation: the calm after the act covers a row that the act left refused and unpolled.
  it("re-adding an app password while the other Google path reads the sector: still needs the person, and no run follows", async () => {
    const { registerConnectors } = await import("../bootstrap.js");
    registerConnectors(); // the real gmail and google policies decide the hold
    const { postConnector } = await import("../rest/admin.js");
    const { describeContext } = await import("./context.js");
    const { pollable } = await import("../sync/scheduler.js");
    const local: AuthContext = { userId: LOCAL_USER, agentId: "person-acts-test", grantedSectors: new Set(ALL_SECTORS) };
    const g = await pool.query(`insert into provider_credentials (user_id, provider, custody, status, external_item_id) values ($1, 'google', 'first_party', 'active', $2) returning id`, [LOCAL_USER, randomUUID()]);
    creds.push(g.rows[0].id as string);
    await pool.query(`insert into connectors (user_id, credential_id, sector, provider, status, last_synced_at) values ($1, $2, 'mail', 'google', 'active', now())`, [LOCAL_USER, g.rows[0].id]);
    const m = await pool.query(`insert into provider_credentials (user_id, provider, custody, status, external_item_id) values ($1, 'gmail', 'static_token', 'active', $2) returning id`, [LOCAL_USER, randomUUID()]);
    creds.push(m.rows[0].id as string);
    const id = (
      await pool.query(
        `insert into connectors (user_id, credential_id, sector, provider, status, last_synced_at, last_error, last_error_at, failing_since, refused_at, needs_person)
         values ($1, $2, 'mail', 'gmail', 'error', now() - interval '1 hour', 'invented refusal', now() - interval '10 minutes', now() - interval '10 minutes', now() - interval '10 minutes', true) returning id`,
        [LOCAL_USER, m.rows[0].id],
      )
    ).rows[0].id as string;
    await postConnector(routeCtx(), { credentialId: m.rows[0].id, sector: "mail" }); // held: the other path reads mail
    const row = (await pool.query(`select status, refused_at, activated_at from connectors where id = $1`, [id])).rows[0];
    expect([row.status, row.refused_at !== null, row.activated_at !== null, pollable(row)]).toEqual(["error", true, true, false]);
    const c = (await describeContext(local)).connections.find((x) => x.connection_id === id)!;
    expect([c.freshness.error?.needs_person, c.health_word]).toEqual([true, "needs_person"]);
  });
});
