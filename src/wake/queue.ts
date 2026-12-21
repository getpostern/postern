// THE QUEUE AND ITS SENDER (design note §5, §6). A sender loop in every process claims due deliveries with
// `for update skip locked`, sets a lease longer than one attempt, and COMMITS before it calls out: no
// transaction is open while a receiver is called. It re-authorizes the wake-up before the attempt (a
// revoke, rotation, expiry, sector loss or deleted grant between the match and the send drops it before any
// byte is sent), signs it, posts it once on the hardened path, and records the outcome:
//
//   - accepted (2xx): the delivery goes and the request's position moves to the wake-up's end;
//   - 410 or 413: final for that wake-up (the receiver declined it); the position moves; the request goes on;
//   - any other failure: tried again after 5 s, 30 s, 2 min and 5 min under the same `webhook-id`, with a
//     new timestamp; then given up, and the position stays, so the next wake-up covers the range again.
//     A request whose wake-ups have all failed for 24 hours is suspended until its client refreshes it.
//   - `terminated` is sent once, tried again only when there was no answer or a 5xx; then the request and
//     its secrets are deleted. No `gap` body is ever sent: a position moves only on acceptance.
//
// A process that dies during a call leaves a lease that runs out; another process then sends the same
// wake-up under the same `webhook-id`, which a receiver drops as a duplicate. Nothing is lost.

import { pool } from "../db.js";
import { audit } from "../audit/index.js";
import { AccessDenied, resolveGrant } from "../auth/index.js";
import { open } from "../secrets/index.js";
import { bridgeTokensAcceptable } from "../mcp/oauth-bridge.js";
import { categoryOf, CALLS_PER_PROCESS, type Category } from "./sender.js";
import { deliverOnce } from "./deliver.js";
import { secretKey } from "./sign.js";
import { argsOf, deleteRequestIn, endRequest, wakeSecretContext, type EndReason } from "./requests.js";
import { originOf } from "./url.js";

export const LEASE_MS = 30_000;
export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 300_000] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
export const SUSPEND_AFTER_MS = 24 * 3_600_000;
/** How soon a delivery that found no free call slot is tried again (not an attempt). */
const BUSY_RETRY_MS = 1_000;

let lease = LEASE_MS;
/** Test seam: the lease a claim takes (null: 30 s). */
export function __setLeaseForTests(ms: number | null): void {
  lease = ms ?? LEASE_MS;
}

let retryDelays: readonly number[] = RETRY_DELAYS_MS;
/** Test seam: the waits between attempts (null: 5 s, 30 s, 2 min, 5 min). */
export function __setRetryDelaysForTests(d: readonly number[] | null): void {
  retryDelays = d ?? RETRY_DELAYS_MS;
}

interface Claimed {
  id: string;
  request_id: string;
  kind: "event" | "terminated";
  webhook_id: string;
  body: string;
  sectors: string[];
  position_to: string | null;
  attempts: number;
}

interface Target {
  id: string;
  user_id: string;
  agent_id: string | null;
  agent_grant_id: string;
  key_hash: string;
  via_bridge: boolean;
  url: string;
  secret_ref: string;
  prev_secret_ref: string | null;
  prev_secret_until: Date | null;
  arguments: { sectors?: string[] | null; kinds?: string[] | null; intervalSeconds: number };
  ended_at: Date | null;
  failing_since: Date | null;
}

/** Claim what is due and send it. Returns how many deliveries were attempted. `now` is the clock (tests drive it). */
export async function sendDue(now = new Date(), limit = CALLS_PER_PROCESS): Promise<number> {
  const claimed = (
    await pool.query<Claimed>(
      `with due as (
         select d.id from wake_deliveries d
          where d.next_attempt_at <= $1 and (d.claimed_until is null or d.claimed_until <= $1)
          order by d.next_attempt_at
          limit $2
          for update skip locked)
       update wake_deliveries d set claimed_until = $3, attempts = d.attempts + 1
         from due where d.id = due.id
       returning d.id::text as id, d.request_id, d.kind, d.webhook_id, d.body, d.sectors, d.position_to, d.attempts`,
      [now, limit, new Date(now.getTime() + lease)],
    )
  ).rows;
  if (claimed.length === 0) return 0;
  const targets = new Map(
    (
      await pool.query<Target>(
        `select r.id, r.user_id, g.agent_id, r.agent_grant_id, r.key_hash, r.via_bridge, r.url, r.secret_ref, r.prev_secret_ref,
                r.prev_secret_until, r.arguments, r.ended_at, r.failing_since
           from wake_requests r left join agent_grants g on g.id = r.agent_grant_id
          where r.id = any($1)`,
        [claimed.map((c) => c.request_id)],
      )
    ).rows.map((t) => [t.id, t]),
  );
  await Promise.all(
    claimed.map((d) =>
      attempt(d, targets.get(d.request_id), now).catch(async () => {
        // A fault of Postern's own (the database, the vault): no attempt is counted, it is tried again soon.
        // Nothing of the receiver, the URL or the secret is logged.
        process.stderr.write(`[pci-gateway] a wake-up delivery could not be attempted; it is tried again\n`);
        await pool
          .query(`update wake_deliveries set claimed_until = null, attempts = greatest(attempts - 1, 0), next_attempt_at = $2 where id = $1`, [
            d.id,
            new Date(now.getTime() + BUSY_RETRY_MS * 5),
          ])
          .catch(() => {});
      }),
    ),
  );
  return claimed.length;
}

function endOf(e: AccessDenied): EndReason {
  if (e.reason === "rotated") return "rotated";
  if (e.reason === "expired") return "expired";
  return "revoked";
}

async function attempt(d: Claimed, t: Target | undefined, now: Date): Promise<void> {
  if (!t) {
    await pool.query(`delete from wake_deliveries where id = $1`, [d.id]);
    return;
  }
  if (d.kind === "event") {
    // A match is authorized again before every attempt: nothing is sent for a key that may no longer read it.
    if (t.ended_at) {
      await pool.query(`delete from wake_deliveries where id = $1`, [d.id]);
      return;
    }
    let ctx;
    try {
      ctx = await resolveGrant({ id: t.agent_grant_id, keyHash: t.key_hash });
    } catch (e) {
      if (e instanceof AccessDenied) {
        await endRequest(t.id, endOf(e), now);
        return;
      }
      throw e;
    }
    if (t.via_bridge && !bridgeTokensAcceptable()) {
      await endRequest(t.id, "bridge", now);
      return;
    }
    const named = argsOf(t.arguments).sectors;
    if (d.sectors.some((s) => !ctx.grantedSectors.has(s) || (named !== undefined && !named.includes(s)))) {
      // A sector it names is no longer granted: this wake-up goes unsent; the next tick counts again from the
      // unchanged position, without that sector.
      await pool.query(`delete from wake_deliveries where id = $1`, [d.id]);
      await pool.query(`update wake_requests set waiting_since = coalesce(waiting_since, $2) where id = $1`, [t.id, now]);
      return;
    }
  }
  // The secret is opened only to sign: the current one, and during a rotation's grace the one before it.
  const keys: Buffer[] = [];
  for (const ref of [t.secret_ref, t.prev_secret_until && t.prev_secret_until > now ? t.prev_secret_ref : null]) {
    if (!ref) continue;
    const k = secretKey((await open(ref, wakeSecretContext(t.user_id))).toString("utf8"));
    if (k) keys.push(k);
  }
  const outcome = await deliverOnce(t.url, t.id, keys, d.webhook_id, d.body);
  if (outcome === "busy") {
    await pool.query(
      `update wake_deliveries set claimed_until = null, attempts = attempts - 1, next_attempt_at = $2 where id = $1`,
      [d.id, new Date(now.getTime() + BUSY_RETRY_MS)],
    );
    return;
  }
  const failed = categoryOf(outcome);
  const status = "status" in outcome ? outcome.status : null;
  const declined = d.kind === "event" && (status === 410 || status === 413);
  const record = (result: Category | "delivered" | "declined") =>
    audit({
      userId: t.user_id,
      agentId: t.agent_id,
      tool: "events_deliver",
      sector: null,
      decision: "allow",
      outcome: result === "delivered" || result === "declined" ? "ok" : "error",
      args: { kind: d.kind, origin: originOf(t.url), attempt: d.attempts, result },
    });
  if (!failed || declined) {
    const q = await pool.connect();
    try {
      await q.query("begin");
      const own = await q.query(`delete from wake_deliveries where id = $1 returning id`, [d.id]);
      if (d.kind === "terminated") await deleteRequestIn(q, t.id);
      else if (own.rowCount) {
        await q.query(
          failed
            ? `update wake_requests set position = $2 where id = $1`
            : `update wake_requests set position = $2, last_delivery_at = $3, failing_since = null, last_error = null where id = $1`,
          failed ? [t.id, d.position_to] : [t.id, d.position_to, now],
        );
      }
      await q.query("commit");
    } catch (e) {
      await q.query("rollback").catch(() => {});
      throw e;
    } finally {
      q.release();
    }
    record(failed ? "declined" : "delivered");
    return;
  }
  const retryable = d.kind === "event" || "error" in outcome || (status !== null && status >= 500);
  if (retryable && d.attempts < MAX_ATTEMPTS) {
    await pool.query(
      `update wake_deliveries set claimed_until = null, next_attempt_at = $2, last_error = $3 where id = $1`,
      [d.id, new Date(now.getTime() + retryDelays[Math.min(d.attempts, retryDelays.length) - 1]), failed],
    );
    if (d.kind === "event") {
      await pool.query(`update wake_requests set failing_since = coalesce(failing_since, $2), last_error = $3 where id = $1`, [t.id, now, failed]);
    }
    record(failed);
    return;
  }
  // Given up. A wake-up's position stays (the next one covers the range again); a `terminated` is done.
  const q = await pool.connect();
  try {
    await q.query("begin");
    await q.query(`delete from wake_deliveries where id = $1`, [d.id]);
    if (d.kind === "terminated") await deleteRequestIn(q, t.id);
    else {
      const since = t.failing_since ?? now;
      await q.query(
        `update wake_requests set failing_since = coalesce(failing_since, $2), last_error = $3, suspended = $4 where id = $1`,
        [t.id, now, failed, now.getTime() - since.getTime() >= SUSPEND_AFTER_MS],
      );
    }
    await q.query("commit");
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
  record(failed);
}
