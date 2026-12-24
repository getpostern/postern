// The ONE freshness derivation (#39/#40, ADR 0023). Every surface — GET /api/connectors,
// describe_context, operator sync-now, sector fetch_live — serves the SAME derived tuple computed
// here, so no adapter (and no FE) ever re-derives freshness from raw status+timestamps again (the
// three divergent Console derivations and the two-week "Live"-while-dead lie are the bug class this
// kills). Transport-only: this is "when did we last hear from the source", never data recency
// (each object's primaryTime) — two clocks, never conflated (docs/design/freshness-grammar.md).
//
// Pure and DB-free: callers load the row (+ the registered connector's policy/push-kind) and pass
// the inputs; `now` is injectable so staleness is unit-testable without sleeps.

/** The one server-side state word per connection. There is deliberately NO live/fresh split —
 *  transport mechanism is not a health state; a healthy stream's connectedness is a caption fact
 *  carried by `stream_state` (operator decision 2026-07-09). */
export type FreshnessState =
  | "ok"
  | "syncing"
  | "stale"
  | "unreachable"
  | "error"
  | "paused"
  | "disconnected"
  | "never_synced";

export interface Freshness {
  state: FreshnessState;
  /** The one "last synced" clock (connectors.last_synced_at), every mode. */
  last_heard_at: string | null;
  /** Poll only — the computed next_sync_at. null MEANS something per mode: stream → "Instant —
   *  connected" (see stream_state), webhook → "Device controlled". */
  next_expected_at: string | null;
  /** Push-stream transport fact (feeds captions, never the badge). null for non-stream connections. */
  stream_state: "connected" | "retrying" | "down" | null;
  /** What is wrong, or null. See FreshnessError. */
  error: FreshnessError | null;
  /**
   * Loud (true) or calm (false), as data, so no reader parses a sentence or re-derives a rule: true for
   * `error` and `unreachable`, and for `stale` when it carries a complaint (the far threshold, a silent
   * stream, a 'syncing' row past either of its bounds). Everything else is calm, including a `syncing` row
   * that carries a complaint inside its bounds (a run that failed in passing; a run that could not finish).
   * Whether the person must act is `error.needs_person`.
   */
  alarm: boolean;
  /**
   * Entries the source holds that this connection could not read (a body refused or left out every
   * time, or not calendar or contact data; src/connectors/dav-unread.ts), or null when there are none.
   * Everything else is read, so it changes no state word: the connection is as healthy as `state`
   * says, with this many entries missing or showing what was read before. Any state carries it.
   */
  unreadable: { count: number; message: string } | null;
}

/**
 * What is wrong with a connection, on every tuple that carries a complaint (when-a-source-goes-quiet.md).
 * Two facts, independent of each other:
 *  - `retrying`: an attempt failed and Postern tries again by itself, at the connection's next interval or
 *    in its stream's own retry loop. False where no attempt failed (a schedule overdue, a silent stream, a
 *    run that stored what it read but could not finish), and where nothing tries it again (a refusal the
 *    scheduler holds, a push stream's terminal stop).
 *  - `needs_person`: nothing changes until the person acts (whoever runs Postern included), so this is the
 *    one complaint that asks them to act. True when the classification said a human must act
 *    (connectors.needs_person, src/sync/retryability.ts: every refusal, a vault that will not open, an app
 *    that is not set up, a Google API that is not enabled, …), when the source refused the credential
 *    (connectors.refused_at), or when the connection failed and nothing in Postern runs it again until the
 *    person acts (a push stream's terminal stop — a dead token, no address, no credential, src/bootstrap.ts
 *    — and a provider with no registered poll). A failure no rule recognizes is NOT this: Postern does not
 *    know. ADR 0034 D3 keeps it loud (`error`), and the scheduler polls it again at its cadence.
 *  Both can be true: the scheduler polls a Google API that is not enabled at its cadence, and it fails the
 *  same way until the person enables the API.
 */
export interface FreshnessError {
  /** The recorded sentence (connectors.last_error), or the stream's, or Postern's own complaint. */
  message: string;
  /** When it began: for a failed run, the start of the present run of failures (connectors.failing_since). */
  since: string | null;
  retrying: boolean;
  needs_person: boolean;
  /**
   * Present, and true, only when the source no longer holds this connection's link: a Plaid Item that
   * Postern removed at Plaid and Plaid confirmed (ITEM_REMOVED). Nothing renews it and no run can clear
   * it, so it never comes with `retrying`, and it always comes with `needs_person`: the person adds the
   * source again, as a new connection, or disconnects this one.
   */
  link_gone?: true;
}

/**
 * The Item standing (provider_credentials.item_status) that an erase writes when Plaid confirmed the
 * removal of the bank link (src/core/erase.ts). A fact about what Postern did and what Plaid answered.
 * Not `dead`: that also names a terminal Plaid quota, where the Item still exists (src/plaid/health.ts).
 */
export const ITEM_REMOVED = "removed";

/** The complaint of a connection whose link is gone (ITEM_REMOVED). Secret-free; no account detail. */
export const LINK_GONE_MESSAGE =
  "the bank link was removed at Plaid when its data was erased; add the bank again, as a new connection, to read it";

/** The sentence an `unreadable` count carries. Secret-free and provider-agnostic. */
export function unreadableMessage(count: number): string {
  return count === 1
    ? "1 entry could not be read; it keeps what was read before, or is missing if it was never read"
    : `${count} entries could not be read; they keep what was read before, or are missing if they were never read`;
}

/** Stream-silence fallback for a push-stream row with NO persisted stream_state (pre-migration /
 *  never-started): older than this since last_synced_at reads stale. */
export const PUSH_STREAM_STALE_MS = 15 * 60 * 1000;
/** Webhook silence is ADVISORY only (the device makes no promise; we can never reach out). */
export const WEBHOOK_STALE_MS = 48 * 60 * 60 * 1000;

// ── Poll staleness: TWO thresholds, because "late" and "broken" are different facts (#116) ──
//
// Three Microsoft connections whose syncs had all SUCCEEDED sat in the Console's NEEDS ATTENTION
// band at 8–9 minutes old, beside genuinely broken sources. `sync_interval_sec` is NULL on them, so
// the cadence is microsoft.ts's 300 s default — the shortest of any connector — and a single scale
// -free 1.5× grace put the alarm 2.5 minutes past the tick. One late scheduler tick is not an
// outage, and a band that reports connections that work teaches its reader to ignore it.
//
// So the poll expectation is split in two, and BOTH survive:
//
//   · the NEAR threshold ends "ok" — we no longer claim the data is current, and the Console says
//     so quietly (tone `idle`). Nothing here is evidence that anything is broken.
//   · the FAR threshold is where OUR OWN SCHEDULER, not the source, becomes the suspect. That one
//     carries an `error` on the tuple, which is what earns the red band (apps/web/src/api/
//     freshness.ts `toneFor`). It exists because a pure "alarm only when an attempt failed" rule
//     reopens the silent-outage class: a dead scheduler attempts nothing, fails nothing, and would
//     never alarm — issue #25 (the scheduler that never caught up after a restart) and issue #40
//     (a dead push connector invisible for two weeks), both real, both closed at real cost.
//
// Each threshold is `max(factor × cadence, cadence + floor)`. The FLOOR is the load-bearing half: a
// purely multiplicative grace is scale-free across cadences spanning 300 s to 21600 s, so Microsoft
// got 2.5 minutes of slack where Plaid got three hours — while the causes of lateness (tick jitter,
// sync duration, a container restart, a slow provider) are roughly CONSTANT in absolute time.

/** A poll connection stops reading `ok` past this multiple of its declared cadence. Its meaning is
 *  narrowed by #116: this is the end of "current", NOT the start of the alarm. */
export const POLL_STALE_FACTOR = 1.5;
/** Absolute floor under the near grace, so a short cadence is not tripped by one late tick. */
export const POLL_STALE_MIN_GRACE_MS = 10 * 60 * 1000;
/** Past this multiple of cadence the schedule has been missed repeatedly — the gateway is suspect. */
export const POLL_ALARM_FACTOR = 4;
/** Absolute floor under the far grace, for the same scale-free reason as the near one. */
export const POLL_ALARM_MIN_GRACE_MS = 2 * 60 * 60 * 1000;

// ── Retrying is not calm for ever (when-a-source-goes-quiet.md, Part 1) ──
//
// A run that ends on a passing failure leaves the row 'syncing', and the scheduler tries again at the
// cadence. That is calm: a provider's bad afternoon heals by itself. But a row whose every run fails used
// to read 'syncing' for as long as the fault lasted, so a provider down for a week looked like the first
// minute of a first load — the silent-outage class the far threshold exists to close, never reached for
// this status. So a retrying row is held to the SAME far threshold, counted from the start of its present
// run of failures (connectors.failing_since, which no later failure moves). Past it, the row reads `stale`
// with its failure as the complaint: as loud as an overdue connection, for the reason written above — the
// causes of a passing fault (an outage, a rate-limit window) last roughly constant absolute time, hence the
// floor, and four missed cadences is where a slow source has been absent past its own rhythm, hence the
// factor. From the first failure: Microsoft (5 min) goes loud after 2 h 5 min, a 10-minute mail connector
// after 2 h 10 min, Plaid (6 h) after 24 h. The start does not move and the clock only grows, so once
// crossed it stays crossed until a write changes the row (a good run clears the start).
//
// The overdue threshold still binds a 'syncing' row too: it is loud when EITHER bound is crossed — this
// one from the first failure, or the far overdue threshold from the last time Postern heard from the
// source. So a failed run never makes a loud connection calm (a row unheard for three days stays loud when
// its next run fails), and a row nothing has run for that long is loud whatever its status says. A row that
// was never heard has only the retry bound.
//
// A run that stored what it read and said it could not finish (SyncContext.unfinished) is NOT a failed
// run: it leaves no start (the runner clears failing_since) and says what was not read without saying that
// an attempt failed. It stays calm while runs keep ending (each one moves last_synced_at), and is loud only
// past the far overdue threshold. A first load of a large source that arrives in parts is the common case.

/**
 * The instant (epoch ms) at which a connection that keeps retrying stops being calm: the start of its
 * present run of failures plus the far threshold of its cadence. A connection with no declared cadence
 * gets the floor alone. Exported so a reader that must act on the moment a state begins by the clock alone
 * (an agent being told, Part 2) computes it from the row exactly as deriveFreshness does.
 */
export function retryAlarmAtMs(failingSince: Date | string, intervalSec: number | null): number {
  return new Date(failingSince).getTime() + pollAlarmGraceMs(intervalSec ?? 0);
}

// ── The person's act: calm until the first run after it ends (ADR 0047 decision 3) ──
//
// A resume sets status 'active' and leaves last_synced_at as it was, and so does a reconnect, so a connection that
// was paused or broken for hours read overdue the moment the person acted, until its first run ended: the
// person's own act told as a fault (when-a-source-goes-quiet.design.md, 1.4). `connectors.activated_at` is stamped
// by the person's acts that make a connection deliver again (a resume, every reconnect path, the end of a hold);
// this derivation turns a loud tuple calm from it until a run ends after it, within a bound, and the word of its
// health follows from this tuple. A tuple that is calm anyway stays as it is: a first load still reads as one.
//
// ONLY FOR AN ACT AFTER WHICH A RUN WILL FOLLOW. The window would otherwise hide a fault that the act did not
// clear: a reconnect that is held (the other Google path reads the sector) leaves the row refused and unpolled, so
// no run would end the window, and a calm word would be told, then the refusal again. So the window covers a row
// only when Postern runs it by itself: a poll connection that is active or retrying, or in 'error' with no refusal
// holding it (the scheduler polls it at its cadence); a push connection that is active (the push scan starts it).
// Never a row in 'error' that a refusal holds, a push connection in 'error' (nothing restarts it until its
// credential or address changes), or a connection that nothing polls.

/**
 * How long a stream whose socket is down or retrying, for a reason that is not its credential, must stay so before
 * its health word is `stopped` (src/core/health-word.ts), and how long the calm after the person's act lasts for a
 * stream: five reconnect attempts at the stream client's 60 s cap (src/bootstrap.ts PUSH_RETRY_MAX_MS), which
 * covers the restart of a home hub.
 */
export const STREAM_DWELL_MS = 5 * 60_000;

/**
 * How long the calm after the person's act lasts at most when no run ends, by the kind of connection: a poll's far
 * threshold (where its lateness is itself the complaint), a stream's dwell, a webhook source's silence threshold.
 */
export function calmAfterActMs(mode: "poll" | "push" | "on_demand" | null, pushKind: "stream" | "webhook" | null, intervalSec: number | null): number {
  if (mode === "push") return pushKind === "webhook" ? WEBHOOK_STALE_MS : STREAM_DWELL_MS;
  return pollAlarmGraceMs(intervalSec ?? 0);
}

/** Does Postern run this row by itself, so that a run will follow the person's act? See the block above. */
export function runsAfterAct(input: { status: string; mode: "poll" | "push" | "on_demand" | null; refusedAt: Date | string | null }): boolean {
  if (input.mode === "poll") {
    return input.status === "active" || input.status === "syncing" || (input.status === "error" && input.refusedAt == null);
  }
  if (input.mode === "push") return input.status === "active";
  return false;
}

/** The message the far threshold states on the tuple. Secret-free and provider-agnostic. */
export const POLL_ALARM_MESSAGE = "scheduled sync overdue by several cadences";
/** The message a silent, unstamped push stream states on the tuple (the #40 state). */
export const PUSH_STREAM_SILENT_MESSAGE = "push stream silent — the socket is not reporting";

/** Age past which a poll connection stops reading `ok` (still calm — see the block comment). */
export function pollStaleGraceMs(intervalSec: number): number {
  const ms = intervalSec * 1000;
  return Math.max(POLL_STALE_FACTOR * ms, ms + POLL_STALE_MIN_GRACE_MS);
}

/** Age past which a poll connection's lateness is itself the complaint (#25/#40). */
export function pollAlarmGraceMs(intervalSec: number): number {
  const ms = intervalSec * 1000;
  return Math.max(POLL_ALARM_FACTOR * ms, ms + POLL_ALARM_MIN_GRACE_MS);
}

/** Worst-first severity order (ADR 0023) for sector/tile rollups. `disconnected` sits between
 *  `paused` and `ok` — a revoked link is quieter than a pause but still not healthy. */
export const FRESHNESS_SEVERITY: readonly FreshnessState[] = [
  "error",
  "unreachable",
  "stale",
  "syncing",
  "never_synced",
  "paused",
  "disconnected",
  "ok",
];

/** The rollup: the worst state present, by FRESHNESS_SEVERITY. Empty input → null. */
export function worstFreshness(states: FreshnessState[]): FreshnessState | null {
  let worst: FreshnessState | null = null;
  for (const s of states) {
    if (worst === null || FRESHNESS_SEVERITY.indexOf(s) < FRESHNESS_SEVERITY.indexOf(worst)) worst = s;
  }
  return worst;
}

/**
 * The database's clock as read with a row (`now() as db_now`), for `deriveFreshness`'s `now`. The times it
 * judges are stamped by the database, so every reader judges them on the database's clock: two processes need
 * not share a clock (when-a-source-goes-quiet.design.md, section 1.7). `undefined` (the process clock) only
 * for a row read without it.
 */
export function dbNow(v: Date | string | null | undefined): Date | undefined {
  if (v == null) return undefined;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(d.getTime()) ? d : undefined;
}

/** Normalize a pg timestamp (Date | string | null) to an ISO string or null. */
function toIso(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  return new Date(v).toISOString();
}

/** How a `push` connection transports, duck-typed from the registered connector's shape (`start`
 *  is deliberately not on the Connector interface): has start → stream (HA); has decodePush →
 *  webhook (Apple Health). Null for non-push / unregistered providers. */
export function pushKindOf(
  connector: { policy?: { mode?: string }; start?: unknown; decodePush?: unknown } | null | undefined,
): "stream" | "webhook" | null {
  if (connector?.policy?.mode !== "push") return null;
  if (typeof connector.start === "function") return "stream";
  if (typeof connector.decodePush === "function") return "webhook";
  return null;
}

/**
 * The row's own word about itself: a status that is not 'active' wins outright (ADR 0023). Shared by
 * deriveFreshness and financeHealth, so the two can never read a status differently.
 */
function statusWord(status: string): "disconnected" | "paused" | "error" | "syncing" | null {
  if (status === "revoked") return "disconnected";
  if (status === "paused") return "paused";
  if (status === "error") return "error";
  if (status === "syncing") return "syncing";
  return null;
}

/**
 * A finance connection's standing in the banks view (GET /api/finance/banks): the Console's consent cell.
 * `failing`: the connection is loud (its health tuple's `alarm`) and the person is not known to be needed —
 * it is not syncing, and Postern tries again. It never asks for a reconnect.
 */
export type FinanceHealth = "ok" | "action_required" | "error" | "failing" | "unknown";

/**
 * A finance connection's standing, derived HERE and nowhere else (small-debts item 2): it used to be a
 * second derivation in src/rest/finance-routes.ts, which read a passing fault as one that needs the person.
 * It reads the connection's own health tuple (`alarm`, `error.needs_person`: deriveFreshness above, for the
 * same row) beside the Plaid Item's health (src/plaid/health.ts classifyItemError), in this order:
 *  - Item `action_required` (a login or consent the person must renew) → action_required: "Reconnect";
 *  - Item `dead` (a fresh Link is needed), Item `removed` (ITEM_REMOVED: Postern removed it at Plaid and
 *    Plaid confirmed), or a removed connection → error;
 *  - the connection needs the person (needs_person) → error;
 *  - the connection is loud and the person is not known to be needed → failing: not syncing, Postern tries
 *    again, and no reconnect is asked for (when-a-source-goes-quiet.md: a bank must never read `ok` while
 *    it is loud);
 *  - a paused connection → unknown;
 *  - otherwise the Item's word: `ok` or `transient` (it heals by itself) → ok; no Item health yet → unknown
 *    (just linked). Every other provider has no Item health: ok.
 */
export function financeHealth(input: {
  provider: string;
  status: string;
  itemStatus: string | null;
  /** The connection's health tuple: loud (alarm) and whether the person must act (error.needs_person). */
  alarm: boolean;
  needsPerson: boolean;
}): FinanceHealth {
  const plaid = input.provider === "plaid";
  if (plaid && input.itemStatus === "action_required") return "action_required";
  if (plaid && (input.itemStatus === "dead" || input.itemStatus === ITEM_REMOVED)) return "error";
  const word = statusWord(input.status);
  if (word === "disconnected" || input.needsPerson) return "error";
  if (input.alarm) return "failing";
  if (word === "paused") return "unknown";
  if (!plaid) return "ok";
  return input.itemStatus === "ok" || input.itemStatus === "transient" ? "ok" : "unknown";
}

export function deriveFreshness(input: FreshnessInput, now?: Date): Freshness {
  const derived = deriveFromRow(input, now);
  // The person's act turns a loud tuple calm, until a run ends after it, within its bound, when a run will follow
  // (see "The person's act" above). A calm tuple stays as it is (a first load, a late tick, a webhook source's
  // quiet): the window exists so that the person's own act is never told as a fault, and it changes nothing else.
  // A pause and a removal are never loud, so they win outright. A link that is gone is never calmed: no run can
  // clear it.
  if (!derived.alarm || input.activatedAt == null || derived.error?.link_gone === true) return derived;
  const nowMs = (now ?? new Date()).getTime();
  const acted = new Date(input.activatedAt).getTime();
  const ends = [input.lastSyncedAt, input.lastErrorAt].filter((v): v is Date | string => v != null).map((v) => new Date(v).getTime());
  const ranSince = ends.some((t) => t >= acted);
  if (ranSince || nowMs - acted >= calmAfterActMs(input.mode, input.pushKind, input.intervalSec) || !runsAfterAct(input)) return derived;
  return { ...derived, state: "syncing", error: null, alarm: false };
}

/** What deriveFreshness reads: the connector row, its registered connector's policy, and the person's last act. */
export type FreshnessInput = {
    status: string;
    mode: "poll" | "push" | "on_demand" | null;
    pushKind: "stream" | "webhook" | null;
    lastSyncedAt: Date | string | null;
    nextSyncAt: string | null;
    intervalSec: number | null;
    cachedCount: number | null;
    streamState: string | null;
    streamError: string | null;
    streamChangedAt: Date | string | null;
    lastError: string | null;
    lastErrorAt: Date | string | null;
    /** connectors.failing_since (migration 0026): when the present run of failures began. */
    failingSince: Date | string | null;
    /** connectors.refused_at (migration 0025): the source refused the credential (src/sync/retryability.ts). */
    refusedAt: Date | string | null;
    /**
     * connectors.needs_person (migration 0026): the failure's classification says a human must act. Both
     * call sites pass it; optional so that a caller with no such column (a test fixture) reads false.
     */
    needsPerson?: boolean | null;
    /** connectors.unreadable_count (migration 0019): entries the last successful run could not read. */
    unreadableCount?: number | null;
    /**
     * connectors.activated_at (migration 0027): the person's last act that made the connection deliver again. Every
     * reader of a connector row passes it; optional so that a caller with no such column reads no act.
     */
    activatedAt?: Date | string | null;
    /**
     * provider_credentials.item_status: the Plaid Item's standing, null for every other provider. Read here for
     * one fact only, a link that is gone (ITEM_REMOVED); the rest of the Item's standing is financeHealth's.
     * Every reader of a connector row passes it; optional so that a caller with no such column reads none.
     */
    itemStatus?: string | null;
};

/** The tuple from the row alone, before the person's act is weighed (deriveFreshness). */
function deriveFromRow(input: FreshnessInput, now?: Date): Freshness {
  const nowMs = (now ?? new Date()).getTime();
  const lastHeardAt = toIso(input.lastSyncedAt);
  const streamState =
    input.streamState === "connected" || input.streamState === "retrying" || input.streamState === "down"
      ? input.streamState
      : null;

  const unreadableCount =
    typeof input.unreadableCount === "number" && input.unreadableCount > 0 ? Math.floor(input.unreadableCount) : 0;
  const unreadable =
    unreadableCount > 0 ? { count: unreadableCount, message: unreadableMessage(unreadableCount) } : null;
  const tuple = (
    state: FreshnessState,
    over?: Partial<Pick<Freshness, "next_expected_at" | "stream_state" | "error">>,
  ): Freshness => {
    const error = over?.error ?? null;
    return {
      state,
      last_heard_at: lastHeardAt,
      next_expected_at: over?.next_expected_at ?? null,
      stream_state: over && "stream_state" in over ? (over.stream_state ?? null) : streamState,
      error,
      // The one rule for loud (see Freshness.alarm): every branch below states its complaint, and this
      // reads only the word and whether there is one.
      alarm: state === "error" || state === "unreachable" || (state === "stale" && error != null),
      unreadable,
    };
  };

  // ── A link that is gone (after-an-erase-a-bank-is-told-truly.md). Postern removed the bank link at Plaid
  //    and Plaid confirmed: nothing renews it, no run can clear it, and Postern does not try to. It wins over
  //    every status but a revoked one (whose credential is gone too): a paused or failing bank whose link is
  //    gone is a bank whose link is gone, and its last run's complaint is only a consequence of that. ──
  if (input.itemStatus === ITEM_REMOVED && input.status !== "revoked") {
    return tuple("error", {
      stream_state: null,
      error: { message: LINK_GONE_MESSAGE, since: null, retrying: false, needs_person: true, link_gone: true },
    });
  }

  // ── Non-active statuses win outright (the row's own word about itself). ──
  const word = statusWord(input.status);
  // A failed run's "since" is the start of the present run of failures (failing_since).
  const failingSince = toIso(input.failingSince);
  const nextExpected = input.mode === "poll" ? input.nextSyncAt : null;
  // The far overdue threshold, from the last time Postern heard from the source: past it the schedule has
  // been missed repeatedly. ONE rule, read by the active poll branch below and by a 'syncing' row, so a
  // row that nothing has run for that long is loud whatever its status says.
  const farOverdue =
    input.mode === "poll" &&
    input.intervalSec != null &&
    lastHeardAt != null &&
    nowMs - new Date(lastHeardAt).getTime() > pollAlarmGraceMs(input.intervalSec);
  if (word === "error") {
    // Who brings it back: the scheduler polls an 'error' row again at its cadence, unless the source
    // refused the credential (src/sync/scheduler.ts pollable); a connection that is not polled has nothing
    // in Postern that tries it again (a push stream's terminal stop is undone only by a new credential or
    // address, src/bootstrap.ts). The person is needed when nothing tries it again, or when the
    // classification said a human must act (connectors.needs_person).
    const polled = input.mode === "poll" && input.refusedAt == null;
    return tuple("error", {
      // An 'error' row with no start (none is known for a row older than migration 0026, whose backfill
      // fills the rows it can) falls back to its latest failure.
      error: {
        message: input.lastError ?? "sync failed",
        since: failingSince ?? toIso(input.lastErrorAt),
        retrying: polled,
        needs_person: !polled || input.needsPerson === true,
      },
    });
  }
  if (word === "syncing") {
    // A 'syncing' row is loud when EITHER bound is crossed: the retry bound from the start of its run of
    // failures, or the far overdue threshold from the last time Postern heard from the source. A failed run
    // therefore never makes a loud connection calm, and a row that nothing has run for that long is loud.
    if (input.lastError == null) {
      // No recorded reason (no writer leaves one today): the calm word, until the far threshold.
      if (!farOverdue) return tuple("syncing");
      return tuple("stale", {
        next_expected_at: nextExpected,
        error: { message: POLL_ALARM_MESSAGE, since: lastHeardAt, retrying: false, needs_person: false },
      });
    }
    if (failingSince == null) {
      // No run of failures: the last run stored what it read and said what it could not finish (the
      // runner's unfinished write). No attempt is said to have failed: the next poll reads the rest. Calm
      // while runs keep ending (each one moves last_synced_at); loud, as an overdue row is, once nothing has
      // run it for longer than the far threshold. Its time is the run that said so.
      const part = { message: input.lastError, since: toIso(input.lastErrorAt), retrying: false, needs_person: false };
      return farOverdue
        ? tuple("stale", { next_expected_at: nextExpected, error: part })
        : tuple("syncing", { error: part });
    }
    // The last run failed in passing and the scheduler tries again (see "Retrying is not calm for ever").
    const failure = { message: input.lastError, since: failingSince, retrying: true, needs_person: false };
    if (farOverdue || nowMs > retryAlarmAtMs(failingSince, input.intervalSec)) {
      return tuple("stale", { next_expected_at: nextExpected, error: failure });
    }
    return tuple("syncing", { error: failure });
  }
  if (word != null) return tuple(word);

  // ── active + never-heard fallback (shared): first sync running vs never started. ──
  const neverHeard = (): Freshness =>
    tuple((input.cachedCount ?? 0) > 0 ? "syncing" : "never_synced");

  if (input.mode === "push") {
    // Webhook (device POSTs at will): silence is ambiguous — ADVISORY stale, never unreachable,
    // no stream concept (stream columns are ignored even if present).
    if (input.pushKind === "webhook") {
      if (lastHeardAt == null) return tuple("never_synced", { stream_state: null });
      const stale = nowMs - new Date(lastHeardAt).getTime() > WEBHOOK_STALE_MS;
      return tuple(stale ? "stale" : "ok", { stream_state: null });
    }
    // Stream (or unknown push kind — the stream semantics are the honest default: the columns are
    // only ever written by a stream connector).
    if (streamState === "connected") return tuple("ok");
    if (streamState === "retrying" || streamState === "down") {
      return tuple("unreachable", {
        error: {
          message: input.streamError ?? `push stream ${streamState}`,
          since: toIso(input.streamChangedAt),
          retrying: streamState === "retrying",
          needs_person: false,
        },
      });
    }
    // stream_state null (pre-migration / never-started): last_synced_at age fallback.
    if (lastHeardAt == null) return neverHeard();
    if (nowMs - new Date(lastHeardAt).getTime() > PUSH_STREAM_STALE_MS) {
      // A socket WE hold open that has said nothing for a quarter hour and never stamped a
      // stream_state IS evidence of a problem — this is the #40 state, and it keeps its alarm by
      // stating that evidence rather than by the renderer guessing from the transport kind.
      return tuple("stale", {
        error: { message: PUSH_STREAM_SILENT_MESSAGE, since: lastHeardAt, retrying: false, needs_person: false },
      });
    }
    return tuple("ok");
  }

  // ── poll / on_demand / unregistered: cadence expectation where one is declared. ──
  if (lastHeardAt == null) return neverHeard();
  if (input.mode === "poll" && input.intervalSec != null) {
    const age = nowMs - new Date(lastHeardAt).getTime();
    // FAR first: past this, the schedule has been missed repeatedly and the gateway itself is the
    // suspect. The `error` is OUR complaint about OUR scheduler, not a provider failure — it is
    // what the Console reads to earn the red band, and it is why a dead scheduler that never
    // attempts (and so never sets last_error) still surfaces (#25/#40).
    if (farOverdue) {
      return tuple("stale", {
        next_expected_at: nextExpected,
        error: { message: POLL_ALARM_MESSAGE, since: lastHeardAt, retrying: false, needs_person: false },
      });
    }
    // NEAR: no longer current, but nothing is broken on our side — the sync that ran last SUCCEEDED
    // and this is a late tick. Same word on the wire, no complaint attached, so the Console renders
    // it calm (#116).
    if (age > pollStaleGraceMs(input.intervalSec)) {
      return tuple("stale", { next_expected_at: nextExpected });
    }
  }
  return tuple("ok", { next_expected_at: nextExpected });
}
