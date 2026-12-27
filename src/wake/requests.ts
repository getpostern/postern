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
import { healthChangedAfter, readHealth } from "../core/health.js";
import { HEALTH_EVENT_NAME, type HealthArgs } from "./health-event.js";
import { attemptDeadlineMs, CATEGORIES, categoryOf, takeSlot, type Category } from "./sender.js";
import { sameFamily } from "./bridge.js";
import { signedPost } from "./deliver.js";
import { deliveryId, newWebhookId, secretKey } from "./sign.js";
import { parseCallbackUrl, type CallbackUrl } from "./url.js";
import type { WakeArgs } from "./event.js";
import type { RuleRefusal } from "./address.js";

/**
 * The vault contexts of a saved request: the signing secret and the callback URL (its path may carry the
 * receiver's token), each sealed for the user under provider `wake`, a name the credentials route refuses
 * (src/rest/admin.ts), so the sweep, which matches these exact contexts, can never touch a credential.
 */
export const WAKE_PROVIDER = "wake";
export const wakeSecretContext = (userId: string) => ({ userId, provider: WAKE_PROVIDER, purpose: "webhook secret" });
export const wakeUrlContext = (userId: string) => ({ userId, provider: WAKE_PROVIDER, purpose: "webhook url" });
/** The end of the associated data of a wake-up secret (`<user>|wake|webhook secret`). */
export const WAKE_SECRET_AAD_SUFFIX = "|wake|webhook secret";

export const REQUESTS_PER_KEY = 16;
export const REQUESTS_TOTAL = 256;
/** The lifetime granted: the client's `ttlMs` within these bounds; absent or null: the most. */
export const LIFETIME_MS = { min: 60_000, max: 7 * 86_400_000 } as const;
/** After a refresh rotates the secret, the one before it still signs for this long. */
export const ROTATION_GRACE_MS = 5 * 60_000;
/**
 * A key's budget for calling an address that has not yet shown it wants the calls: verification attempts
 * per minute and per day, whatever the names or addresses (kept in the database, so every process and a
 * restart count them together). With 2 calls at once per key, this is all one key can make Postern send
 * to addresses that never agreed.
 */
export const VERIFICATIONS = { perMinute: 10, perDay: 300 } as const;

/** The Events error codes this module refuses with. */
export const WAKE_CODES = { invalidParams: -32602, notFound: -32023, forbidden: -32024, resourceExhausted: -32025, unsupported: -32026, callbackEndpointError: -32027 } as const;

/** A refusal the adapter answers as it is: an Events code, plain words, and data from a closed list. */
export class WakeRefusal extends Error {
  /**
   * Why the address rules refused the callback, for the person's audit line only. It is never on the wire:
   * the caller gets `code`, the message and `data`, which never carry it (src/mcp/events.ts).
   */
  refused?: RuleRefusal;
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** The arguments as stored, in one canonical form (they are part of the request's id). */
/**
 * The arguments as saved (and in a request's id): `object` and `where` only when there is a condition, so a
 * request without one is saved, and named, exactly as before conditions existed.
 */
export function canonicalArgs(a: WakeArgs): { sectors: string[] | null; kinds: string[] | null; intervalSeconds: number; object?: string; where?: Record<string, unknown> } {
  return { sectors: a.sectors ?? null, kinds: a.kinds ?? null, intervalSeconds: a.intervalSeconds, ...(a.object ? { object: a.object, where: a.where ?? {} } : {}) };
}
/** A health request's arguments as saved (and in its id): its sectors and its interval, nothing else. */
export function canonicalHealthArgs(a: HealthArgs): { sectors: string[] | null; intervalSeconds: number } {
  return { sectors: a.sectors ?? null, intervalSeconds: a.intervalSeconds };
}
/** The arguments as saved, by the event named: a `changes.matched` request is saved and named exactly as before. */
export function canonicalArgsOf(name: string, a: WakeArgs | HealthArgs): Record<string, unknown> {
  return name === HEALTH_EVENT_NAME ? canonicalHealthArgs(a) : canonicalArgs(a as WakeArgs);
}
export function argsOf(stored: { sectors?: string[] | null; kinds?: string[] | null; intervalSeconds: number; object?: string; where?: Record<string, unknown> }): WakeArgs {
  return {
    sectors: stored.sectors ?? undefined,
    kinds: stored.kinds ?? undefined,
    intervalSeconds: stored.intervalSeconds,
    ...(stored.object ? { object: stored.object, where: stored.where ?? {} } : {}),
  };
}

/** The wire id: one per (grant, key, callback, event, arguments), so a refresh finds its row after a restart. */
/**
 * A saved request's identity: the grant and its key hash, the kind of authorization it was saved under (this
 * key, or one sign-in family of the OAuth bridge: `bridge:<client>`), the callback, the event and its
 * arguments. A subscribe under another authorization is another request, never a refresh of this one.
 */
export function requestIdOf(grant: GrantRef, authorization: string, url: string, name: string, args: WakeArgs | HealthArgs): string {
  const d = createHash("sha256").update(JSON.stringify([grant.id, grant.keyHash, authorization, url, name, canonicalArgsOf(name, args)])).digest("base64url");
  return `sub_${d.slice(0, 32)}`;
}

/** The kind of authorization of a caller: "key", or the bridge's sign-in family of one client. */
async function authorizationOf(ctx: AuthContext): Promise<string> {
  const token = ctx.grant?.bridgeTokenId;
  if (token === undefined) return "key";
  const r = await pool.query<{ client_id: string }>(`select client_id from oauth_bridge_tokens where id = $1::uuid and agent_grant_id = $2::uuid`, [token, ctx.grant!.id]);
  if (!r.rows[0]) throw new WakeRefusal(WAKE_CODES.forbidden, "this sign-in is no longer valid");
  return `bridge:${r.rows[0].client_id}`;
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
  /** `changes.matched`'s arguments, or `connections.health`'s, as the name says. */
  args: WakeArgs | HealthArgs;
  url: unknown;
  secret: unknown;
  ttlMs?: number | null;
  cursor?: string | null;
}

// ── The verification budget (per key, in the database) ─────────────────────────────────────────────

/** In-memory spans are measured on a clock that never steps back. */
const monotonic = (): number => performance.now();

/** Count one verification attempt against the key's budget, or refuse with when the budget allows again. */
export async function spendAttempt(grantId: string): Promise<void> {
  const q = await pool.connect();
  try {
    await q.query("begin");
    await q.query(`select pg_advisory_xact_lock(hashtext('wake attempts'), hashtext($1))`, [grantId]);
    const r = (
      await q.query<{ minute: number; day: number; minute_free_ms: number | null; day_free_ms: number | null }>(
        `select count(*) filter (where at > now() - interval '1 minute')::int as minute,
                count(*)::int as day,
                (extract(epoch from min(at) filter (where at > now() - interval '1 minute') + interval '1 minute' - now()) * 1000)::int as minute_free_ms,
                (extract(epoch from min(at) + interval '1 day' - now()) * 1000)::int as day_free_ms
           from wake_attempts where agent_grant_id = $1 and at > now() - interval '1 day'`,
        [grantId],
      )
    ).rows[0];
    if (r.minute >= VERIFICATIONS.perMinute || r.day >= VERIFICATIONS.perDay) {
      await q.query("rollback");
      const wait = r.day >= VERIFICATIONS.perDay ? (r.day_free_ms ?? 60_000) : (r.minute_free_ms ?? 1_000);
      throw verificationLimit(Math.max(1, wait));
    }
    await q.query(`insert into wake_attempts (agent_grant_id) values ($1)`, [grantId]);
    await q.query("commit");
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
}

function verificationLimit(retryAfterMs: number): WakeRefusal {
  return new WakeRefusal(WAKE_CODES.resourceExhausted, "Too many webhook endpoint verifications for this key", { limit: "verification", retryAfterMs });
}

/** A failed verification is answered this long after one attempt's deadline: the attempt is surely over by then. */
export const UNVERIFIED_MARGIN_MS = 250;

const untilMonotonic = async (t: number): Promise<void> => {
  const left = t - monotonic();
  if (left > 0) await new Promise((r) => setTimeout(r, left));
};

/** The one answer for an address that has not proven it wants the calls; `refused` is for the audit only. */
function notVerified(refused?: RuleRefusal): WakeRefusal {
  const e = new WakeRefusal(WAKE_CODES.callbackEndpointError, "The callback could not be verified");
  if (refused) e.refused = refused;
  return e;
}

/**
 * The endpoint's consent: one signed challenge on the hardened path, which must come back echoed. Before an
 * address has agreed, every outcome but an echo is ONE answer, with no category, given at one fixed time
 * after this call began (the attempt's deadline and a margin), whatever happened: a closed port, a silent
 * one, a refusal by rule and a name that does not resolve answer alike and at the same time. The key's
 * verification slot (its own 2 at once; nothing shared with other keys or with deliveries) is held until that
 * answer, so the slots a caller sees taken never tell how long a call lasted. A refusal for the key's own
 * calls at once is given at that same time, and spends nothing; only an attempt that goes ahead spends one
 * of the key's budget, whatever its target (an address refused by rule spends one too: what is spent must
 * not tell either).
 */
async function verifyEndpoint(grantId: string, u: CallbackUrl, subscriptionId: string, key: Buffer): Promise<void> {
  const answerAt = monotonic() + attemptDeadlineMs() + UNVERIFIED_MARGIN_MS;
  const release = takeSlot("verify", grantId, u.origin);
  if (typeof release === "string") {
    await untilMonotonic(answerAt);
    throw verificationLimit(1);
  }
  let echoed = false;
  let refused: RuleRefusal | undefined;
  try {
    await spendAttempt(grantId); // over budget: refused at once, no call made (it tells nothing of a target)
    const challenge = randomBytes(32).toString("base64url");
    const outcome = await signedPost(u.href, subscriptionId, [key], newWebhookId("verification"), JSON.stringify({ type: "verification", challenge }));
    echoed = categoryOf(outcome) === null && "body" in outcome && echoes(outcome.body, challenge);
    if ("error" in outcome) refused = outcome.refused;
  } catch (e) {
    release();
    throw e;
  }
  // A refusal by rule is kept for the person (the last few per key), off the answer's path: the answer is the
  // same one answer at the same moment whatever happens to this write.
  if (refused) void recordRefusedAttempt(grantId, u.origin, refused).catch(() => {});
  if (!echoed) await untilMonotonic(answerAt);
  release();
  if (!echoed) throw notVerified(refused);
}

/** The most refused attempts kept per key: one per origin, the newest. */
export const REFUSED_ATTEMPTS_PER_KEY = 3;

/** Keep `origin`'s refusal by rule for the key, and at most REFUSED_ATTEMPTS_PER_KEY of them, the newest. */
async function recordRefusedAttempt(grantId: string, origin: string, refused: RuleRefusal): Promise<void> {
  await pool.query(
    `with up as (
       insert into wake_refused_attempts (agent_grant_id, origin, refused, at) values ($1, $2, $3, now())
       on conflict (agent_grant_id, origin) do update set refused = excluded.refused, at = excluded.at
     )
     delete from wake_refused_attempts
      where agent_grant_id = $1 and origin <> $2
        and origin not in (select origin from wake_refused_attempts where agent_grant_id = $1 and origin <> $2 order by at desc limit $4)`,
    [grantId, origin, refused, REFUSED_ATTEMPTS_PER_KEY - 1],
  );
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
 * How long the authorization that saves a request still has: the grant's own expiry and, through the OAuth
 * bridge, the refresh-token family's (the consent it acts on). A request never outlives it.
 */
async function authorizationEnds(ctx: AuthContext): Promise<number | null> {
  const r = await pool.query<{ grant_ends: Date | null; family_ends: Date | null }>(
    `select g.expires_at as grant_ends,
            (select t.refresh_expires_at from oauth_bridge_tokens t where t.id = $2::uuid and t.agent_grant_id = g.id) as family_ends
       from agent_grants g where g.id = $1::uuid`,
    [ctx.grant!.id, ctx.grant!.bridgeTokenId ?? null],
  );
  const row = r.rows[0];
  const ends = [row?.grant_ends, ctx.grant!.bridgeTokenId ? (row?.family_ends ?? new Date(0)) : null].filter((d): d is Date => d instanceof Date).map((d) => d.getTime());
  return ends.length > 0 ? Math.min(...ends) : null;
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
  const grant: GrantRef = { id: ctx.grant.id, keyHash: ctx.grant.keyHash };
  const ends = await authorizationEnds(ctx);
  const lifetime = Math.min(lifetimeOf(input.ttlMs), ends === null ? Infinity : ends - now.getTime());
  if (lifetime <= 0) throw new WakeRefusal(WAKE_CODES.forbidden, "this authorization has no time left to save a request on");
  const authorization = await authorizationOf(ctx);
  const id = requestIdOf(grant, authorization, u.href, input.name, input.args);
  // The read's own rules: every named sector checked now; a cursor of this user, or start from now.
  const c = input.name === HEALTH_EVENT_NAME ? await healthStart(ctx, input.args, input.cursor ?? null) : await changesStart(ctx, input.args as WakeArgs, input.cursor ?? null);
  const existing = await pool.query<{ ended_at: Date | null; suspended: boolean; bridge_token_id: string | null }>(
    `select ended_at, suspended, bridge_token_id::text as bridge_token_id from wake_requests where id = $1 and agent_grant_id = $2`,
    [id, grant.id],
  );
  const live = existing.rows[0] && existing.rows[0].ended_at === null ? existing.rows[0] : undefined;
  if (live && ctx.grant.bridgeTokenId !== undefined && !(await sameFamily(live.bridge_token_id, ctx.grant.bridgeTokenId))) {
    // A new sign-in of the same client: the request saved under the old one never moves to it; it ends.
    await endRequest(id, "bridge", now);
  } else if (live) {
    // A suspended request is resumed only after its address agrees again (one attempt of the budget).
    if (live.suspended) await verifyEndpoint(grant.id, u, id, key);
    const refreshed = await refresh(id, grant.id, input.secret as string, ctx, lifetime, now);
    if (refreshed) return { ...refreshed, origin: u.origin };
  }
  if (existing.rows[0]) await settleEndedLife(id); // ended before this subscribe, or while it refreshed
  // A new request: the caps (checked here to spare a call, and again where the row is saved), then the
  // endpoint's consent.
  await checkCaps(pool, grant.id);
  await verifyEndpoint(grant.id, u, id, key);
  const position = c.position;
  const expires = new Date(now.getTime() + lifetime);
  const q = await pool.connect();
  try {
    await q.query("begin");
    await checkCaps(q, grant.id, true);
    // An ended request of the same id (its `terminated` still queued) gives way to the new one.
    await deleteRequestIn(q, id);
    const ref = await seal(wakeSecretContext(ctx.userId), input.secret as string, q);
    const urlRef = await seal(wakeUrlContext(ctx.userId), u.href, q);
    const ins = await q.query(
      `insert into wake_requests (id, user_id, agent_grant_id, key_hash, via_bridge, bridge_token_id, name, arguments, url_ref, origin, secret_ref,
                                  position, examined_to, expires_at, verified_at, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, $14, $14)
       on conflict (id) do nothing returning id`,
      [id, ctx.userId, grant.id, grant.keyHash, ctx.grant.bridgeTokenId !== undefined, ctx.grant.bridgeTokenId ?? null, input.name, JSON.stringify(canonicalArgsOf(input.name, input.args)), urlRef, u.origin, ref, position, expires, now],
    );
    if (ins.rowCount === 0) {
      // Saved meanwhile by an identical subscribe: this one is a refresh of it.
      await q.query("rollback");
      const refreshed = await refresh(id, grant.id, input.secret as string, ctx, lifetime, now);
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

/** Where a new `changes.matched` request starts: the cursor's own position, or now. */
async function changesStart(ctx: AuthContext, args: WakeArgs, cursor: string | null): Promise<{ position: string; truncated: boolean }> {
  const c = await countChanges(ctx, { cursor, sectors: args.sectors, kinds: args.kinds, object: args.object, where: args.where });
  return { position: cursor != null && c.status !== "reset" ? c.from : c.cursor, truncated: c.truncated };
}

/**
 * Where a new `connections.health` request starts: the cursor given, narrowed by a look to the sectors it follows,
 * or, without one or when it cannot be continued, a fresh position that owes the baseline (its first wake-up).
 */
async function healthStart(ctx: AuthContext, args: HealthArgs, cursor: string | null): Promise<{ position: string; truncated: boolean }> {
  if (cursor !== null) {
    const look = await healthChangedAfter(ctx, { cursor, sectors: args.sectors });
    if (!look.changed) return { position: look.cursor, truncated: false };
    const r = await readHealth(ctx, { cursor: look.cursor, sectors: args.sectors });
    return r.reset ? { position: r.cursor, truncated: true } : { position: look.cursor, truncated: false };
  }
  return { position: (await readHealth(ctx, { cursor: null, sectors: args.sectors })).cursor, truncated: false };
}

/**
 * The caps: per key, and in all. `locked`: inside the saving transaction, under one lock, so that saves at
 * once cannot pass the cap together.
 */
async function checkCaps(q: Pick<PoolClient, "query">, grantId: string, locked = false): Promise<void> {
  if (locked) await q.query(`select pg_advisory_xact_lock(hashtext('postern'), hashtext('wake caps'))`);
  const counts = (
    await q.query<{ mine: number; total: number }>(
      `select count(*) filter (where agent_grant_id = $1)::int as mine, count(*)::int as total from wake_requests where ended_at is null`,
      [grantId],
    )
  ).rows[0];
  if (counts.mine >= REQUESTS_PER_KEY) {
    throw new WakeRefusal(WAKE_CODES.resourceExhausted, `Subscription limit reached: at most ${REQUESTS_PER_KEY} saved requests per key`, { limit: "keySubscriptions", max: REQUESTS_PER_KEY });
  }
  if (counts.total >= REQUESTS_TOTAL) {
    throw new WakeRefusal(WAKE_CODES.resourceExhausted, `Subscription limit reached: at most ${REQUESTS_TOTAL} saved requests`, { limit: "subscriptions", max: REQUESTS_TOTAL });
  }
}

/**
 * A subscribe for an id whose last life has ended, its `terminated` not yet done. The order on the wire must
 * stay true: if that `terminated` is in flight now, wait for its answer (one attempt is at most 5 s), so the
 * client hears the old life end before the new one begins; if it is only waiting for a retry, it is cancelled:
 * the client, subscribing again, has already moved on, and is never told afterwards that its new life ended.
 */
async function settleEndedLife(id: string): Promise<void> {
  const until = monotonic() + attemptDeadlineMs() + 1_000;
  for (;;) {
    const now = new Date(); // the senders' clock: they set the lease from it
    const r = await pool.query<{ id: string; in_flight: boolean }>(
      `select d.id::text as id, (d.claimed_until is not null and d.claimed_until > $2) as in_flight
         from wake_deliveries d join wake_requests w on w.id = d.request_id and w.life = d.life
        where w.id = $1 and w.ended_at is not null and d.kind = 'terminated'`,
      [id, now],
    );
    const t = r.rows[0];
    if (!t) return;
    if (!t.in_flight) {
      await pool.query(`delete from wake_deliveries where id = $1 and (claimed_until is null or claimed_until <= $2)`, [t.id, now]);
      return;
    }
    if (monotonic() > until) return;
    await new Promise((res) => setTimeout(res, 50));
  }
}

async function refresh(id: string, grantId: string, secret: string, ctx: AuthContext, lifetime: number, now: Date): Promise<Omit<SubscribeAnswer, "origin"> | null> {
  const userId = ctx.userId;
  const q = await pool.connect();
  try {
    await q.query("begin");
    const r = await q.query(
      `select secret_ref, prev_secret_ref, suspended, paused_at, last_delivery_at, last_error, failing_since, position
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
              receiver_failed = case when suspended then false else receiver_failed end,
              -- Resumed: what it examined and was not told is told again, from its position, with no new change.
              waiting_since = case when suspended then coalesce(waiting_since, $6) else waiting_since end,
              failed_rounds = case when suspended then 0 else failed_rounds end,
              next_round_at = case when suspended then null else next_round_at end,
              refreshed_at = $6,
              -- Through the bridge: the newest token of the family it acts on.
              bridge_token_id = coalesce($7::uuid, bridge_token_id)
        where id = $1`,
      [id, ref, row.secret_ref, new Date(now.getTime() + ROTATION_GRACE_MS), expires, now, ctx.grant?.bridgeTokenId ?? null],
    );
    await q.query("commit");
    // The state after this refresh: a suspended request is delivering again; the last failure's category stays.
    // A request the person paused in the Console stays paused, and says so: it is not delivering.
    const status: DeliveryStatus = {
      active: row.paused_at === null,
      lastDeliveryAt: row.last_delivery_at ? new Date(row.last_delivery_at).toISOString() : null,
      lastError: (CATEGORIES as readonly string[]).includes(row.last_error) ? (row.last_error as Category) : null,
    };
    if (row.failing_since && row.suspended !== true) status.failedSince = new Date(row.failing_since).toISOString();
    return { id, refreshBefore: expires.toISOString(), cursor: row.position as string, truncated: false, deliveryStatus: status, created: false };
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
}

/**
 * `events/unsubscribe`: the caller's own saved request (same key, callback, event, arguments), at once.
 * Idempotent: a request of the caller's that is already gone is answered as removed, as a second removal of
 * the same thing; nothing is said about requests that are not the caller's.
 */
export async function unsubscribe(ctx: AuthContext, input: { name: string; args: WakeArgs | HealthArgs; url: unknown }): Promise<{ origin: string }> {
  if (!ctx.grant) throw new WakeRefusal(WAKE_CODES.unsupported, "webhook delivery is offered only to a caller with a key");
  const u = parseCallbackUrl(input.url);
  if (typeof u === "string") throw new WakeRefusal(WAKE_CODES.invalidParams, "delivery.url must be an https URL with no user name or password");
  const id = requestIdOf({ id: ctx.grant.id, keyHash: ctx.grant.keyHash }, await authorizationOf(ctx), u.href, input.name, input.args);
  const q = await pool.connect();
  try {
    await q.query("begin");
    const own = await q.query(`select 1 from wake_requests where id = $1 and agent_grant_id = $2 and user_id = $3 for update`, [id, ctx.grant.id, ctx.userId]);
    if (own.rowCount) await deleteRequestIn(q, id);
    await q.query("commit");
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
  return { origin: u.origin };
}

/**
 * Delete a request and both of its secrets, inside the caller's transaction. Its deliveries go by cascade.
 * `life`: only that life of the id (a `terminated` ends the life it was queued for, never one saved after it).
 */
export async function deleteRequestIn(q: PoolClient, id: string, life?: string): Promise<boolean> {
  const r = await q.query<{ secret_ref: string; prev_secret_ref: string | null; url_ref: string }>(
    life === undefined
      ? `delete from wake_requests where id = $1 returning secret_ref, prev_secret_ref, url_ref`
      : `delete from wake_requests where id = $1 and life = $2::uuid returning secret_ref, prev_secret_ref, url_ref`,
    life === undefined ? [id] : [id, life],
  );
  for (const row of r.rows) {
    await deleteSecret(row.secret_ref, q);
    await deleteSecret(row.url_ref, q);
    if (row.prev_secret_ref) await deleteSecret(row.prev_secret_ref, q);
  }
  return (r.rowCount ?? 0) > 0;
}

// ── Ends ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * Why a life of a request ended. `removed`: the person removed it in the Console (src/wake/console.ts).
 * `invalid`: its stored arguments can no longer be evaluated (a condition this build refuses, or a value
 * or name Postgres refuses: design note §15 to §18).
 */
export type EndReason = "revoked" | "rotated" | "expired" | "sector" | "lifetime" | "bridge" | "removed" | "invalid";

/** The words of the `terminated` that tells an agent the person removed its request in the Console. */
export const REMOVED_MESSAGE = "Removed by the person who runs this gateway";

/** The `terminated` body for an end: an Events error with plain words; nothing about the key or the data. */
export function terminatedBody(reason: EndReason): string {
  const error =
    reason === "lifetime"
      ? { code: WAKE_CODES.notFound, message: "The subscription expired: subscribe again to go on" }
      : reason === "sector"
        ? { code: WAKE_CODES.forbidden, message: "None of the sectors this subscription named is granted any more" }
        : reason === "invalid"
          ? { code: WAKE_CODES.invalidParams, message: "The arguments of this subscription are no longer valid: subscribe again with arguments this version accepts" }
          : reason === "removed"
            ? { code: WAKE_CODES.forbidden, message: REMOVED_MESSAGE }
            : { code: WAKE_CODES.forbidden, message: "The key of this subscription is no longer valid" };
  return JSON.stringify({ type: "terminated", error });
}

/**
 * End a saved request: no more wake-ups (the queued one goes), and one `terminated` is queued, sent once.
 * Once it is sent, or given up, the request and its secrets are deleted (src/wake/queue.ts). Every end takes
 * this one road, the person's removal included, so that `settleEndedLife` holds for each: the end of a life
 * is told before a new life of the same id is confirmed, and an end not yet sent is cancelled when the
 * client has moved on. `userId`: end it only if it is that user's (the Console's routes).
 */
export async function endRequest(id: string, reason: EndReason, now = new Date(), scope: { userId?: string } = {}): Promise<boolean> {
  const q = await pool.connect();
  try {
    await q.query("begin");
    const r = await q.query<{ user_id: string; life: string }>(
      // A lifetime ends only if a refresh did not lengthen it meanwhile.
      `update wake_requests set ended_at = $2, end_reason = $3
        where id = $1 and ended_at is null and ($3 <> 'lifetime' or expires_at <= $2) and ($4::uuid is null or user_id = $4::uuid)
        returning user_id, life::text as life`,
      [id, now, reason, scope.userId ?? null],
    );
    if (r.rowCount === 0) {
      await q.query("rollback");
      return false;
    }
    await q.query(`delete from wake_deliveries where request_id = $1`, [id]);
    await insertDelivery(q, { requestId: id, life: r.rows[0].life, userId: r.rows[0].user_id, kind: "terminated", eventId: null, sectors: [], body: terminatedBody(reason), positionTo: null, at: now });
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
 * Queue one delivery for a life of a request: the one place a queued delivery is made, and so the one place
 * its id is chosen (`deliveryId`). At most one per request (a unique index): false when one is there already.
 */
export async function insertDelivery(
  q: Pick<PoolClient, "query">,
  d: { requestId: string; life: string; userId: string; kind: "event" | "terminated"; eventId: string | null; sectors: string[]; body: string; positionTo: string | null; at: Date },
): Promise<boolean> {
  const r = await q.query(
    `insert into wake_deliveries (request_id, life, user_id, kind, webhook_id, event_id, sectors, body, position_to, next_attempt_at)
     values ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (request_id) do nothing`,
    [d.requestId, d.life, d.userId, d.kind, deliveryId(d.kind, d.eventId), d.eventId, d.sectors, d.body, d.positionTo, d.at],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * The sweep (every few minutes, by the tick): requests past their lifetime end; secrets past their rotation grace go; and
 * vault rows sealed for wake-ups that no request names (a grant deleted by cascade takes its requests but
 * not their vault rows) are deleted. ONLY those: the `secrets` table holds the sources' credentials too.
 */
export async function sweep(now = new Date()): Promise<{ expired: number; rotated: number; orphans: number }> {
  const expired = await pool.query<{ id: string }>(`select id from wake_requests where ended_at is null and expires_at <= $1 limit 500`, [now]);
  let n = 0;
  for (const r of expired.rows) if (await endRequest(r.id, "lifetime", now)) n++;
  // (The tick also ends a request past its lifetime as soon as it reads the row; this is for any it missed.)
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
  // Only the exact contexts a saved request seals with (`<user>|wake|webhook secret` and `…|webhook url`):
  // the credentials route refuses the provider `wake` and any `|`, so no credential can have one. And, should
  // one ever, a row that any credential, client app or Plaid app points at is never an orphan.
  const orphans = await pool.query(
    `delete from secrets s
      where (s.aad = s.user_id::text || '|wake|webhook secret' or s.aad = s.user_id::text || '|wake|webhook url')
        and not exists (select 1 from wake_requests r where r.secret_ref = s.ref or r.prev_secret_ref = s.ref or r.url_ref = s.ref)
        and not exists (select 1 from provider_credentials c where s.ref in (c.secret_ref, c.refresh_ref, c.client_app_ref))
        and not exists (select 1 from oauth_provider_apps a where a.client_secret_ref = s.ref)
        and not exists (select 1 from plaid_app a where a.client_secret_ref = s.ref)`,
  );
  // An ended life with no end message left: a renewal cancelled its `terminated` (settleEndedLife) and then
  // failed to save the new life. Nothing will ever send for it, so it and its secrets go here.
  const stranded = await pool.query<{ id: string; life: string }>(
    `select r.id, r.life::text as life from wake_requests r
      where r.ended_at is not null and r.ended_at < $1::timestamptz - interval '1 minute'
        and not exists (select 1 from wake_deliveries d where d.request_id = r.id)
      limit 500`,
    [now],
  );
  for (const r of stranded.rows) {
    const q = await pool.connect();
    try {
      await q.query("begin");
      await q.query(`select 1 from wake_requests where id = $1 and life = $2::uuid for update`, [r.id, r.life]);
      const left = await q.query(`select 1 from wake_deliveries where request_id = $1`, [r.id]);
      if (!left.rowCount) await deleteRequestIn(q, r.id, r.life);
      await q.query("commit");
    } catch (e) {
      await q.query("rollback").catch(() => {});
      throw e;
    } finally {
      q.release();
    }
  }
  await pool.query(`delete from wake_attempts where at < now() - interval '1 day'`);
  return { expired: n, rotated, orphans: orphans.rowCount ?? 0 };
}
