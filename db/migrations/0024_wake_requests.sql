-- 0024 — saved requests to be woken by a webhook, and their outbound queue (ADR 0046; plan
-- docs/specs/tell-the-agent.md; design note docs/specs/tell-the-agent.design.md, sections 4 to 8 and 14).
--
-- Control plane, user-scoped, no person data. A wake-up carries counts, kinds, sectors, record types and
-- two positions, never a value of the person's data. The client's signing secret is in the vault
-- (`secrets`, provider 'wake', purpose 'webhook secret'), sealed in the transaction that saves the row;
-- only its `secret_ref` is here. The callback URL is kept only in `wake_requests.url` (the sender needs it);
-- everything that is shown, logged or audited keeps its origin only, because the path may carry a token.
--
-- Idempotent DDL only.

create table if not exists wake_requests (
  id                text primary key,            -- the wire id: 'sub_' + a digest of grant id, key hash, url, name and arguments
  user_id           uuid not null references users(id) on delete cascade,
  agent_grant_id    uuid not null references agent_grants(id) on delete cascade,
  key_hash          text not null,               -- the grant's key hash when saved (a hash, not a secret): a rotation ends the request
  via_bridge        boolean not null default false, -- saved through the OAuth bridge: ends when the bridge is turned off
  name              text not null,
  arguments         jsonb not null,              -- as validated: sectors, kinds, intervalSeconds
  url               text not null,               -- the callback, read only by the sender
  origin            text not null,               -- https://host[:port]: what the audit, the caps and the Console see
  secret_ref        text not null,
  prev_secret_ref   text,                        -- the secret before the last rotation, also signing until prev_secret_until
  prev_secret_until timestamptz,
  position          text not null,               -- a get_changes cursor: where the next wake-up starts
  examined_to       text not null,               -- a get_changes cursor: how far the matcher has looked
  waiting_since     timestamptz,                 -- the first match not yet told
  last_match_at     timestamptz,
  last_sent_at      timestamptz,                 -- the last wake-up queued (the interval counts from it)
  last_delivery_at  timestamptz,                 -- the last wake-up a receiver accepted
  expires_at        timestamptz not null,
  paused_at         timestamptz,
  verified_at       timestamptz not null,
  failing_since     timestamptz,
  last_error        text check (last_error is null or last_error in
                      ('connection_refused','timeout','tls_error','http_4xx','http_5xx','challenge_failed')),
  suspended         boolean not null default false,
  ended_at          timestamptz,                 -- an end was decided; its `terminated` is queued
  end_reason        text,
  created_at        timestamptz not null default now(),
  refreshed_at      timestamptz
);
create index if not exists wake_requests_user on wake_requests (user_id);
create index if not exists wake_requests_grant on wake_requests (agent_grant_id);
create index if not exists wake_requests_live on wake_requests (user_id)
  where ended_at is null and paused_at is null and not suspended;

create table if not exists wake_deliveries (
  id              bigint generated always as identity primary key,
  request_id      text not null references wake_requests(id) on delete cascade,
  user_id         uuid not null references users(id) on delete cascade,
  kind            text not null check (kind in ('event', 'terminated')),
  webhook_id      text not null,                 -- random, kept across retries, never the event's id
  event_id        text,
  sectors         text[] not null default '{}',  -- the sectors the body names: an erase or disconnect drops by them
  body            text not null,                 -- exactly what is posted
  position_to     text,                          -- the request's position once the receiver accepted it
  attempts        int not null default 0,
  next_attempt_at timestamptz not null default now(),
  claimed_until   timestamptz,                   -- a sender holds it until then (a lease longer than one attempt)
  last_error      text,
  created_at      timestamptz not null default now()
);
-- At most one wake-up per request is queued or in flight; matches gather meanwhile.
create unique index if not exists wake_deliveries_one_per_request on wake_deliveries (request_id);
create index if not exists wake_deliveries_due on wake_deliveries (next_attempt_at);

-- The person's list of private callback origins (exact `https://host:port` origins). One row, empty by
-- default; set only from the Console (its step), read again at every call.
create table if not exists wake_settings (
  id              boolean primary key default true check (id),
  private_origins text[] not null default '{}'
);
insert into wake_settings (id) values (true) on conflict (id) do nothing;
