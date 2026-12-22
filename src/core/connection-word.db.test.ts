// describe_context serves each connection's one health word (ADR 0047 decision 1), against a real Postgres
// (gated on DATABASE_URL, a *_test database): the same word, from the same function, that a health wake-up tells.
// The full table of words is pure (src/core/health-word.test.ts); this shows the rows reach it. Invented data.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import type { Connector, RawRecord } from "../connectors/types.js";
import { ALL_SECTORS, type AuthContext } from "../auth/index.js";

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-0000000049c1";
const ctx: AuthContext = { userId: TEST_USER, agentId: "connection-word-test", grantedSectors: new Set(ALL_SECTORS) };

const fakePoll: Connector = {
  provider: "cw-poll",
  sector: "mail",
  objectType: "message",
  policy: { mode: "poll", defaultIntervalSec: 600, freshnessToleranceSec: 600, supportsIncremental: true },
  actions: [],
  // eslint-disable-next-line require-yield
  async *sync(): AsyncIterable<RawRecord> {
    return;
  },
  normalize: (raw: RawRecord) => ({ source_object_id: raw.externalId }),
  strongKeys: () => ({}),
  execute: async () => ({ ok: true }),
};

let pool: typeof import("../db.js").pool;

async function connection(set: string, provider = "cw-poll", itemStatus: string | null = null): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, status, external_item_id, item_status) values ($1, $2, 'static_token', 'active', $3, $4) returning id`,
    [TEST_USER, provider, randomUUID(), itemStatus],
  );
  const r = await pool.query(`insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'mail', $3, 'active') returning id`, [
    TEST_USER,
    cred.rows[0].id,
    provider,
  ]);
  const id = r.rows[0].id as string;
  await pool.query(`update connectors set ${set} where id = $1`, [id]); // a fixed literal of this file, never input
  return id;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  const { registerConnector } = await import("../sync/index.js");
  registerConnector(fakePoll);
  await pool.query(`insert into users (id, label) values ($1, 'connection-word-db-test') on conflict (id) do nothing`, [TEST_USER]);
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from provider_credentials where user_id = $1`, [TEST_USER]);
});

describe.skipIf(!HAS_DB)("describe_context serves the one health word", () => {
  // Mutation: describe_context leaves health_word out, or decides it from the tuple's state word alone.
  it("for each kind of connection, the word its tuple and row decide", async () => {
    const { describeContext } = await import("./context.js");
    const { resumeConnection, pauseConnection } = await import("./lifecycle.js");
    const ids = {
      healthy: await connection(`last_synced_at = now() - interval '1 minute'`),
      late: await connection(`last_synced_at = now() - interval '30 minutes'`),
      overdue: await connection(`last_synced_at = now() - interval '30 hours'`),
      refused: await connection(
        `status = 'error', last_synced_at = now() - interval '3 hours', last_error = 'invented refusal', last_error_at = now(), failing_since = now(), refused_at = now()`,
      ),
      passing: await connection(
        `status = 'syncing', last_synced_at = now() - interval '20 minutes', last_error = 'invented 503', last_error_at = now(), failing_since = now() - interval '10 minutes'`,
      ),
      bank: await connection(`last_synced_at = now() - interval '1 minute'`, "plaid", "action_required"),
      paused: await connection(`last_synced_at = now() - interval '30 hours'`),
      resumed: await connection(`last_synced_at = now() - interval '30 hours'`),
    };
    await pauseConnection(ctx, ids.paused);
    await pauseConnection(ctx, ids.resumed);
    await resumeConnection(ctx, ids.resumed);
    const words = Object.fromEntries((await describeContext(ctx)).connections.map((c) => [c.connection_id, c.health_word]));
    expect(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, words[id]]))).toEqual({
      healthy: "delivering",
      late: "delivering",
      overdue: "stopped",
      refused: "needs_person",
      passing: "delivering",
      bank: "needs_person",
      paused: "paused",
      resumed: "delivering", // the person's act: calm until its first run, not overdue
    });
  });
});
