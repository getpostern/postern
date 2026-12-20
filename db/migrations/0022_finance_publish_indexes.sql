-- 0022 — the finance publish takes a bounded batch (CHANGE_BOUNDS.publishBatchRecords; design note
-- section 15). These indexes keep the work of one publish bounded by its batch, not by the size of the
-- stage or of the record of changes (src/changes/publish.ts):
--   the oldest eligible staged rows of one user;  a record's staged rows;  the staged rows that name a
--   merged row (its members, before and after a write);  an earlier `replaced` entry from a pending
--   transaction's id.
-- The stage is small and short-lived; the record's index holds `replaced` entries only.

create index if not exists change_log_stage_user_seq_idx on change_log_stage (user_id, seq);
create index if not exists change_log_stage_row_idx on change_log_stage (row_id);
create index if not exists change_log_stage_shadowed_before_idx on change_log_stage (shadowed_before)
  where shadowed_before is not null;
create index if not exists change_log_stage_shadowed_after_idx on change_log_stage (shadowed_after)
  where shadowed_after is not null;
create index if not exists change_log_replaced_from_idx on change_log (user_id, (fields -> 'id' ->> 0))
  where kind = 'replaced';
