// The webhook way's loops, in every process that runs the scheduler: the matcher's tick every 5 s (one
// process at a time, by its lock) and the sender every second (any number of processes, by `skip locked`).
// Best-effort, like the scheduler: a fault is logged in a category and the loop goes on.

import { tick, TICK_MS } from "./matcher.js";
import { sendDue } from "./queue.js";

export { tick, sendDue };

/** Start both loops. The returned stop waits for the work in hand to finish. */
export function startWakeUps(opts: { tickMs?: number; sendMs?: number } = {}): () => Promise<void> {
  const tickMs = opts.tickMs ?? TICK_MS;
  const sendMs = opts.sendMs ?? 1_000;
  let stopped = false;
  const running = new Set<Promise<unknown>>();
  const loop = (name: string, every: number, work: () => Promise<unknown>): void => {
    let timer: NodeJS.Timeout | undefined;
    const once = () => {
      timer = undefined;
      if (stopped) return;
      const p = work()
        .catch(() => process.stderr.write(`[pci-gateway] wake-ups: the ${name} failed this time; it runs again\n`))
        .finally(() => {
          running.delete(p);
          if (!stopped) {
            timer = setTimeout(once, every);
            timer.unref?.();
          }
        });
      running.add(p);
    };
    timer = setTimeout(once, every);
    timer.unref?.();
    stops.push(() => {
      if (timer) clearTimeout(timer);
    });
  };
  const stops: (() => void)[] = [];
  loop("matcher", tickMs, () => tick());
  loop("sender", sendMs, () => sendDue());
  return async () => {
    stopped = true;
    for (const s of stops) s();
    await Promise.all([...running]);
  };
}
