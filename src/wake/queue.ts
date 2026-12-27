// THE QUEUE AND ITS SENDER (design note §5, §6, §14). A sender loop in every process claims due deliveries,
// fairly between keys and only while they are still due (one conditional update), sets a lease longer than
// one attempt, and COMMITS before it calls out: no transaction is open while a receiver is called. It re-authorizes the wake-up before the attempt (a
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
import { storeAcceptedPosition } from "./position.js";
import { audit } from "../audit/index.js";
import { AccessDenied, resolveGrant } from "../auth/index.js";
import { open } from "../secrets/index.js";
import { categoryOf, CALLS_PER_KEY, CALLS_PER_PROCESS, type Category } from "./sender.js";
import { deliverOnce } from "./deliver.js";
import { secretKey } from "./sign.js";
import { argsOf, deleteRequestIn, endRequest, wakeSecretContext, wakeUrlContext, type EndReason } from "./requests.js";
import { bridgeFamilyAlive, bridgeJudgement } from "./bridge.js";
import { originOf } from "./url.js";

export const LEASE_MS = 30_000;
export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 300_000] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
export const SUSPEND_AFTER_MS = 24 * 3_600_000;
/**
 * After a round given up, the next round waits at least this long after it: 5 minutes, doubling at each
 * round given up in a row, up to an hour. Worst case to a receiver that stays down: 25 rounds, 125 calls,
 * in the day before the request is suspended (src/wake/queue.test.ts counts them).
 */
export const ROUND_BACKOFF_MS = { first: 5 * 60_000, most: 3_600_000 } as const;
/** How long the round after `failedRounds` rounds given up in a row waits (1: the first). */
export function roundBackoffMs(failedRounds: number): number {
  return Math.min(ROUND_BACKOFF_MS.most, ROUND_BACKOFF_MS.first * 2 ** Math.max(0, failedRounds - 1));
}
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
  life: string;
  kind: "event" | "terminated";
  webhook_id: string;
  body: string;
  sectors: string[];
  position_to: string | null;
  attempts: number;
}

interface Target {
  id: string;
  life: string;
  user_id: string;
  agent_id: string | null;
  agent_grant_id: string;
  key_hash: string;
  via_bridge: boolean;
  bridge_token_id: string | null;
  url_ref: string;
  secret_ref: string;
  prev_secret_ref: string | null;
  prev_secret_until: Date | null;
  arguments: { sectors?: string[] | null; kinds?: string[] | null; intervalSeconds: number };
  ended_at: Date | null;
  paused_at: Date | null;
  failing_since: Date | null;
  /** The event it tells: how its accepted position is stored (src/wake/position.ts). */
  name: string;
}

/** Deliveries claimed by this process and not yet finished, per key (a grant): its share in flight. */
const reserved = new Map<string, number>();
let reservedTotal = 0;
const reserve = (key: string, by: number) => {
  const v = (reserved.get(key) ?? 0) + by;
  if (v > 0) reserved.set(key, v);
  else reserved.delete(key);
  reservedTotal += by;
};

/**
 * Claim what is due, fairly between keys, and send it. Returns how many deliveries were attempted. `now` is the
 * clock (tests drive it). Fair: each key gets at most its own share of calls at once (2), taken in turn by the
 * oldest due, within the process's free calls; a key whose receivers stall holds only its own share, so
 * another key's wake-up waits at most for a free call, never for that key. Rounds may overlap: the loop does
 * not wait for one round to end before the next looks (src/wake/index.ts).
 */
export async function sendDue(now = new Date(), limit = CALLS_PER_PROCESS): Promise<number> {
  const round = await startDue(now, limit);
  await round.done;
  return round.claimed;
}

/**
 * Claim what is due and start sending it, without waiting for the answers: the sender loop looks again while
 * calls are out, so a stalled receiver holds only its own calls, never the next round (src/wake/index.ts).
 */
export async function startDue(now = new Date(), limit = CALLS_PER_PROCESS): Promise<{ claimed: number; done: Promise<void> }> {
  const none = { claimed: 0, done: Promise.resolve() };
  const free = Math.min(limit, CALLS_PER_PROCESS - reservedTotal);
  if (free <= 0) return none;
  // Due: its time came, or it lies further ahead than any retry or lease can (the clock stepped back):
  // a step back of the clock delays a retry or a lease by at most its own length.
  const due = `(d.next_attempt_at <= $1 or d.next_attempt_at > $3) and (d.claimed_until is null or d.claimed_until <= $1 or d.claimed_until > $2)`;
  const leaseEnds = new Date(now.getTime() + lease);
  const farthest = new Date(now.getTime() + Math.max(...retryDelays) + BUSY_RETRY_MS * 5);
  const candidates = (
    await pool.query<{ id: string; key: string }>(
      `select d.id::text as id, r.agent_grant_id::text as key
         from wake_deliveries d join wake_requests r on r.id = d.request_id and r.life = d.life
        where ${due} and (not r.via_bridge or $4::boolean)
        order by d.next_attempt_at
        limit 200`,
      // A process that cannot judge the bridge leaves the bridge's requests to one that can.
      [now, leaseEnds, farthest, bridgeJudgement() !== "unknown"],
    )
  ).rows;
  // In turn across keys: a key's first due, then the next key's, and so on, each within its free share.
  const byKey = new Map<string, string[]>();
  for (const c of candidates) byKey.set(c.key, [...(byKey.get(c.key) ?? []), c.id]);
  const picked: { id: string; key: string }[] = [];
  for (let round = 0; picked.length < free && round < CALLS_PER_KEY; round++) {
    for (const [key, ids] of byKey) {
      if (picked.length >= free) break;
      if ((reserved.get(key) ?? 0) + picked.filter((p) => p.key === key).length >= CALLS_PER_KEY) continue;
      const id = ids[round];
      if (id) picked.push({ id, key });
    }
  }
  if (picked.length === 0) return none;
  // Claimed only if still due: a row another process took meanwhile is not taken twice.
  const claimed = (
    await pool.query<Claimed>(
      `update wake_deliveries d set claimed_until = $2, attempts = d.attempts + 1
        where d.id = any($4::bigint[]) and ${due}
       returning d.id::text as id, d.request_id, d.life::text as life, d.kind, d.webhook_id, d.body, d.sectors, d.position_to, d.attempts`,
      [now, leaseEnds, farthest, picked.map((p) => p.id)],
    )
  ).rows;
  if (claimed.length === 0) return none;
  const keyOf = new Map(picked.map((p) => [p.id, p.key]));
  for (const c of claimed) reserve(keyOf.get(c.id)!, 1);
  let targets: Map<string, Target>;
  try {
    targets = await targetsOf(claimed);
  } catch (e) {
    for (const c of claimed) reserve(keyOf.get(c.id)!, -1);
    throw e;
  }
  const done = Promise.all(
    claimed.map((d) =>
      attempt(d, targets.get(d.request_id), now)
        .catch(async () => {
          // A fault of Postern's own (the database, the vault): no attempt is counted, it is tried again soon.
          // Nothing of the receiver, the URL or the secret is logged.
          process.stderr.write(`[pci-gateway] a wake-up delivery could not be attempted; it is tried again\n`);
          await pool
            .query(`update wake_deliveries set claimed_until = null, attempts = greatest(attempts - 1, 0), next_attempt_at = $2 where id = $1`, [
              d.id,
              new Date(now.getTime() + BUSY_RETRY_MS * 5),
            ])
            .catch(() => {});
        })
        .finally(() => reserve(keyOf.get(d.id)!, -1)),
    ),
  ).then(() => undefined);
  return { claimed: claimed.length, done };
}

async function targetsOf(claimed: Claimed[]): Promise<Map<string, Target>> {
  const r = await pool.query<Target>(
    `select r.id, r.life::text as life, r.name, r.user_id, g.agent_id, r.agent_grant_id, r.key_hash, r.via_bridge, r.bridge_token_id,
            r.url_ref, r.secret_ref, r.prev_secret_ref, r.prev_secret_until, r.arguments, r.ended_at, r.paused_at, r.failing_since
       from wake_requests r left join agent_grants g on g.id = r.agent_grant_id
      where r.id = any($1)`,
    [claimed.map((c) => c.request_id)],
  );
  return new Map(r.rows.map((t) => [t.id, t]));
}

/** Diagnostics and tests: this process's calls out now, per key. */
export function inFlightByKey(): Record<string, number> {
  return Object.fromEntries(reserved);
}

function endOf(e: AccessDenied): EndReason {
  if (e.reason === "rotated") return "rotated";
  if (e.reason === "expired") return "expired";
  return "revoked";
}

let beforePost: ((d: { id: string; requestId: string }) => Promise<void>) | null = null;
/** Test seam: run just before the last look at a claimed delivery, before its post. */
export function __beforePostForTests(f: typeof beforePost): void {
  beforePost = f;
}

async function attempt(d: Claimed, t: Target | undefined, now: Date): Promise<void> {
  if (t && t.life !== d.life) t = undefined; // a later life of the same id: this delivery is not for it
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
    if (t.via_bridge) {
      const judged = bridgeJudgement();
      if (judged === "unknown") {
        // Not this process's to judge: handed back untouched, not an attempt.
        await pool.query(`update wake_deliveries set claimed_until = null, attempts = attempts - 1 where id = $1`, [d.id]);
        return;
      }
      if (judged === "off" || !(await bridgeFamilyAlive(t.bridge_token_id))) {
        await endRequest(t.id, "bridge", now);
        return;
      }
    }
    const named = argsOf(t.arguments).sectors;
    if (d.sectors.some((s) => !ctx.grantedSectors.has(s) || (named !== undefined && !named.includes(s)))) {
      // A sector it names is no longer granted: this wake-up goes unsent; the next tick counts again from the
      // unchanged position, without that sector.
      await pool.query(`delete from wake_deliveries where id = $1`, [d.id]);
      await pool.query(`update wake_requests set waiting_since = coalesce(waiting_since, $2) where id = $1 and life = $3::uuid`, [t.id, now, d.life]);
      return;
    }
    if (t.paused_at) {
      // The person paused it (src/wake/console.ts): this wake-up goes unsent, and the request stays armed, so
      // that what it counted is told once it is resumed. A tick that read the row just before the pause can
      // have queued it.
      await pool.query(`delete from wake_deliveries where id = $1`, [d.id]);
      await pool.query(`update wake_requests set waiting_since = coalesce(waiting_since, $2) where id = $1 and life = $3::uuid`, [t.id, now, d.life]);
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
  // The last look, in one statement just before the call: the delivery is still there (an erase or a
  // disconnect did not drop it), its life of the request is still alive and not paused, its key is still the
  // key (not revoked, rotated or expired) and, through the bridge, its family is still open. A `terminated`
  // is sent whatever the key: it says the end.
  await beforePost?.({ id: d.id, requestId: d.request_id });
  const still = await pool.query(
    `with recursive fam as (
       select t.id, t.refresh_expires_at from oauth_bridge_tokens t
        where t.id = (select bridge_token_id from wake_requests where id = $2 and life = $3::uuid)
       union all
       select t.id, t.refresh_expires_at from oauth_bridge_tokens t join fam on t.rotated_from = fam.id)
     select 1 from wake_deliveries d join wake_requests r on r.id = d.request_id and r.life = d.life
      where d.id = $1 and (d.kind = 'terminated' or (
              r.ended_at is null and r.paused_at is null
              and exists (select 1 from agent_grants g
                           where g.id = r.agent_grant_id and g.revoked_at is null and g.key_hash = r.key_hash
                             and (g.expires_at is null or g.expires_at > now()))
              and (not r.via_bridge or exists (select 1 from fam where fam.refresh_expires_at > now()))))`,
    [d.id, d.request_id, d.life],
  );
  if (!still.rowCount) return;
  const url = (await open(t.url_ref, wakeUrlContext(t.user_id))).toString("utf8");
  const outcome = await deliverOnce(t.agent_grant_id, url, t.id, keys, d.webhook_id, d.body);
  if (outcome === "key" || outcome === "wait") {
    // No turn now (its key's share, the origin's, or the process's): not an attempt; it waits its turn.
    await pool.query(
      `update wake_deliveries set claimed_until = null, attempts = attempts - 1, next_attempt_at = $2 where id = $1`,
      [d.id, new Date(now.getTime() + (outcome === "key" ? BUSY_RETRY_MS : 250))],
    );
    return;
  }
  const failed = categoryOf(outcome);
  const status = "status" in outcome ? outcome.status : null;
  const declined = d.kind === "event" && (status === 410 || status === 413);
  // Why the address rules refused it, for the person only: its own column (read only by the Console's list)
  // and the audit. The agent's word stays the category, `connection_refused`, as for a closed port.
  const refused = "error" in outcome ? (outcome.refused ?? null) : null;
  const record = (result: Category | "delivered" | "declined") =>
    audit({
      userId: t.user_id,
      agentId: t.agent_id,
      tool: "events_deliver",
      sector: null,
      decision: "allow",
      outcome: result === "delivered" || result === "declined" ? "ok" : "error",
      args: { kind: d.kind, origin: originOf(url), attempt: d.attempts, result, ...(refused ? { refused } : {}) },
    });
  if (!failed || declined) {
    const q = await pool.connect();
    try {
      await q.query("begin");
      // Its position as it stands now: a look since the claim may have narrowed it (src/wake/position.ts).
      const own = await q.query<{ position_to: string | null }>(`delete from wake_deliveries where id = $1 returning position_to`, [d.id]);
      if (d.kind === "terminated") await deleteRequestIn(q, t.id, d.life);
      else if (own.rowCount) {
        // The one writer of a position: an accepted health position keeps only the sectors a look since its
        // queueing still followed.
        const to = own.rows[0]?.position_to ?? null;
        if (to !== null) await storeAcceptedPosition(q, { id: t.id, life: d.life, name: t.name, userId: t.user_id, to });
        await q.query(
          failed
            ? `update wake_requests set failed_rounds = 0, next_round_at = null, refused_by_rule = null where id = $1 and life = $2::uuid`
            : `update wake_requests set last_delivery_at = $3, failing_since = null, last_error = null, failed_rounds = 0, next_round_at = null,
                                      refused_by_rule = null, receiver_failed = false
                where id = $1 and life = $2::uuid`,
          failed ? [t.id, d.life] : [t.id, d.life, now],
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
      await pool.query(
        `update wake_requests set failing_since = coalesce(failing_since, $2), last_error = $3, refused_by_rule = $5,
                                  receiver_failed = receiver_failed or $6
          where id = $1 and life = $4::uuid`,
        [t.id, now, failed, d.life, refused, refused === null],
      );
    }
    record(failed);
    return;
  }
  // Given up. A wake-up's position stays (the next one covers the range again); a `terminated` is done.
  const q = await pool.connect();
  try {
    await q.query("begin");
    await q.query(`delete from wake_deliveries where id = $1`, [d.id]);
    if (d.kind === "terminated") await deleteRequestIn(q, t.id, d.life);
    else {
      // Given up, it is not forgotten: the request stays armed, and the burst rule tells it again from the
      // unchanged position, with whatever came meanwhile; but each round given up in a row makes the next one
      // wait longer (5 minutes, doubling up to an hour), and a day of failing suspends the request.
      const since = t.failing_since ?? now;
      await q.query(
        `update wake_requests set failing_since = coalesce(failing_since, $2), last_error = $3, suspended = $4,
                                  refused_by_rule = $8, receiver_failed = receiver_failed or $9,
                                  waiting_since = coalesce(waiting_since, $2),
                                  failed_rounds = failed_rounds + 1,
                                  next_round_at = $2::timestamptz + make_interval(secs => least($6::float8, $7::float8 * power(2, failed_rounds)) / 1000)
          where id = $1 and life = $5::uuid`,
        [t.id, now, failed, now.getTime() - since.getTime() >= SUSPEND_AFTER_MS, d.life, ROUND_BACKOFF_MS.most, ROUND_BACKOFF_MS.first, refused, refused === null],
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
