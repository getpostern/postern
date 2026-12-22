-- 0028 — the present word of each connection's health (ADR 0047; plan docs/specs/when-a-source-goes-quiet.md;
-- design note docs/specs/when-a-source-goes-quiet.design.md, sections 3 and 4).
--
-- One row per connection: the one word an agent is told about it (src/core/health-word.ts), when Postern recorded
-- that word, and the word's place in one order. Only the check writes here (src/wake/health-check.ts), one process
-- at a time, under a lock that lives in its writing transaction, so the order of places is the order in which the
-- words were committed: a reader that sees a place has seen every place before it. A poll keeps nothing on the
-- server and its cursor has no room for a list of connections, so every way of telling holds a mark into this
-- order instead; a request learns on its return of every connection whose word changed after its mark.
--
-- NOT A HISTORY: one row per connection, never one per step. A connection first seen `delivering` has no place
-- (a new connection that loads and is healthy is never told), and neither has one first seen `removed`.
--
-- A REMOVED CONNECTION keeps its row, as `removed`, so an agent that was away is told of the removal: there is no
-- foreign key to `connectors`. The check deletes such a row once it is older than the record's age bound and its
-- connector row is gone, and moves the horizon past its place: a mark below the horizon is too old.
--
-- No content: an id, a user, a sector, one of six words, a time and a place. No label, no account, no error text,
-- nothing of the person's data. A fact about Postern's own work, like `connectors.status`.
--
-- Additive + idempotent.

create table if not exists connection_health (
  connection_id uuid primary key,                                   -- connectors.id; no foreign key: a removed connection's row stays
  user_id       uuid not null references users(id) on delete cascade,
  sector        text not null,
  word          text not null check (word in ('delivering', 'quiet', 'stopped', 'needs_person', 'paused', 'removed')),
  since         timestamptz not null,                               -- when the check recorded this word, on the database's clock
  place         bigint                                              -- its place in the order; null: never told (first seen delivering or removed)
);
create sequence if not exists connection_health_place;
create index if not exists connection_health_order on connection_health (user_id, place) where place is not null;

-- The highest place whose row the check deleted: a mark below it may have missed a removal, and is too old.
create table if not exists connection_health_horizon (
  id    boolean primary key default true check (id),
  place bigint not null default 0
);
insert into connection_health_horizon (id) values (true) on conflict (id) do nothing;
