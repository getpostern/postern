// When the cause of a refusal by rule goes away, the request is told at once
// (docs/specs/an-agent-on-the-same-machine-is-told.design.md §9, the correctness review's B2).
//
// A delivery that the address rules refuse makes no call, and the queue backs off as for a receiver that is down:
// 5 minutes doubling to an hour between rounds, and a day of failing suspends the request. That back-off exists to
// spare a receiver; during a streak of refusals by rule no call was ever made, so there is nothing to spare. The
// cause goes away at two moments: when the person changes the list of private callback origins, and when a process
// starts (an upgrade changes the rules, an interface changes). At those moments each live saved request whose
// present failing streak is ONLY refusals by rule (`receiver_failed` false) is judged again, on the same lookup and
// rules as a call; if its address may be called now, its failing state, its back-off and a suspension are cleared
// in one statement, any queued wake-up is due now, and the sender is woken. A request whose receiver really failed
// in the streak is left as it is.
//
// What an agent can observe: its next wake-up comes now rather than after the back-off, and its renewal answer no
// longer reports the failure. That is what a successful delivery tells it anyway: the address began to answer.
// On a change of the list only the requests of the origins just added are judged, so an agent learns nothing of a
// change to another origin.

import { pool } from "../db.js";
import { refusalOf } from "./address.js";
import { listedOrigins } from "./settings.js";
import { lookupListed } from "./sender.js";
import { wakeNetwork } from "./network.js";
import { parseCallbackUrl } from "./url.js";
import { nudgeSender } from "./nudge.js";

/** How long one judgement waits for its name lookup. */
export const REJUDGE_LOOKUP_MS = 2_000;

/** Whether a call to `origin` may go ahead now, on the same lookup and rules as the sender's (never a call). */
async function mayBeCalledNow(origin: string, listed: boolean): Promise<boolean> {
  const u = parseCallbackUrl(`${origin}/`);
  if (typeof u === "string") return false;
  let addresses: string[];
  if (u.literal) addresses = [u.hostname];
  else {
    const pending = listed ? lookupListed(u.hostname) : wakeNetwork().resolve(u.hostname);
    if (pending === null) return false; // the system resolver's threads are all busy: judged again next time
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), REJUDGE_LOOKUP_MS);
      timer.unref?.();
    });
    addresses = await Promise.race([pending.catch(() => [] as string[]), late]);
    clearTimeout(timer);
  }
  return addresses.length > 0 && addresses.every((a) => refusalOf(a, listed, u.port) === null);
}

/**
 * Judge again every live saved request whose present failing streak is only refusals by rule, of the origins
 * given (all of them when `origins` is absent), and clear the ones that may be called now. Returns their ids.
 */
export async function rejudgeRefusedByRule(
  opts: { origins?: readonly string[]; now?: Date } = {},
): Promise<string[]> {
  if (opts.origins !== undefined && opts.origins.length === 0) return [];
  const r = await pool.query<{ id: string; life: string; origin: string }>(
    `select id, life::text as life, origin from wake_requests
      where ended_at is null and failing_since is not null and not receiver_failed
        and ($1::text[] is null or origin = any($1::text[]))`,
    [opts.origins ?? null],
  );
  if (r.rows.length === 0) return [];
  const listed = await listedOrigins();
  const cleared: string[] = [];
  for (const row of r.rows) {
    if (!(await mayBeCalledNow(row.origin, listed.has(row.origin)))) continue;
    const now = opts.now ?? new Date();
    const q = await pool.connect();
    try {
      await q.query("begin");
      const u = await q.query(
        `update wake_requests
            set failing_since = null, last_error = null, refused_by_rule = null, failed_rounds = 0, next_round_at = null,
                suspended = false
          where id = $1 and life = $2::uuid and ended_at is null and failing_since is not null and not receiver_failed`,
        [row.id, row.life],
      );
      if (u.rowCount) {
        await q.query(
          `update wake_deliveries set next_attempt_at = $3 where request_id = $1 and life = $2::uuid and next_attempt_at > $3`,
          [row.id, row.life, now],
        );
        cleared.push(row.id);
      }
      await q.query("commit");
    } catch (e) {
      await q.query("rollback").catch(() => {});
      throw e;
    } finally {
      q.release();
    }
  }
  if (cleared.length > 0) nudgeSender();
  return cleared;
}
