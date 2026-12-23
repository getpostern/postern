-- 0026 — when the present run of failures began, and whether the person must act
-- (docs/specs/when-a-source-goes-quiet.md, Part 1).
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

-- needs_person: the classification of the failure that put the row in 'error' says that a human must act
-- (src/sync/retryability.ts explainSyncError, `needsPerson`: a refusal, a vault that will not open, an app
-- that is not set up, a declared terminal pattern, the universal terminal words). markError writes it on
-- EVERY call, as it writes refused_at, so it always speaks for the failure that put the row in 'error', and
-- it is read only with that status. core/freshness.ts serves it as error.needs_person. It is not refused_at:
-- refused_at says "stop sending this credential", and only a recognized refusal sets it. A row that is in
-- 'error' when this applies gets true when its refusal is recorded (every refusal needs the person), false
-- otherwise, and its next failure records the truth.
alter table connectors add column if not exists needs_person boolean not null default false;
update connectors set needs_person = true where status = 'error' and refused_at is not null and not needs_person;
