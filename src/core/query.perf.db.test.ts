// The read path's PHYSICAL design, proved against a real Postgres (gated on DATABASE_URL). Three
// suites, one per index family — each seeds a representative domain table with thousands of rows,
// VACUUM ANALYZEs so the planner sees real stats and the visibility map is set, then EXPLAINs the
// EXACT statement the product emits and asserts the plan SHAPE (index name + node type + no Sort +
// no heap fetches + no filter walk). `enable_seqscan` is forced off so the assertions are
// deterministic on a small table rather than at the mercy of the cost model.
//
//   1. wave 11e   — the primary-time partial index (the default sector query).
//   2. perf-2026-08 — the (user_id, connection_id) where deleted_at is null count index, migration
//                     0017: the connectors surface's cached-row count goes Index-Only with ZERO
//                     heap fetches (audit sql-1/sync-3).
//   3. perf-2026-08 — the advertised SELECTIVE filter indexes, migration 0017: a REGISTRY-documented
//                     filter stops at the limit instead of walking the user's live rows (audit sql-3).
//
// Wave 11e — the primary-time partial index proves out against a real Postgres (gated on DATABASE_URL).
// Seeds a representative domain table (finance_transactions) with ~5k live rows via raw SQL under a
// dedicated throwaway user (so parallel db-test files can't contend), then EXPLAINs the SHAPE of the
// default sector query that query() emits — `where user_id=$1 and deleted_at is null order by
// <primaryTime> desc, id asc limit 100`. Proves:
//   * the planner serves it from the new (user_id, <primaryTime> desc, id) where deleted_at is null
//     partial index — an Index/Index-Only Scan — with NO `Sort` node (the trailing id covers the
//     within-ties tiebreak, so even the residual sort is gone). enable_seqscan is forced off so the
//     assertion is deterministic on a small table, not at the mercy of the cost model.
//   * the existing (user_id, connection_id, <primaryTime>) "scope" index is RETAINED (the per-connection
//     drill still needs it) — both indexes coexist in pg_indexes.

import { describe, it, expect, beforeAll, afterAll } from "vitest";

const HAS_DB = !!process.env.DATABASE_URL;
// A DEDICATED throwaway user so this round-trip can't race other db test files (run in parallel).
const TEST_USER = "00000000-0000-0000-0000-0000000042e5";
const SEED_ROWS = 5000;

/** A plan node from EXPLAIN (FORMAT JSON). Children hang off `Plans`. */
interface PlanNode {
  "Node Type": string;
  "Index Name"?: string;
  /** Index-Only Scan only: rows the index could NOT answer alone. 0 = the visibility map covered it. */
  "Heap Fetches"?: number;
  /** EXPLAIN ANALYZE only: rows this node actually emitted (per loop). */
  "Actual Rows"?: number;
  /** EXPLAIN ANALYZE only: rows read and then thrown away — the "walked the table" tell. */
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}

/** Pre-order walk of the plan tree, applying `fn` to every node. */
function walkPlan(node: PlanNode, fn: (n: PlanNode) => void): void {
  fn(node);
  for (const child of node.Plans ?? []) walkPlan(child, fn);
}

/** Every node of the plan for `sql`, flattened — run with enable_seqscan off for determinism. */
async function planNodes(sql: string, values: unknown[]): Promise<PlanNode[]> {
  const { pool } = await import("../db.js");
  // enable_seqscan is session-scoped, so take a dedicated connection and RESET before releasing it.
  const client = await pool.connect();
  try {
    await client.query(`set enable_seqscan = off`);
    const explained = await client.query(`explain (analyze, buffers, format json) ${sql}`, values);
    const root = (explained.rows[0]["QUERY PLAN"] as [{ Plan: PlanNode }])[0].Plan;
    const nodes: PlanNode[] = [];
    walkPlan(root, (n) => nodes.push(n));
    return nodes;
  } finally {
    await client.query(`reset enable_seqscan`);
    client.release();
  }
}

describe.skipIf(!HAS_DB)("primary-time partial index — default query plan", () => {
  let credentialId: string;
  let connId: string;

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(
      `insert into users (id, label) values ($1, 'query-perf-db-test') on conflict (id) do nothing`,
      [TEST_USER],
    );
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, status)
       values ($1, 'simplefin', 'static_token', 'active') returning id`,
      [TEST_USER],
    );
    credentialId = cred.rows[0].id as string;
    const fin = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status)
       values ($1, $2, 'finance', 'simplefin', 'active') returning id`,
      [TEST_USER, credentialId],
    );
    connId = fin.rows[0].id as string;

    // ~5k LIVE transactions in one set-based insert (deleted_at stays null = matches the partial predicate).
    // Distinct posted_at per row so the ORDER BY has a meaningful sort to serve from the index.
    await pool.query(
      `insert into finance_transactions
         (connection_id, user_id, source_object_id, posted_at, amount, currency, description)
       select $1, $2, 'perf-' || g,
              timestamptz '2026-01-01T00:00:00Z' + (g || ' minutes')::interval,
              (g % 100)::numeric, 'USD', 'perf seed ' || g
       from generate_series(1, $3) g`,
      [connId, TEST_USER, SEED_ROWS],
    );
    // Refresh planner stats so the cost model sees the real row count + distribution.
    await pool.query(`analyze finance_transactions`);
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    // FK cascade: credential -> connectors -> domain rows.
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
    await pool.query(`delete from users where id = $1`, [TEST_USER]);
    // NOTE: the pool is closed once, in the FILE-level afterAll at the bottom — ending it here would
    // pull it out from under the suites that follow.
  });

  it("the default sector query uses the partial index and has NO Sort node", async () => {
    const { pool } = await import("../db.js");
    // A dedicated connection: enable_seqscan is session-scoped, so force it OFF here (deterministic on
    // a small table) and RESET before releasing the connection back to the pool.
    const client = await pool.connect();
    try {
      await client.query(`set enable_seqscan = off`);
      // The EXACT shape query() emits for finance.transaction (primaryTime = posted_at, id-asc tiebreak).
      // #34b: finance is a serveDeduped sector, so query() ALSO appends `shadowed_by_id is null` — which
      // is exactly the partial predicate the recreated index now carries (migration 0009), so the planner
      // can still prove the partial index covers the query and serve it sort-free.
      const explain = await client.query(
        `explain (format json)
         select * from finance_transactions
         where user_id = $1 and deleted_at is null and shadowed_by_id is null
         order by posted_at desc, id asc
         limit 100`,
        [TEST_USER],
      );
      const root = (explain.rows[0]["QUERY PLAN"] as [{ Plan: PlanNode }])[0].Plan;

      const nodeTypes: string[] = [];
      const indexNames: string[] = [];
      walkPlan(root, (n) => {
        nodeTypes.push(n["Node Type"]);
        if (n["Index Name"]) indexNames.push(n["Index Name"]);
      });

      // An Index / Index-Only Scan serves the query...
      expect(nodeTypes.some((t) => t === "Index Scan" || t === "Index Only Scan")).toBe(true);
      // ...specifically the new partial index...
      expect(indexNames).toContain("finance_transactions_user_primarytime");
      // ...and the plan is sort-free (the index supplies the full ORDER BY).
      expect(nodeTypes).not.toContain("Sort");
      expect(nodeTypes).not.toContain("Incremental Sort");
    } finally {
      await client.query(`reset enable_seqscan`);
      client.release();
    }
  });

  it("the per-connection-drill scope index is retained alongside the new partial index", async () => {
    const { pool } = await import("../db.js");
    const res = await pool.query<{ indexname: string }>(
      `select indexname from pg_indexes where tablename = 'finance_transactions'`,
    );
    const names = res.rows.map((r) => r.indexname);
    expect(names).toContain("finance_transactions_scope"); // (user_id, connection_id, posted_at) — kept
    expect(names).toContain("finance_transactions_user_primarytime"); // the new partial index
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// perf-2026-08 — the cached-row COUNT index (migration 0017), audit findings sql-1 / sync-3.
// ══════════════════════════════════════════════════════════════════════════════════════════════

const COUNT_USER = "00000000-0000-0000-0000-0000000042e6";

describe.skipIf(!HAS_DB)("connector cached-count partial index — the connectors surface", () => {
  const credentialIds: string[] = [];
  let mailA: string;
  let mailB: string;
  let finA: string;

  // What the fixture MEANS (the numbers the plan assertions ride on):
  //   mailA — 2500 live + 400 tombstoned    → 2500
  //   mailB — 1500 live                      → 1500
  //   finA  — 1000 live + 500 live SHADOWED  → 1500 (the count counts shadowed rows on purpose)
  const MAIL_A_LIVE = 2500;
  const MAIL_A_TOMB = 400;
  const MAIL_B_LIVE = 1500;
  const FIN_UNSHADOWED = 1000;
  const FIN_SHADOWED = 500;

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(
      `insert into users (id, label) values ($1, 'count-perf-db-test') on conflict (id) do nothing`,
      [COUNT_USER],
    );
    // One credential per connection: connectors is unique on (credential_id, sector), and
    // provider_credentials is unique on (user_id, provider) for item-less credentials — so two mail
    // connections mean two providers, exactly as two real mailboxes would.
    const conn = async (provider: string, sector: string): Promise<string> => {
      const cred = await pool.query(
        `insert into provider_credentials (user_id, provider, custody, status)
         values ($1, $2, 'static_token', 'active') returning id`,
        [COUNT_USER, provider],
      );
      credentialIds.push(cred.rows[0].id as string);
      const r = await pool.query(
        `insert into connectors (user_id, credential_id, sector, provider, status)
         values ($1, $2, $3, $4, 'active') returning id`,
        [COUNT_USER, cred.rows[0].id, sector, provider],
      );
      return r.rows[0].id as string;
    };
    mailA = await conn("countperf-a", "mail");
    mailB = await conn("countperf-b", "mail");
    finA = await conn("countperf-fin", "finance");

    const seedMail = async (
      connectionId: string,
      prefix: string,
      n: number,
      tombstoned: boolean,
    ): Promise<void> => {
      await pool.query(
        `insert into mail_messages
           (connection_id, user_id, source_object_id, thread_id, from_address, subject, received_at, folder, deleted_at)
         select $1, $2, $3 || g, 'thr-' || (g % 100), 'sender' || (g % 20) || '@example.com',
                'count seed ' || g,
                timestamptz '2026-02-01T00:00:00Z' + (g || ' minutes')::interval, 'inbox',
                case when $5 then now() else null end
         from generate_series(1, $4) g`,
        [connectionId, COUNT_USER, prefix, n, tombstoned],
      );
    };
    await seedMail(mailA, "cnt-a-", MAIL_A_LIVE, false);
    await seedMail(mailA, "cnt-a-tomb-", MAIL_A_TOMB, true);
    await seedMail(mailB, "cnt-b-", MAIL_B_LIVE, false);

    const seedTxn = async (prefix: string, n: number): Promise<void> => {
      await pool.query(
        `insert into finance_transactions
           (connection_id, user_id, source_object_id, account_source_id, posted_at, amount, currency, description)
         select $1, $2, $3 || g, 'acct-' || (g % 10),
                timestamptz '2026-02-01T00:00:00Z' + (g || ' minutes')::interval,
                (g % 100)::numeric, 'USD', 'count seed ' || g
         from generate_series(1, $4) g`,
        [finA, COUNT_USER, prefix, n],
      );
    };
    await seedTxn("cnt-fin-w-", FIN_UNSHADOWED);
    await seedTxn("cnt-fin-s-", FIN_SHADOWED);
    // Shadow the 's' rows behind one winner (#34b): LIVE rows that query() hides but the cached-row
    // count must still count — the whole reason the count index is NOT the `_user_primarytime` one.
    await pool.query(
      `update finance_transactions
          set shadowed_by_id = (select id from finance_transactions
                                 where user_id = $1 and source_object_id = 'cnt-fin-w-1'),
              dedup_status = 'shadow'
        where user_id = $1 and source_object_id like 'cnt-fin-s-%'`,
      [COUNT_USER],
    );

    // VACUUM (not just ANALYZE): an Index-Only Scan can only skip the heap where the visibility map
    // says a page is all-visible, so without this "Heap Fetches: 0" would be untestable, not false.
    await pool.query(`vacuum analyze mail_messages`);
    await pool.query(`vacuum analyze finance_transactions`);
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = any($1)`, [credentialIds]);
    await pool.query(`delete from users where id = $1`, [COUNT_USER]);
  });

  it("every domain table has the count index, and the finance ones are NOT shadow-partial", async () => {
    const { pool } = await import("../db.js");
    const { allDomainTables } = await import("./schema.js");
    const res = await pool.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes where indexname like '%\\_user\\_conn\\_live'`,
    );
    const byName = new Map(res.rows.map((r) => [r.indexname, r.indexdef]));
    for (const t of allDomainTables()) {
      const def = byName.get(`${t.table}_user_conn_live`);
      // The REGISTRY is the source of truth for "every domain table" — a new sector that forgets its
      // count index fails HERE, not in production.
      expect(def, `${t.table} is missing its count index`).toBeDefined();
      expect(def).toContain("(user_id, connection_id)");
      expect(def).toContain("WHERE (deleted_at IS NULL)");
      // ...and NOT `and shadowed_by_id is null`: the cached-row count counts shadowed rows.
      expect(def).not.toContain("shadowed_by_id");
    }
  });

  it("the connectors-list count statement is an Index-Only Scan with ZERO heap fetches", async () => {
    // The EXACT statement listConnectorsEnriched now emits, once per DISTINCT domain table.
    const nodes = await planNodes(
      `select connection_id, count(*)::int as n from mail_messages
        where user_id = $1 and deleted_at is null
        group by connection_id`,
      [COUNT_USER],
    );
    const scan = nodes.find((n) => n["Index Name"] === "mail_messages_user_conn_live");
    expect(scan, `no scan on the count index; plan was ${nodes.map((n) => n["Node Type"]).join(" > ")}`).toBeDefined();
    // Index-ONLY: the index carries both counted columns AND the tombstone predicate, so the count
    // never touches the heap. Before 0017 the best available plan re-read every row's heap tuple
    // just to evaluate `deleted_at is null`.
    expect(scan!["Node Type"]).toBe("Index Only Scan");
    expect(scan!["Heap Fetches"]).toBe(0);
  });

  it("the grouped count returns the same per-connection numbers, tombstones excluded", async () => {
    const { pool } = await import("../db.js");
    const res = await pool.query<{ connection_id: string; n: number }>(
      `select connection_id, count(*)::int as n from mail_messages
        where user_id = $1 and deleted_at is null
        group by connection_id`,
      [COUNT_USER],
    );
    const byConn = new Map(res.rows.map((r) => [r.connection_id, r.n]));
    expect(byConn.get(mailA)).toBe(MAIL_A_LIVE); // the 400 tombstones do NOT count
    expect(byConn.get(mailB)).toBe(MAIL_B_LIVE);
  });

  it("the finance count index still counts SHADOWED rows (it is not the shadow-partial index)", async () => {
    const nodes = await planNodes(
      `select connection_id, count(*)::int as n from finance_transactions
        where user_id = $1 and deleted_at is null
        group by connection_id`,
      [COUNT_USER],
    );
    const scan = nodes.find((n) => n["Index Name"] === "finance_transactions_user_conn_live");
    expect(scan, `no scan on the finance count index; plan was ${nodes.map((n) => n["Node Type"]).join(" > ")}`).toBeDefined();
    expect(scan!["Node Type"]).toBe("Index Only Scan");
    expect(scan!["Heap Fetches"]).toBe(0);
    // …and the number it produces INCLUDES the shadowed rows (the count means "rows this connection
    // cached", never "rows query() serves").
    const { pool } = await import("../db.js");
    const res = await pool.query<{ n: number }>(
      `select count(*)::int as n from finance_transactions
        where user_id = $1 and deleted_at is null
        group by connection_id`,
      [COUNT_USER],
    );
    expect(res.rows[0].n).toBe(FIN_UNSHADOWED + FIN_SHADOWED);
  });

  it("the per-connection DETAIL count is served by the same index, index-only", async () => {
    // The statement getConnectionDetail still emits (one connection, tight equality range).
    const nodes = await planNodes(
      `select count(*)::int as n from mail_messages
        where connection_id = $1 and user_id = $2 and deleted_at is null`,
      [mailA, COUNT_USER],
    );
    const scan = nodes.find((n) => n["Index Name"] === "mail_messages_user_conn_live");
    expect(scan, `no scan on the count index; plan was ${nodes.map((n) => n["Node Type"]).join(" > ")}`).toBeDefined();
    expect(scan!["Node Type"]).toBe("Index Only Scan");
    expect(scan!["Heap Fetches"]).toBe(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// perf-2026-08 — the advertised SELECTIVE filter indexes (migration 0017), audit finding sql-3.
// ══════════════════════════════════════════════════════════════════════════════════════════════

const FILTER_USER = "00000000-0000-0000-0000-0000000042e7";
const FILTER_ROWS = 5000;
// The selective values sit on the OLDEST rows, so a primaryTime-desc walk (the pre-0017 plan) has to
// traverse essentially the whole table before it can fill a page. That is what makes the
// "no Rows Removed by Filter" assertion a real falsifier rather than a tautology.
const RARE_THREAD_ROWS = 15;
const RARE_FROM_ROWS = 20;
const RARE_ACCOUNT_ROWS = 20;
const PAGE = 101; // query()'s limit+1 probe for the default limit of 100

describe.skipIf(!HAS_DB)("advertised-filter indexes — a selective filter stops at the limit", () => {
  let credentialId: string;
  let mailConn: string;
  let finConn: string;

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(
      `insert into users (id, label) values ($1, 'filter-perf-db-test') on conflict (id) do nothing`,
      [FILTER_USER],
    );
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, status)
       values ($1, 'filterperf', 'static_token', 'active') returning id`,
      [FILTER_USER],
    );
    credentialId = cred.rows[0].id as string;
    const conn = async (sector: string): Promise<string> => {
      const r = await pool.query(
        `insert into connectors (user_id, credential_id, sector, provider, status)
         values ($1, $2, $3, 'filterperf', 'active') returning id`,
        [FILTER_USER, credentialId, sector],
      );
      return r.rows[0].id as string;
    };
    mailConn = await conn("mail");
    finConn = await conn("finance");

    await pool.query(
      `insert into mail_messages
         (connection_id, user_id, source_object_id, thread_id, from_address, subject, received_at, folder)
       select $1, $2, 'flt-' || g,
              case when g <= $4 then 'thread-rare' else 'thread-' || (g % 400) end,
              case when g <= $5 then 'rare@example.com' else 'bulk-' || (g % 50) || '@example.com' end,
              'filter seed ' || g,
              timestamptz '2026-03-01T00:00:00Z' + (g || ' minutes')::interval, 'inbox'
       from generate_series(1, $3) g`,
      [mailConn, FILTER_USER, FILTER_ROWS, RARE_THREAD_ROWS, RARE_FROM_ROWS],
    );
    await pool.query(
      `insert into finance_transactions
         (connection_id, user_id, source_object_id, account_source_id, posted_at, amount, currency, description)
       select $1, $2, 'flt-fin-' || g,
              case when g <= $4 then 'acct-rare' else 'acct-' || (g % 50) end,
              timestamptz '2026-03-01T00:00:00Z' + (g || ' minutes')::interval,
              (g % 100)::numeric, 'USD', 'filter seed ' || g
       from generate_series(1, $3) g`,
      [finConn, FILTER_USER, FILTER_ROWS, RARE_ACCOUNT_ROWS],
    );
    await pool.query(`vacuum analyze mail_messages`);
    await pool.query(`vacuum analyze finance_transactions`);
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
    await pool.query(`delete from users where id = $1`, [FILTER_USER]);
  });

  /** The shared shape assertion: the named index serves it, sort-free, with no filter walk. */
  function expectBoundedIndexScan(nodes: PlanNode[], indexName: string, expectedRows: number): void {
    const types = nodes.map((n) => n["Node Type"]);
    const scan = nodes.find((n) => n["Index Name"] === indexName);
    expect(scan, `no scan on ${indexName}; plan was ${types.join(" > ")}`).toBeDefined();
    expect(scan!["Node Type"] === "Index Scan" || scan!["Node Type"] === "Index Only Scan").toBe(true);
    // The index supplies the ORDER BY, so there is nothing left to sort.
    expect(types).not.toContain("Sort");
    expect(types).not.toContain("Incremental Sort");
    // …and nothing was read only to be thrown away. Without the index the planner walks
    // <table>_user_primarytime newest-first and discards ~every live row before it finds these.
    for (const n of nodes) expect(n["Rows Removed by Filter"] ?? 0).toBe(0);
    // The scan stopped at the matching rows, well inside the page — it never walked the table.
    expect(scan!["Actual Rows"]).toBe(expectedRows);
    expect(expectedRows).toBeLessThan(PAGE);
  }

  it("mail thread_id — the documented thread drill uses mail_messages_user_thread", async () => {
    const sql = `select * from mail_messages
        where "thread_id" = $1 and "user_id" = $2 and "deleted_at" is null
        order by "received_at" desc, "id" asc
        limit ${PAGE}`;
    const { pool } = await import("../db.js");
    // The seed really is selective (15 of 5000) — otherwise the plan assertion proves nothing.
    const rows = await pool.query(sql, ["thread-rare", FILTER_USER]);
    expect(rows.rowCount).toBe(RARE_THREAD_ROWS);
    expectBoundedIndexScan(await planNodes(sql, ["thread-rare", FILTER_USER]), "mail_messages_user_thread", RARE_THREAD_ROWS);
  });

  it("mail from_address — the documented correspondent filter uses mail_messages_user_from", async () => {
    const sql = `select * from mail_messages
        where "from_address" = $1 and "user_id" = $2 and "deleted_at" is null
        order by "received_at" desc, "id" asc
        limit ${PAGE}`;
    const { pool } = await import("../db.js");
    const rows = await pool.query(sql, ["rare@example.com", FILTER_USER]);
    expect(rows.rowCount).toBe(RARE_FROM_ROWS);
    expectBoundedIndexScan(await planNodes(sql, ["rare@example.com", FILTER_USER]), "mail_messages_user_from", RARE_FROM_ROWS);
  });

  it("finance account_source_id — the intra-sector link uses finance_transactions_user_account", async () => {
    // finance is serveDeduped, so query() also appends `shadowed_by_id is null` — which is exactly
    // this index's partial predicate, so the planner can still prove it covers the query.
    const sql = `select * from finance_transactions
        where "account_source_id" = $1 and "user_id" = $2 and "deleted_at" is null and "shadowed_by_id" is null
        order by "posted_at" desc, "id" asc
        limit ${PAGE}`;
    const { pool } = await import("../db.js");
    const rows = await pool.query(sql, ["acct-rare", FILTER_USER]);
    expect(rows.rowCount).toBe(RARE_ACCOUNT_ROWS);
    expectBoundedIndexScan(
      await planNodes(sql, ["acct-rare", FILTER_USER]),
      "finance_transactions_user_account",
      RARE_ACCOUNT_ROWS,
    );
  });

  it("the default sector query is UNCHANGED — still the primary-time partial index, still sort-free", async () => {
    // The new filter indexes must not steal the wave-11e plan for the unfiltered screen.
    const nodes = await planNodes(
      `select * from mail_messages
        where "user_id" = $1 and "deleted_at" is null
        order by "received_at" desc, "id" asc
        limit ${PAGE}`,
      [FILTER_USER],
    );
    expect(nodes.map((n) => n["Index Name"]).filter(Boolean)).toContain("mail_messages_user_primarytime");
    expect(nodes.map((n) => n["Node Type"])).not.toContain("Sort");
  });
});

// The ONE place this file closes the pool: a file-level hook, so it runs after every suite above.
afterAll(async () => {
  if (!HAS_DB) return;
  const { pool } = await import("../db.js");
  await pool.end();
});
