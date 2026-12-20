// Pruning the record of changes compares POSITIONS AS NUMBERS (ADR 0042; plan `know-what-changed`, the
// trap "A position is two numbers"). Against a real Postgres, gated on DATABASE_URL (a *_test database).
//
// A position is (txid xid8, seq bigint). Sorted as text, "100" comes before "95": the first build's prune
// read its keep-position back as text and ordered by the text, so it removed entries the bounds say must
// stay and moved the horizon past them. The probe that found it depended on where the database's
// counters happened to be. These tests do not: every entry is PLANTED at an explicit position that
// crosses a power of ten in BOTH numbers (the transaction id just below the read gate, so the prune may
// touch it; the sequence number with `overriding system value`), so the text order and the number order
// disagree on every run.
//
// A user of its own: the bounds are per (user, sector), so no other test's entries share these sectors.
// All data is invented.

import { describe, it, expect, beforeAll, afterAll } from "vitest";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-00000000c4a7";
/** The sequence numbers cross this power of ten (fixed: the entries are planted, not drawn). */
const S = 10_000_000n;

let pool: typeof import("../db.js").pool;

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from connectors where user_id = $1`, [USER]); // cascades the entries
  await pool.query(`delete from provider_credentials where user_id = $1`, [USER]);
  await pool.query(`delete from change_log_horizon where user_id = $1`, [USER]);
  await pool.end();
});

let credSeq = 0;
async function makeConn(sector: string, provider: string): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, $2, 'static_token', $3) returning id`,
    [USER, provider, `prune-item-${process.pid}-${++credSeq}`],
  );
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, $3, $4, 'active') returning id`,
    [USER, cred.rows[0].id, sector, provider],
  );
  return conn.rows[0].id as string;
}

/**
 * A power of ten T, with T - 2 .. T all below the read gate: the prune only touches entries whose
 * transaction has finished, and a planted entry carries whatever transaction id we give it.
 */
async function txidPowerOfTen(): Promise<bigint> {
  const r = await pool.query<{ x: string }>(`select pg_snapshot_xmin(pg_current_snapshot())::text as x`);
  const xmin = BigInt(r.rows[0].x);
  let t = 10n;
  while (t * 10n < xmin) t *= 10n;
  expect(t).toBeLessThan(xmin); // any cluster has used more than 10 transaction ids
  return t;
}

/** Plant entries at explicit positions. `daysOld` dates them for the age bound. */
async function plant(conn: string, sector: string, at: Array<[bigint, bigint]>, daysOld: number): Promise<void> {
  await pool.query(
    `insert into change_log (txid, seq, user_id, connection_id, sector, object, kind, seen_at)
     overriding system value
     select p.txid::xid8, p.seq::bigint, $1, $2, $3, 'x', 'changed', now() - make_interval(days => $4)
       from unnest($5::text[], $6::text[]) as p(txid, seq)`,
    [USER, conn, sector, daysOld, at.map(([t]) => t.toString()), at.map(([, q]) => q.toString())],
  );
}

/** The entries left, in NUMBER order, as "txid/seq". */
async function left(conn: string): Promise<string[]> {
  const r = await pool.query<{ p: string }>(
    `select l.txid::text || '/' || l.seq::text as p from change_log l where l.connection_id = $1 order by l.txid, l.seq`,
    [conn],
  );
  return r.rows.map((x) => x.p);
}

async function horizon(sector: string): Promise<string | null> {
  const r = await pool.query<{ p: string }>(
    `select h.txid::text || '/' || h.seq::text as p from change_log_horizon h where h.user_id = $1 and h.sector = $2`,
    [USER, sector],
  );
  return r.rows[0]?.p ?? null;
}

const pos = (t: bigint, q: bigint): string => `${t}/${q}`;

describe.skipIf(!HAS_DB)("change record prune: positions are numbers", () => {
  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'change-prune-test') on conflict (id) do nothing`, [USER]);
  });

  // Mutations, each red on its own: the age pass's keep-position ordered by the text of txid only; by
  // the text of seq only; by both (the first build).
  it("age: only the old prefix goes, when the young entries cross a power of ten in txid and in seq", async () => {
    const { pruneChangeLog } = await import("./prune.js");
    const T = await txidPowerOfTen();
    const conn = await makeConn("contacts", "prune_contacts_age");
    // In number order: two old entries, then six young ones. Within T - 1 the young sequence numbers
    // cross S; the young entries also cross from T - 1 to T. As text, (T, …) sorts before (T - 1, …)
    // and S before S - 1, so a text order would take a later young entry for the first one.
    await plant(conn, "contacts", [[T - 1n, S - 3n], [T - 1n, S - 2n]], 40);
    await plant(conn, "contacts", [[T - 1n, S - 1n], [T - 1n, S], [T - 1n, S + 1n], [T, 5n], [T, S - 1n], [T, S]], 1);
    const r = await pruneChangeLog();
    expect(r.ran).toBe(true);
    expect(await left(conn)).toEqual([
      pos(T - 1n, S - 1n),
      pos(T - 1n, S),
      pos(T - 1n, S + 1n),
      pos(T, 5n),
      pos(T, S - 1n),
      pos(T, S),
    ]);
    expect(await horizon("contacts")).toBe(pos(T - 1n, S - 2n)); // the newest entry pruned, no further
  });

  // Mutations, each red on its own: the size pass's keep-position ordered by the text of txid only; by
  // the text of seq only; by both (the first build); and the size pass skipped.
  it("size: exactly the oldest entries beyond the cap go, across a power of ten in txid and in seq; another sector is untouched", async () => {
    const { pruneChangeLog } = await import("./prune.js");
    const { CHANGE_BOUNDS } = await import("./bounds.js");
    const T = await txidPowerOfTen();
    const cap = BigInt(CHANGE_BOUNDS.maxEntriesPerSector);
    const conn = await makeConn("calendar", "prune_calendar_size");
    const other = await makeConn("health", "prune_health_size");
    await plant(other, "health", [[T - 1n, S - 1n], [T - 1n, S], [T, 1n], [T, S]], 1);
    // cap + 25 young entries. The 35 oldest are in T - 1, with sequence numbers S - 20 .. S + 14 (they
    // cross S); the other cap - 10 are in T, numbered 1 .. cap - 10. The 25 oldest must go:
    // (T - 1, S - 20) .. (T - 1, S + 4). As text, T sorts before T - 1 and S before S - 20.
    await pool.query(
      `insert into change_log (txid, seq, user_id, connection_id, sector, object, kind, seen_at)
       overriding system value
       select $1::xid8, $2::bigint + g, $3, $4, 'calendar', 'x', 'changed', now() - interval '1 day'
         from generate_series(-20, 14) g`,
      [(T - 1n).toString(), S.toString(), USER, conn],
    );
    await pool.query(
      `insert into change_log (txid, seq, user_id, connection_id, sector, object, kind, seen_at)
       overriding system value
       select $1::xid8, g, $2, $3, 'calendar', 'x', 'changed', now() - interval '1 day'
         from generate_series(1, $4::bigint) g`,
      [T.toString(), USER, conn, (cap - 10n).toString()],
    );
    try {
      const r = await pruneChangeLog();
      expect(r.ran).toBe(true);
      const n = await pool.query<{ n: string; first: string; last: string }>(
        `select count(*)::text as n,
                (select l.txid::text || '/' || l.seq::text from change_log l
                  where l.connection_id = $1 order by l.txid, l.seq limit 1) as first,
                (select l.txid::text || '/' || l.seq::text from change_log l
                  where l.connection_id = $1 order by l.txid desc, l.seq desc limit 1) as last
           from change_log where connection_id = $1`,
        [conn],
      );
      expect(BigInt(n.rows[0].n)).toBe(cap);
      expect(n.rows[0].first).toBe(pos(T - 1n, S + 5n)); // the 26th oldest is the oldest kept
      expect(n.rows[0].last).toBe(pos(T, cap - 10n)); // the newest is still there
      expect(await horizon("calendar")).toBe(pos(T - 1n, S + 4n));
      expect(await left(other)).toHaveLength(4);
    } finally {
      await pool.query(`delete from change_log where connection_id = $1`, [conn]);
    }
  }, 120_000);
});
