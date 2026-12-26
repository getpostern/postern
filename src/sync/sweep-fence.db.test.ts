// The sweep fence when two writes fall in ONE millisecond (gated on DATABASE_URL, which the ADR-0015 guard
// forces to a *_test database). All data is invented; the bridge is mocked.
//
// A sweep (reconcileObjectSnapshot) removes the rows a complete read did not see, behind the fence
// `ingested_at < startedAt`: a row written before the read began can be removed, a row written during it
// cannot. Both instants are this process's millisecond clock. On a database next to the gateway (a Unix
// socket, no network) a run can end and the next one begin inside one millisecond, so the clock alone cannot
// tell the earlier run's row from this run's. The clock is frozen here to make that tie certain on every path.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { SimpleFinConnector } from "../connectors/simplefin.js";
import type { RawRecord, SyncContext, SyncPolicy } from "../connectors/types.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-0000000005fe";
const ACCESS_URL = "https://user:secret@bridge.example/simplefin";
const POLL: SyncPolicy = {
  mode: "poll",
  defaultIntervalSec: 3600,
  freshnessToleranceSec: 3600,
  supportsIncremental: true,
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One brokerage account holding the named positions (invented values). */
function bridge(holdingIds: string[]): unknown {
  return {
    errors: [],
    accounts: [
      {
        org: {
          domain: "brokerage.example",
          name: "Example Brokerage",
          "sfin-url": "https://bridge.example/simplefin",
        },
        id: "ACT-fence-1",
        name: "Individual (0000)",
        currency: "USD",
        balance: "300.00",
        "balance-date": 1_780_000_000,
        transactions: [],
        holdings: holdingIds.map((id) => ({
          id,
          created: 1_770_000_000,
          currency: "USD",
          cost_basis: "90.00",
          description: `INVENTED ${id}`,
          market_value: "100.00",
          purchase_price: "9.00",
          shares: "10",
          symbol: id.slice(4, 8).toUpperCase(),
        })),
      },
    ],
  };
}

describe.skipIf(!HAS_DB)("the sweep fence in one millisecond", () => {
  let pool: typeof import("../db.js").pool;
  let secretRef: string;
  const credentials: string[] = [];

  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    const { seal } = await import("../secrets/index.js");
    await pool.query(
      `insert into users (id, label) values ($1, 'sweep-fence-test') on conflict (id) do nothing`,
      [USER],
    );
    secretRef = await seal({ userId: USER, provider: "simplefin", purpose: "access" }, ACCESS_URL);
  });

  afterAll(async () => {
    await pool.query(`delete from provider_credentials where id = any($1)`, [credentials]);
    await pool.query(`delete from secrets where ref = $1`, [secretRef]);
    await pool.query(`delete from users where id = $1`, [USER]);
  });

  async function connection(sector: string, provider: string): Promise<string> {
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, status)
       values ($1, $2, 'static_token', $3, 'active') returning id`,
      [USER, provider, provider === "simplefin" ? secretRef : null],
    );
    credentials.push(cred.rows[0].id as string);
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status, cursor)
       values ($1, $2, $3, $4, 'active', $5) returning id`,
      [USER, cred.rows[0].id, sector, provider, String(Math.floor(Date.now() / 1000) - 3600)],
    );
    return conn.rows[0].id as string;
  }

  async function live(table: string, connectionId: string): Promise<string[]> {
    const r = await pool.query(
      `select source_object_id from ${table} where connection_id = $1 and deleted_at is null order by 1`,
      [connectionId],
    );
    return r.rows.map((x) => x.source_object_id as string);
  }

  // The product case, through the real SimpleFIN connector and the real runner. Red before the fix: the
  // sold position kept its place in the cache, shown as held, until some later sync.
  it("a position the bridge no longer reports is removed, also when the last run wrote it in the same millisecond", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    registerConnector(new SimpleFinConnector());
    const id = await connection("finance", "simplefin");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });

    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(bridge(["HOL-kept-1", "HOL-sold-2"]))),
    ) as unknown as typeof fetch;
    const first = await syncConnection(id, { attempts: 1 });
    expect(first.ok, first.error).toBe(true);
    expect(await live("finance_holdings", id)).toEqual(["HOL-kept-1", "HOL-sold-2"]);

    // The next run, in the same millisecond: the bridge no longer holds HOL-sold-2.
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(bridge(["HOL-kept-1"]))),
    ) as unknown as typeof fetch;
    const second = await syncConnection(id, { attempts: 1 });
    expect(second.ok, second.error).toBe(true);
    expect(await live("finance_holdings", id)).toEqual(["HOL-kept-1"]);
  });

  // The other half, which must hold on every path: a row THIS run wrote in its fence's millisecond is never
  // removed, also when the live set does not name it (the harshest sweep: an empty one), while the earlier
  // run's row of that same millisecond is. A connector that sweeps takes its fence from sweepFence().
  it("a row this run wrote in its fence's millisecond survives an empty sweep; the earlier run's row does not", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const { reconcileObjectSnapshot } = await import("./runner.js");
    const { sweepFence } = await import("./fence.js");
    const provider = "fake_health_fence_ms";
    let phase: "first" | "second" = "first";
    registerConnector({
      provider,
      sector: "health",
      objectType: "health_sample",
      policy: POLL,
      actions: [],
      async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
        const startedAt = sweepFence();
        if (phase === "first") {
          yield { externalId: "hs-seen", raw: { bpm: 1 } };
          yield { externalId: "hs-gone", raw: { bpm: 2 } };
          return;
        }
        yield { externalId: "hs-seen", raw: { bpm: 3 } };
        await reconcileObjectSnapshot(
          ctx.connectionId,
          "health",
          "health_sample",
          new Set<string>(),
          startedAt,
        );
      },
      normalize(raw: RawRecord): Record<string, unknown> {
        return {
          source_object_id: raw.externalId,
          metric_type: "heart_rate",
          value: (raw.raw as { bpm: number }).bpm,
          unit: "count/min",
          window_start: new Date("2026-08-14T00:00:00Z"),
        };
      },
      strongKeys: () => ({}),
      execute: async () => ({ ok: true }),
    });
    const id = await connection("health", provider);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });

    const first = await syncConnection(id, { attempts: 1 });
    expect(first.ok, first.error).toBe(true);
    phase = "second";
    const second = await syncConnection(id, { attempts: 1 });
    expect(second.ok, second.error).toBe(true);

    const r = await pool.query(
      `select source_object_id, value from health_samples where connection_id = $1 and deleted_at is null`,
      [id],
    );
    expect(r.rows.map((x) => x.source_object_id)).toEqual(["hs-seen"]);
    expect(Number(r.rows[0].value)).toBe(3); // this run's version
  });
});
