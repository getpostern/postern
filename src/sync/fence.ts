// THE SWEEP FENCE'S CLOCK. A sweep (reconcileObjectSnapshot, runner.ts) removes the rows a complete read
// did not see, behind the fence `ingested_at < startedAt`: a row written before the read began can go, a
// row written during it cannot. Both instants are this process's millisecond clock, and the fence reads a
// TIE as "written during this run". On a database beside the gateway (a Unix socket, no network) one run
// can end and the next begin inside one millisecond: the earlier run's row then ties with the later run's
// fence, and a row the source no longer has survives the sweep.
//
// The wall clock alone cannot order two events of one millisecond. These two stamps can, because both come
// from one sequence in this process: a fence is strictly after every row stamp issued before it, and a row
// stamp is never before a fence issued before it. Only a tie moves a stamp: the fence goes one millisecond
// past the row it tied with, and the rows after it follow (when the wall clock steps back the stamps hold
// at the newest one until it catches up, which keeps the order). `ingested_at` has no reader but the fence.

let newestRowStampMs = Number.NEGATIVE_INFINITY;
let newestFenceMs = Number.NEGATIVE_INFINITY;

/** The `ingested_at` of a row the runner writes now: never before a fence already handed out. */
export function rowStamp(): Date {
  const ms = Math.max(Date.now(), newestFenceMs);
  if (ms > newestRowStampMs) newestRowStampMs = ms;
  return new Date(ms);
}

/**
 * The `startedAt` of a complete read, for reconcileObjectSnapshot: strictly after every row this process
 * stamped before it, and never after a row it stamps later. Take it BEFORE the read's first record, in
 * place of `new Date()`.
 */
export function sweepFence(): Date {
  const ms = Math.max(Date.now(), newestRowStampMs + 1);
  if (ms > newestFenceMs) newestFenceMs = ms;
  return new Date(ms);
}
