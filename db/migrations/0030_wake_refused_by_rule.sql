-- 0030 — why the address rules refused a saved request's last delivery, for the person only, and whether a
-- call really failed in its present failing streak
-- (docs/specs/an-agent-on-the-same-machine-is-told.design.md §5; ADR 0046, addendum of 27 December 2026).
--
-- A delivery that the address rules refuse is never called, and the agent is told `connection_refused`, as
-- for a closed port: what an agent learns about this machine and its network must not change. The person
-- must still be able to tell "not allowed" from "nobody answered", so the sender's queue writes the reason
-- here: `not_listed` (private, the home network or this machine, and the origin is not on the list) or
-- `never` (a class that is never called, or a port of Postern's own edges). Any other outcome clears it.
--
-- A NEW COLUMN, like 0025: separate from last_error, whose CHECK holds the six categories of the MCP Events
-- extension and which is the agent's word in its renewal answer (src/wake/requests.ts). Only the Console's
-- list reads this one (src/wake/console.ts, an admin route).
--
-- receiver_failed says whether, in the present failing streak, a call really went out to the address and
-- failed (any failure that the rules did not make). It is what tells a streak of refusals by rule, during which
-- no call was ever made, from a receiver that is down: when the cause of a refusal by rule goes away (the person
-- lists the origin, or a process starts with new rules), a request that has only been refused by rule is told
-- at once and its suspension, if any, is lifted (src/wake/rejudge.ts); one whose receiver really failed is not.
-- A success clears it. A row already failing before this migration with a category that only a call can give
-- (timeout, tls_error, http_4xx, http_5xx, challenge_failed) really failed; one with connection_refused may have
-- been refused by the old rule, and is judged again at the first start.
--
-- Additive + idempotent (re-applies safely; `add column if not exists` no-ops, the update sets what it set).
alter table wake_requests add column if not exists refused_by_rule text
  check (refused_by_rule is null or refused_by_rule in ('not_listed', 'never'));
alter table wake_requests add column if not exists receiver_failed boolean not null default false;
update wake_requests set receiver_failed = true
 where failing_since is not null and last_error is not null and last_error <> 'connection_refused';

-- The last few attempts of each key to be told at an address the rules refused, before any request was saved
-- (the correctness review's S1): a new agent on this computer, whose origin is not listed yet, otherwise leaves
-- the person nothing to see. At most 3 per key (one per origin, the newest kept), deleted with the key; no path,
-- no secret and no value of the person's data, only the origin and the word. Only the Console's list reads it.
create table if not exists wake_refused_attempts (
  agent_grant_id uuid not null references agent_grants(id) on delete cascade,
  origin         text not null,
  refused        text not null check (refused in ('not_listed', 'never')),
  at             timestamptz not null,
  primary key (agent_grant_id, origin)
);
