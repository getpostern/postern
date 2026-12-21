-- 0022 — finance changes are published (ADR 0042; plan docs/specs/know-what-changed.md, "Finance (pull
-- request 2)" and "After the review of the first finance build"; design note sections 17 to 19). The
-- finance dedup now publishes what it staged, at the end of its own transaction (src/changes/publish.ts).
--
-- Right for both starts: a fresh database, and one that ran a build with the record and the read but no
-- finance publish (migrations up to 0021), whose stage trigger staged finance writes that nothing judged.
--
-- 1. Which merged row hid a provider row, before and after the write (`change_log_stage.shadowed_*`). A
--    provider row is served as itself, as the merged row that hides it, or not at all; the publish
--    compares those served ids to tell a join (`replaced`) from a new record. The stage trigger writes it.
-- 2. A posted transaction's link to the pending one it replaced at the source (Plaid
--    `pending_transaction_id`). It is a read-contract field (REGISTRY `finance.transaction`), so an agent
--    can follow the link too. Existing Plaid rows get it from their stored payload, exactly as the
--    connector's normalize now writes it; the migrator's quiet switch makes the backfill record nothing.
-- 3. An entry about a merged finance row names every connection whose data it may hold
--    (`change_log.members`), so erasing one connection forgets exactly the entries that hold its data
--    (src/changes/forget.ts), and never another bank's.
-- 4. A source that has said more of its history is still arriving (Plaid), and until when that is
--    believed (`change_log_load.history_loading_until`; src/changes/first-load.ts).
-- 5. THE UPGRADE IS QUIET. What an older build staged was never judged: its trigger applied no
--    first-load or history rule, so the stage holds whole first loads (a review measured 301 entries at
--    the first reconcile, 291 of them history). It is dropped, not published. It also held some real
--    news, which is lost, so each user's finance horizon moves to this transaction, as a prune moves it
--    (`seen_at`, `moved_by`, migration 0021): a reader holding a cursor from before is told "too old" for
--    finance, never handed a short answer that looks complete. A fresh database has nothing staged, and
--    no horizon moves.
-- 6. Indexes that keep the work of one publish bounded by its batch (CHANGE_BOUNDS.publishBatchRecords),
--    not by the size of the stage or of the record: the oldest staged rows of one user, a record's staged
--    rows, the staged rows that name a merged row, and an earlier `replaced` entry from a pending
--    transaction's id. The stage is small and short-lived; the record's index holds `replaced` entries only.
--
-- Idempotent DDL, an idempotent backfill, and a delete of a table nothing else reads.

-- Every move of a horizon is serialized (src/changes/horizon.ts): the read tells a cursor of each move once.
select pg_advisory_xact_lock(hashtext('postern'), hashtext('change horizon'));

alter table change_log_stage add column if not exists shadowed_before uuid;  -- OLD.shadowed_by_id (null for an insert)
alter table change_log_stage add column if not exists shadowed_after  uuid;  -- NEW.shadowed_by_id (null for a delete)

alter table finance_transactions add column if not exists pending_source_id text;
create index if not exists finance_transactions_pending_link on finance_transactions (connection_id, pending_source_id)
  where pending_source_id is not null;

update finance_transactions t
   set pending_source_id = t.raw ->> 'pending_transaction_id'
  from connectors c
 where c.id = t.connection_id
   and c.provider = 'plaid'
   and t.pending_source_id is null
   and jsonb_typeof(t.raw -> 'pending_transaction_id') = 'string'
   and t.raw ->> 'pending_transaction_id' <> ''
   and t.source_object_id not like 'union:%';

alter table change_log add column if not exists members uuid[];

alter table change_log_load add column if not exists history_loading_until timestamptz;

insert into change_log_horizon (user_id, sector, txid, seq, pruned_at, seen_at, moved_by)
select distinct s.user_id, 'finance', pg_current_xact_id(), 1, now(), now(), pg_current_xact_id()
  from change_log_stage s
on conflict (user_id, sector) do update
  set txid = excluded.txid, seq = excluded.seq, pruned_at = excluded.pruned_at,
      seen_at = greatest(change_log_horizon.seen_at, excluded.seen_at), moved_by = excluded.moved_by
  where (change_log_horizon.txid, change_log_horizon.seq) < (excluded.txid, excluded.seq);

delete from change_log_stage;

create index if not exists change_log_stage_user_seq_idx on change_log_stage (user_id, seq);
create index if not exists change_log_stage_row_idx on change_log_stage (row_id);
create index if not exists change_log_stage_shadowed_before_idx on change_log_stage (shadowed_before)
  where shadowed_before is not null;
create index if not exists change_log_stage_shadowed_after_idx on change_log_stage (shadowed_after)
  where shadowed_after is not null;
create index if not exists change_log_replaced_from_idx on change_log (user_id, (fields -> 'id' ->> 0))
  where kind = 'replaced';
