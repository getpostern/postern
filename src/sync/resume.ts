// A PROCESS THAT DID NOT RUN, AND RUNS AGAIN (docs/specs/the-npm-install-behaves-as-the-container-did.md,
// item 8; design note, sections 0 and 8). A laptop sleeps; while it sleeps the wall clock moves and the process
// does nothing. When it wakes, every polled connection looks overdue by the length of the sleep: that is the
// machine's sleep, not a source's fault.
//
// HOW IT IS SEEN. Not by a monotonic clock: Node's (libuv's) counts the time asleep on macOS (measured: it reads
// the same as the wall clock, while CLOCK_UPTIME_RAW is hundreds of hours behind) and does not count it on Linux
// (CLOCK_MONOTONIC). Timers follow that clock: after a sleep, a due timer fires at the moment of the wake on
// macOS, and late by the length of the sleep on Linux. What both have in common is the LATENESS OF A TIMER ON
// THE WALL CLOCK. A sampler ticks every SAMPLE_MS; when a look finds the last tick more than SAMPLE_MS +
// RESUME_GAP_MS ago on the wall clock, the process did not run for that long, and that is a resume. A busy event
// loop is late by seconds, not by half a minute. A step of the wall clock forward counts too, which is harmless;
// a step back is ignored.
//
// WHO LOOKS. The sampler itself, and every loop that acts on the clock before it acts (the health check's round,
// the scheduler's tick), so that the first of them to run after a wake already sees it. A resume is told to the
// listeners at once, inside the look that saw it, and then once only.

/**
 * AFTER A WAKE, A FAIR CHANCE (review B1). The network of a machine that just woke may take seconds to come back,
 * so a failed attempt in the first WAKE_SETTLE_MS after a wake is not a hearing: it says nothing of the source.
 * A connection gets no word for the worse until it was heard (a success at any time, or a failure of an attempt
 * made at least WAKE_SETTLE_MS after the wake before it), and the scheduler makes that attempt for every connection
 * it polled and did not hear since the wake. A network still down WAKE_SETTLE_MS after a wake counts as down.
 * The hold is bounded: WAKE_HOLD_MAX_MS after the FIRST wake a connection was not heard since, whatever wakes came
 * after, so a machine that wakes every few minutes cannot hide an outage.
 */
export const WAKE_SETTLE_MS = 2 * 60_000;
export const WAKE_HOLD_MAX_MS = 10 * 60_000;

/** How far past its due time a tick must be on the wall clock to be a resume: one health check interval. */
export const RESUME_GAP_MS = 30_000;
/** How often the sampler ticks. */
export const SAMPLE_MS = 5_000;

export interface ResumeWatch {
  /** Look now. True when this look saw a resume (and has told every listener). */
  check(): boolean;
  /** Be told of each resume, at once. Returns the call that stops it. */
  onResume(listener: () => void): () => void;
}

export interface ResumeWatchOptions {
  /** The wall clock (Date.now). */
  wallNow?: () => number;
  /** Start the sampler (an unref'd interval). A test may tick it itself with `tick`. */
  sampler?: boolean;
  sampleMs?: number;
  gapMs?: number;
}

/** A resume watch of its own (a test's); the process uses the shared one, `resumeWatch()`. */
export function createResumeWatch(
  opts: ResumeWatchOptions = {},
): ResumeWatch & { tick(): void; stop(): void } {
  const wallNow = opts.wallNow ?? (() => Date.now());
  const sampleMs = opts.sampleMs ?? SAMPLE_MS;
  const gapMs = opts.gapMs ?? RESUME_GAP_MS;
  const listeners = new Set<() => void>();
  let lastTick = wallNow();
  const check = (): boolean => {
    const now = wallNow();
    if (now - lastTick - sampleMs <= gapMs) return false;
    lastTick = now; // told once
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        // a listener's fault is its own
      }
    }
    return true;
  };
  const tick = (): void => {
    check();
    lastTick = wallNow();
  };
  const timer = opts.sampler === false ? null : setInterval(tick, sampleMs);
  timer?.unref?.();
  return {
    check,
    tick,
    onResume(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stop() {
      if (timer) clearInterval(timer);
      listeners.clear();
    },
  };
}

let shared: ReturnType<typeof createResumeWatch> | null = null;

/** The process's one resume watch, started at its first use. */
export function resumeWatch(): ResumeWatch {
  shared ??= createResumeWatch();
  return shared;
}
