-- 0026 — when the present run of failures began (docs/specs/when-a-source-goes-quiet.md, Part 1).
--
-- A failed run used to re-stamp last_error_at, so a connection that had failed ten runs in a row showed
-- the tenth failure as "since". This column holds the first one: the runner sets it on a failed run when
-- the row is not already failing, keeps it while the row stays 'syncing' or 'error' (a held refusal's
-- daily attempt does not move it), and clears it on a good run and on an unfinished one (a run that stored
-- what it read and said it could not finish is not a failure). A run that fails from 'active' (after a
-- good run, a resume or a reconnect) starts a new run of failures. core/freshness.ts serves it as the
-- health tuple's error.since, and counts from it the bound past which a connection that keeps retrying is
-- loud.
--
-- last_error_at keeps its meaning (the latest failure). refused_at (0025) is now read too: core/
-- freshness.ts tells a refused sign-in (the person must act) from a failure Postern tries again. The
-- sentence in 0025 that "nothing serves this column" was true when it was written; 0025 is not edited
-- (an applied migration is frozen).
--
-- A NEW COLUMN, like 0011, 0019 and 0025: separate from status (the scan, ingest and describe filters keep
-- their meaning). A row that is failing when this applies takes its latest failure as the start of its
-- run: the best that is known, and its next good run clears it. A row left 'syncing' by an UNFINISHED run
-- is not failing and gets none: that write stamps last_synced_at and last_error_at in one statement, so the
-- two are equal, where a failed run leaves last_synced_at behind.
--
-- Additive + idempotent (re-applies safely on an existing volume; `add column if not exists` no-ops, and
-- the backfill only fills a NULL).
alter table connectors add column if not exists failing_since timestamptz;
update connectors set failing_since = last_error_at
 where failing_since is null and last_error_at is not null
   and (status = 'error' or (status = 'syncing' and last_error_at is distinct from last_synced_at));
