// The webhook way's loops, in every process that runs the scheduler: the matcher's tick every 5 s (one
// process at a time, by its lock) and the sender (any number of processes: a delivery is claimed only while it
// is still due). Best-effort, like the scheduler: a fault is logged in a category and the loop goes on.
//
// The sender starts a round's calls and looks again without waiting for their answers: a receiver that stalls
// holds only its key's own calls (2), and the next wake-up of another key goes out at the next look (1 s), or,
// when all 8 of the process's calls are out, as soon as one comes back (at most one attempt's 5 s).
//
// Idle, they cost almost nothing: a tick with no live saved request is one indexed statement, and the sender
// backs off to look every 30 s when nothing is due (one look for due work and one at the next due time),
// sooner when a retry is due, and at once when this process's matcher queued a wake-up. The sweep of old
// secrets and orphaned vault rows runs at most every 10 minutes in a process.

import { pool } from "../db.js";
import { tick, TICK_MS } from "./matcher.js";
import { sendDue, startDue } from "./queue.js";
import { onNudge } from "./nudge.js";
import { rejudgeRefusedByRule } from "./rejudge.js";

export { tick, sendDue };

/** The sender's longest wait when nothing is due. */
export const SENDER_IDLE_MS = 30_000;

/** When the sender should look next: soon after a busy round, else at the next due time, at most 30 s away. */
async function nextLookMs(sent: number, minMs: number): Promise<number> {
  if (sent > 0) return minMs;
  const r = await pool.query<{ at: Date | null }>(`select min(next_attempt_at) as at from wake_deliveries`);
  const at = r.rows[0]?.at;
  if (!at) return SENDER_IDLE_MS;
  return Math.min(SENDER_IDLE_MS, Math.max(minMs, at.getTime() - Date.now()));
}

/** Start both loops. The returned stop waits for the work in hand to finish. */
export function startWakeUps(opts: { tickMs?: number; sendMs?: number } = {}): () => Promise<void> {
  const tickMs = opts.tickMs ?? TICK_MS;
  const sendMs = opts.sendMs ?? 1_000;
  let stopped = false;
  const running = new Set<Promise<unknown>>();
  const timers: { tick?: NodeJS.Timeout; send?: NodeJS.Timeout } = {};
  const fault = (name: string) => process.stderr.write(`[pci-gateway] wake-ups: the ${name} failed this time; it runs again\n`);
  const track = (p: Promise<unknown>) => {
    running.add(p);
    void p.finally(() => running.delete(p));
  };
  const tickOnce = () => {
    timers.tick = undefined;
    if (stopped) return;
    track(
      tick()
        .catch(() => fault("matcher"))
        .finally(() => {
          if (stopped) return;
          timers.tick = setTimeout(tickOnce, tickMs);
          timers.tick.unref?.();
        }),
    );
  };
  let sending = false;
  const sendOnce = () => {
    if (timers.send) clearTimeout(timers.send);
    timers.send = undefined;
    if (stopped || sending) return;
    sending = true;
    track(
      startDue()
        .then((round) => {
          // When its calls come back, look again at once: a call is free for what waits.
          if (round.claimed > 0) track(round.done.then(() => (stopped || sending ? undefined : sendOnce())));
          return nextLookMs(round.claimed, sendMs);
        })
        .catch(() => {
          fault("sender");
          return sendMs * 5;
        })
        .then((wait) => {
          sending = false;
          if (stopped) return;
          timers.send = setTimeout(sendOnce, wait);
          timers.send.unref?.();
        }),
    );
  };
  onNudge(() => {
    if (!sending) sendOnce();
  });
  // A process starts with the rules of this build and the interfaces of now: a request refused only by the
  // rules of before is judged again, and told at once if it may be called now (src/wake/rejudge.ts).
  track(rejudgeRefusedByRule().catch(() => fault("judgement of refused requests")));
  timers.tick = setTimeout(tickOnce, tickMs);
  timers.tick.unref?.();
  timers.send = setTimeout(sendOnce, sendMs);
  timers.send.unref?.();
  return async () => {
    stopped = true;
    onNudge(null);
    if (timers.tick) clearTimeout(timers.tick);
    if (timers.send) clearTimeout(timers.send);
    await Promise.all([...running]);
  };
}
