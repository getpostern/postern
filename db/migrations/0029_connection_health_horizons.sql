-- 0029 — what is too old for a position to continue from, kept per user and sector (ADR 0047 decision 4, after
-- the reviews), and an index that serves the newest place of the order.
--
-- 0028 kept ONE horizon for every user and sector. When the check deleted a removed connection's row past its
-- bound, that one horizon moved past every older position of every user, so a key with one sector saw its
-- position reset, and learned that and when a connection was removed in a sector it is not granted, or in another
-- user's account. Now each (user, sector) has its own horizon, as the record of changes keeps
-- `change_log_horizon`, and "too old" is decided only from the horizons of the caller's own user and the sectors
-- its position follows. Nothing that another user or another sector does can move it.
--
-- The newest committed place of the whole order is the mark a read hands out; without an index that leads with
-- `place`, every read scanned the whole table for it.
--
-- To be folded into 0028 before the pull request (the lead's rule: an applied migration is never edited).
-- Idempotent.

drop table if exists connection_health_horizon;

create table if not exists connection_health_horizons (
  user_id uuid not null references users(id) on delete cascade,
  sector  text not null,
  place   bigint not null default 0,  -- the highest place of this user's and sector's rows that the check deleted
  primary key (user_id, sector)
);

create index if not exists connection_health_place on connection_health (place) where place is not null;
