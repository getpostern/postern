// SAVED REQUESTS: an agent asks to be woken by a webhook (ADR 0046; design note §4 to §6). Subscribe,
// refresh, unsubscribe, the ends, and the sweep. The row is control-plane state the agent asked for, with a
// stated end; the client's signing secret is in the vault, sealed in the transaction that saves the row and
// deleted in the transaction that deletes it. Nothing is saved before the endpoint has shown, by echoing a
// challenge on the hardened path, that it wants the calls.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { seal, deleteSecret } from "../secrets/index.js";
import type { AuthContext, GrantRef } from "../auth/index.js";
import { countChanges } from "../core/changes.js";
import { CATEGORIES, categoryOf, type Category } from "./sender.js";
import { deliverOnce } from "./deliver.js";
import { newWebhookId, secretKey } from "./sign.js";
import { parseCallbackUrl } from "./url.js";
import type { WakeArgs } from "./event.js";

/** The vault context of a webhook secret: its own provider and purpose, so a sweep touches nothing else. */
export const wakeSecretContext = (userId: string) => ({ userId, provider: "wake", purpose: "webhook secret" });
/** The end of the associated data of every wake-up secret (`<user>|wake|webhook secret`). */
export const WAKE_SECRET_AAD_SUFFIX = "|wake|webhook secret";

export const REQUESTS_PER_KEY = 16;
export const REQUESTS_TOTAL = 256;
/** The lifetime granted: the client's `ttlMs` within these bounds; absent or null: the most. */
export const LIFETIME_MS = { min: 60_000, max: 7 * 86_400_000 } as const;
/** After a refresh rotates the secret, the one before it still signs for this long. */
export const ROTATION_GRACE_MS = 5 * 60_000;
/** Verifications: at most this many a minute per host, and this many at once per key. */
export const VERIFICATIONS = { perHostPerMinute: 10, perKeyAtOnce: 3, windowMs: 60_000 } as const;

/** The Events error codes this module refuses with. */
export const WAKE_CODES = { invalidParams: -32602, notFound: -32023, forbidden: -32024, resourceExhausted: -32025, unsupported: -32026, callbackEndpointError: -32027 } as const;

/** A refusal the adapter answers as it is: an Events code, plain words, and data from a closed list. */
export class WakeRefusal extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** The arguments as stored, in one canonical form (they are part of the request's id). */
export function canonicalArgs(a: WakeArgs): { sectors: string[] | null; kinds: string[] | null; intervalSeconds: number } {
  return { sectors: a.sectors ?? null, kinds: a.kinds ?? null, intervalSeconds: a.intervalSeconds };
}
export function argsOf(stored: { sectors?: string[] | null; kinds?: string[] | null; intervalSeconds: number }): WakeArgs {
  return { sectors: stored.sectors ?? undefined, kinds: stored.kinds ?? undefined, intervalSeconds: stored.intervalSeconds };
}

/** The wire id: one per (grant, key, callback, event, arguments), so a refresh finds its row after a restart. */
export function requestIdOf(grant: GrantRef, url: string, name: string, args: WakeArgs): string {
  const d = createHash("sha256").update(JSON.stringify([grant.id, grant.keyHash, url, name, canonicalArgs(args)])).digest("base64url");
  return `sub_${d.slice(0, 32)}`;
}

export interface DeliveryStatus {
  active: boolean;
  lastDeliveryAt: string | null;
  lastError: Category | null;
  failedSince?: string;
}

export interface SubscribeAnswer {
  id: string;
  refreshBefore: string;
  cursor: string;
  truncated: boolean;
  deliveryStatus?: DeliveryStatus;
  /** For the audit: whether this saved a new request, and the callback's origin (never its path). */
  created: boolean;
  origin: string;
}

export interface SubscribeInput {
  name: string;
  args: WakeArgs;
  url: unknown;
  secret: unknown;
  ttlMs?: number | null;
  cursor?: string | null;
}

// ── Verification limits (per process: a key's verifications are made where its requests arrive) ──────

const hostSent = new Map<string, number[]>();
const keyHeld = new Map<string, number>();

function claimVerification(grantId: string, host: string, now: number): () => void {
  const held = keyHeld.get(grantId) ?? 0;
  if (held >= VERIFICATIONS.perKeyAtOnce) throw verificationLimit(1_000);
  const since = now - VERIFICATIONS.windowMs;
  const sent = (hostSent.get(host) ?? []).filter((t) => t > since);
  if (sent.length >= VERIFICATIONS.perHostPerMinute) throw verificationLimit(Math.max(1, sent[0] - since));
  sent.push(now);
  hostSent.set(host, sent);
  if (hostSent.size > 4_096) hostSent.delete(hostSent.keys().next().value as string);
  keyHeld.set(grantId, held + 1);
  let given = false;
  return () => {
    if (given) return;
    given = true;
    const left = (keyHeld.get(grantId) ?? 1) - 1;
    if (left > 0) keyHeld.set(grantId, left);
    else keyHeld.delete(grantId);
  };
}

function verificationLimit(retryAfterMs: number): WakeRefusal {
  return new WakeRefusal(WAKE_CODES.resourceExhausted, "Too many webhook endpoint verifications", { limit: "verification", retryAfterMs });
}

/** Test seam: forget the verification limits' memory. */
export function __resetVerificationLimitsForTests(): void {
  hostSent.clear();
  keyHeld.clear();
}

function endpointError(reason: Category): WakeRefusal {
  return new WakeRefusal(WAKE_CODES.callbackEndpointError, `Webhook endpoint verification failed: ${reason}`, { reason });
}

/** Did the answer echo the challenge (a 2xx, JSON `{"challenge": …}`, compared in constant time)? */
function echoes(body: string, challenge: string): boolean {
  let echoed: unknown;
  try {
    echoed = (JSON.parse(body) as { challenge?: unknown } | null)?.challenge;
  } catch {
    return false;
  }
  if (typeof echoed !== "string" || echoed.length !== challenge.length) return false;
  return timingSafeEqual(Buffer.from(echoed), Buffer.from(challenge));
}

// ── Subscribe and refresh ──────────────────────────────────────────────────────────────────────────

function lifetimeOf(ttlMs: number | null | undefined): number {
  if (ttlMs === undefined || ttlMs === null) return LIFETIME_MS.max;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs)) throw new WakeRefusal(WAKE_CODES.invalidParams, "ttlMs must be a number of milliseconds or null");
  return Math.min(LIFETIME_MS.max, Math.max(LIFETIME_MS.min, Math.floor(ttlMs)));
}

/**
 * `events/subscribe` with a webhook: a new saved request (verified first), or the refresh of the caller's
 * own (same key, callback, event and arguments): later expiry, the new secret (the old one signs for the
 * grace), a suspended request resumed, and its delivery status said.
 */
export async function subscribe(ctx: AuthContext, input: SubscribeInput, now = new Date()): Promise<SubscribeAnswer> {
  if (!ctx.grant) throw new WakeRefusal(WAKE_CODES.unsupported, "webhook delivery is offered only to a caller with a key");
  const u = parseCallbackUrl(input.url);
  if (typeof u === "string") throw new WakeRefusal(WAKE_CODES.invalidParams, "delivery.url must be an https URL with no user name or password");
  const key = typeof input.secret === "string" ? secretKey(input.secret) : undefined;
  if (!key) throw new WakeRefusal(WAKE_CODES.invalidParams, "delivery.secret must be a Standard Webhooks secret: whsec_ and base64 of 24 to 64 bytes");
  const lifetime = lifetimeOf(input.ttlMs);
  const grant: GrantRef = { id: ctx.grant.id, keyHash: ctx.grant.keyHash };
  const id = requestIdOf(grant, u.href, input.name, input.args);
  // The read's own rules: every named sector checked now; a cursor of this user, or start from now.
  const c = await countChanges(ctx, { cursor: input.cursor ?? null, sectors: input.args.sectors, kinds: input.args.kinds });
  const existing = await pool.query<{ ended_at: Date | null }>(`select ended_at from wake_requests where id = $1 and agent_grant_id = $2`, [id, grant.id]);
  if (existing.rows[0] && existing.rows[0].ended_at === null) {
    const refreshed = await refresh(id, grant.id, input.secret as string, ctx.userId, lifetime, now);
    if (refreshed) return { ...refreshed, origin: u.origin };
  }
  // A new request: the caps, then the endpoint's consent.
  const counts = (
    await pool.query<{ mine: number; total: number }>(
      `select count(*) filter (where agent_grant_id = $1)::int as mine, count(*)::int as total from wake_requests where ended_at is null`,
      [grant.id],
    )
  ).rows[0];
  if (counts.mine >= REQUESTS_PER_KEY) {
    throw new WakeRefusal(WAKE_CODES.resourceExhausted, `Subscription limit reached: at most ${REQUESTS_PER_KEY} saved requests per key`, { limit: "keySubscriptions", max: REQUESTS_PER_KEY });
  }
  if (counts.total >= REQUESTS_TOTAL) {
    throw new WakeRefusal(WAKE_CODES.resourceExhausted, `Subscription limit reached: at most ${REQUESTS_TOTAL} saved requests`, { limit: "subscriptions", max: REQUESTS_TOTAL });
  }
  const done = claimVerification(grant.id, u.hostname.toLowerCase(), now.getTime());
  let outcome;
  const challenge = randomBytes(32).toString("base64url");
  try {
    outcome = await deliverOnce(u.href, id, [key], newWebhookId("verification"), JSON.stringify({ type: "verification", challenge }));
  } finally {
    done();
  }
  if (outcome === "busy") throw verificationLimit(1_000);
  const failed = categoryOf(outcome);
  if (failed) throw endpointError(failed);
  if (!("body" in outcome) || !echoes(outcome.body, challenge)) throw endpointError("challenge_failed");
  const position = input.cursor != null && c.status !== "reset" ? c.from : c.cursor;
  const expires = new Date(now.getTime() + lifetime);
  const q = await pool.connect();
  try {
    await q.query("begin");
    // An ended request of the same id (its `terminated` still queued) gives way to the new one.
    await deleteRequestIn(q, id);
    const ref = await seal(wakeSecretContext(ctx.userId), input.secret as string, q);
    const ins = await q.query(
      `insert into wake_requests (id, user_id, agent_grant_id, key_hash, via_bridge, name, arguments, url, origin, secret_ref,
                                  position, examined_to, expires_at, verified_at, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13, $13)
       on conflict (id) do nothing returning id`,
      [id, ctx.userId, grant.id, grant.keyHash, ctx.grant.bridgeTokenId !== undefined, input.name, JSON.stringify(canonicalArgs(input.args)), u.href, u.origin, ref, position, expires, now],
    );
    if (ins.rowCount === 0) {
      // Saved meanwhile by an identical subscribe: this one is a refresh of it.
      await q.query("rollback");
      const refreshed = await refresh(id, grant.id, input.secret as string, ctx.userId, lifetime, now);
      if (refreshed) return { ...refreshed, origin: u.origin };
      throw new WakeRefusal(WAKE_CODES.notFound, "the subscription ended while it was saved: subscribe again");
    }
    await q.query("commit");
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
  return { id, refreshBefore: expires.toISOString(), cursor: position, truncated: c.truncated, created: true, origin: u.origin };
}

async function refresh(id: string, grantId: string, secret: string, userId: string, lifetime: number, now: Date): Promise<Omit<SubscribeAnswer, "origin"> | null> {
  const q = await pool.connect();
  try {
    await q.query("begin");
    const r = await q.query(
      `select secret_ref, prev_secret_ref, suspended, last_delivery_at, last_error, failing_since, position
         from wake_requests where id = $1 and agent_grant_id = $2 and ended_at is null for update`,
      [id, grantId],
    );
    const row = r.rows[0];
    if (!row) {
      await q.query("rollback");
      return null;
    }
    // The secret given now signs from now on; the one before it signs too, for the grace.
    const ref = await seal(wakeSecretContext(userId), secret, q);
    if (row.prev_secret_ref) await deleteSecret(row.prev_secret_ref as string, q);
    const expires = new Date(now.getTime() + lifetime);
    await q.query(
      `update wake_requests
          set secret_ref = $2, prev_secret_ref = $3, prev_secret_until = $4, expires_at = $5,
              suspended = false, failing_since = case when suspended then null else failing_since end,
              refreshed_at = $6
        where id = $1`,
      [id, ref, row.secret_ref, new Date(now.getTime() + ROTATION_GRACE_MS), expires, now],
    );
    await q.query("commit");
    const status: DeliveryStatus = {
      active: row.suspended !== true,
      lastDeliveryAt: row.last_delivery_at ? new Date(row.last_delivery_at).toISOString() : null,
      lastError: (CATEGORIES as readonly string[]).includes(row.last_error) ? (row.last_error as Category) : null,
    };
    if (row.failing_since) status.failedSince = new Date(row.failing_since).toISOString();
    return { id, refreshBefore: expires.toISOString(), cursor: row.position as string, truncated: false, deliveryStatus: status, created: false };
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
}

/** `events/unsubscribe`: the caller's own saved request (same key, callback, event, arguments), at once. */
export async function unsubscribe(ctx: AuthContext, input: { name: string; args: WakeArgs; url: unknown }): Promise<{ origin: string }> {
  if (!ctx.grant) throw new WakeRefusal(WAKE_CODES.unsupported, "webhook delivery is offered only to a caller with a key");
  const u = parseCallbackUrl(input.url);
  if (typeof u === "string") throw new WakeRefusal(WAKE_CODES.invalidParams, "delivery.url must be an https URL with no user name or password");
  const id = requestIdOf({ id: ctx.grant.id, keyHash: ctx.grant.keyHash }, u.href, input.name, input.args);
  const q = await pool.connect();
  let gone = false;
  try {
    await q.query("begin");
    const own = await q.query(`select 1 from wake_requests where id = $1 and agent_grant_id = $2 and user_id = $3 for update`, [id, ctx.grant.id, ctx.userId]);
    if (own.rowCount) gone = await deleteRequestIn(q, id);
    await q.query("commit");
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
  if (!gone) throw new WakeRefusal(WAKE_CODES.notFound, "no such subscription");
  return { origin: u.origin };
}

/** Delete a request and both of its secrets, inside the caller's transaction. Its deliveries go by cascade. */
export async function deleteRequestIn(q: PoolClient, id: string): Promise<boolean> {
  const r = await q.query<{ secret_ref: string; prev_secret_ref: string | null }>(
    `delete from wake_requests where id = $1 returning secret_ref, prev_secret_ref`,
    [id],
  );
  for (const row of r.rows) {
    await deleteSecret(row.secret_ref, q);
    if (row.prev_secret_ref) await deleteSecret(row.prev_secret_ref, q);
  }
  return (r.rowCount ?? 0) > 0;
}

// ── Ends ───────────────────────────────────────────────────────────────────────────────────────────

export type EndReason = "revoked" | "rotated" | "expired" | "sector" | "lifetime" | "bridge";

/** The `terminated` body for an end: an Events error with plain words; nothing about the key or the data. */
export function terminatedBody(reason: EndReason): string {
  const error =
    reason === "lifetime"
      ? { code: WAKE_CODES.notFound, message: "The subscription expired: subscribe again to go on" }
      : reason === "sector"
        ? { code: WAKE_CODES.forbidden, message: "None of the sectors this subscription named is granted any more" }
        : { code: WAKE_CODES.forbidden, message: "The key of this subscription is no longer valid" };
  return JSON.stringify({ type: "terminated", error });
}

/**
 * End a saved request: no more wake-ups (the queued one goes), and one `terminated` is queued, sent once.
 * Once it is sent, or given up, the request and its secrets are deleted (src/wake/queue.ts).
 */
export async function endRequest(id: string, reason: EndReason, now = new Date()): Promise<boolean> {
  const q = await pool.connect();
  try {
    await q.query("begin");
    const r = await q.query<{ user_id: string }>(
      `update wake_requests set ended_at = $2, end_reason = $3 where id = $1 and ended_at is null returning user_id`,
      [id, now, reason],
    );
    if (r.rowCount === 0) {
      await q.query("rollback");
      return false;
    }
    await q.query(`delete from wake_deliveries where request_id = $1`, [id]);
    await q.query(
      `insert into wake_deliveries (request_id, user_id, kind, webhook_id, body, next_attempt_at) values ($1, $2, 'terminated', $3, $4, $5)`,
      [id, r.rows[0].user_id, newWebhookId("terminated"), terminatedBody(reason), now],
    );
    await q.query("commit");
    return true;
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
}

/**
 * The sweep, at each tick: requests past their lifetime end; secrets past their rotation grace go; and
 * vault rows sealed for wake-ups that no request names (a grant deleted by cascade takes its requests but
 * not their vault rows) are deleted. ONLY those: the `secrets` table holds the sources' credentials too.
 */
export async function sweep(now = new Date()): Promise<{ expired: number; rotated: number; orphans: number }> {
  const expired = await pool.query<{ id: string }>(`select id from wake_requests where ended_at is null and expires_at <= $1 limit 500`, [now]);
  let n = 0;
  for (const r of expired.rows) if (await endRequest(r.id, "lifetime", now)) n++;
  const past = await pool.query<{ id: string }>(`select id from wake_requests where prev_secret_until <= $1 limit 500`, [now]);
  let rotated = 0;
  for (const r of past.rows) {
    const q = await pool.connect();
    try {
      await q.query("begin");
      const row = (await q.query<{ prev_secret_ref: string | null }>(`select prev_secret_ref from wake_requests where id = $1 and prev_secret_until <= $2 for update`, [r.id, now])).rows[0];
      if (row?.prev_secret_ref) {
        await deleteSecret(row.prev_secret_ref, q);
        await q.query(`update wake_requests set prev_secret_ref = null, prev_secret_until = null where id = $1`, [r.id]);
        rotated++;
      }
      await q.query("commit");
    } catch (e) {
      await q.query("rollback").catch(() => {});
      throw e;
    } finally {
      q.release();
    }
  }
  const orphans = await pool.query(
    `delete from secrets s
      where right(s.aad, length($1::text)) = $1::text
        and not exists (select 1 from wake_requests r where r.secret_ref = s.ref or r.prev_secret_ref = s.ref)`,
    [WAKE_SECRET_AAD_SUFFIX],
  );
  return { expired: n, rotated, orphans: orphans.rowCount ?? 0 };
}
