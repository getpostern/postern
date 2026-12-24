// THE ONE WRITER OF A SAVED REQUEST'S POSITIONS: the request's own (`wake_requests.position`) and the one its queued
// wake-up will move it to (`wake_deliveries.position_to`), after they are created (src/wake/requests.ts `subscribe` and
// `insertDelivery`). No other statement writes either column; src/wake/position.test.ts reads the source and fails if
// one does.
//
// Why one writer (ADR 0047 decision 8, after the security review of the webhook way): a health position says which
// sectors it was answered for, and every look narrows it to the sectors the key follows now. Three paths in turn
// lost that narrowing (the core read, a stream's frame, then the sender, whose acceptance wrote the position sealed
// at queueing time, answered for a sector that a later look had dropped). So every write goes through here, and here
// a stored health position never answers for a sector that a look after the queueing did not follow:
//   * a LOOK (the tick) writes what it read, and only if the row still holds the position it looked from, so it never
//     writes over a position a receiver accepted meanwhile; and it narrows the position of a wake-up still queued for
//     the request to the sectors the look followed, so that one, when accepted, answers for nothing the look dropped;
//   * an ACCEPTANCE (the sender) writes the position its delivery holds at that moment, which every look since its
//     queueing has narrowed. A `changes.matched` position has no such sectors: it is written as it was queued.
// The review's first wording, "keep only the sectors that the delivery and the row both answer for", was falsified by
// the baseline: a request's position before its first wake-up answers for no sector (it owes the baseline), and the
// wake-up's own answers for the sectors it read, so the accepted baseline would answer for none and be told again at
// every tick. Narrowing every stored position at each look keeps the same guarantee without that.

import { decodeHealthCursor, encodeHealthCursor } from "../core/health.js";
import { HEALTH_EVENT_NAME } from "./health-event.js";

interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rowCount: number | null; rows: Record<string, unknown>[] }>;
}

export interface PositionWrite {
  id: string;
  life: string;
  /** The event the request tells. */
  name: string;
  userId: string;
  /** The position to store. */
  to: string;
}

/**
 * A look's position: written only while the row still holds `from`, the position the look started from. True when
 * written.
 */
export async function storeLookedPosition(q: Queryable, w: PositionWrite & { from: string }): Promise<boolean> {
  const r = await q.query(`update wake_requests set position = $3 where id = $1 and life = $2::uuid and position = $4`, [w.id, w.life, w.to, w.from]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * A look narrows the position of every wake-up still queued for a health request to the sectors it followed. Only
 * called when a queued wake-up follows a sector the look did not (the tick knows from the delivery's `sectors`).
 */
export async function narrowQueuedPositions(q: Queryable, w: Omit<PositionWrite, "to">, followed: readonly string[]): Promise<void> {
  if (w.name !== HEALTH_EVENT_NAME) return;
  const r = await q.query(`select id::text as id, position_to from wake_deliveries where request_id = $1 and life = $2::uuid and kind = 'event' and position_to is not null`, [w.id, w.life]);
  for (const d of r.rows) {
    const p = decodeHealthCursor(d.position_to, w.userId);
    if (!p) continue;
    const answered = p.answered.filter((s) => followed.includes(s));
    if (answered.length === p.answered.length) continue;
    await q.query(`update wake_deliveries set position_to = $2 where id = $1 and position_to = $3`, [d.id, encodeHealthCursor({ ...p, answered }, w.userId), d.position_to]);
  }
}

/**
 * The position of a wake-up its receiver accepted, as its delivery holds it now (narrowed by every look since its
 * queueing). Inside the caller's transaction, which deletes the delivery.
 */
export async function storeAcceptedPosition(q: Queryable, w: PositionWrite): Promise<void> {
  // A compare-and-set, as every write here: against the position read under the row's lock, so that a tick's look
  // that read the row before this acceptance cannot then write its older position back (its own set compares too).
  const now = await q.query(`select position from wake_requests where id = $1 and life = $2::uuid for update`, [w.id, w.life]);
  if (now.rows.length === 0) return;
  await q.query(`update wake_requests set position = $3 where id = $1 and life = $2::uuid and position = $4`, [w.id, w.life, w.to, now.rows[0].position]);
}
