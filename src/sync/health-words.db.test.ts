// When a source goes quiet, Part 1 (docs/specs/when-a-source-goes-quiet.md), against a real Postgres: what
// the runner writes when a run fails, and the health that describe_context (the agent) and the Console's
// connection list (GET /api/connectors) serve from it. Gated on DATABASE_URL (a *_test database). The pure
// derivation, on a driven clock, is src/core/freshness.quiet.test.ts. All data is invented.
//
// The clock is driven by moving the row's own timestamps back (ageRow), never by sleeping.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Connector, RawRecord, SyncContext, SyncPolicy } from "../connectors/types.js";
import type { AuthContext } from "../auth/index.js";
import type { Freshness } from "../core/freshness.js";
import { RetryableError } from "./errors.js";
import { AUTH_REFUSED_MESSAGE } from "../connectors/gmail.js";

const HAS_DB = !!process.env.DATABASE_URL;
// A user of its own, so no other database suite's connections share these reads.
const TEST_USER = "00000000-0000-0000-0000-00000000f1a1";
const CTX: AuthContext = { userId: TEST_USER, agentId: "health-words-test", grantedSectors: new Set(["mail"]) };
const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 600, freshnessToleranceSec: 600, supportsIncremental: true };
const NO_SLEEP = { sleep: async () => {} };
/** A passing fault, in a connector's own words. */
const PASSING = () => new RetryableError("gmail: calendar server returned 503");
/** A failure Postern cannot classify (terminal by default, ADR 0034 D3), not a refusal. */
const UNKNOWN = () => new Error("gmail: sync failed");
/** A run that stores what it read and says it could not finish (SyncContext.unfinished). */
const PART = () => "2 changed messages could not be read; they are asked for again later";

/** What the fake source does on each attempt, in order; past the end it answers (an empty, good run). */
let script: Array<() => unknown> = [];
let calls = 0;

/** A mail connector under the provider name `gmail`, so the real gmail vocabulary classifies its throws. */
const fakeGmail: Connector = {
  provider: "gmail",
  sector: "mail",
  objectType: "message",
  policy: POLL,
  actions: [],
  async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
    const step = script[calls++];
    const out = step?.();
    if (out instanceof Error) throw out;
    if (typeof out === "string") ctx.unfinished = out; // a run that stored what it read and could not finish
    yield* []; // a good run that reads nothing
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
  (await import("./index.js")).registerConnector(fakeGmail);
  await pool.query(`insert into users (id, label) values ($1, 'health-words-db-test') on conflict (id) do nothing`, [TEST_USER]);
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, username) values ($1, 'gmail', 'static_token', 'someone@example.com') returning id`,
    [TEST_USER],
  );
  credentialId = cred.rows[0].id as string;
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'mail', 'gmail', 'active') returning id`,
    [TEST_USER, credentialId],
  );
  connectionId = conn.rows[0].id as string;
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from provider_credentials where id = $1`, [credentialId]); // cascades the connector
  await pool.query(`delete from users where id = $1`, [TEST_USER]);
  await pool.end();
});

beforeEach(async () => {
  if (!HAS_DB) return;
  script = [];
  calls = 0;
  await pool.query(
    `update connectors set status = 'active', last_synced_at = null, last_error = null, last_error_at = null,
            failing_since = null, refused_at = null
      where id = $1`,
    [connectionId],
  );
});

/** The tuple an agent reads (describe_context). */
async function agentSees(): Promise<Freshness> {
  const { describeContext } = await import("../core/context.js");
  const out = await describeContext(CTX);
  const c = out.connections.find((x) => x.connection_id === connectionId);
  if (!c) throw new Error("the connection is not in describe_context");
  return c.freshness;
}

/** The tuple the Console reads (GET /api/connectors). */
async function consoleSees(): Promise<Freshness> {
  const { listConnectorsEnriched } = await import("../core/lifecycle.js");
  const c = (await listConnectorsEnriched(CTX)).find((x) => x.connectionId === connectionId);
  if (!c) throw new Error("the connection is not in the Console's list");
  return c.freshness;
}

/** Drive the clock: every timestamp the row holds moves `minutes` into the past. */
async function ageRow(minutes: number): Promise<void> {
  await pool.query(
    `update connectors set last_synced_at = last_synced_at - make_interval(mins => $2),
                           last_error_at = last_error_at - make_interval(mins => $2),
                           failing_since = failing_since - make_interval(mins => $2),
                           refused_at = refused_at - make_interval(mins => $2),
                           activated_at = activated_at - make_interval(mins => $2)
      where id = $1`,
    [connectionId, minutes],
  );
}

describe.skipIf(!HAS_DB)("evidence (confirmed before the change)", () => {
  it("evidence 3: a run that ends on a passing failure is served with its failure", async () => {
    const { syncConnection } = await import("./index.js");
    script = [PASSING, PASSING, PASSING];
    await syncConnection(connectionId, NO_SLEEP);
    const f = await agentSees();
    expect(f.error?.message).toBe("gmail: calendar server returned 503");
  });

  it("evidence 4: a refused sign-in and a failure Postern cannot classify are told apart", async () => {
    const { syncConnection } = await import("./index.js");
    script = [() => new Error(AUTH_REFUSED_MESSAGE)];
    await syncConnection(connectionId, NO_SLEEP);
    const refused = await agentSees();
    calls = 0;
    script = [UNKNOWN];
    await syncConnection(connectionId, NO_SLEEP);
    const unknown = await agentSees();
    // Only the message and the time may differ today; strip them and the two read the same.
    const strip = (f: Freshness) => ({ ...f, error: f.error ? { ...f.error, message: "", since: "" } : null });
    expect(strip(refused)).not.toEqual(strip(unknown));
  });

  it("evidence 5: 'since' is the first failure of the run, not the last", async () => {
    const { syncConnection } = await import("./index.js");
    script = [UNKNOWN, UNKNOWN];
    await syncConnection(connectionId, NO_SLEEP);
    await ageRow(60);
    const first = (await agentSees()).error?.since;
    await syncConnection(connectionId, NO_SLEEP);
    expect((await agentSees()).error?.since).toBe(first);
    expect((await consoleSees()).error?.since).toBe(first);
  });
});

/** The row as the runner left it. */
async function stored(): Promise<{ status: string; last_error: string | null; failing_since: Date | null; last_error_at: Date | null }> {
  const r = await pool.query(`select status, last_error, failing_since, last_error_at from connectors where id = $1`, [connectionId]);
  return r.rows[0];
}

describe.skipIf(!HAS_DB)("the health words are right, on every surface", () => {
  // MUTATION: the good-run write keeps failing_since → red (the row would carry a stale start).
  it("a single 503 that heals inside the run's own retries changes nothing anyone sees", async () => {
    const { syncConnection } = await import("./index.js");
    await syncConnection(connectionId, NO_SLEEP); // a clean run: the baseline
    const clean = { agent: await agentSees(), console: await consoleSees() };
    calls = 0;
    script = [PASSING]; // the first attempt fails, the in-run retry succeeds
    const res = await syncConnection(connectionId, NO_SLEEP);
    expect(res.ok).toBe(true);
    expect(calls).toBe(2);
    const row = await stored();
    expect(row).toMatchObject({ status: "active", last_error: null, failing_since: null, last_error_at: null });
    const now = { agent: await agentSees(), console: await consoleSees() };
    const sansClock = (f: Freshness) => ({ ...f, last_heard_at: "", next_expected_at: "" });
    expect(sansClock(now.agent)).toEqual(sansClock(clean.agent));
    expect(sansClock(now.console)).toEqual(sansClock(clean.console));
    expect(now.agent).toMatchObject({ state: "ok", error: null });
  });

  it("…and a failed run, then a good one, leaves nothing behind", async () => {
    const { syncConnection } = await import("./index.js");
    script = [PASSING, PASSING, PASSING];
    await syncConnection(connectionId, NO_SLEEP);
    expect((await stored()).failing_since).toBeInstanceOf(Date);
    await syncConnection(connectionId, NO_SLEEP); // the source answers again
    expect(await stored()).toMatchObject({ status: "active", last_error: null, failing_since: null });
    expect(await agentSees()).toMatchObject({ state: "ok", error: null });
  });

  // MUTATION: context.ts or lifecycle.ts stops reading refused_at → needs_person false on that surface → red.
  it("a refused app password asks for the person at once, with no retry, on both surfaces", async () => {
    const { syncConnection } = await import("./index.js");
    script = [() => new Error(AUTH_REFUSED_MESSAGE)];
    await syncConnection(connectionId, NO_SLEEP);
    expect(calls).toBe(1); // terminal: no retry
    for (const f of [await agentSees(), await consoleSees()]) {
      expect(f.state).toBe("error");
      expect(f.error).toMatchObject({ message: AUTH_REFUSED_MESSAGE, retrying: false, needs_person: true });
    }
  });

  it("a failure Postern cannot classify stays a loud failure, and does not ask for the person", async () => {
    const { syncConnection } = await import("./index.js");
    script = [UNKNOWN];
    await syncConnection(connectionId, NO_SLEEP);
    for (const f of [await agentSees(), await consoleSees()]) {
      expect(f.state).toBe("error");
      expect(f.error).toMatchObject({ message: "gmail: sync failed", retrying: true, needs_person: false });
    }
  });

  // MUTATION: the bound is dropped in deriveFreshness → the aged row stays 'syncing' → red.
  it("a connection that keeps retrying says so, and after the bound it is loud, with the same since", async () => {
    const { syncConnection } = await import("./index.js");
    script = Array.from({ length: 6 }, () => PASSING);
    await syncConnection(connectionId, NO_SLEEP);
    const calm = await agentSees();
    expect(calm.state).toBe("syncing");
    expect(calm.error).toMatchObject({ message: "gmail: calendar server returned 503", retrying: true, needs_person: false });
    expect(await consoleSees()).toEqual(calm);
    // 10-minute cadence: the far threshold is 600 s + 2 h = 130 min. Each run is three attempts.
    await ageRow(131);
    const since = (await agentSees()).error?.since;
    await syncConnection(connectionId, NO_SLEEP);
    const loud = await agentSees();
    expect(loud.state).toBe("stale");
    expect(loud.error).toMatchObject({ message: "gmail: calendar server returned 503", since, retrying: true, needs_person: false });
    expect(await consoleSees()).toEqual(loud);
  });

  // MUTATION: FAILING_SINCE keeps the old start whatever the status (always coalesce) → red.
  it("a run of failures ends with the person's act: a failure after a resume starts a new one", async () => {
    const { syncConnection } = await import("./index.js");
    const { resumeConnection } = await import("../core/lifecycle.js");
    script = [UNKNOWN, UNKNOWN];
    await syncConnection(connectionId, NO_SLEEP);
    await ageRow(60);
    const old = (await stored()).failing_since as Date;
    await pool.query(`update connectors set status = 'paused' where id = $1`, [connectionId]);
    await resumeConnection(CTX, connectionId);
    await syncConnection(connectionId, NO_SLEEP);
    const row = await stored();
    expect(row.status).toBe("error");
    expect((row.failing_since as Date).getTime()).toBeGreaterThan(old.getTime() + 30 * 60_000);
    expect((await agentSees()).error?.since).toBe((row.failing_since as Date).toISOString());
  });

  // The person's own act is never a fault (the status guards of the failure writes, which this change edits).
  it("a failing run that lands on a paused connection changes nothing: paused, no complaint", async () => {
    const { syncConnection } = await import("./index.js");
    script = [PASSING, PASSING, PASSING];
    await pool.query(`update connectors set status = 'paused' where id = $1`, [connectionId]);
    await syncConnection(connectionId, NO_SLEEP);
    expect(calls).toBe(1); // the retry loop saw the pause and stopped
    expect((await stored()).status).toBe("paused");
    expect((await stored()).failing_since).toBeNull();
    expect(await agentSees()).toMatchObject({ state: "paused", error: null });
  });

  it("fetch_live serves the same tuple for the connection it just synced", async () => {
    const { fetchLive } = await import("../core/context.js");
    // A terminal failure: no in-run retry, so no real backoff sleep (fetch_live passes no sleeper).
    script = [UNKNOWN];
    const out = await fetchLive(CTX, "mail");
    if (out.mode !== "sync") throw new Error("expected a sync answer");
    const mine = out.connections.find((c) => c.connection_id === connectionId);
    expect(mine?.freshness).toEqual(await agentSees());
    expect(mine?.freshness.error).toMatchObject({ retrying: true, needs_person: false });
  });
});

describe.skipIf(!HAS_DB)("the clarifications the Part 2 design note asked for", () => {
  // MUTATION: markError's FAILING_SINCE restarts on every call (failing_since = now()) → red.
  it("a held refusal's daily attempt re-stamps refused_at, and the start of its failures does not move", async () => {
    const { syncConnection } = await import("./index.js");
    script = [() => new Error(AUTH_REFUSED_MESSAGE), () => new Error(AUTH_REFUSED_MESSAGE)];
    await syncConnection(connectionId, NO_SLEEP);
    await ageRow(25 * 60); // a day and an hour: the hold has run out (HELD_RETRY_MS)
    const before = await pool.query(`select refused_at, failing_since from connectors where id = $1`, [connectionId]);
    await syncConnection(connectionId, NO_SLEEP); // the one automatic attempt: still refused
    const after = await pool.query(`select refused_at, failing_since from connectors where id = $1`, [connectionId]);
    expect((after.rows[0].refused_at as Date).getTime()).toBeGreaterThan((before.rows[0].refused_at as Date).getTime());
    expect((after.rows[0].failing_since as Date).getTime()).toBe((before.rows[0].failing_since as Date).getTime());
    const f = await agentSees();
    expect(f.error).toMatchObject({ since: (before.rows[0].failing_since as Date).toISOString(), needs_person: true, retrying: false });
  });

  // MUTATION: the unfinished write keeps (or starts) failing_since → it reads as a failed run, and loud → red.
  it("an unfinished run is not a failed run: it ends a run of failures and stays calm, however long", async () => {
    const { syncConnection } = await import("./index.js");
    script = [PASSING, PASSING, PASSING, PART, PART];
    await syncConnection(connectionId, NO_SLEEP); // a failed run: a start is set
    expect((await stored()).failing_since).toBeInstanceOf(Date);
    await syncConnection(connectionId, NO_SLEEP); // a run that read and could not finish
    expect(await stored()).toMatchObject({ status: "syncing", failing_since: null });
    let f = await agentSees();
    expect(f).toMatchObject({ state: "syncing", alarm: false });
    expect(f.error).toMatchObject({ message: PART(), retrying: false, needs_person: false });
    await ageRow(7 * 24 * 60); // a week of it
    await syncConnection(connectionId, NO_SLEEP);
    f = await agentSees();
    expect(f).toMatchObject({ state: "syncing", alarm: false });
    expect(await consoleSees()).toEqual(f);
  });

  it("a failure after an unfinished run starts a new run of failures", async () => {
    const { syncConnection } = await import("./index.js");
    script = [PART, PASSING, PASSING, PASSING];
    await syncConnection(connectionId, NO_SLEEP);
    await syncConnection(connectionId, NO_SLEEP);
    const row = await stored();
    expect(row.failing_since).toBeInstanceOf(Date);
    expect((await agentSees()).error).toMatchObject({ retrying: true, since: (row.failing_since as Date).toISOString() });
  });
});

describe.skipIf(!HAS_DB)("migration 0026's backfill", () => {
  // The migration's own statement, run inside a transaction that is rolled back, so no other row in the
  // database keeps its effect. MUTATION: drop the "unfinished" clause → the unfinished row gets a start → red.
  it("gives a start to the rows that are failing, and none to an unfinished run or a healthy row", async () => {
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync(new URL("../../db/migrations/0026_connector_failing_since.sql", import.meta.url), "utf8");
    // Both backfills, with the column statement between them (it is a no-op here: the column exists).
    const backfill = sql.slice(sql.indexOf("update connectors set failing_since"));
    expect(backfill).toMatch(/^update connectors set failing_since = last_error_at/);
    expect(backfill).toMatch(/update connectors set needs_person = true/);
    const client = await pool.connect();
    try {
      await client.query("begin");
      let n = 0;
      const make = async (status: string, synced: string | null, errored: string | null) =>
        (
          await client.query(
            `insert into connectors (user_id, credential_id, sector, provider, status, last_synced_at, last_error, last_error_at)
             values ($1, $2, $3, 'gmail', $4, $5::timestamptz, 'x: why', $6::timestamptz) returning id`,
            [TEST_USER, credentialId, `backfill-${n++}`, status, synced, errored],
          )
        ).rows[0].id as string;
      const at = "2026-12-20T10:00:00Z";
      const later = "2026-12-20T11:00:00Z";
      const unfinished = await make("syncing", at, at); // one statement stamped both
      const failed = await make("syncing", at, later);
      const firstLoadFailed = await make("syncing", null, later);
      const errored = await make("error", at, later);
      const healthy = await make("active", at, null);
      const refused = await make("error", at, later);
      await client.query(`update connectors set refused_at = now(), needs_person = false where id = $1`, [refused]);
      await client.query(`update connectors set failing_since = null, needs_person = false where id = any($1)`, [
        [unfinished, failed, firstLoadFailed, errored, healthy],
      ]);
      await client.query(backfill);
      const got = await client.query(`select id, failing_since, needs_person from connectors where id = any($1)`, [
        [unfinished, failed, firstLoadFailed, errored, healthy, refused],
      ]);
      const by = new Map(got.rows.map((r) => [r.id as string, r.failing_since as Date | null]));
      const person = new Map(got.rows.map((r) => [r.id as string, r.needs_person as boolean]));
      expect(by.get(unfinished)).toBeNull();
      expect(by.get(healthy)).toBeNull();
      for (const id of [failed, firstLoadFailed, errored]) expect(by.get(id)?.toISOString()).toBe(new Date(later).toISOString());
      // A recorded refusal needs the person; nothing else is known to.
      expect(person.get(refused)).toBe(true);
      for (const id of [unfinished, failed, firstLoadFailed, errored, healthy]) expect(person.get(id)).toBe(false);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });
});

describe.skipIf(!HAS_DB)("review B1 and B3, through the runner", () => {
  // MUTATION: markError stops writing needs_person, or the runner stops passing the verdict's fact → red.
  it("a failure the classification says is the person's is stored and served so, and a later unknown one clears it", async () => {
    const { syncConnection } = await import("./index.js");
    script = [() => new Error("gmail: calendar list of changes too long — one calendar sent more than 50 parts"), UNKNOWN];
    await syncConnection(connectionId, NO_SLEEP);
    expect((await pool.query(`select needs_person from connectors where id = $1`, [connectionId])).rows[0].needs_person).toBe(true);
    for (const f of [await agentSees(), await consoleSees()]) {
      expect(f.state).toBe("error");
      expect(f.error).toMatchObject({ retrying: true, needs_person: true }); // polled, and only the person can clear it
    }
    await syncConnection(connectionId, NO_SLEEP); // the next failure is one no rule recognizes
    expect((await pool.query(`select needs_person from connectors where id = $1`, [connectionId])).rows[0].needs_person).toBe(false);
    expect((await agentSees()).error).toMatchObject({ retrying: true, needs_person: false });
  });

  // MUTATION: the failed 'syncing' branch ignores the overdue threshold → red.
  it("a connection unheard for three days stays loud when its next run fails in passing", async () => {
    const { syncConnection } = await import("./index.js");
    await syncConnection(connectionId, NO_SLEEP); // a good run
    await ageRow(72 * 60);
    expect(await agentSees()).toMatchObject({ state: "stale", alarm: true });
    calls = 0;
    script = [PASSING, PASSING, PASSING];
    await syncConnection(connectionId, NO_SLEEP);
    const f = await agentSees();
    expect(f).toMatchObject({ state: "stale", alarm: true });
    expect(f.error).toMatchObject({ message: "gmail: calendar server returned 503", retrying: true, needs_person: false });
    expect(await consoleSees()).toEqual(f);
  });
});
