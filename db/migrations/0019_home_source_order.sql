-- 0019 — Home Assistant's own order of an entity's versions (plan docs/specs/know-what-changed.md,
-- "Home Assistant (pull request 3a)").
--
-- Two writers write one Home Assistant entity: the full list read after a (re)connect and the live
-- event stream. Every Postern process (the server, and one process for each agent on stdio) runs its
-- own stream. Written without a condition, the writer that commits last wins, and that can be the
-- older value: the cache then holds a stale state and the record of changes gets a false change.
--
-- source_updated_at: Home Assistant's own time of the version the row holds (`last_updated`: "when the
-- state or the attributes last changed", or a removal event's `time_fired`). A live write is refused
-- when it is older than the version stored.
--
-- written_seq: when each write to the row BEGAN, in the order of one database sequence, drawn by the
-- write itself. A full list draws from the same sequence before it asks Home Assistant for its states,
-- so a row whose draw is lower was written before the list began, and the list (Home Assistant's
-- state at that moment) replaces it whatever the times say; a row drawn after the list began was
-- written during it, and Home Assistant's times decide. No clock is compared: a sequence does not step
-- back. src/connectors/homeassistant.ts holds the rules and their bounds.
--
-- Both are infra columns, like ingested_at and deleted_at: not in the REGISTRY, so `query` never serves
-- or filters them and the capture trigger never compares them. get_record and the export return whole
-- rows (`select *`), so an agent sees them there, as it sees ingested_at; neither is secret
-- (source_updated_at repeats what `raw` already holds, written_seq is a counter).
--
-- No backfill: a row written by an older build has nulls here. A null source time never refuses a
-- write, and a null draw counts as written before any list, so an upgrade cannot freeze an entity. The
-- columns get no default (a volatile default would rewrite the table). Idempotent DDL only.
alter table home_entities add column if not exists source_updated_at timestamptz;
create sequence if not exists home_entities_write_seq;
alter table home_entities add column if not exists written_seq bigint;
