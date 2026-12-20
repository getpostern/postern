-- 0018 — the record of changes (ADR 0042, plan docs/specs/know-what-changed.md).
--
-- Postern keeps a BOUNDED record of real changes to the data it holds: a record appeared, changed, was
-- removed at the source, came back, or is now served under another id. This migration creates the
-- tables only. The capture TRIGGERS on the domain tables are not here: they are generated from the
-- REGISTRY at every start (src/changes/capture.ts, run inside the migrator's lock), so that a new sector
-- needs its REGISTRY entry and nothing more. A start whose generated definitions already match the
-- catalog changes nothing.
--
-- Idempotent DDL only (this file must survive a replay on a database that already has these objects).

-- One row per recorded change. The position is (txid, seq): txid is the id of the transaction that wrote
-- the entry, and a read returns only entries below the snapshot's xmin (src/changes/position.ts) — a
-- plain sequence would let a transaction that inserted first and committed last be skipped for ever.
-- No foreign key on user_id: deleting a user cascades its connectors, which cascades this table.
create table if not exists change_log (
  seq              bigint generated always as identity,
  txid             xid8 not null default pg_current_xact_id(),
  change_id        uuid not null default gen_random_uuid(),  -- never reused, also across a restore
  user_id          uuid not null,
  connection_id    uuid not null references connectors(id) on delete cascade,
  sector           text not null,
  object           text,            -- null is reserved for a later entry about a connection, not a row
  row_id           uuid,
  source_object_id text,
  kind             text not null check (kind in ('appeared', 'changed', 'removed', 'returned', 'replaced')),
  fields           jsonb,           -- {field: [before, after]}; a jsonb column diffs by top-level key
  seen_at          timestamptz not null default now()
);
create index if not exists change_log_position_idx on change_log (user_id, sector, txid, seq);

-- Finance writes are STAGED here: the agent hears about the served (deduplicated) view, which only the
-- finance dedup decides, after the rows are written. Nothing reads this table in this migration's
-- release; the publish step comes with the next change. No foreign key on connection_id on purpose: a
-- connector cascade that deletes a merged row fires a staging insert naming that same connector, and a
-- foreign key would fail that delete. Orphans are swept by the prune.
create table if not exists change_log_stage (
  seq              bigint generated always as identity,
  txid             xid8 not null default pg_current_xact_id(),
  user_id          uuid not null,
  connection_id    uuid not null,
  object           text not null,
  row_id           uuid not null,
  source_object_id text not null,
  op               text not null check (op in ('insert', 'update', 'delete')),
  served_before    boolean,          -- null for an insert
  served_after     boolean not null,
  fields           jsonb,
  seen_at          timestamptz not null default now()
);
create index if not exists change_log_stage_position_idx on change_log_stage (user_id, txid, seq);

-- The newest pruned position per (user, sector): a reader behind it is told "too old".
create table if not exists change_log_horizon (
  user_id   uuid not null,
  sector    text not null,
  txid      xid8 not null,
  seq       bigint not null,
  pruned_at timestamptz not null default now(),
  primary key (user_id, sector)
);

-- The first load of each connection, held as a fact (src/changes/first-load.ts). Until it is over, the
-- connection's writes record nothing: they are history being loaded. It is over when a full read that
-- STARTED in the current epoch has finished; every erase of the connection's data starts a new epoch, in
-- the delete's own transaction. No row = epoch 0, not loaded. Never derived from last_synced_at, so a
-- connection made before this migration also starts unloaded: its first full read after the upgrade is
-- its first load.
create table if not exists change_log_load (
  connection_id  uuid primary key references connectors(id) on delete cascade,
  epoch          bigint not null default 0,
  loaded         boolean not null default false,
  history_before timestamptz  -- push sources: an appearance dated before this is loaded history
);

-- The record's generation (row 1) and the restore witness (row 2 holds row 1's system xmin, which a
-- restore cannot keep). Written only by the start-up check in src/changes/capture.ts.
create table if not exists change_log_meta (
  id         smallint primary key check (id in (1, 2)),
  generation uuid,
  witness    text
);
