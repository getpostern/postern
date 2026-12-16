-- Wave perf-2026-08 — the read path's PHYSICAL design: connector-count + advertised-filter indexes.
-- (Audit findings sql-1 / sync-3 / sql-3, docs/specs/notes/perf-audit-2026-08-14.md.)
--
-- Two independent halves, both additive and idempotent (create index if not exists). No column, no
-- constraint, no semantics: only physical design. Plain (non-CONCURRENTLY) CREATE INDEX inside the
-- migrator's transaction — single-operator tables, same call as wave 11e's 0006.
--
-- ── HALF 1: the connector cached-row COUNT (one partial index per domain table) ──────────────────
-- The Console polls /api/connectors every 15s, and each poll counts a connection's live rows:
--   select count(*) from <table> where connection_id = $1 and user_id = $2 and deleted_at is null
-- (plus the grouped `where user_id = $1 and deleted_at is null group by connection_id` form this
-- wave collapses the N+1 into). NO existing index can serve either one index-only: `<table>_scope`
-- is (user_id, connection_id, <primaryTime>) with NO deleted_at, so every counted row costs a heap
-- visibility fetch just to test the tombstone; `<table>_user_primarytime` is partial on deleted_at
-- but leads (user_id, <primaryTime>) with no connection_id. So each count was O(every row that
-- connection ever cached) and grew with mail/health volume forever.
--
-- (user_id, connection_id) WHERE deleted_at is null is exactly the count's key set and exactly its
-- predicate, so both shapes become an Index Only Scan with zero heap fetches.
--
-- The finance predicate is `deleted_at is null` ALONE — deliberately NOT the
-- `and shadowed_by_id is null` the finance `_user_primarytime` partials carry. The cached-row count
-- COUNTS SHADOWED ROWS ON PURPOSE (it is "rows this connection cached", not "rows query() serves"),
-- so widening those existing indexes instead of adding these would silently change what the number
-- means. These are NEW indexes; nothing existing is touched or dropped.
create index if not exists finance_accounts_user_conn_live      on finance_accounts      (user_id, connection_id) where deleted_at is null;
create index if not exists finance_transactions_user_conn_live  on finance_transactions  (user_id, connection_id) where deleted_at is null;
create index if not exists finance_holdings_user_conn_live      on finance_holdings      (user_id, connection_id) where deleted_at is null;
create index if not exists health_samples_user_conn_live        on health_samples        (user_id, connection_id) where deleted_at is null;
create index if not exists health_workouts_user_conn_live       on health_workouts       (user_id, connection_id) where deleted_at is null;
create index if not exists health_sleep_sessions_user_conn_live on health_sleep_sessions (user_id, connection_id) where deleted_at is null;
create index if not exists mail_messages_user_conn_live         on mail_messages         (user_id, connection_id) where deleted_at is null;
create index if not exists contacts_user_conn_live              on contacts              (user_id, connection_id) where deleted_at is null;
create index if not exists calendar_events_user_conn_live       on calendar_events       (user_id, connection_id) where deleted_at is null;
create index if not exists home_entities_user_conn_live         on home_entities         (user_id, connection_id) where deleted_at is null;

-- ── HALF 2: the advertised SELECTIVE filters on the tables that grow ─────────────────────────────
-- The REGISTRY publishes ~90 filterable/sortable columns, but health_samples_metric was the only
-- non-scope, non-primaryTime domain index in the tree.
-- query() emits a plain `"col" = $n`, so a selective filter had to walk the user's live rows
-- newest-first off `<table>_user_primarytime`, heap-fetching each one, until limit+1 rows matched —
-- i.e. read EVERY live row of the table to answer one narrow question.
--
-- Shaped to the exact statement query() emits, so the index supplies the ORDER BY as well as the
-- predicate and the scan stops at the limit with NO Sort node:
--   where "<col>" = $1 and "user_id" = $2 and "deleted_at" is null
--   order by "<primaryTime>" desc, "id" asc limit $3
-- Hence the trailing (<primaryTime> desc, id) on each: the leading columns are equalities, so the
-- remaining index order IS the ORDER BY. (Same reasoning as 0006; the `id` tiebreak kills even the
-- residual sort.)
--
-- WHICH columns: exactly the set the 2026-08-14 perf audit named in finding sql-3 as narrowed by its
-- verifier — the high-cardinality filters on the tables that GROW. Only ONE of the three is also a
-- fieldDocs-documented column (finance.transaction.account_source_id, schema.ts); the mail pair is
-- here on the audit's selectivity evidence, NOT on any fieldDocs claim (mail's fieldDocs cover
-- snippet/folder/importance only). The single fieldDoc that literally says "the cheapest filter"
-- (home_entities.domain) is deliberately NOT indexed — see below.
--
-- Deliberately NOT indexed — low-cardinality or small-table filters (home_entities.domain,
-- calendar_events.status, contacts.primary_email), where a broad filter already terminates early on
-- the primaryTime walk, and NOT the Console's sortable headers (a top-N sort at single-user volume
-- is fine, and a per-column index taxes every ingest write). No pg_trgm / search index (sql-4 stays
-- parked on volume evidence).
create index if not exists mail_messages_user_thread on mail_messages (user_id, thread_id, received_at desc, id)
  where deleted_at is null;
create index if not exists mail_messages_user_from on mail_messages (user_id, from_address, received_at desc, id)
  where deleted_at is null;
-- finance IS a serveDeduped sector, so query() also appends `shadowed_by_id is null` on this path —
-- the predicate below therefore mirrors the finance `_user_primarytime` partials (migration 0009),
-- and the planner can prove the index covers the served query. (The `includeShadowed` drill-through
-- omits that predicate and simply falls back to the wider indexes — a rare, explicit path.)
create index if not exists finance_transactions_user_account on finance_transactions (user_id, account_source_id, posted_at desc, id)
  where deleted_at is null and shadowed_by_id is null;
