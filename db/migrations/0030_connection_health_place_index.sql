-- 0030 — the index that serves the newest place of the order, under a name that is free.
--
-- 0029 asked for `connection_health_place`, which is already the name of the order's sequence: indexes and
-- sequences share one namespace, so `create index if not exists` found that name taken and created nothing, and
-- every health read still scanned the whole table for its newest place. This creates it under its own name.
--
-- To be folded into 0028 with 0029 before the pull request (the lead's rule: an applied migration is never edited).
-- Idempotent.

create index if not exists connection_health_by_place on connection_health (place) where place is not null;
