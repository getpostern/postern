-- 0020 — finance changes are published (ADR 0042, plan docs/specs/know-what-changed.md, design note
-- section 13). The finance dedup now publishes what it staged, at the end of its own transaction
-- (src/changes/publish.ts). Two things the publish needs that the rows did not carry:
--
-- 1. Which merged row hid a provider row, before and after the write. A provider row is served as
--    itself, as the merged row that hides it, or not at all; the publish compares those served ids
--    to tell a join (`replaced`) from a new record. Written by the generated stage trigger.
-- 2. A posted transaction's link to the pending one it replaced at the source (Plaid
--    `pending_transaction_id`). It is a read-contract field (REGISTRY `finance.transaction`), so an
--    agent can follow the link too, and the publish turns "pending removed + posted added" into one
--    `replaced`. Existing Plaid rows get it from their stored payload, exactly as the connector's
--    normalize now writes it; this backfill runs under the migrator's quiet switch, so it records nothing.
--
-- Idempotent DDL and an idempotent backfill only. The migrator may run before or after 0019.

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
