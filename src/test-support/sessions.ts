// Test-only: no database session of a test file may outlive its work in a transaction. A session left
// `active` or `idle in transaction` (or holding a snapshot) after a file is done holds back the vacuum of
// every later file on the same server (a test that expects an index-only scan with no heap fetches then
// fails), and in production an open transaction holds back every reader of the record. Called at the end of
// a database test file's teardown, after its own cleanup. Imported ONLY from *.test.ts files.

import type pg from "pg";

export interface OpenSession {
  pid: number;
  backend_type: string;
  state: string | null;
  xact_age_ms: number | null;
  holds_snapshot: boolean;
  query: string;
}

/** The sessions on this database, other than the caller's, that are working, in a transaction, or hold a snapshot. */
export async function openSessions(pool: pg.Pool): Promise<OpenSession[]> {
  const r = await pool.query<OpenSession>(
    `select pid, backend_type, state,
            (extract(epoch from now() - xact_start) * 1000)::int as xact_age_ms,
            (backend_xmin is not null) as holds_snapshot,
            left(query, 300) as query
       from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and (state in ('active', 'idle in transaction', 'idle in transaction (aborted)') or backend_xmin is not null)`,
  );
  return r.rows;
}

/**
 * Fail loudly, naming each leftover session's query, when a client session of this database is still working
 * or in a transaction. Background workers (autovacuum) are reported on stderr and do not fail the file: they
 * are the server's, not a test's.
 */
export async function assertNoOpenSessions(pool: pg.Pool, label: string): Promise<void> {
  const rows = await openSessions(pool);
  const clients = rows.filter((r) => r.backend_type === "client backend");
  const others = rows.filter((r) => r.backend_type !== "client backend");
  for (const o of others) process.stderr.write(`[${label}] a ${o.backend_type} is working at teardown: ${o.query}\n`);
  if (clients.length > 0) {
    throw new Error(
      `${label}: ${clients.length} database session(s) left working or in a transaction at teardown: ` +
        clients.map((c) => `[${c.state}, transaction ${c.xact_age_ms ?? "none"} ms, snapshot ${c.holds_snapshot}] ${c.query}`).join(" | "),
    );
  }
}
