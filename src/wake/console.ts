// What the person sees of the wake-ups agents asked for, and their hand on them (design note §17; plan,
// "The person can see and stop it"). The admin routes in src/rest/wake-routes.ts are its only callers; they
// are loopback-only and act for this installation's one user, and every function here takes that user and
// touches nothing of another.
//
//   - list: every live saved request of the user, with what it asks for (its stored arguments verbatim),
//     its origin (never the callback path, which is sealed in the vault), and how its delivery is going.
//   - pause: delivery stops and the request stays. Its queued wake-up goes, and it is re-armed, so that on
//     resume what it would have told is told (the matcher skips a paused request; the sender drops a
//     paused request's wake-up at its last look).
//   - resume: the pause is lifted; the burst rule tells what matched meanwhile, at the pace of the
//     interval. A suspension is not lifted here: only the agent's renewal confirms the address again.
//   - remove: the request, its secrets and its queued wake-up are deleted in one transaction, at once;
//     then one signed `terminated` tells the agent, with the URL and secrets opened just before the delete
//     and held in memory only. One attempt, on the hardened path, no retry.
//
// Nothing here returns a secret, a callback path, a position or a vault ref.

import { pool } from "../db.js";
import { open } from "../secrets/index.js";
import { audit } from "../audit/index.js";
import { NotFoundError } from "../core/errors.js";
import { attemptDeadlineMs, CATEGORIES, categoryOf, type Category, type Outcome } from "./sender.js";
import { deliverOnce } from "./deliver.js";
import { newWebhookId, secretKey } from "./sign.js";
import { deleteRequestIn, terminatedBody, wakeSecretContext, wakeUrlContext } from "./requests.js";

export { REMOVED_MESSAGE } from "./requests.js";

/** One saved request, as the Console shows it. */
export interface WakeUpRequest {
  /** The wire id (`sub_…`): a digest over the grant's row id and key hash, so it cannot be guessed. */
  id: string;
  agentId: string;
  /** Saved with the agent's key, or through a sign-in of Postern's own OAuth bridge. */
  via: "key" | "sign-in";
  delivery: { mode: "webhook"; origin: string };
  /** What the request asks for, exactly as stored: keys added later reach the Console as they are. */
  arguments: Record<string, unknown>;
  createdAt: string;
  refreshedAt: string | null;
  expiresAt: string;
  lastMatchAt: string | null;
  lastDeliveryAt: string | null;
  pausedAt: string | null;
  suspended: boolean;
  /** Its wake-ups are failing: the category of the last failure (never a status or a message), and since when. */
  failing: { category: Category | null; since: string } | null;
}

interface Row {
  id: string;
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
}

const COLUMNS = `r.id, g.agent_id, r.via_bridge, r.origin, r.arguments, r.created_at, r.refreshed_at, r.expires_at,
                 r.last_match_at, r.last_delivery_at, r.paused_at, r.suspended, r.failing_since, r.last_error`;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function viewOf(r: Row): WakeUpRequest {
  const args = r.arguments !== null && typeof r.arguments === "object" && !Array.isArray(r.arguments) ? (r.arguments as Record<string, unknown>) : {};
  return {
    id: r.id,
    agentId: r.agent_id,
    via: r.via_bridge ? "sign-in" : "key",
    delivery: { mode: "webhook", origin: r.origin },
    arguments: args,
    createdAt: r.created_at.toISOString(),
    refreshedAt: iso(r.refreshed_at),
    expiresAt: r.expires_at.toISOString(),
    lastMatchAt: iso(r.last_match_at),
    lastDeliveryAt: iso(r.last_delivery_at),
    pausedAt: iso(r.paused_at),
    suspended: r.suspended,
    failing: r.failing_since
      ? { category: (CATEGORIES as readonly string[]).includes(r.last_error ?? "") ? (r.last_error as Category) : null, since: r.failing_since.toISOString() }
      : null,
  };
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
  /** The receiver accepted the `terminated` (a 2xx answer). */
  told: boolean;
  agentId: string;
  origin: string;
}

let beforeTerminated: (() => Promise<void>) | null = null;
/** Test seam: run after the delete has committed and before the `terminated` is posted. */
export function __beforeRemovedTerminatedForTests(f: typeof beforeTerminated): void {
  beforeTerminated = f;
}

/**
 * Remove a saved request at once, and tell its agent. In one transaction: the request, its signing secrets,
 * its sealed callback URL and its queued wake-up (by cascade) are deleted. After that commit nothing of it is
 * left; a sender that claimed its wake-up finds nothing at its last look and sends nothing. Then one
 * `terminated`, signed with the secret opened before the delete, goes to the URL opened before the delete,
 * on the hardened path: one attempt, at most 5 s, with no retry. A vault that cannot open them never keeps
 * the request: it goes, and the agent is not told.
 */
export async function removeWakeUp(userId: string, id: string, now = new Date()): Promise<Removed> {
  const found = await pool.query<{
    life: string;
    agent_grant_id: string;
    agent_id: string;
    origin: string;
    url_ref: string;
    secret_ref: string;
    prev_secret_ref: string | null;
    prev_secret_until: Date | null;
  }>(
    `select r.life::text as life, r.agent_grant_id, g.agent_id, r.origin, r.url_ref, r.secret_ref, r.prev_secret_ref, r.prev_secret_until
       from wake_requests r join agent_grants g on g.id = r.agent_grant_id and g.user_id = r.user_id
      where r.id = $1 and r.user_id = $2 and r.ended_at is null`,
    [id, userId],
  );
  const row = found.rows[0];
  if (!row) throw notFound();
  // What the end message needs, opened before the delete: after it, nothing of the request is left.
  let url: string | null = null;
  const keys: Buffer[] = [];
  try {
    url = (await open(row.url_ref, wakeUrlContext(userId))).toString("utf8");
    for (const ref of [row.secret_ref, row.prev_secret_until && row.prev_secret_until > now ? row.prev_secret_ref : null]) {
      if (!ref) continue;
      const k = secretKey((await open(ref, wakeSecretContext(userId))).toString("utf8"));
      if (k) keys.push(k);
    }
  } catch {
    url = null; // the removal goes on; the agent is not told
  }
  const q = await pool.connect();
  let deleted = false;
  try {
    await q.query("begin");
    const own = await q.query(`select 1 from wake_requests where id = $1 and user_id = $2 and life = $3::uuid and ended_at is null for update`, [id, userId, row.life]);
    if (own.rowCount) deleted = await deleteRequestIn(q, id, row.life);
    await q.query("commit");
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
  if (!deleted) throw notFound(); // removed or ended meanwhile
  let told = false;
  if (url !== null && keys.length > 0) {
    await beforeTerminated?.();
    const outcome = await postOnce(row.agent_grant_id, url, id, keys, terminatedBody("removed"));
    told = outcome !== null && categoryOf(outcome) === null;
    audit({
      userId,
      agentId: row.agent_id,
      tool: "events_deliver",
      sector: null,
      decision: "allow",
      outcome: told ? "ok" : "error",
      args: { kind: "terminated", origin: row.origin, attempt: 1, result: outcome === null ? "no_call" : told ? "delivered" : categoryOf(outcome) },
    });
  }
  return { told, agentId: row.agent_id, origin: row.origin };
}

/**
 * One delivery attempt on a call of the key's own share (src/wake/sender.ts), waiting at most one attempt's
 * time for a free one; null when none came free.
 */
async function postOnce(grantId: string, url: string, id: string, keys: Buffer[], body: string): Promise<Outcome | null> {
  const until = performance.now() + attemptDeadlineMs();
  const webhookId = newWebhookId("terminated");
  for (;;) {
    const o = await deliverOnce(grantId, url, id, keys, webhookId, body);
    if (o !== "key" && o !== "wait") return o;
    if (performance.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}
