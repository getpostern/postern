-- 0023 — when Postern began to watch a connection (ADR 0042, plan docs/specs/know-what-changed.md,
-- "After the review of the first claims build").
--
-- A connector may claim that an appearance is not news only when the SOURCE says the record has not
-- changed since before Postern began to watch the connection: loaded history, like a first load. The
-- connector cannot derive that moment from `since` (the last read covered other records), so the record
-- keeps it: the start of the full read that ended the first load, set with `loaded` and cleared with it
-- by an erase (src/changes/first-load.ts). A loaded row without it (one loaded before this migration)
-- reads as the connection's creation, which is earlier, so it can only make a connector claim less.
--
-- Idempotent DDL only.

alter table change_log_load add column if not exists watching_since timestamptz;
