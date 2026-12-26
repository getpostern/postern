// DB round-trip — gated on DATABASE_URL so CI stays green without Postgres. Proves the engine
// end to end against a real domain table: a registered fake connector yielding 3 records lands
// 3 rows, advances connectors.cursor to the last record's cursor, stamps last_synced_at, and is
// idempotent (a second run with the same source_object_ids keeps exactly 3 rows). A second suite
// proves the tombstone path (ADR 0004): stamp, no-op re-delivery, no ghost rows, resurrection.
//
// The last suite is the perf-ingest-batching witness: it COUNTS the statements a 500-record page
// costs (the audit's own witness for finding sync-1), and injects a failure mid-page to prove where
// durability now ends — everything up to the last flush is on disk, nothing past it is, the cursor
// never leads the rows, and a re-run converges with no loss and no duplicate.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Connector, RawRecord, SyncContext, SyncPolicy } from "../connectors/types.js";

const HAS_DB = !!process.env.DATABASE_URL;
const SEED_USER = "00000000-0000-0000-0000-000000000001";

// Both suites share the module-level pool — close it ONCE, after every describe's afterAll ran.
afterAll(async () => {
  if (!HAS_DB) return;
  const { pool } = await import("../db.js");
  await pool.end();
});

const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 3600, freshnessToleranceSec: 3600, supportsIncremental: true };

/** Fake finance connector: yields N transactions, each carrying an incremental cursor. */
function fakeFinanceConnector(records: RawRecord[]): Connector {
  return {
    provider: "fake_finance_db",
    sector: "finance",
    objectType: "transaction",
    policy: POLL,
    actions: [],
    async *sync(_ctx: SyncContext): AsyncIterable<RawRecord> {
      for (const r of records) yield r;
    },
    normalize(raw: RawRecord): Record<string, unknown> {
      const r = raw.raw as { amount: number; description: string };
      return { source_object_id: raw.externalId, amount: r.amount, description: r.description };
    },
    strongKeys() {
      return {};
    },
    async execute() {
      return { ok: true };
    },
  };
}

describe.skipIf(!HAS_DB)("sync-runner DB round-trip", () => {
  let connectionId: string;
  let credentialId: string;

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    // One credential (no secret_ref -> ctx.secret stays null, vault untouched) + one connector row.
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody)
       values ($1, 'fake_finance_db', 'static_token') returning id`,
      [SEED_USER],
    );
    credentialId = cred.rows[0].id as string;
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'finance', 'fake_finance_db', 'active') returning id`,
      [SEED_USER, credentialId],
    );
    connectionId = conn.rows[0].id as string;
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    // FK cascade from connectors -> finance_transactions and credential -> connectors handles cleanup.
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
  });

  it("upserts 3 rows, advances the cursor to the 3rd record, and is idempotent on re-run", async () => {
    const { pool } = await import("../db.js");
    const { registerConnector, syncConnection } = await import("./index.js");

    const records: RawRecord[] = [
      { externalId: "ftx-1", raw: { amount: -10, description: "coffee" }, cursor: "cur-1" },
      { externalId: "ftx-2", raw: { amount: -20, description: "lunch" }, cursor: "cur-2" },
      { externalId: "ftx-3", raw: { amount: 100, description: "refund" }, cursor: "cur-3" },
    ];
    registerConnector(fakeFinanceConnector(records));

    // First run.
    const res1 = await syncConnection(connectionId);
    expect(res1.ok).toBe(true);
    expect(res1.upserted).toBe(3);
    expect(res1.newCursor).toBe("cur-3");

    const count1 = await pool.query(
      `select count(*)::int as n from finance_transactions where connection_id = $1`,
      [connectionId],
    );
    expect(count1.rows[0].n).toBe(3);

    const conn1 = await pool.query(
      `select cursor, last_synced_at, status from connectors where id = $1`,
      [connectionId],
    );
    expect(conn1.rows[0].cursor).toBe("cur-3");
    expect(conn1.rows[0].last_synced_at).not.toBeNull();
    expect(conn1.rows[0].status).toBe("active");

    // A normalized column landed; raw is stored; no derived data.
    const sample = await pool.query(
      `select amount, description, raw from finance_transactions where connection_id = $1 and source_object_id = 'ftx-1'`,
      [connectionId],
    );
    expect(Number(sample.rows[0].amount)).toBe(-10);
    expect(sample.rows[0].description).toBe("coffee");
    expect(sample.rows[0].raw).toEqual({ amount: -10, description: "coffee" });

    // Second run with the same source_object_ids -> still exactly 3 rows (idempotent upsert).
    const res2 = await syncConnection(connectionId);
    expect(res2.ok).toBe(true);
    expect(res2.upserted).toBe(3);
    expect(res2.deleted).toBe(0); // live-only stream: nothing tombstoned

    const count2 = await pool.query(
      `select count(*)::int as n from finance_transactions where connection_id = $1`,
      [connectionId],
    );
    expect(count2.rows[0].n).toBe(3);
  });
});

describe.skipIf(!HAS_DB)("sync-runner tombstones (DB round-trip)", () => {
  let connectionId: string;
  let credentialId: string;
  // The connector iterates this array at sync() time, so each phase swaps its contents in place.
  const records: RawRecord[] = [];

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    const { registerConnector } = await import("./index.js");
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody)
       values ($1, 'fake_finance_tomb', 'static_token') returning id`,
      [SEED_USER],
    );
    credentialId = cred.rows[0].id as string;
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'finance', 'fake_finance_tomb', 'active') returning id`,
      [SEED_USER, credentialId],
    );
    connectionId = conn.rows[0].id as string;
    registerConnector({ ...fakeFinanceConnector(records), provider: "fake_finance_tomb" });
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
  });

  it("tombstones, preserves the row + timestamp, never ghosts, and resurrects on a live re-sighting", async () => {
    const { pool } = await import("../db.js");
    const { syncConnection } = await import("./index.js");

    // Phase 1 — seed two LIVE rows; both land with deleted_at null.
    records.splice(0, records.length,
      { externalId: "tomb-1", raw: { amount: -10, description: "coffee" }, cursor: "tcur-1" },
      { externalId: "tomb-2", raw: { amount: -20, description: "lunch" }, cursor: "tcur-2" },
    );
    const seed = await syncConnection(connectionId);
    expect(seed.ok).toBe(true);
    expect(seed.upserted).toBe(2);
    expect(seed.deleted).toBe(0);
    const live = await pool.query(
      `select count(*)::int as n from finance_transactions where connection_id = $1 and deleted_at is null`,
      [connectionId],
    );
    expect(live.rows[0].n).toBe(2);

    const before = await pool.query(
      `select amount, description, raw from finance_transactions where connection_id = $1 and source_object_id = 'tomb-1'`,
      [connectionId],
    );

    // Phase 2 — a deletion record stamps deleted_at; normalized columns AND raw are untouched;
    // the cursor advances even though ONLY the deletion record carried it.
    records.splice(0, records.length, { externalId: "tomb-1", raw: { transaction_id: "tomb-1" }, deleted: true, cursor: "tcur-3" });
    const del = await syncConnection(connectionId);
    expect(del.ok).toBe(true);
    expect(del.upserted).toBe(0);
    expect(del.deleted).toBe(1);
    expect(del.newCursor).toBe("tcur-3");

    const after = await pool.query(
      `select amount, description, raw, deleted_at from finance_transactions where connection_id = $1 and source_object_id = 'tomb-1'`,
      [connectionId],
    );
    expect(after.rows[0].deleted_at).not.toBeNull();
    expect(after.rows[0].amount).toEqual(before.rows[0].amount); // byte-for-byte: the tombstone
    expect(after.rows[0].description).toEqual(before.rows[0].description); // is a stamp, not a write
    expect(after.rows[0].raw).toEqual(before.rows[0].raw);
    const cur = await pool.query(`select cursor from connectors where id = $1`, [connectionId]);
    expect(cur.rows[0].cursor).toBe("tcur-3");

    // The sibling live row is untouched.
    const sibling = await pool.query(
      `select deleted_at from finance_transactions where connection_id = $1 and source_object_id = 'tomb-2'`,
      [connectionId],
    );
    expect(sibling.rows[0].deleted_at).toBeNull();

    // Phase 3 — re-delivered deletion: no-op (not counted), ORIGINAL timestamp preserved.
    const stamped = after.rows[0].deleted_at as Date;
    const redel = await syncConnection(connectionId);
    expect(redel.ok).toBe(true);
    expect(redel.deleted).toBe(0);
    const still = await pool.query(
      `select deleted_at from finance_transactions where connection_id = $1 and source_object_id = 'tomb-1'`,
      [connectionId],
    );
    expect((still.rows[0].deleted_at as Date).getTime()).toBe(stamped.getTime());

    // Phase 4 — a deletion record for a NEVER-synced id: no ghost row, not counted.
    records.splice(0, records.length, { externalId: "tomb-ghost", raw: {}, deleted: true });
    const ghost = await syncConnection(connectionId);
    expect(ghost.ok).toBe(true);
    expect(ghost.deleted).toBe(0);
    const ghostCount = await pool.query(
      `select count(*)::int as n from finance_transactions where connection_id = $1 and source_object_id = 'tomb-ghost'`,
      [connectionId],
    );
    expect(ghostCount.rows[0].n).toBe(0);

    // Phase 5 — the source re-presents tomb-1 LIVE: the upsert clears deleted_at (resurrection).
    records.splice(0, records.length, { externalId: "tomb-1", raw: { amount: -10, description: "coffee" }, cursor: "tcur-4" });
    const back = await syncConnection(connectionId);
    expect(back.ok).toBe(true);
    expect(back.upserted).toBe(1);
    const revived = await pool.query(
      `select deleted_at from finance_transactions where connection_id = $1 and source_object_id = 'tomb-1'`,
      [connectionId],
    );
    expect(revived.rows[0].deleted_at).toBeNull();
  });
});

// ── #41 item 2: the status-guard class. Every runner status writer carries markError's
// `status not in ('paused','revoked')` guard — a slow sync/batch landing AFTER an operator
// pause/revoke must never resurrect the row (the operator verb wins). One db status-precedence
// test per writer, mirroring the existing markError guard test (bootstrap.test.ts). ──────────────
describe.skipIf(!HAS_DB)("status-guard class (#41): sync writers never flip a paused/revoked row", () => {
  const seededCreds: string[] = [];

  /** One credential (no secret_ref — vault untouched) + one active finance connector row. */
  async function seedConn(provider: string): Promise<string> {
    const { pool } = await import("../db.js");
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody)
       values ($1, $2, 'static_token') returning id`,
      [SEED_USER, provider],
    );
    seededCreds.push(cred.rows[0].id as string);
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'finance', $3, 'active') returning id`,
      [SEED_USER, cred.rows[0].id, provider],
    );
    return conn.rows[0].id as string;
  }

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = any($1)`, [seededCreds]);
  });

  const rowOf = async (id: string) => {
    const { pool } = await import("../db.js");
    const r = await pool.query(
      `select status, last_error, last_synced_at from connectors where id = $1`,
      [id],
    );
    return r.rows[0] as { status: string; last_error: string | null; last_synced_at: Date | null };
  };

  /** Flip the row's status mid-flight — the operator verb landing during a slow sync/batch. */
  async function operatorFlip(connectionId: string, to: "paused" | "revoked"): Promise<void> {
    const { pool } = await import("../db.js");
    await pool.query(`update connectors set status = $2 where id = $1`, [connectionId, to]);
  }

  const normalize = (raw: RawRecord): Record<string, unknown> => {
    const r = raw.raw as { amount: number; description: string };
    return { source_object_id: raw.externalId, amount: r.amount, description: r.description };
  };

  it("syncConnection's success write-back cannot resurrect a pause/revoke that landed mid-sync", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    for (const flipTo of ["paused", "revoked"] as const) {
      const provider = `sg-sync-${flipTo}`;
      const connector: Connector = {
        provider,
        sector: "finance",
        objectType: "transaction",
        policy: POLL,
        actions: [],
        async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
          await operatorFlip(ctx.connectionId, flipTo); // lands while the sync is still streaming
          yield { externalId: `${provider}-1`, raw: { amount: -1, description: "mid-race" } };
        },
        normalize,
        strongKeys: () => ({}),
        execute: async () => ({ ok: true }),
      };
      registerConnector(connector);
      const connectionId = await seedConn(provider);
      const res = await syncConnection(connectionId);
      expect(res.ok).toBe(true); // the sync itself succeeded — only the status write-back is guarded
      const row = await rowOf(connectionId);
      expect(row.status).toBe(flipTo); // the operator verb wins
      expect(row.last_synced_at).toBeNull(); // the whole guarded write was skipped, not half-applied
    }
  });

  it("a RetryableError's markSyncing flips an active row to 'syncing' but never a paused/revoked one", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const { RetryableError } = await import("./errors.js");
    const mk = (provider: string, flipTo?: "paused" | "revoked"): Connector => ({
      provider,
      sector: "finance",
      objectType: "transaction",
      policy: POLL,
      actions: [],
      // eslint-disable-next-line require-yield
      async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
        if (flipTo) await operatorFlip(ctx.connectionId, flipTo);
        throw new RetryableError("transient 503");
      },
      normalize,
      strongKeys: () => ({}),
      execute: async () => ({ ok: true }),
    });

    // Positive control: the guard must not mask the legitimate active → syncing transition.
    // `sleep` is injected (#99): a RetryableError is TRANSIENT, so the runner now retries it inside
    // the run — with the real timer that is ~5s of wall clock, past vitest's default budget. The
    // behaviour under test (which status the write-back lands) is unchanged.
    registerConnector(mk("sg-retry-active"));
    const active = await seedConn("sg-retry-active");
    const res0 = await syncConnection(active, { sleep: async () => {} });
    expect(res0.ok).toBe(false);
    let row = await rowOf(active);
    expect(row.status).toBe("syncing");
    expect(row.last_error).toContain("transient 503");

    for (const flipTo of ["paused", "revoked"] as const) {
      const provider = `sg-retry-${flipTo}`;
      registerConnector(mk(provider, flipTo));
      const connectionId = await seedConn(provider);
      const res = await syncConnection(connectionId, { sleep: async () => {} });
      expect(res.ok).toBe(false);
      row = await rowOf(connectionId);
      expect(row.status).toBe(flipTo); // the operator verb wins over 'syncing'
      expect(row.last_error).toBeNull(); // the guarded UPDATE skipped entirely
    }
  });

  it("ingestRecords' write-back cannot resurrect a pause/revoke that landed mid-batch", async () => {
    const { registerConnector, ingestRecords } = await import("./index.js");
    for (const flipTo of ["paused", "revoked"] as const) {
      const provider = `sg-ingest-${flipTo}`;
      const connector: Connector = {
        provider,
        sector: "finance",
        objectType: "transaction",
        policy: POLL,
        actions: [],
        // eslint-disable-next-line require-yield
        async *sync(): AsyncIterable<RawRecord> {
          return;
        },
        normalize,
        strongKeys: () => ({}),
        execute: async () => ({ ok: true }),
      };
      registerConnector(connector);
      const connectionId = await seedConn(provider);
      // The LIGHT load checks status='active' up front; the operator verb lands while the batch is
      // still streaming (applyRecords for-awaits, so an async iterable is a faithful runtime race).
      async function* batch(): AsyncIterable<RawRecord> {
        yield { externalId: `${provider}-1`, raw: { amount: -2, description: "mid-batch" } };
        await operatorFlip(connectionId, flipTo);
      }
      const res = await ingestRecords(connectionId, batch() as unknown as RawRecord[]);
      expect(res.ok).toBe(true); // the batch itself landed — only the status write-back is guarded
      const row = await rowOf(connectionId);
      expect(row.status).toBe(flipTo); // the operator verb wins
      expect(row.last_synced_at).toBeNull(); // the whole guarded write was skipped
    }
  });
});

// ── #99: a flaky network and a dead credential must be DISTINGUISHABLE in the connector row. ─────
// Before this, both landed status='error' → deriveFreshness 'error' → the Console said "needs you /
// Reconnect", so a single 503 from a healthy source read as a broken connection for a whole cadence.
// Real rows, real status writes; `sleep` is injected so the retry budget runs without elapsed time.
// A connector may say its run could not read all of the source (SyncContext.unfinished: a changed
// event whose body did not come back, for one). What it read lands and its cursor is saved, but the
// run is not reported as a plain success: the row is left 'syncing' with the reason, which
// deriveFreshness reads as "syncing", never "ok". The next complete run makes it active again.
describe.skipIf(!HAS_DB)("a run the connector could not finish (SyncContext.unfinished)", () => {
  const seededCreds: string[] = [];
  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = any($1)`, [seededCreds]);
  });

  it("writes what it read, saves its cursor, and leaves the row 'syncing' with the reason until a complete run", async () => {
    const { pool } = await import("../db.js");
    const { registerConnector, syncConnection } = await import("./index.js");
    const { deriveFreshness } = await import("../core/freshness.js");
    const provider = "fake_unfinished_db";
    let finish = false;
    registerConnector({
      provider,
      sector: "finance",
      objectType: "transaction",
      policy: POLL,
      actions: [],
      async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
        if (!finish) ctx.unfinished = "2 changed items could not be read; they are asked for again later";
        yield { externalId: "unf-1", raw: { amount: -5, description: "read" }, cursor: finish ? "cur-2" : "cur-1" };
      },
      normalize: (raw: RawRecord) => {
        const r = raw.raw as { amount: number; description: string };
        return { source_object_id: raw.externalId, amount: r.amount, description: r.description };
      },
      strongKeys: () => ({}),
      execute: async () => ({ ok: true }),
    });
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody) values ($1, $2, 'static_token') returning id`,
      [SEED_USER, provider],
    );
    seededCreds.push(cred.rows[0].id as string);
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'finance', $3, 'active') returning id`,
      [SEED_USER, cred.rows[0].id, provider],
    );
    const connectionId = conn.rows[0].id as string;
    const rowOf = async () =>
      (
        await pool.query(
          `select status, last_error, last_error_at, failing_since, last_synced_at, cursor from connectors where id = $1`,
          [connectionId],
        )
      ).rows[0] as {
        status: string;
        last_error: string | null;
        last_error_at: Date | null;
        failing_since: Date | null;
        last_synced_at: Date | null;
        cursor: string | null;
      };

    const res = await syncConnection(connectionId);
    expect(res.ok).toBe(true);
    expect(res.unfinished).toMatch(/2 changed items could not be read/);
    const n = await pool.query(`select count(*)::int as n from finance_transactions where connection_id = $1`, [connectionId]);
    expect(n.rows[0].n).toBe(1); // what was read landed
    const row = await rowOf();
    expect(row.cursor).toBe("cur-1"); // and its cursor was saved
    expect(row.status).toBe("syncing");
    expect(row.last_error).toMatch(/2 changed items could not be read/);
    expect(row.last_error_at).not.toBeNull();
    expect(row.last_synced_at).not.toBeNull();
    const fresh = deriveFreshness({
      status: row.status,
      mode: "poll",
      pushKind: null,
      lastSyncedAt: row.last_synced_at,
      nextSyncAt: null,
      intervalSec: 900,
      cachedCount: 1,
      streamState: null,
      streamError: null,
      streamChangedAt: null,
      lastError: row.last_error,
      lastErrorAt: row.last_error_at,
      failingSince: row.failing_since,
      refusedAt: null,
    });
    expect(fresh.state).not.toBe("ok");
    // It says why, calmly, and never that an attempt failed: an unfinished run is not a failed run, and it
    // leaves no start of a run of failures (when-a-source-goes-quiet.md, Part 1).
    expect(fresh.state).toBe("syncing");
    expect(fresh.alarm).toBe(false);
    expect(fresh.error?.message).toMatch(/2 changed items could not be read/);
    expect(fresh.error?.retrying).toBe(false);
    expect(fresh.error?.needs_person).toBe(false);
    expect(row.failing_since).toBeNull();
    // Not a finished full read: what it could not read is still history when it comes, so the first
    // load is not over (ADR 0042, src/changes/first-load.ts).
    const loaded = async () =>
      (await pool.query(`select loaded from change_log_load where connection_id = $1`, [connectionId])).rows[0]?.loaded ?? false;
    expect(await loaded()).toBe(false);

    // A paused row is never flipped by it (the operator verb wins).
    await pool.query(`update connectors set status = 'paused' where id = $1`, [connectionId]);
    await syncConnection(connectionId);
    expect((await rowOf()).status).toBe("paused");
    await pool.query(`update connectors set status = 'active' where id = $1`, [connectionId]);

    finish = true;
    const done = await syncConnection(connectionId);
    expect(done.ok).toBe(true);
    expect(done.unfinished).toBeUndefined();
    const after = await rowOf();
    expect(after.status).toBe("active");
    expect(after.last_error).toBeNull();
    expect(after.cursor).toBe("cur-2");
    expect(await loaded()).toBe(true);
  });
});

describe.skipIf(!HAS_DB)("sync error classification against real rows (#99)", () => {
  const seededCreds: string[] = [];

  async function seedConn(provider: string): Promise<string> {
    const { pool } = await import("../db.js");
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody)
       values ($1, $2, 'static_token') returning id`,
      [SEED_USER, provider],
    );
    seededCreds.push(cred.rows[0].id as string);
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'finance', $3, 'active') returning id`,
      [SEED_USER, cred.rows[0].id, provider],
    );
    return conn.rows[0].id as string;
  }

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = any($1)`, [seededCreds]);
  });

  const rowOf = async (id: string) => {
    const { pool } = await import("../db.js");
    const r = await pool.query(
      `select status, last_error, last_error_at, last_synced_at from connectors where id = $1`,
      [id],
    );
    return r.rows[0] as {
      status: string;
      last_error: string | null;
      last_error_at: Date | null;
      last_synced_at: Date | null;
    };
  };

  /** A finance connector whose sync always throws `err`. */
  function throwingConnector(provider: string, err: () => unknown): Connector {
    return {
      provider,
      sector: "finance",
      objectType: "transaction",
      policy: POLL,
      actions: [],
      // eslint-disable-next-line require-yield
      async *sync(): AsyncIterable<RawRecord> {
        throw err();
      },
      normalize: (raw: RawRecord) => ({ source_object_id: raw.externalId }),
      strongKeys: () => ({}),
      execute: async () => ({ ok: true }),
    };
  }

  it("a transient upstream failure leaves the row syncing with the masked reason, never error", async () => {
    const { pool } = await import("../db.js");
    const { registerConnector, syncConnection } = await import("./index.js");
    // Under the real provider name, so the message is whoop's own sentence (src/sync/recorded.ts) and is
    // recorded as it is (an undeclared fake provider's text would be recorded as the fixed sentence).
    const provider = "whoop";
    registerConnector(
      // The verbatim whoop status shape (whoop.ts:265). No RetryableError anywhere — this is a
      // connector that only ever threw plain Errors, i.e. exactly the case that used to say "needs you".
      throwingConnector(provider, () => new Error("whoop: /v1/cycle returned 503")),
    );
    const connectionId = await seedConn(provider);

    // Pin a known freshness stamp so "unchanged" is an assertion about a VALUE, not about null.
    const stamped = new Date("2026-07-20T09:00:00.000Z");
    await pool.query(`update connectors set last_synced_at = $2 where id = $1`, [connectionId, stamped]);

    const res = await syncConnection(connectionId, { sleep: async () => {} });
    expect(res.ok).toBe(false);
    expect(res.errorClass).toBe("transient");

    const row = await rowOf(connectionId);
    expect(row.status).toBe("syncing"); // the quiet, resumable state — NEVER 'error'
    expect(row.last_error).toContain("503"); // the reason stays inspectable
    expect(row.last_error_at).not.toBeNull();
    expect(row.last_synced_at?.toISOString()).toBe(stamped.toISOString()); // a failed run never re-stamps
  });

  it("a dead credential leaves the row in error so the Console offers Reconnect", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const { SecretAuthError } = await import("../secrets/index.js");
    const provider = "cls-terminal";
    registerConnector(
      throwingConnector(provider, () => new SecretAuthError("secret failed authentication (tag/AAD verification)")),
    );
    const connectionId = await seedConn(provider);

    const res = await syncConnection(connectionId, { sleep: async () => {} });
    expect(res.ok).toBe(false);
    expect(res.errorClass).toBe("terminal");

    const row = await rowOf(connectionId);
    expect(row.status).toBe("error"); // Reconnect stays on offer
    expect(row.last_error_at).not.toBeNull();
    // A vault error is Postern's own, not a sentence about the source: recorded as the fixed sentence,
    // its detail in the log (small-debts item 3, review B3: a vault error can name the key file).
    const { INTERNAL_ERROR_MESSAGE } = await import("../core/errors.js");
    expect(row.last_error).toBe(INTERNAL_ERROR_MESSAGE);
  });

  it("a 4xx credential death is terminal even though it carries an HTTP status", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const provider = "cls-item-login";
    registerConnector(
      // Verbatim plaid shape (plaid.ts:249). The inversion this guards: reading it as transient
      // would park a genuinely dead bank link in "Syncing…" forever.
      throwingConnector(provider, () => new Error("plaid transactions_sync failed: 400 ITEM_LOGIN_REQUIRED")),
    );
    const connectionId = await seedConn(provider);

    const res = await syncConnection(connectionId, { sleep: async () => {} });
    expect(res.errorClass).toBe("terminal");
    expect((await rowOf(connectionId)).status).toBe("error");
  });

  it("the masked reason still reaches last_error on the transient path (no secret leaks)", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const provider = "simplefin"; // its own sentence (recorded as it is, then masked)
    registerConnector(
      throwingConnector(
        provider,
        () => new Error("simplefin: https://user:sup3rsecret@bridge.example/accounts returned 503"),
      ),
    );
    const connectionId = await seedConn(provider);

    await syncConnection(connectionId, { sleep: async () => {} });
    const row = await rowOf(connectionId);
    expect(row.status).toBe("syncing");
    expect(row.last_error).toContain("//***@"); // userinfo masked, exactly like the error path
    expect(row.last_error).not.toContain("sup3rsecret");
  });
});

// ── perf-ingest-batching (finding sync-1) — the statement-count witness and the durability
// falsifier. Real rows, real statements: the counter wraps the shared pool, so what it counts is
// what Postgres was actually asked to do. Health sector on purpose — finance would add
// reconcileFinance's own statements to every count and blur the witness.
describe.skipIf(!HAS_DB)("ingest batching: statement count + durability boundary", () => {
  const seededCreds: string[] = [];

  /**
   * A committed-through health connector shaped like the real one (Microsoft): it streams pages and
   * puts the resumable checkpoint on the LAST record of each page. `plan` decides what one sync
   * yields, re-read per call so a test can change it between runs.
   */
  interface Plan {
    /** Total records in the source stream (ids/cursors are 1-based, zero-padded, so they sort). */
    total: number;
    /** Records per source page; the cursor rides the page's last record. 0 = no cursor at all. */
    pageSize?: number;
    /** Throw a plain (terminal) Error after yielding this many records. 0 = never. */
    throwAfter?: number;
    /** Honor ctx.cursor: resume AFTER the record that cursor names (delta semantics). */
    resume?: boolean;
    committedThrough?: boolean;
  }

  const pad = (i: number) => String(i).padStart(4, "0");

  function healthConnector(provider: string, plan: () => Plan): Connector {
    return {
      provider,
      sector: "health",
      objectType: "health_sample",
      policy: plan().committedThrough === false ? POLL : { ...POLL, cursorCommittedThrough: true },
      actions: [],
      async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
        const p = plan();
        const pageSize = p.pageSize ?? 100;
        // Resume exactly where the persisted checkpoint says the source was committed through.
        const from = p.resume && ctx.cursor ? Number(String(ctx.cursor).replace("cur-", "")) : 0;
        let emitted = 0;
        for (let i = from + 1; i <= p.total; i++) {
          if (p.throwAfter && emitted >= p.throwAfter) {
            throw new Error("fake_health: the source died mid-page");
          }
          const endOfPage = pageSize > 0 && (i % pageSize === 0 || i === p.total);
          yield {
            externalId: `hs-${pad(i)}`,
            raw: { bpm: i },
            ...(endOfPage ? { cursor: `cur-${pad(i)}` } : {}),
          };
          emitted++;
        }
      },
      normalize(raw: RawRecord): Record<string, unknown> {
        const r = raw.raw as { bpm: number };
        return {
          source_object_id: raw.externalId,
          metric_type: "heart_rate",
          value: r.bpm,
          unit: "count/min",
          window_start: new Date("2026-08-14T00:00:00Z"),
        };
      },
      strongKeys: () => ({}),
      execute: async () => ({ ok: true }),
    };
  }

  async function seedConn(provider: string): Promise<string> {
    const { pool } = await import("../db.js");
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody)
       values ($1, $2, 'static_token') returning id`,
      [SEED_USER, provider],
    );
    seededCreds.push(cred.rows[0].id as string);
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'health', $3, 'active') returning id`,
      [SEED_USER, cred.rows[0].id, provider],
    );
    return conn.rows[0].id as string;
  }

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = any($1)`, [seededCreds]);
  });

  /** Run `fn` with the shared pool counting every statement it is asked to execute. */
  async function countingStatements<T>(fn: () => Promise<T>): Promise<{ out: T; sql: string[] }> {
    const { pool } = await import("../db.js");
    const sql: string[] = [];
    const target = pool as unknown as { query: (...a: unknown[]) => unknown };
    const original = target.query.bind(pool);
    target.query = (...args: unknown[]) => {
      sql.push(typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string })?.text ?? ""));
      return original(...args);
    };
    try {
      return { out: await fn(), sql };
    } finally {
      target.query = original;
    }
  }

  const liveRows = async (connectionId: string) => {
    const { pool } = await import("../db.js");
    const r = await pool.query(
      `select source_object_id from health_samples
        where connection_id = $1 and deleted_at is null order by source_object_id`,
      [connectionId],
    );
    return (r.rows as { source_object_id: string }[]).map((x) => x.source_object_id);
  };

  const cursorOf = async (connectionId: string) => {
    const { pool } = await import("../db.js");
    const r = await pool.query(`select cursor from connectors where id = $1`, [connectionId]);
    return r.rows[0].cursor as string | null;
  };

  it("a 500-record page costs statements-per-BATCH, not statements-per-RECORD", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const { DEFAULT_INGEST_BATCH_ROWS } = await import("./runner.js"); // not on the barrel by design
    const provider = "fake_health_batch_count";
    // ONE 500-record page: the checkpoint rides its last record, exactly as a Graph page does.
    registerConnector(healthConnector(provider, () => ({ total: 500, pageSize: 500 })));
    const connectionId = await seedConn(provider);

    const { out: res, sql } = await countingStatements(() => syncConnection(connectionId));
    expect(res.ok).toBe(true);
    expect(res.upserted).toBe(500);

    const inserts = sql.filter((s) => s.includes('insert into "health_samples"'));
    const checkpoints = sql.filter((s) => s.includes("update connectors set cursor = $2 where id = $1"));

    // BEFORE this unit: 500 inserts (500 round trips, 500 implicit transactions, 500 WAL flushes)
    // plus the page's checkpoint. Now: one statement per batch, plus the same one checkpoint.
    expect(inserts).toHaveLength(Math.ceil(500 / DEFAULT_INGEST_BATCH_ROWS));
    expect(checkpoints).toHaveLength(1);
    expect(inserts.length + checkpoints.length).toBeLessThan(500); // the claim, not an estimate

    // Every insert really is multi-row — a batch of ONE repeated 500 times would pass a naive count.
    const tuples = inserts.reduce((n, s) => n + (s.match(/\(\$\d+(?:, \$\d+)*\)/g) ?? []).length, 0);
    expect(tuples).toBe(500);

    // …and the data is exactly what the per-record loop produced.
    expect(await liveRows(connectionId)).toHaveLength(500);
    expect(await cursorOf(connectionId)).toBe("cur-0500");
    // eslint-disable-next-line no-console
    console.log(
      `[perf-ingest-batching] one 500-record page: ${inserts.length} insert + ${checkpoints.length} cursor statements (was 500 + 1)`,
    );
  });

  it("the REAL delta shape — 500 records in pages of 50 — costs one insert + one checkpoint per page", async () => {
    // Microsoft is the only cursorCommittedThrough connector and pages at odata.maxpagesize=50, so
    // this is the shape the win is actually measured on. The checkpoint is NOT deferred to a batch
    // boundary: it stays exactly where the connector put it, so ADR 0016's resume granularity is
    // byte-identical to before — only the round trips are gone.
    const { registerConnector, syncConnection } = await import("./index.js");
    const provider = "fake_health_batch_pages";
    registerConnector(healthConnector(provider, () => ({ total: 500, pageSize: 50 })));
    const connectionId = await seedConn(provider);

    const { out: res, sql } = await countingStatements(() => syncConnection(connectionId));
    expect(res.ok).toBe(true);

    const inserts = sql.filter((s) => s.includes('insert into "health_samples"'));
    const checkpoints = sql.filter((s) => s.includes("update connectors set cursor = $2 where id = $1"));
    expect(inserts).toHaveLength(10); // one per page, 50 rows each — was 500
    expect(checkpoints).toHaveLength(10); // unchanged: one per page, as the connector asked
    for (const s of inserts) expect((s.match(/\(\$\d+(?:, \$\d+)*\)/g) ?? []).length).toBe(50);
    expect(await liveRows(connectionId)).toHaveLength(500);
    // eslint-disable-next-line no-console
    console.log(
      `[perf-ingest-batching] 500 records in 50-record pages: ${inserts.length} insert + ${checkpoints.length} cursor statements (was 500 + 10)`,
    );
  });

  it("a failure mid-page: everything up to the LAST FLUSH is durable, nothing past it is, the cursor never leads the rows — and a re-run converges", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const provider = "fake_health_batch_fail";
    let plan: Plan = { total: 500, pageSize: 100, throwAfter: 250, resume: true };
    registerConnector(healthConnector(provider, () => plan));
    const connectionId = await seedConn(provider);

    // Pages of 100 with batchRows 300: the ONLY thing that can flush here is a checkpoint, so a
    // checkpoint persisted for rows that were never written shows up as the loss it is (verified by
    // mutation: writing the cursor at buffer time leaves the cursor at cur-0200 with ZERO rows).
    // It does NOT falsify the ORDERING inside one flush — the rows-before-cursor statement order is
    // pinned by the unit test "checkpoint still lands per cursor-bearing record" in runner.test.ts,
    // which asserts the insert precedes the cursor UPDATE in the issued-statement list.
    // Records 201-250 are buffered (no page boundary reached) when the source dies mid-page.
    const failed = await syncConnection(connectionId, { attempts: 1, batchRows: 300 });
    expect(failed.ok).toBe(false);

    const afterFailure = await liveRows(connectionId);
    expect(afterFailure).toHaveLength(200); // the two checkpointed pages, and only those
    expect(afterFailure[0]).toBe("hs-0001");
    expect(afterFailure[199]).toBe("hs-0200");
    // Nothing from the buffered-but-unflushed batch reached the table…
    expect(afterFailure.some((id) => id > "hs-0200")).toBe(false);
    // …and the checkpoint names a row that IS durable, with nothing past it. (A cursor ahead of the
    // rows is silent data loss: the next run resumes past records that were never written.)
    const cursor = await cursorOf(connectionId);
    expect(cursor).toBe("cur-0200");
    expect(afterFailure).toContain(`hs-${String(cursor).replace("cur-", "")}`);
    expect(afterFailure).toHaveLength(Number(String(cursor).replace("cur-", "")));

    // The re-run resumes from that checkpoint and finishes the page.
    plan = { total: 500, pageSize: 100, resume: true };
    const ok = await syncConnection(connectionId, { attempts: 1, batchRows: 300 });
    expect(ok.ok).toBe(true);
    expect(ok.upserted).toBe(300); // 201..500 — no re-work, and nothing skipped

    const converged = await liveRows(connectionId);
    expect(converged).toHaveLength(500); // no loss …
    expect(new Set(converged).size).toBe(500); // … and no duplicate
    expect(converged[200]).toBe("hs-0201"); // the records the failed run buffered are all present
    expect(await cursorOf(connectionId)).toBe("cur-0500");
  });

  it("re-running a page that already landed is a no-op on the rows (the idempotence batching relies on)", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const provider = "fake_health_batch_idem";
    registerConnector(healthConnector(provider, () => ({ total: 250 })));
    const connectionId = await seedConn(provider);

    await syncConnection(connectionId, { attempts: 1, batchRows: 100 });
    const first = await liveRows(connectionId);
    expect(first).toHaveLength(250);

    const { pool } = await import("../db.js");
    const before = await pool.query(
      `select value from health_samples where connection_id = $1 and source_object_id = 'hs-0007'`,
      [connectionId],
    );
    const again = await syncConnection(connectionId, { attempts: 1, batchRows: 100 });
    expect(again.ok).toBe(true);
    expect(await liveRows(connectionId)).toHaveLength(250); // replay of a flushed batch changes nothing
    const after = await pool.query(
      `select value from health_samples where connection_id = $1 and source_object_id = 'hs-0007'`,
      [connectionId],
    );
    expect(after.rows[0].value).toEqual(before.rows[0].value);
  });

  it("a repeated source_object_id inside ONE batch lands once, last value wins (never 'cannot affect row a second time')", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const provider = "fake_health_batch_dupe";
    const dupes: RawRecord[] = [
      { externalId: "hs-dup", raw: { bpm: 61 } },
      { externalId: "hs-other", raw: { bpm: 70 } },
      { externalId: "hs-dup", raw: { bpm: 62 } },
    ];
    registerConnector({
      ...healthConnector(provider, () => ({ total: 0 })),
      async *sync(): AsyncIterable<RawRecord> {
        for (const r of dupes) yield r;
      },
    });
    const connectionId = await seedConn(provider);

    const res = await syncConnection(connectionId, { attempts: 1 });
    expect(res.ok).toBe(true); // the multi-row statement did not blow up on the repeated conflict key
    expect(res.upserted).toBe(3); // records applied, as the per-record loop always counted

    const { pool } = await import("../db.js");
    const rows = await pool.query(
      `select source_object_id, value from health_samples where connection_id = $1 order by source_object_id`,
      [connectionId],
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0].source_object_id).toBe("hs-dup");
    expect(Number(rows.rows[0].value)).toBe(62); // the LAST writer won
  });

  it("a 'union:' record poisons its own batch and nothing else: no forged row, and the clean records converge on the next run", async () => {
    const { registerConnector, syncConnection } = await import("./index.js");
    const provider = "fake_health_batch_union";
    let poisoned = true;
    registerConnector({
      ...healthConnector(provider, () => ({ total: 0 })),
      async *sync(): AsyncIterable<RawRecord> {
        yield { externalId: "hs-clean-1", raw: { bpm: 55 } };
        if (poisoned) yield { externalId: "hs-forged", raw: { bpm: 56 } };
        yield { externalId: "hs-clean-2", raw: { bpm: 57 } };
      },
      normalize(raw: RawRecord): Record<string, unknown> {
        return {
          source_object_id: raw.externalId === "hs-forged" ? "union:forged" : raw.externalId,
          metric_type: "heart_rate",
          value: (raw.raw as { bpm: number }).bpm,
          unit: "count/min",
          window_start: new Date("2026-08-14T00:00:00Z"),
        };
      },
    });
    const connectionId = await seedConn(provider);

    const { captureInternalLog } = await import("../test-support/internal-log.js");
    const { INTERNAL_ERROR_MESSAGE } = await import("../core/errors.js");
    const log = captureInternalLog();
    const res = await syncConnection(connectionId, { attempts: 1 }).finally(() => log.stop());
    expect(res.ok).toBe(false);
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE); // a refusal of Postern's own: recorded as the fixed sentence…
    expect(log.text()).toContain("reserved 'union:' namespace"); // …its detail in the log

    const { pool } = await import("../db.js");
    const forged = await pool.query(
      `select 1 from health_samples where connection_id = $1 and source_object_id like 'union:%'`,
      [connectionId],
    );
    expect(forged.rows).toHaveLength(0); // the fail-closed rejection is unchanged: nothing forged lands
    // The boundary DID move: the clean record buffered alongside the forgery is not durable either
    // (before batching it had already autocommitted). Nothing is lost — the next clean run lands it.
    expect(await liveRows(connectionId)).toHaveLength(0);

    poisoned = false;
    const clean = await syncConnection(connectionId, { attempts: 1 });
    expect(clean.ok).toBe(true);
    expect(await liveRows(connectionId)).toEqual(["hs-clean-1", "hs-clean-2"]);
  });
});

// ── B1 (adversarial review of b889fdc): the in-generator sweep vs the write buffer. ───────────────
//
// Six connectors call reconcileObjectSnapshot from INSIDE their own sync() generator, and five of
// them write the same safety argument: "every earlier record is already upserted with ingested_at ≥
// runStartedAt (inside the fence)". Buffering falsified that premise — the generator resumes long
// before applyRecords' tail flush, so at the moment the sweep runs, up to a batch of already-yielded
// records are still in memory. Their rows in the table are the PREVIOUS run's, carrying an
// ingested_at from BEFORE this run started, so the fence does not protect them and the sweep
// tombstones a record the source reported LIVE in this very run.
//
// The shape below is the reviewer's repro, kept permanently: yield a live record → sweep → a later
// record whose normalize throws (so the tail flush never runs and the tombstone is what survives).
describe.skipIf(!HAS_DB)("in-generator sweep sees the current run's records (B1 regression)", () => {
  const seededCreds: string[] = [];

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = any($1)`, [seededCreds]);
  });

  async function seedConn(provider: string): Promise<string> {
    const { pool } = await import("../db.js");
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody)
       values ($1, $2, 'static_token') returning id`,
      [SEED_USER, provider],
    );
    seededCreds.push(cred.rows[0].id as string);
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'health', $3, 'active') returning id`,
      [SEED_USER, cred.rows[0].id, provider],
    );
    return conn.rows[0].id as string;
  }

  it("a record yielded BEFORE the connector's own sweep is inside the fence — it is never tombstoned", async () => {
    const { pool } = await import("../db.js");
    const { registerConnector, syncConnection } = await import("./index.js");
    const provider = "fake_health_sweep_fence";
    let phase: "seed" | "sweep" = "seed";

    registerConnector({
      provider,
      sector: "health",
      objectType: "health_sample",
      policy: POLL,
      actions: [],
      async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
        const { reconcileObjectSnapshot } = await import("./runner.js");
        const { sweepFence } = await import("./fence.js");
        // The fence as every connector takes it: `new Date()` here tied with the seed run's rows when
        // both runs fell in one millisecond (a fast local database), and hs-gone survived.
        const runStartedAt = sweepFence();
        if (phase === "seed") {
          yield { externalId: "hs-live", raw: { bpm: 1 } };
          yield { externalId: "hs-gone", raw: { bpm: 2 } };
          return;
        }
        // The gmail/icloud-mail shape: the source still reports hs-live, so it is yielded; then the
        // connector runs its own complete-enumeration sweep; then a later record blows up.
        yield { externalId: "hs-live", raw: { bpm: 3 } };
        await new Promise((r) => setTimeout(r, 5));
        // An EMPTY live set is the harshest possible sweep: only the fence can save hs-live.
        await reconcileObjectSnapshot(ctx.connectionId, "health", "health_sample", new Set<string>(), runStartedAt);
        yield { externalId: "hs-boom", raw: { bpm: 4 } };
      },
      normalize(raw: RawRecord): Record<string, unknown> {
        if (raw.externalId === "hs-boom") throw new Error("fake_health: the last record is malformed");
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

    const connectionId = await seedConn(provider);
    const seeded = await syncConnection(connectionId, { attempts: 1 });
    expect(seeded.ok).toBe(true);

    phase = "sweep";
    const swept = await syncConnection(connectionId, { attempts: 1 });
    expect(swept.ok).toBe(false); // the malformed record aborts the run, as it always did

    const after = await pool.query(
      `select source_object_id, deleted_at, value from health_samples
        where connection_id = $1 order by source_object_id`,
      [connectionId],
    );
    const rows = after.rows as { source_object_id: string; deleted_at: Date | null; value: string }[];
    const live = rows.find((r) => r.source_object_id === "hs-live");
    const gone = rows.find((r) => r.source_object_id === "hs-gone");

    // THE PROPERTY: at the moment the sweep ran, hs-live was durable with ingested_at ≥ runStartedAt.
    expect(live).toBeTruthy();
    expect(live?.deleted_at).toBeNull();
    expect(Number(live?.value)).toBe(3); // …and it is THIS run's version, not the seed round's
    // …and the sweep still did its job — this is what stops the test passing on a disabled sweep.
    expect(gone?.deleted_at).not.toBeNull();
  });
});
