-- 0021 — finance changes, after the review of the first publish build (design note section 15).
--
-- 1. The upgrade is quiet. A database that ran a build with staging and no publish holds staged finance
--    rows that were never judged: that build's stage trigger applied no first-load or history rule, so
--    they include whole first loads. Published now, they would be told as news (a review measured 301
--    entries at the first reconcile, 291 of them history). They are dropped, not published. No reader
--    ever saw a finance entry from such a build (finance was held back), so no horizon has to move.
-- 2. An entry about a merged finance row names every connection whose data it may hold (`members`),
--    so erasing one connection forgets exactly the entries that hold its data
--    (src/changes/forget.ts), and never another bank's.
-- 3. A source that has said more of its history is still arriving (Plaid), and until when that is
--    believed (src/changes/first-load.ts; CHANGE_BOUNDS.historyLoadingDays).
--
-- The migrator applies a file once (its checksum ledger); the columns are added only if missing.

delete from change_log_stage;

alter table change_log add column if not exists members uuid[];

alter table change_log_load add column if not exists history_loading_until timestamptz;
