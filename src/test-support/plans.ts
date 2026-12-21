// Test-only: what the record's statements EXAMINE, whatever plan the planner picks. Shared by the read's
// tests (src/core/changes.db.test.ts) and the count's (src/core/changes.count.db.test.ts), so that both
// properties are held by the same instrument: the cost of a call, and the entries it examines, depend only on
// the caller's own readable entries. Imported ONLY from *.test.ts files. The pool is passed in, because the
// database tests import it lazily (they run only against a *_test database).

import { vi } from "vitest";
import type pg from "pg";

/** A statement as the code sent it, with the session statements it sent before it on that connection. */
export type Sent = [sql: string, values: unknown[], prelude: string[]];

/**
 * Run `call` while recording every statement it sends that `pick` accepts — of its LAST connection only:
 * each read takes one connection, and a test may read again while another session on the shared test
 * server holds the gate, so the statements of an earlier try are dropped, not summed. With each statement
 * come the `begin` and `set local` statements sent before it, so a replay explains it under the same
 * settings it ran with, and under no others. `pool.query` (which takes its connection by callback) is
 * recorded the same way.
 */
export async function capturing<T>(pool: pg.Pool, call: () => Promise<T>, pick: (sql: string) => boolean): Promise<{ out: T; sent: Sent[] }> {
  const realConnect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  const sent: Sent[] = [];
  const wrapped = async (): Promise<pg.PoolClient> => {
    sent.length = 0;
    const prelude: string[] = [];
    const client = await realConnect();
    const realQuery = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    (client as unknown as { query: unknown }).query = (...a: unknown[]) => {
      if (typeof a[0] === "string") {
        if (/^\s*begin\b|\bset local\b/i.test(a[0])) prelude.push(a[0]);
        else if (pick(a[0])) sent.push([a[0], Array.isArray(a[1]) ? (a[1] as unknown[]) : [], [...prelude]]);
      }
      return realQuery(...a);
    };
    const realRelease = client.release.bind(client);
    client.release = (e?: Error | boolean) => {
      (client as unknown as { query: unknown }).query = realQuery;
      return realRelease(e);
    };
    return client;
  };
  type Cb = (err: Error | undefined, client?: pg.PoolClient, done?: (e?: Error | boolean) => void) => void;
  const spy = vi.spyOn(pool, "connect").mockImplementation(((cb?: Cb) => {
    const p = wrapped();
    if (typeof cb === "function") {
      p.then((c) => cb(undefined, c, (e) => c.release(e)), (e: Error) => cb(e));
      return undefined;
    }
    return p;
  }) as unknown as typeof pool.connect);
  try {
    return { out: await call(), sent };
  } finally {
    spy.mockRestore();
  }
}

/**
 * What a statement CAN touch, whatever plan the planner picks: each statement is replayed under its own
 * settings three times, as sent and with its joins forced each way (no nested loop; nested loop only).
 * `most`: the most entries any of those plans examined (summed over the statements). `conds`: the index
 * condition of every scan of change_log in every plan ("" for a scan with none).
 */
export async function examinedEveryPlan(pool: pg.Pool, sent: Sent[]): Promise<{ most: number; conds: string[] }> {
  const ways = ["", "set local enable_nestloop = off", "set local enable_mergejoin = off; set local enable_hashjoin = off"];
  const conds: string[] = [];
  let most = 0;
  for (const [sql, values, prelude] of sent) {
    let top = 0;
    for (const way of ways) {
      let n = 0;
      const walk = (node: Record<string, unknown>): void => {
        if (node["Relation Name"] === "change_log") {
          n += Number(node["Actual Rows"] ?? 0) * Number(node["Actual Loops"] ?? 1);
          conds.push(String(node["Index Cond"] ?? ""));
        }
        for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
      };
      const client = await pool.connect();
      try {
        if (prelude.length === 0) await client.query("begin");
        for (const p of prelude) await client.query(p);
        if (way) await client.query(way);
        walk((await client.query(`explain (analyze, format json) ${sql}`, values)).rows[0]["QUERY PLAN"][0].Plan);
      } finally {
        await client.query("rollback").catch(() => {});
        client.release();
      }
      top = Math.max(top, n);
    }
    most += top;
  }
  return { most, conds };
}
