// What a failed sync records is what describe_context serves (small-debts item 3, review B3), against a
// real Postgres. Gated on DATABASE_URL (a *_test database). A driver's message thrown inside a sync is
// recorded as the fixed sentence; a connector's own sentence is recorded as it is. All data is invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Connector, RawRecord, SyncContext, SyncPolicy } from "../connectors/types.js";
import type { AuthContext } from "../auth/index.js";

const HAS_DB = !!process.env.DATABASE_URL;
const SEED_USER = "00000000-0000-0000-0000-000000000001";
const CTX: AuthContext = { userId: SEED_USER, agentId: "agent-test", grantedSectors: new Set(["health"]) };
const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 21600, freshnessToleranceSec: 21600, supportsIncremental: true };
const DRIVER = "connect ECONNREFUSED db-7.internal.invalid:6543 (postgres://pci:invented-pass@db-7.internal.invalid/pci)";

let next: () => unknown = () => new Error(DRIVER);
const fakeWhoop: Connector = {
  provider: "whoop",
  sector: "health",
  objectType: "sleep",
  policy: POLL,
  actions: [],
  async *sync(_ctx: SyncContext): AsyncIterable<RawRecord> {
    throw next();
    yield* []; // unreachable: a generator that fails before it reads
  },
  normalize: (raw: RawRecord) => ({ source_object_id: raw.externalId }),
  strongKeys: () => ({}),
  execute: async () => ({ ok: true }),
};

let pool: typeof import("../db.js").pool;
let credentialId: string;
let connectionId: string;
beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  (await import("./index.js")).registerConnector(fakeWhoop);
  const cred = await pool.query(`insert into provider_credentials (user_id, provider, custody) values ($1, 'whoop', 'static_token') returning id`, [SEED_USER]);
  credentialId = cred.rows[0].id as string;
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'health', 'whoop', 'active') returning id`,
    [SEED_USER, credentialId],
  );
  connectionId = conn.rows[0].id as string;
});
afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
  await pool.end();
});

async function served(): Promise<string | undefined> {
  const { describeContext } = await import("../core/context.js");
  const out = await describeContext(CTX);
  return out.connections.find((c) => c.connection_id === connectionId)?.freshness.error?.message;
}

describe.skipIf(!HAS_DB)("a sync records a sentence for the person, or the fixed sentence", () => {
  // Mutation: the runner records the thrown message as it is → the host and the password reach the row.
  it("a driver's message: the row and describe_context hold the fixed sentence, never the host", async () => {
    const { syncConnection } = await import("./index.js");
    const { INTERNAL_ERROR_MESSAGE } = await import("../core/errors.js");
    // No `code`: terminal, so the row is 'error' and describe_context serves its message (a coded
    // network failure is transient, and 'syncing' serves no message: item 2's third finding).
    next = () => new Error(DRIVER);
    const res = await syncConnection(connectionId, { attempts: 1 });
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE);
    const row = (await pool.query(`select last_error from connectors where id = $1`, [connectionId])).rows[0];
    expect(row.last_error).toBe(INTERNAL_ERROR_MESSAGE);
    expect(await served()).toBe(INTERNAL_ERROR_MESSAGE);
    expect(JSON.stringify(row)).not.toContain("db-7.internal.invalid");
  });

  it("a connector's own sentence is recorded and served as it is", async () => {
    const { syncConnection } = await import("./index.js");
    next = () => new Error("whoop: /v2/recovery returned 401");
    await syncConnection(connectionId, { attempts: 1 });
    expect(await served()).toBe("whoop: /v2/recovery returned 401");
  });
});
