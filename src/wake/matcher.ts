// THE MATCHER: a tick every 5 s, in every process that runs it, but one at a time (a try-lock, as the prune
// takes one): the process that holds it does the work, the others skip (design note §3, §4).
//
// At each tick, for every live saved request: its grant is re-read (all of them in one statement), and a
// request whose key was revoked, rotated or expired, whose bridge was turned off, or whose named sectors
// are all gone, ends. Then, user by user, ONE shared walk of the record says how many matching entries are
// past each request's examined position (src/core/changes.ts `examineChanges`). The burst rule decides who
// is due: matches waiting, no wake-up in the last `intervalSeconds`, and either the burst has paused for a
// tick or the first waiting match has waited the interval. A due request is counted exactly from its
// position (`countChanges`, what get_changes would return to that key now) and one wake-up is queued, in
// the transaction that marks it sent. At most one wake-up per request is queued or in flight; its position
// moves only when the receiver accepted it (src/wake/queue.ts). Nothing here calls out, and no transaction
// is held across anything slow.
//
// EVERY ROW IS READ BY ITS EVENT'S NAME. The walk of the record of changes takes only `changes.matched`
// requests. A `connections.health` request (ADR 0047) is looked at with the cheap question of the health read,
// asked ONCE per user however many health requests the user has (`healthLooksOfUser`), from two positions: its
// own (what it has not been told: owed) and the one the tick last looked to (`examined_to`: a word not seen
// before is fresh). Each look narrows its position to the sectors its key follows now, and that is written even
// when there is nothing to send (ADR 0047 decision 8). The burst rule is the same; a due request is read from
// its position (`readHealth`, what a poll from it would answer now) and one wake-up is queued, naming every
// sector it follows, so the sender's last look drops it when any of them is taken away. Paused and suspended
// requests are not looked at, so a resumed one tells from where it stopped: each connection whose word changed
// meanwhile, once, with its word now.

import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { QueryValidationError } from "../core/query.js";
import { AccessDenied, grantKey, resolveGrants, type AuthContext } from "../auth/index.js";
import { ALL_SECTORS } from "../auth/index.js";
import { countChanges, examineChanges, resolveCondition, type Examined } from "../core/changes.js";
import { healthLooksOfUser, readHealth, type HealthAnswer } from "../core/health.js";
import { occurrence, stillGranted, wakeOf } from "./event.js";
import { HEALTH_EVENT_NAME, healthOccurrence, parseHealthArguments, type HealthArgs } from "./health-event.js";
import { argsOf, endRequest, insertDelivery, sweep, type EndReason } from "./requests.js";
import { narrowQueuedPositions, storeLookedPosition } from "./position.js";
import { nudgeSender } from "./nudge.js";
import { bridgeFamilyHead, bridgeJudgement } from "./bridge.js";

export const TICK_MS = 5_000;
const LOCK = "wake tick";

let secondMs = 1_000;
/** Test seam: how long one second of `intervalSeconds` lasts for the matcher (null: a real second). */
export function __setWakeSecondForTests(ms: number | null): void {
  secondMs = ms ?? 1_000;
}

interface Row {
  id: string;
  life: string;
  /** The event it tells: `changes.matched` or `connections.health`. */
  name: string;
  user_id: string;
  agent_grant_id: string;
  key_hash: string;
  via_bridge: boolean;
  bridge_token_id: string | null;
  arguments: { sectors?: string[] | null; kinds?: string[] | null; intervalSeconds: number };
  position: string;
  examined_to: string;
  examined_at: Date | null;
  waiting_since: Date | null;
  last_match_at: Date | null;
  last_sent_at: Date | null;
  expires_at: Date;
  next_round_at: Date | null;
  paused_at: Date | null;
  suspended: boolean;
  queued: boolean;
  /** The sectors the wake-up queued for it follows, if one is queued. */
  queued_sectors: string[] | null;
}

export interface TickResult {
  ran: boolean;
  requests: number;
  queued: number;
  ended: number;
}

/** A request's examined position is written when the walk passed it by this many entries of other sectors... */
export const PASSED_WRITE_ENTRIES = 1_000;
/** ...or when it was last written longer ago than this (and the walk passed it at all). */
export const PASSED_WRITE_MS = 60_000;
/** The sweep of old secrets and orphaned vault rows runs at most this often in a process. */
export const SWEEP_MS = 10 * 60_000;

let betweenCountAndQueue: ((requestId: string) => Promise<void>) | null = null;
/** Test seam: run between a due request's count and the transaction that queues its wake-up. */
export function __betweenCountAndQueueForTests(f: typeof betweenCountAndQueue): void {
  betweenCountAndQueue = f;
}

let lastSweep = -Infinity;
/** Test seam: run the sweep at the next tick. */
export function __sweepAtNextTickForTests(): void {
  lastSweep = -Infinity;
}

/** One tick, if this process gets the lock. `now` is the tick's clock (tests drive it). */
export async function tick(now = new Date()): Promise<TickResult> {
  // An idle process: one indexed statement, and nothing else.
  const live = (await pool.query<{ any: boolean }>(`select exists (select 1 from wake_requests where ended_at is null) as any`)).rows[0].any;
  if (!live && performance.now() - lastSweep < SWEEP_MS) return { ran: false, requests: 0, queued: 0, ended: 0 };
  const lock = await pool.connect();
  try {
    const got = (await lock.query<{ ok: boolean }>(`select pg_try_advisory_lock(hashtext('postern'), hashtext($1)) as ok`, [LOCK])).rows[0].ok;
    if (!got) return { ran: false, requests: 0, queued: 0, ended: 0 };
    try {
      return { ran: true, ...(await tickLocked(now)) };
    } finally {
      await lock.query(`select pg_advisory_unlock(hashtext('postern'), hashtext($1))`, [LOCK]);
    }
  } finally {
    lock.release();
  }
}

function endOf(e: AccessDenied): EndReason {
  if (e.reason === "rotated") return "rotated";
  if (e.reason === "expired") return "expired";
  return "revoked";
}

async function tickLocked(now: Date): Promise<Omit<TickResult, "ran">> {
  if (performance.now() - lastSweep >= SWEEP_MS) {
    lastSweep = performance.now();
    await sweep(now);
  }
  // Spans are measured on this clock. A stored time ahead of it (the clock stepped back) counts as now, and is
  // written so: a step back delays a wake-up by at most one interval, never by the size of the step.
  await pool.query(
    `update wake_requests
        set last_sent_at = least(last_sent_at, $1), waiting_since = least(waiting_since, $1),
            last_match_at = least(last_match_at, $1), examined_at = least(examined_at, $1),
            next_round_at = least(next_round_at, $1::timestamptz + interval '1 hour')
      where ended_at is null and (last_sent_at > $1 or waiting_since > $1 or last_match_at > $1 or examined_at > $1
                                  or next_round_at > $1::timestamptz + interval '1 hour')`,
    [now],
  );
  const rows = (
    await pool.query<Row>(
      `select r.id, r.life::text as life, r.name, r.user_id, r.agent_grant_id, r.key_hash, r.via_bridge, r.bridge_token_id::text as bridge_token_id, r.arguments, r.position,
              r.examined_to, r.examined_at, r.waiting_since, r.last_match_at, r.last_sent_at, r.expires_at,
              r.next_round_at, r.paused_at, r.suspended,
              exists (select 1 from wake_deliveries d where d.request_id = r.id) as queued,
              (select d.sectors from wake_deliveries d where d.request_id = r.id and d.kind = 'event' limit 1) as queued_sectors
         from wake_requests r
        where r.ended_at is null
        order by r.user_id`,
    )
  ).rows;
  let ended = 0;
  let queued = 0;
  const end = async (row: Row, reason: EndReason) => {
    if (await endRequest(row.id, reason, now)) ended++;
  };
  const grants = await resolveGrants(rows.map((r) => ({ id: r.agent_grant_id, keyHash: r.key_hash })));
  const judged = bridgeJudgement();
  const byUser = new Map<string, { row: Row; ctx: AuthContext; sectors: string[] | undefined }[]>();
  const healthByUser = new Map<string, { row: Row; ctx: AuthContext; sectors: string[] | undefined; args: HealthArgs }[]>();
  for (const row of rows) {
    try {
      if (row.expires_at.getTime() <= now.getTime()) {
        await end(row, "lifetime");
        continue;
      }
      const ctx = grants.get(grantKey({ id: row.agent_grant_id, keyHash: row.key_hash }));
      if (!ctx || ctx instanceof AccessDenied) {
        await end(row, ctx instanceof AccessDenied ? endOf(ctx) : "revoked");
        continue;
      }
      if (row.via_bridge) {
        // The bridge's own authorization: on, and the refresh-token family alive; followed to its newest row,
        // and the request never outlives the family's refresh window. A process that cannot judge the bridge
        // (it runs no MCP edge) leaves the request alone.
        if (judged === "unknown") continue;
        const head = judged === "on" ? await bridgeFamilyHead(row.bridge_token_id) : null;
        if (!head) {
          await end(row, "bridge");
          continue;
        }
        if (head.id !== row.bridge_token_id || head.ends < row.expires_at) {
          await pool.query(`update wake_requests set bridge_token_id = $2::uuid, expires_at = least(expires_at, $3) where id = $1 and life = $4::uuid`, [row.id, head.id, head.ends, row.life]);
        }
      }
      // Stored arguments this build cannot read (JSON null, sectors that are not a list) end the request, told, for
      // either event: they never heal, and a request that fails at every tick would be logged at every tick for ever.
      if (!storedArgumentsReadable(row.arguments)) {
        await end(row, "invalid");
        continue;
      }
      const args = argsOf(row.arguments);
      let sectors: string[] | undefined;
      try {
        sectors = stillGranted(ctx, args.sectors);
      } catch (e) {
        await end(row, e instanceof AccessDenied ? "sector" : "invalid");
        continue;
      }
      if (!sectors && ![...ctx.grantedSectors].some((x) => ALL_SECTORS.includes(x))) {
        await end(row, "sector");
        continue;
      }
      // Paused or suspended: its ends are checked like any other's (above), its stored condition among them
      // (one this build can no longer evaluate ends it, as it would a live one); nothing is matched for it.
      if (row.name === HEALTH_EVENT_NAME) {
        // Its stored arguments, parsed again by this build's parser: a request this build can no longer read
        // ends, told, paused or not; it never fails quietly at every tick.
        let health: HealthArgs;
        try {
          health = parseHealthArguments(storedHealthArgs(row.arguments));
        } catch (e) {
          if (isInvalid(e)) await end(row, "invalid");
          else throw e;
          continue;
        }
        if (row.paused_at !== null || row.suspended) continue;
        const list = healthByUser.get(row.user_id) ?? [];
        list.push({ row, ctx, sectors, args: health });
        healthByUser.set(row.user_id, list);
        continue;
      }
      if (row.paused_at !== null || row.suspended) {
        if (args.object !== undefined) {
          try {
            resolveCondition(ctx, args.object, args.where);
          } catch (e) {
            if (e instanceof QueryValidationError) await end(row, "invalid");
          }
        }
        continue;
      }
      const list = byUser.get(row.user_id) ?? [];
      list.push({ row, ctx, sectors });
      byUser.set(row.user_id, list);
    } catch {
      faulted("a request's grant");
    }
  }
  // One user at a time, one request at a time: a fault of one (a request removed meanwhile, the database
  // briefly away) never costs another its wake-up.
  for (const [userId, list] of byUser) {
    let results;
    try {
      results = await examineChanges(
        userId,
        list.map((l) => {
          const a = argsOf(l.row.arguments);
          return { ctx: l.ctx, cursor: l.row.examined_to, sectors: l.sectors, kinds: a.kinds, object: a.object, where: a.where };
        }),
      );
    } catch {
      faulted("a user's walk");
      continue;
    }
    for (const [i, l] of list.entries()) {
      try {
        if (await decide(l.row, l.ctx, l.sectors, results[i], now)) queued++;
      } catch {
        faulted("a request");
      }
    }
  }
  // The health requests: one look per user, then each request on its own.
  for (const [userId, list] of healthByUser) {
    let answers: HealthAnswer[];
    try {
      answers = await healthLooksOfUser(
        userId,
        list.map((l) => ({ ctx: l.ctx, sectors: l.sectors, cursors: [l.row.position, l.row.examined_to] })),
      );
    } catch {
      faultedHealth("a user's look at health");
      continue;
    }
    for (const [i, l] of list.entries()) {
      try {
        if (await decideHealth(l.row, l.ctx, l.sectors, l.args, answers[i], now)) queued++;
      } catch {
        faulted("a request");
      }
    }
  }
  return { requests: rows.length, queued, ended };
}

/**
 * Whether a request's stored arguments can be read at all: an object whose `sectors`, if any, is a list of names. What
 * a readable `changes.matched` request holds always passes, so it is read as before.
 */
function storedArgumentsReadable(stored: unknown): boolean {
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return false;
  const sectors = (stored as { sectors?: unknown }).sectors;
  return sectors === undefined || sectors === null || (Array.isArray(sectors) && sectors.length > 0 && sectors.every((x) => typeof x === "string"));
}

/** Store a look's position for a request (src/wake/position.ts: the one writer), from the position the tick read. */
function looked(q: Pick<PoolClient, "query"> | typeof pool, row: Row, to: string): Promise<boolean> {
  return storeLookedPosition(q as never, { id: row.id, life: row.life, name: row.name, userId: row.user_id, to, from: row.position });
}

/** A health request's stored arguments, as its parser takes them (a stored null is "not named"). */
function storedHealthArgs(stored: unknown): unknown {
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return stored;
  return Object.fromEntries(Object.entries(stored as Record<string, unknown>).filter(([, v]) => v !== null));
}

/**
 * The end a failure of a health request's look gives it: only a refusal of the request itself (its key no longer
 * holds its sectors, or this build refuses its stored arguments). Anything else, a database error included, is a
 * fault of Postern, not of the request: it stays (a schema of another build during an upgrade must not end every
 * saved request), and the tick goes on to the next one.
 */
export function healthEndOf(e: unknown): EndReason | null {
  if (e instanceof AccessDenied) return "sector";
  if (e instanceof QueryValidationError) return "invalid";
  return null;
}

/** The burst rule for one health request, on its looks. True when a wake-up was queued. */
async function decideHealth(row: Row, ctx: AuthContext, sectors: string[] | undefined, args: HealthArgs, a: HealthAnswer, now: Date): Promise<boolean> {
  if ("error" in a) {
    const reason = healthEndOf(a.error);
    if (reason) await endRequest(row.id, reason, now);
    else faultedHealth("a health request's look");
    return false;
  }
  const [atPosition, atExamined] = a.looks;
  // A wake-up still queued that follows a sector this look did not: its position is narrowed too, so that once
  // accepted it answers for nothing this look dropped (src/wake/position.ts).
  if (row.queued_sectors?.some((s) => !a.followed.includes(s))) {
    await narrowQueuedPositions(pool as never, { id: row.id, life: row.life, name: row.name, userId: row.user_id }, a.followed);
  }
  const owed = atPosition.changed;
  const fresh = atExamined.changed;
  // The look narrows its position; a word not seen before moves what the tick has looked to.
  const position = atPosition.cursor;
  const examined = fresh ? a.probe : atExamined.cursor;
  const waitingSince = owed ? (row.waiting_since ?? now) : null;
  const intervalMs = args.intervalSeconds * secondMs;
  const spaced = row.last_sent_at === null || now.getTime() - row.last_sent_at.getTime() >= intervalMs;
  const settled = !fresh || (waitingSince !== null && now.getTime() - waitingSince.getTime() >= intervalMs);
  const backedOff = row.next_round_at === null || now.getTime() >= row.next_round_at.getTime();
  if (waitingSince !== null && spaced && settled && backedOff && !row.queued) {
    try {
      return await enqueueHealth(row, ctx, sectors, args, a.followed, position, examined, now);
    } catch (e) {
      const reason = healthEndOf(e);
      if (reason) await endRequest(row.id, reason, now);
      else faultedHealth("a health request's read");
      return false;
    }
  }
  const sameWait = (waitingSince?.getTime() ?? null) === (row.waiting_since?.getTime() ?? null);
  if (position === row.position && examined === row.examined_to && sameWait && !fresh) return false; // an idle look writes nothing
  if (position !== row.position) await looked(pool, row, position);
  await pool.query(
    `update wake_requests set examined_to = $2, examined_at = $3, waiting_since = $4 where id = $1 and life = $5::uuid`,
    [row.id, examined, now, waitingSince, row.life],
  );
  return false;
}

/** Read the due health request from its position, and queue that read as its wake-up with the mark that it was sent. */
async function enqueueHealth(
  row: Row,
  ctx: AuthContext,
  sectors: string[] | undefined,
  args: HealthArgs,
  followed: string[],
  position: string,
  examined: string,
  now: Date,
): Promise<boolean> {
  const read = await readHealth(ctx, { cursor: position, sectors });
  if (read.reset) {
    // The position cannot be continued: it starts again, and owes the baseline (told at a later tick).
    await looked(pool, row, read.cursor);
    await pool.query(`update wake_requests set examined_to = $2, examined_at = $3, waiting_since = $3 where id = $1 and life = $4::uuid`, [row.id, read.cursor, now, row.life]);
    return false;
  }
  const ev = healthOccurrence(args, read);
  if (!ev) {
    // Nothing to tell (a baseline of sectors that all deliver): nothing is posted, and the position moves.
    await looked(pool, row, read.cursor);
    await pool.query(`update wake_requests set examined_to = $2, examined_at = $3, waiting_since = null where id = $1 and life = $4::uuid`, [row.id, examined, now, row.life]);
    return false;
  }
  const body = JSON.stringify({ ...ev, cursor: read.cursor });
  await betweenCountAndQueue?.(row.id);
  const q = await pool.connect();
  try {
    await q.query("begin");
    const own = await q.query(`select 1 from wake_requests where id = $1 and life = $2::uuid and ended_at is null for update`, [row.id, row.life]);
    const queuedNow =
      (own.rowCount ?? 0) > 0 &&
      (await insertDelivery(q, { requestId: row.id, life: row.life, userId: row.user_id, kind: "event", eventId: ev.eventId, sectors: followed, body, positionTo: read.cursor, at: now }));
    if (queuedNow) {
      // The position kept is the narrowed one until the receiver accepts; then it moves to the read's.
      if (position !== row.position) await looked(q, row, position);
      await q.query(
        `update wake_requests set examined_to = $2, examined_at = $3, last_sent_at = $3, last_match_at = $3, waiting_since = null
          where id = $1`,
        [row.id, examined, now],
      );
    }
    await q.query("commit");
    if (queuedNow) nudgeSender();
    return queuedNow;
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
}

/** A failure of a request's own arguments, which no retry heals: a refusal of them, or Postgres refusing a value as data. */
function isInvalid(e: unknown): boolean {
  if (e instanceof QueryValidationError) return true;
  const code = (e as { code?: unknown } | null)?.code;
  // 22: Postgres refused a value as data; 42: a name it does not know (a condition a later build no longer has).
  return typeof code === "string" && (code.startsWith("22") || code.startsWith("42"));
}

/** The last time each health fault was logged: a fault that lasts (a schema of another build) is said every 10 minutes, not at every tick. */
const healthFaultLogged = new Map<string, number>();
export const HEALTH_FAULT_LOG_MS = 10 * 60_000;
/** Test seam: forget when each health fault was last logged. */
export function __resetHealthFaultsForTests(): void {
  healthFaultLogged.clear();
}
export function faultedHealth(what: string): void {
  const at = performance.now();
  const last = healthFaultLogged.get(what);
  if (last !== undefined && at - last < HEALTH_FAULT_LOG_MS) return;
  healthFaultLogged.set(what, at);
  faulted(what);
}

function faulted(what: string): void {
  process.stderr.write(`[pci-gateway] wake-ups: the tick skipped ${what} this time; it is looked at again at the next tick\n`);
}

/** The burst rule for one request after the walk. True when a wake-up was queued. */
async function decide(row: Row, ctx: AuthContext, sectors: string[] | undefined, r: Examined, now: Date): Promise<boolean> {
  if (r.status === "denied") {
    // A refusal that will not heal ends the request, told by `terminated`: the key may not read it, or its
    // arguments are no longer valid (a value Postgres refused, a condition a later build's REGISTRY refuses).
    if (r.error instanceof AccessDenied) await endRequest(row.id, "sector", now);
    else if (isInvalid(r.error)) await endRequest(row.id, "invalid", now);
    return false;
  }
  if (r.status === "reset") {
    await looked(pool, row, r.next);
    await pool.query(`update wake_requests set examined_to = $2, examined_at = $3, waiting_since = null where id = $1 and life = $4::uuid`, [row.id, r.next, now, row.life]);
    return false;
  }
  const args = argsOf(row.arguments);
  const intervalMs = args.intervalSeconds * secondMs;
  const fresh = r.matched > 0;
  // Armed by a new match, or already armed: by an earlier match, or because a wake-up was given up, dropped,
  // or its request resumed. Anything examined and not yet accepted is told, with no new change needed.
  const waitingSince = row.waiting_since ?? (fresh ? now : null);
  const spaced = row.last_sent_at === null || now.getTime() - row.last_sent_at.getTime() >= intervalMs;
  const settled = !fresh || (waitingSince !== null && now.getTime() - waitingSince.getTime() >= intervalMs);
  // After rounds given up in a row, the next round waits its back-off (src/wake/queue.ts).
  const backedOff = row.next_round_at === null || now.getTime() >= row.next_round_at.getTime();
  if (waitingSince !== null && spaced && settled && backedOff && !row.queued && !r.more) {
    try {
      return await enqueue(row, ctx, sectors, args, r.next, now);
    } catch (e) {
      if (e instanceof AccessDenied) await endRequest(row.id, "sector", now);
      else if (isInvalid(e)) await endRequest(row.id, "invalid", now);
      else throw e;
      return false;
    }
  }
  // The examined position: written when the walk found entries of its own sectors past it, or passed it by
  // many entries of others, or passed it at all and it was last written a minute ago or more. An idle tick
  // writes no row; a quiet request behind a busy one is moved on at least once a minute.
  const stale = row.examined_at === null || now.getTime() - row.examined_at.getTime() >= PASSED_WRITE_MS;
  if (!(r.seen > 0 || r.more || r.passed >= PASSED_WRITE_ENTRIES || (r.passed > 0 && stale)) && waitingSince === row.waiting_since) return false;
  await pool.query(
    `update wake_requests set examined_to = $2, examined_at = $6, waiting_since = $3,
                              last_match_at = case when $4 then $5::timestamptz else last_match_at end
      where id = $1 and life = $7::uuid`,
    [row.id, r.next, waitingSince, fresh, now, now, row.life],
  );
  return false;
}

/** Count the due request exactly from its position, and queue its wake-up with the mark that it was sent. */
async function enqueue(row: Row, ctx: AuthContext, sectors: string[] | undefined, args: ReturnType<typeof argsOf>, examined: string, now: Date): Promise<boolean> {
  const c = await countChanges(ctx, { cursor: row.position, sectors, kinds: args.kinds, object: args.object, where: args.where, widen: true });
  if (c.status === "reset") {
    await looked(pool, row, c.cursor);
    await pool.query(`update wake_requests set examined_to = $2, examined_at = $3, waiting_since = null where id = $1 and life = $4::uuid`, [row.id, c.cursor, now, row.life]);
    return false;
  }
  if (c.count === 0) {
    // Nothing that matches from the position (what waited was of a sector or kind the count does not take
    // now, or was erased): nothing is posted (a wake-up always counts at least one change, as its schema
    // says), and the position moves past what was counted, which held no match. A prune found on the way is
    // told by get_changes when the agent reads.
    await looked(pool, row, c.cursor);
    await pool.query(`update wake_requests set examined_to = $2, examined_at = $3, waiting_since = $4 where id = $1 and life = $5::uuid`, [row.id, examined, now, c.more ? now : null, row.life]);
    return false;
  }
  const body = JSON.stringify({ ...occurrence(args, wakeOf(c)), cursor: c.cursor });
  await betweenCountAndQueue?.(row.id);
  const q = await pool.connect();
  try {
    await q.query("begin");
    const own = await q.query(`select 1 from wake_requests where id = $1 and life = $2::uuid and ended_at is null for update`, [row.id, row.life]);
    const queuedNow =
      (own.rowCount ?? 0) > 0 &&
      (await insertDelivery(q, { requestId: row.id, life: row.life, userId: row.user_id, kind: "event", eventId: (JSON.parse(body) as { eventId: string }).eventId, sectors: c.sectors, body, positionTo: c.cursor, at: now }));
    // Marked sent only when it was queued: a wake-up already queued or in flight keeps this request armed,
    // so what came meanwhile is told once that one is done.
    if (queuedNow) {
      await q.query(
        `update wake_requests set examined_to = $2, examined_at = $3, last_sent_at = $3, last_match_at = coalesce(last_match_at, $3), waiting_since = $4
          where id = $1`,
        [row.id, examined, now, c.more ? now : null],
      );
    }
    await q.query("commit");
    if (queuedNow) nudgeSender();
    return queuedNow;
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
}
