// A wake from sleep is not news (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 8,
// acceptance 9). The health check's loop, with fake timers and a fake wall clock and its check injected: the
// first round after a wake is held (no word that time alone begins is recorded), and a round START_HOLD_MS after
// the wake is not held, so a source that is really down is still recorded, within the same bound as after a
// start. Whether a held or unheld round records `stopped` is the database's part, proven in health-check's own
// database tests; here the rounds' decisions are recorded.
//
// MUTATIONS: the loop does not look before a round (drop `resume.check()`), or does not count the hold again from
// a wake (drop the onResume listener) → "held after the wake" goes red in both orders; a hold that never ends
// after a wake → "a real outage is still recorded" goes red.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { START_HOLD_MS, startHealthCheck } from "./health-check.js";
import { createResumeWatch, SAMPLE_MS } from "../sync/resume.js";

const EVERY = 30_000;
const HOUR = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  vi.setSystemTime(Date.parse("2026-12-19T12:00:00Z"));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

/** Advance the fake clock while the process runs: the sampler ticks every SAMPLE_MS, driven here. */
async function run(watch: { tick(): void }, ms: number): Promise<void> {
  for (let done = 0; done < ms; done += SAMPLE_MS) {
    await vi.advanceTimersByTimeAsync(Math.min(SAMPLE_MS, ms - done));
    watch.tick();
  }
}

async function loop() {
  const rounds: Array<{ at: number; hold: boolean }> = [];
  // The sampler is driven by `run`, so that which of the two looks first after a wake is the test's choice.
  const watch = createResumeWatch({ sampler: false });
  const stop = startHealthCheck({
    everyMs: EVERY,
    resume: watch,
    derive: () => "delivering",
    check: async (o) => {
      rounds.push({ at: Date.now(), hold: o.hold === true });
      return { ran: true, written: 0, pruned: 0 };
    },
  });
  await run(watch, START_HOLD_MS + 2 * EVERY); // past the start hold
  return { rounds, watch, stop };
}

for (const order of ["the health round runs first after the wake", "the sampler runs first after the wake"]) {
  describe(`a machine that slept for eight hours (${order})`, () => {
    it("holds the first round after the wake, and not a round START_HOLD_MS later", async () => {
      const { rounds, watch, stop } = await loop();
      expect(rounds.at(-1)?.hold).toBe(false); // guard: the start hold is over
      // Asleep: nothing runs, the wall clock moves.
      vi.setSystemTime(Date.now() + 8 * HOUR);
      const woke = Date.now();
      if (order.startsWith("the sampler")) watch.tick();
      await vi.advanceTimersByTimeAsync(EVERY); // the next round, due at the wake; no sampler tick before it
      const first = rounds.find((r) => r.at >= woke);
      expect(first?.hold).toBe(true);
      // A real outage is still recorded: the hold ends START_HOLD_MS after the wake.
      await run(watch, START_HOLD_MS + EVERY);
      expect(rounds.at(-1)?.hold).toBe(false);
      await stop();
    });
  });
}

it("the guard: a round with no wake before it is not held (so the cases above can fail)", async () => {
  const { rounds, watch, stop } = await loop();
  await run(watch, 10 * SAMPLE_MS);
  expect(rounds.slice(-3).every((r) => !r.hold)).toBe(true);
  await stop();
});
