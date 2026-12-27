// What the person sees of the wake-ups agents asked for, and their hand on them (design note §17; plan,
// "The person can see and stop it"). The admin routes in src/rest/wake-routes.ts are its only callers; they
// are loopback-only and act for this installation's one user, and every function here takes that user and
// touches nothing of another.
//
//   - list: every live saved request of the user, with what it asks for (its stored arguments verbatim),
//     its origin (never the callback path, which is sealed in the vault), and how its delivery is going,
//     including why the address rules refused it (`notAllowed`): this list is the ONLY reader of that word,
//     which an agent is never told (it hears `connection_refused`, as for a closed port).
//   - pause: delivery stops and the request stays. Its queued wake-up goes, and it is re-armed, so that on
//     resume what it would have told is told (the matcher skips a paused request; the sender drops a
//     paused request's wake-up at its last look).
//   - resume: the pause is lifted; the burst rule tells what matched meanwhile, at the pace of the
//     interval. A suspension is not lifted here: only the agent's renewal confirms the address again.
//   - remove: the life ends at once, on the road every end takes (`endRequest`): its queued wake-up goes,
//     one `terminated` is queued and sent by the sender, and the row and its secrets go once that is sent
//     or given up. A renewal meanwhile is handled as for every end (`settleEndedLife`).
//
// Nothing here returns a secret, a callback path, a position or a vault ref.

import { pool } from "../db.js";
import { NotFoundError } from "../core/errors.js";
import { CATEGORIES, type Category } from "./sender.js";
import type { RuleRefusal } from "./address.js";
import { endRequest } from "./requests.js";
import { nudgeSender } from "./nudge.js";

export { REMOVED_MESSAGE } from "./requests.js";

/** One saved request, as the Console shows it. */
export interface WakeUpRequest {
  /** The wire id (`sub_…`): a digest over the grant's row id and key hash, so it cannot be guessed. */
  id: string;
  agentId: string;
  /** Saved with the agent's key, or through a sign-in of Postern's own OAuth bridge. */
  via: "key" | "sign-in";
  delivery: { mode: "webhook"; origin: string };
  /** The event it asks for: `changes.matched` or `connections.health`. */
  name: string;
  /** What the request asks for, exactly as stored: keys added later reach the Console as they are. */
  arguments: Record<string, unknown>;
  createdAt: string;
  refreshedAt: string | null;
  expiresAt: string;
  lastMatchAt: string | null;
  lastDeliveryAt: string | null;
  pausedAt: string | null;
  suspended: boolean;
  /**
   * Its wake-ups are failing: the category of the last failure (never a status or a message), since when, and
   * whether the address rules refused it (`not_listed`: its address is private, the home network or this
   * computer, and its origin is not listed; `never`: an address Postern never calls), for the person only.
   */
  failing: { category: Category | null; since: string; notAllowed: RuleRefusal | null } | null;
}

interface Row {
  id: string;
  name: string;
  agent_id: string;
  via_bridge: boolean;
  origin: string;
  arguments: unknown;
  created_at: Date;
  refreshed_at: Date | null;
  expires_at: Date;
  last_match_at: Date | null;
  last_delivery_at: Date | null;
  paused_at: Date | null;
  suspended: boolean;
  failing_since: Date | null;
  last_error: string | null;
  refused_by_rule: string | null;
}

const COLUMNS = `r.id, r.name, g.agent_id, r.via_bridge, r.origin, r.arguments, r.created_at, r.refreshed_at, r.expires_at,
                 r.last_match_at, r.last_delivery_at, r.paused_at, r.suspended, r.failing_since, r.last_error,
                 r.refused_by_rule`;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function viewOf(r: Row): WakeUpRequest {
  const args = r.arguments !== null && typeof r.arguments === "object" && !Array.isArray(r.arguments) ? (r.arguments as Record<string, unknown>) : {};
  return {
    id: r.id,
    agentId: r.agent_id,
    via: r.via_bridge ? "sign-in" : "key",
    delivery: { mode: "webhook", origin: r.origin },
    name: r.name,
    arguments: args,
    createdAt: r.created_at.toISOString(),
    refreshedAt: iso(r.refreshed_at),
    expiresAt: r.expires_at.toISOString(),
    lastMatchAt: iso(r.last_match_at),
    lastDeliveryAt: iso(r.last_delivery_at),
    pausedAt: iso(r.paused_at),
    suspended: r.suspended,
    failing: r.failing_since
      ? {
          category: (CATEGORIES as readonly string[]).includes(r.last_error ?? "") ? (r.last_error as Category) : null,
          since: r.failing_since.toISOString(),
          notAllowed: r.refused_by_rule === "not_listed" || r.refused_by_rule === "never" ? r.refused_by_rule : null,
        }
      : null,
  };
}

/**
 * An agent asked to be told at an address the rules refused, and no request was saved: the person's only sign of
 * it (src/wake/requests.ts keeps the last few per key). `listedNow`: the origin is on the list since, so the agent
 * can ask again. Shown until the agent saves a request at that origin, or for a week.
 */
export interface RefusedAttempt {
  agentId: string;
  origin: string;
  refused: RuleRefusal;
  at: string;
  listedNow: boolean;
}

/** How long a refused attempt is shown. */
export const REFUSED_ATTEMPT_DAYS = 7;

/** The refused attempts of `userId`'s keys, or of one agent's, newest first. */
export async function listRefusedAttempts(userId: string, agentId?: string): Promise<RefusedAttempt[]> {
  const r = await pool.query<{ agent_id: string; origin: string; refused: RuleRefusal; at: Date; listed_now: boolean }>(
    `select g.agent_id, a.origin, a.refused, a.at,
            a.origin = any(coalesce((select private_origins from wake_settings where id), '{}'::text[])) as listed_now
       from wake_refused_attempts a join agent_grants g on g.id = a.agent_grant_id
      where g.user_id = $1 and ($2::text is null or g.agent_id = $2) and a.at > now() - make_interval(days => $3)
        and not exists (select 1 from wake_requests w
                         where w.agent_grant_id = a.agent_grant_id and w.origin = a.origin and w.ended_at is null and w.created_at >= a.at)
      order by a.at desc, g.agent_id, a.origin`,
    [userId, agentId ?? null, REFUSED_ATTEMPT_DAYS],
  );
  return r.rows.map((x) => ({ agentId: x.agent_id, origin: x.origin, refused: x.refused, at: x.at.toISOString(), listedNow: x.listed_now }));
}

/** The one answer for an id that is not a live request of this user: unknown, ended, or another user's. */
function notFound(): NotFoundError {
  return new NotFoundError("no such saved request: it may have ended or been removed");
}

/** Every live saved request of `userId`, or of one of its agents. Ordered by agent, then by age. */
export async function listWakeUps(userId: string, agentId?: string): Promise<WakeUpRequest[]> {
  const r = await pool.query<Row>(
    `select ${COLUMNS}
       from wake_requests r join agent_grants g on g.id = r.agent_grant_id and g.user_id = r.user_id
      where r.user_id = $1 and r.ended_at is null and ($2::text is null or g.agent_id = $2)
      order by g.agent_id, r.created_at, r.id`,
    [userId, agentId ?? null],
  );
  return r.rows.map(viewOf);
}

async function one(userId: string, id: string): Promise<WakeUpRequest> {
  const r = await pool.query<Row>(
    `select ${COLUMNS}
       from wake_requests r join agent_grants g on g.id = r.agent_grant_id and g.user_id = r.user_id
      where r.id = $1 and r.user_id = $2 and r.ended_at is null`,
    [id, userId],
  );
  if (!r.rows[0]) throw notFound();
  return viewOf(r.rows[0]);
}

/**
 * Pause: no more wake-ups until resumed. The request, its position and its lifetime stay. Its queued wake-up
 * is dropped, and the request is re-armed so that what that wake-up counted is told after the resume. A call
 * already on the wire completes (one attempt, at most 5 s); its position does not move, so it is told again.
 */
export async function pauseWakeUp(userId: string, id: string, now = new Date()): Promise<WakeUpRequest> {
  const q = await pool.connect();
  try {
    await q.query("begin");
    const r = await q.query(
      `update wake_requests set paused_at = coalesce(paused_at, $3) where id = $1 and user_id = $2 and ended_at is null returning id`,
      [id, userId, now],
    );
    if (!r.rowCount) {
      await q.query("rollback");
      throw notFound();
    }
    const dropped = await q.query(`delete from wake_deliveries where request_id = $1 and kind = 'event'`, [id]);
    if (dropped.rowCount) await q.query(`update wake_requests set waiting_since = coalesce(waiting_since, $2) where id = $1`, [id, now]);
    await q.query("commit");
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
  return one(userId, id);
}

/**
 * Resume a paused request. The matcher walks on from where it stopped at its next tick, and the burst rule
 * tells what matched meanwhile (and anything dropped by the pause): one wake-up from the agent's last
 * accepted position, never sooner than the interval after the last one.
 */
export async function resumeWakeUp(userId: string, id: string): Promise<WakeUpRequest> {
  const r = await pool.query(`update wake_requests set paused_at = null where id = $1 and user_id = $2 and ended_at is null returning id`, [id, userId]);
  if (!r.rowCount) throw notFound();
  return one(userId, id);
}

export interface Removed {
  agentId: string;
  origin: string;
}

/**
 * Remove a saved request: its life ends at once, on the same road as every other end (`endRequest`). It is
 * no longer listed, a wake-up that waits is dropped and none is sent (a claimed one is caught at the
 * sender's last look), and one `terminated` is queued and the sender is woken to send it now. Once that is
 * sent, or given up by the queue's rule for an end, the row and its vault rows are deleted. A renewal that
 * comes first is handled as for every end (`settleEndedLife`): an end on the wire is answered before the
 * new life is confirmed; an end not yet sent is cancelled, because the client has moved on.
 */
export async function removeWakeUp(userId: string, id: string, now = new Date()): Promise<Removed> {
  const found = await pool.query<{ agent_id: string; origin: string }>(
    `select g.agent_id, r.origin
       from wake_requests r join agent_grants g on g.id = r.agent_grant_id and g.user_id = r.user_id
      where r.id = $1 and r.user_id = $2 and r.ended_at is null`,
    [id, userId],
  );
  const row = found.rows[0];
  if (!row || !(await endRequest(id, "removed", now, { userId }))) throw notFound();
  nudgeSender();
  return { agentId: row.agent_id, origin: row.origin };
}
