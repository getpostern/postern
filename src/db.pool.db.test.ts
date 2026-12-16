// The pool keeps a connection WARM (perf audit 2026-08-14, finding sql-2).
//
// Before this, `src/db.ts` built the pool with `idleTimeoutMillis: 10_000` and no `min`, so pg-pool
// reaped the last idle client ten seconds after it was released. Nothing this gateway does keeps a
// connection inside that window — the Console's freshness poll is 15 s, the sync scheduler's scan is
// 60 s — so an agent read arriving after any quiet moment paid a fresh TCP connect + a SCRAM-SHA-256
// handshake + a backend fork before its SQL was even planned: measured 2.6-4 ms of setup in front of
// a 0.33 ms cached query, the largest single term in a local or tailnet agent's read.
//
// TWO CELLS WITH DIFFERENT JOBS, split so neither has to do the other's badly.
//   • MECHANISM (DB-gated). `min` is what fixes this, and the cell isolates it: two pools built from
//     the SAME options, differing ONLY in `min`, with `idleTimeoutMillis` overridden to 500 ms so the
//     reaper's verdict lands in about a second. The min:0 pool must lose its client and pay a second
//     connect; the min:1 pool must keep the very same backend. Varying one knob is the whole point —
//     an earlier version idled for 11.5 s against the pre-fix option SET, which cost every test:db run
//     eleven seconds and still could not say WHICH knob was responsible.
//   • VALUES (DB-free, so a plain `npm test` pays it too). The shipped numbers, asserted through
//     `pool.options` — the LIVE pool's own view — not merely the exported constant. The constant is
//     checked to agree with it, which is what stops a divergent override at the construction site
//     from passing a test that only ever read the constant. This cell also covers what the mechanism
//     cell deliberately overrides: the real 5-minute idle timeout, and `keepAlive`, which no
//     black-box timing test can observe.
//
// The mechanism cell builds its own pools and `end()`s them, so it can never strand a connection for
// another suite; it never queries through the process-wide pool.

import { describe, it, expect } from "vitest";
import pg from "pg";
import { POOL_TUNING, pool } from "./db.js";

const HAS_DB = !!process.env.DATABASE_URL;

/** Short enough to keep the cell ~1 s; long enough that a warm query cannot race the reaper. */
const REAP_MS = 500;
const IDLE_GAP_MS = 1_500;

interface Watched {
  pool: pg.Pool;
  connects: number;
  removes: number;
}

function watch(options: pg.PoolConfig): Watched {
  const w: Watched = {
    pool: new pg.Pool({ connectionString: process.env.DATABASE_URL, ...options }),
    connects: 0,
    removes: 0,
  };
  w.pool.on("connect", () => w.connects++);
  w.pool.on("remove", () => w.removes++);
  w.pool.on("error", () => {}); // a reaped client can emit async; never crash the worker
  return w;
}

/** The backend serving this query — an identical pid across an idle gap means the SAME connection. */
async function backendPid(p: pg.Pool): Promise<number> {
  const r = await p.query<{ pid: number }>("select pg_backend_pid() as pid");
  return Number(r.rows[0].pid);
}

describe("db pool tuning (perf audit sql-2)", () => {
  it("the LIVE pool is built with the values that keep a connection warm", () => {
    // Asserted on pool.options, which is what pg-pool actually resolved — a `new pg.Pool({...})` at
    // the construction site that overrode any of this would show up HERE, where a test that only read
    // POOL_TUNING would sail past it.
    expect(pool.options.min ?? 0).toBeGreaterThanOrEqual(1);
    // Clients ABOVE min are still reaped, and must outlive the cadences this box generates by itself
    // — the Console's 15 s freshness poll and the 60 s sync scan — or connections get rebuilt for no
    // reason. (The mechanism cell overrides this to 500 ms; the shipped value is checked only here.)
    expect(pool.options.idleTimeoutMillis ?? 0).toBeGreaterThan(60_000);
    // A socket now held for minutes-to-forever can be dropped silently by a NAT/conntrack/Docker idle
    // timer; without keepalive probes the next query blocks on TCP retransmits instead of failing.
    expect(pool.options.keepAlive).toBe(true);
    // awaitDbReady's fail-fast-per-attempt behaviour depends on the connect wait staying bounded.
    expect(pool.options.connectionTimeoutMillis ?? 0).toBeGreaterThan(0);
    // …and the exported tuning is the thing that produced them, not a decorative parallel copy.
    expect(pool.options.min).toBe(POOL_TUNING.min);
    expect(pool.options.idleTimeoutMillis).toBe(POOL_TUNING.idleTimeoutMillis);
    expect(pool.options.keepAlive).toBe(POOL_TUNING.keepAlive);
    expect(pool.options.connectionTimeoutMillis).toBe(POOL_TUNING.connectionTimeoutMillis);
  });

  it.skipIf(!HAS_DB)(
    "`min` is what saves the last connection: same options, min 1 keeps its backend where min 0 loses it",
    async () => {
      const shared = { ...POOL_TUNING, idleTimeoutMillis: REAP_MS };
      const kept = watch({ ...shared, min: 1 });
      const reaped = watch({ ...shared, min: 0 });
      try {
        const keptPid = await backendPid(kept.pool);
        await backendPid(reaped.pool);
        expect(kept.connects).toBe(1);
        expect(reaped.connects).toBe(1);
        expect(kept.pool.totalCount).toBe(1);
        expect(reaped.pool.totalCount).toBe(1);

        await new Promise((r) => setTimeout(r, IDLE_GAP_MS));

        // min 0 — pg-pool's `_isAboveMin()` is `_clients.length > min`, true for every client, so the
        // idle timer fires and the connection is gone. This is the state the gateway shipped in.
        expect(reaped.removes).toBeGreaterThanOrEqual(1);
        expect(reaped.pool.totalCount).toBe(0);

        // min 1 — the guard is false for the last client, so no timer is ever armed.
        expect(kept.removes).toBe(0);
        expect(kept.pool.totalCount).toBe(1);

        // The difference the user pays for: one pool reuses its backend, the other buys a new one.
        expect(await backendPid(kept.pool)).toBe(keptPid);
        expect(kept.connects).toBe(1);
        await backendPid(reaped.pool);
        expect(reaped.connects).toBe(2);
      } finally {
        await Promise.all([kept.pool.end(), reaped.pool.end()]);
      }
    },
    IDLE_GAP_MS + 30_000,
  );
});
