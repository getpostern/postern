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

import { pool } from "../db.js";
import { AccessDenied, grantKey, resolveGrants, type AuthContext } from "../auth/index.js";
import { ALL_SECTORS } from "../auth/index.js";
import { countChanges, examineChanges, type ExamineRequest } from "../core/changes.js";
import { bridgeTokensAcceptable } from "../mcp/oauth-bridge.js";
import { occurrence, stillGranted, wakeOf } from "./event.js";
import { argsOf, endRequest, sweep, type EndReason } from "./requests.js";
import { newWebhookId } from "./sign.js";

export const TICK_MS = 5_000;
const LOCK = "wake tick";

let secondMs = 1_000;
/** Test seam: how long one second of `intervalSeconds` lasts for the matcher (null: a real second). */
export function __setWakeSecondForTests(ms: number | null): void {
  secondMs = ms ?? 1_000;
}

interface Row {
  id: string;
  user_id: string;
  agent_grant_id: string;
  key_hash: string;
  via_bridge: boolean;
  arguments: { sectors?: string[] | null; kinds?: string[] | null; intervalSeconds: number };
  position: string;
  examined_to: string;
  waiting_since: Date | null;
  last_match_at: Date | null;
  last_sent_at: Date | null;
  queued: boolean;
}

export interface TickResult {
  ran: boolean;
  requests: number;
  queued: number;
  ended: number;
}

/** One tick, if this process gets the lock. `now` is the tick's clock (tests drive it). */
export async function tick(now = new Date()): Promise<TickResult> {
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
  await sweep(now);
  const rows = (
    await pool.query<Row>(
      `select r.id, r.user_id, r.agent_grant_id, r.key_hash, r.via_bridge, r.arguments, r.position, r.examined_to,
              r.waiting_since, r.last_match_at, r.last_sent_at,
              exists (select 1 from wake_deliveries d where d.request_id = r.id) as queued
         from wake_requests r
        where r.ended_at is null and r.paused_at is null and not r.suspended
        order by r.user_id`,
    )
  ).rows;
  let ended = 0;
  let queued = 0;
  const grants = await resolveGrants(rows.map((r) => ({ id: r.agent_grant_id, keyHash: r.key_hash })));
  const byUser = new Map<string, { row: Row; ctx: AuthContext; sectors: string[] | undefined }[]>();
  for (const row of rows) {
    const ctx = grants.get(grantKey({ id: row.agent_grant_id, keyHash: row.key_hash }));
    if (!ctx || ctx instanceof AccessDenied) {
      if (await endRequest(row.id, ctx instanceof AccessDenied ? endOf(ctx) : "revoked", now)) ended++;
      continue;
    }
    if (row.via_bridge && !bridgeTokensAcceptable()) {
      if (await endRequest(row.id, "bridge", now)) ended++;
      continue;
    }
    const args = argsOf(row.arguments);
    let sectors: string[] | undefined;
    try {
      sectors = stillGranted(ctx, args.sectors);
    } catch {
      if (await endRequest(row.id, "sector", now)) ended++;
      continue;
    }
    if (!sectors && ![...ctx.grantedSectors].some((s) => ALL_SECTORS.includes(s))) {
      if (await endRequest(row.id, "sector", now)) ended++;
      continue;
    }
    const list = byUser.get(row.user_id) ?? [];
    list.push({ row, ctx, sectors });
    byUser.set(row.user_id, list);
  }
  for (const [userId, list] of byUser) {
    const asks: ExamineRequest[] = list.map((l) => ({ ctx: l.ctx, cursor: l.row.examined_to, sectors: l.sectors, kinds: argsOf(l.row.arguments).kinds }));
    const results = await examineChanges(userId, asks);
    for (const [i, l] of list.entries()) {
      const r = results[i];
      const { row } = l;
      if (r.status === "denied") {
        if (r.error instanceof AccessDenied && (await endRequest(row.id, "sector", now))) ended++;
        continue;
      }
      if (r.status === "reset") {
        await pool.query(`update wake_requests set position = $2, examined_to = $2, waiting_since = null where id = $1`, [row.id, r.next]);
        continue;
      }
      const args = argsOf(row.arguments);
      const intervalMs = args.intervalSeconds * secondMs;
      const fresh = r.matched > 0;
      const waitingSince = row.waiting_since ?? (fresh ? now : null);
      const spaced = row.last_sent_at === null || now.getTime() - row.last_sent_at.getTime() >= intervalMs;
      const settled = !fresh || (waitingSince !== null && now.getTime() - waitingSince.getTime() >= intervalMs);
      if (waitingSince !== null && spaced && settled && !row.queued && !r.more) {
        if (await enqueue(row, l.ctx, l.sectors, args, r.next, now)) queued++;
        continue;
      }
      // Nothing of its sectors past its position: nothing to write (an idle tick writes no row).
      if (r.seen === 0 && !r.more) continue;
      await pool.query(
        `update wake_requests set examined_to = $2, waiting_since = $3, last_match_at = case when $4 then $5::timestamptz else last_match_at end where id = $1`,
        [row.id, r.next, waitingSince, fresh, now],
      );
    }
  }
  return { requests: rows.length, queued, ended };
}

/** Count the due request exactly from its position, and queue its wake-up with the mark that it was sent. */
async function enqueue(row: Row, ctx: AuthContext, sectors: string[] | undefined, args: ReturnType<typeof argsOf>, examined: string, now: Date): Promise<boolean> {
  const c = await countChanges(ctx, { cursor: row.position, sectors, kinds: args.kinds, widen: true });
  if (c.status === "reset") {
    await pool.query(`update wake_requests set position = $2, examined_to = $2, waiting_since = null where id = $1`, [row.id, c.cursor]);
    return false;
  }
  if (c.count === 0 && (c.too_old ?? []).length === 0) {
    // Nothing to tell from the position after all (the matches were of a sector or kind the count does not
    // take now): nothing is queued, and the position stays.
    await pool.query(`update wake_requests set examined_to = $2, waiting_since = null where id = $1`, [row.id, examined]);
    return false;
  }
  const body = JSON.stringify({ ...occurrence(args, wakeOf(c)), cursor: c.cursor });
  const q = await pool.connect();
  try {
    await q.query("begin");
    const ins = await q.query(
      `insert into wake_deliveries (request_id, user_id, kind, webhook_id, event_id, sectors, body, position_to, next_attempt_at)
       values ($1, $2, 'event', $3, $4, $5, $6, $7, $8) on conflict (request_id) do nothing`,
      [row.id, row.user_id, newWebhookId(), (JSON.parse(body) as { eventId: string }).eventId, c.sectors, body, c.cursor, now],
    );
    await q.query(
      `update wake_requests set examined_to = $2, last_sent_at = $3, last_match_at = coalesce(last_match_at, $3),
                                waiting_since = $4
        where id = $1`,
      [row.id, examined, now, c.more ? now : null],
    );
    await q.query("commit");
    return (ins.rowCount ?? 0) > 0;
  } catch (e) {
    await q.query("rollback").catch(() => {});
    throw e;
  } finally {
    q.release();
  }
}
