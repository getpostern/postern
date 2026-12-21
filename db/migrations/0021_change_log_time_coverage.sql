-- 0021 — what the read of the record of changes needs to know (ADR 0042; the read, src/core/changes.ts).
--
-- An agent may start reading the record of changes from a time instead of a position. The answer must
-- never look complete when it is not, and no call may cost more than about a page, so the read needs four
-- facts the record did not keep:
--
--   * when the current generation of the record began (a restore, or the first start of a build with the
--     record, begins a new one). A time before that is not covered: nothing was recorded then.
--   * the newest `seen_at` that pruning removed, per (user, sector). A time at or before it is not covered
--     for that sector: some of what was seen since then is gone.
--   * which transaction last moved each horizon (`moved_by`). A cursor carries the newest move it was
--     already told about, so one prune is reported once per cursor walk, not on every page after it.
--   * the CLOCK: rows of (time, transaction id) taken about once a minute (src/changes/clock.ts). Every
--     transaction that starts after a row's time gets an id at or above the row's id, so a start from a
--     time can begin at the newest row at or before it, instead of scanning the record from its oldest
--     entry (a scan of up to 500,000 entries per sector).
--
-- Nothing here touches change_log, the large table: no rewrite and no lock on it. The new columns take a
-- default that is not volatile, so Postgres adds them WITHOUT rewriting the rows. That matters for
-- change_log_meta: the restore check compares row 1's system xmin with the witness in row 2, and a rewrite
-- would give row 1 a new xmin and empty the record as if a backup had been restored. On a database that
-- already has a record, `started_at` becomes the time of this migration: later than the real start, so
-- the read says "too old" for a little more than it must, never less. A horizon that exists before this
-- migration gets `moved_by` 1, above the "told about nothing" value 0 that a fresh cursor carries.
--
-- Idempotent DDL only.

alter table change_log_meta add column if not exists started_at timestamptz not null default now();

alter table change_log_horizon add column if not exists seen_at timestamptz;

alter table change_log_horizon add column if not exists moved_by xid8 not null default '1';

create table if not exists change_log_clock (
  generation uuid not null,
  at         timestamptz not null,
  txid       xid8 not null
);
create index if not exists change_log_clock_at_idx on change_log_clock (generation, at);
