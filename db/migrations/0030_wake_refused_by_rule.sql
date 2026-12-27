-- 0030 — why the address rules refused a saved request's last delivery, for the person only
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
-- Additive + idempotent (re-applies safely; `add column if not exists` no-ops).
alter table wake_requests add column if not exists refused_by_rule text
  check (refused_by_rule is null or refused_by_rule in ('not_listed', 'never'));
