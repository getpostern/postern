// ONE ENTRY THAT CANNOT BE READ NEVER HOLDS BACK THE REST (docs/specs/google-by-one-app-password.md,
// "After the reviews of the gateway build"). Shared by the CalDAV and CardDAV connectors, so iCloud and
// Google obey one rule.
//
// An entry (one calendar object or one contact card) can fail in ways that do not heal: the server
// refuses that one entry every time, leaves it out of every answer, or its body is not calendar or
// contact data. Before this rule such an entry was either skipped for good (its change lost) or owed for
// good (the connection stayed "syncing", its first load never ended, and no change was ever recorded).
//
// The rule, the same for every way an entry can fail (a body that came back and cannot be read is the
// same case whether or not that entry failed before):
//   - the entry is tried again on the next polls (NEXT_POLL_TRIES tries in all), then once a day;
//   - GIVE_UP_MS after its first failure it is given up: it is not asked for again until the source
//     reports a new version of it (a change report lists it, or its etag moves);
//   - meanwhile and after, the connection is healthy for everything else: the run is a success, so the
//     first load ends and changes are recorded. The connector reports how many entries it holds that
//     it could not read (SyncContext.unreadable); the runner stores the count and core/freshness.ts
//     serves it, so a person and an agent see it where they already look at a connection's health.
//   - an entry read late (after the first load ended) is recorded as new by the record of changes.
//
// A BROKEN RUN IS STILL A FAILED RUN. When a server drops a large share of the bodies it is asked for in
// one run, that is the server failing, not a few bad entries: the run throws (nothing is written, the
// position does not move) and is tried again, as any failed run is. The line is `isBrokenRun`: at least
// BROKEN_MIN_ENTRIES entries that had not failed before, and at least a quarter of those asked for. An
// entry that was already failing does not count towards it, so a few bad entries can never turn every
// later run into a failed one.

const DAY_MS = 24 * 60 * 60 * 1000;

/** Tries in all before the slow schedule: the first failure, then the next polls. */
export const NEXT_POLL_TRIES = 3;
/** The slow schedule: once a day. */
export const SLOW_RETRY_MS = DAY_MS;
/**
 * Given up a week after the first failure. A fault on one entry that a server heals at all heals
 * within days; a week covers a long weekend of a server's own trouble. After that the count keeps it
 * visible, and a new version of the entry is read as soon as the source reports one.
 */
export const GIVE_UP_MS = 7 * DAY_MS;
/** A broken run: at least this many entries that had not failed before did not come back… */
export const BROKEN_MIN_ENTRIES = 5;
/** …and they are at least this share of the entries (not failing before) that the run asked for. */
export const BROKEN_SHARE = 0.25;

/** One entry that could not be read: since when, how often it was tried, and when it may be asked again. */
export interface Unread {
  /** Epoch ms of the first failure of this version of the entry. */
  since: number;
  /** Tries that failed (≥ 1). */
  tries: number;
  /** Epoch ms before which it is not asked again. */
  next: number;
}

/** The record after one more failed try. */
export function failedAgain(prev: Unread | undefined, now: number): Unread {
  const since = prev?.since ?? now;
  const tries = (prev?.tries ?? 0) + 1;
  return { since, tries, next: tries < NEXT_POLL_TRIES ? now : now + SLOW_RETRY_MS };
}

/** Given up: no more tries of its own until the source reports a new version. */
export function givenUp(u: Unread, now: number): boolean {
  return now - u.since >= GIVE_UP_MS;
}

/** May it be asked for in this run? */
export function mayAsk(u: Unread | undefined, now: number): boolean {
  return u == null || (!givenUp(u, now) && u.next <= now);
}

/** A stored record, checked; a value that is not a record is dropped (the entry is then simply read). */
export function parseUnread(v: unknown): Unread | null {
  if (v == null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const since = num(o.since);
  const tries = num(o.tries);
  const next = num(o.next);
  if (since == null || tries == null || next == null || tries < 1) return null;
  return { since, tries: Math.floor(tries), next };
}

/**
 * A stored record against this run's clock. A clock that went back is not trusted: a first failure or
 * a next try dated after `now` + one slow retry becomes `now`, so nothing is held back for longer than
 * the rule says and nothing is given up early.
 */
export function clampUnread(u: Unread, now: number): Unread {
  const ahead = now + SLOW_RETRY_MS;
  return { since: u.since > ahead ? now : u.since, tries: u.tries, next: u.next > ahead ? now : u.next };
}

/** Two stored forms of one entry: the earlier first failure wins (given up no later than either says). */
export function mergeUnread(a: Unread | undefined, b: Unread): Unread {
  if (a == null) return b;
  return a.since <= b.since ? a : b;
}

/** Is this run broken (the server failing), rather than a few bad entries? See the head of this file. */
export function isBrokenRun(freshAsked: number, freshNotBack: number): boolean {
  return freshNotBack >= BROKEN_MIN_ENTRIES && freshNotBack >= BROKEN_SHARE * freshAsked;
}
