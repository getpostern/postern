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
-- connector row is gone, and moves the horizon of that row's own user and sector past its place: a mark below a
-- horizon it follows is too old.
--
-- WHAT IS TOO OLD is kept per user and sector, as the record of changes keeps `change_log_horizon`, and is
-- decided only from the horizons of the caller's own user and the sectors its position follows. One horizon for
-- everyone would move past every older position of every user when one row is deleted, and a key with one sector
-- would learn that and when a connection was removed in a sector it is not granted, or in another user's account.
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
-- The newest committed place of the whole order is the mark a read hands out: this index serves it, so a read
-- does not scan every user's rows. Its name must not be the sequence's: indexes and sequences share one
-- namespace, and `create index if not exists` under a taken name creates nothing and says nothing.
create index if not exists connection_health_by_place on connection_health (place) where place is not null;

create table if not exists connection_health_horizons (
  user_id uuid not null references users(id) on delete cascade,
  sector  text not null,
  place   bigint not null default 0,  -- the highest place of this user's and sector's rows that the check deleted
  primary key (user_id, sector)
);
