-- 0019 — what a start from a TIME needs to know (ADR 0042; the read, src/core/changes.ts).
--
-- An agent may start reading the record of changes from a time instead of a position. The answer must
-- never look complete when it is not, so the read has to know two facts the record did not keep:
--
--   * when the current generation of the record began (a restore, or the first start of a build with the
--     record, begins a new one). A time before that is not covered: nothing was recorded then.
--   * the newest `seen_at` that pruning removed, per (user, sector). A time at or before it is not covered
--     for that sector: some of what was seen since then is gone.
--
-- Both columns take a default that is not volatile, so Postgres adds them WITHOUT rewriting the rows. That
-- matters for change_log_meta: the restore check compares row 1's system xmin with the witness in row 2,
-- and a rewrite would give row 1 a new xmin and empty the record as if a backup had been restored. On a
-- database that already has a record, `started_at` becomes the time of this migration: later than the
-- real start, so the read says "too old" for a little more than it must, never less.
--
-- Idempotent DDL only.

alter table change_log_meta add column if not exists started_at timestamptz not null default now();

alter table change_log_horizon add column if not exists seen_at timestamptz;
