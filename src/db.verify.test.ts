// A session that cannot be put on UTC is not used (src/db.ts, verifyOnUtc; review point 7). The pool's verify step
// runs `SET TIME ZONE 'UTC'` on each new session before its first query; when that fails, the query that waited
// for the session fails too, and nothing runs on a session in another zone. pg-pool with a fake client, no DB.
//
// MUTATION: let verifyOnUtc call done() also when the SET failed → red.

import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import pg from "pg";
import { SESSION_ON_UTC, pool, verifyOnUtc } from "./db.js";

type Cb = (err: Error | null, res?: { rows: unknown[] }) => void;

/** A client whose SET of the zone fails; every query it receives is recorded. */
function failingSetClient(log: string[]) {
  return class extends EventEmitter {
    connect(cb?: (err: Error | null) => void) {
      setImmediate(() => cb?.(null));
      return cb ? undefined : Promise.resolve();
    }
    query(text: string | { text: string }, values?: unknown, cb?: Cb) {
      const sql = typeof text === "string" ? text : text.text;
      const done = (typeof values === "function" ? values : cb) as Cb | undefined;
      log.push(sql);
      const err = sql === SESSION_ON_UTC ? new Error("invented: the zone cannot be set") : null;
      const res = { rows: [{ ok: 1 }] };
      if (done) return void setImmediate(() => (err ? done(err) : done(null, res)));
      return err ? Promise.reject(err) : Promise.resolve(res);
    }
    end(cb?: () => void) {
      setImmediate(() => cb?.());
      return cb ? undefined : Promise.resolve();
    }
  };
}

describe("the pool's verify step", () => {
  it("is the one the process-wide pool uses", () => {
    expect((pool as unknown as { options: { verify?: unknown } }).options.verify).toBe(verifyOnUtc);
  });

  it("does not use a session whose zone could not be set: the waiting query fails, and never runs", async () => {
    const log: string[] = [];
    const p = new pg.Pool({ Client: failingSetClient(log), verify: verifyOnUtc } as unknown as pg.PoolConfig);
    try {
      await expect(p.query("select 1")).rejects.toThrow(/zone cannot be set/);
      expect(log).toEqual([SESSION_ON_UTC]);
    } finally {
      await p.end().catch(() => {});
    }
  });
});
