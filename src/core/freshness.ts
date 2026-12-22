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
   * stream, a connection retrying past its bound). Everything else is calm, including a `syncing` row that
   * carries a complaint (a run that failed in passing, inside its bound; a run that could not finish).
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
 * The two booleans are facts, and they are never both true:
 *  - `retrying`: an attempt failed and Postern tries again by itself, at the connection's next interval or
 *    in its stream's own retry loop. False where no attempt failed (a schedule overdue, a silent stream, a
 *    run that stored what it read but could not finish).
 *  - `needs_person`: nothing changes until the person acts, so this is the one complaint that asks them to
 *    reconnect or to fix the sign-in at the source. True when the source refused the credential
 *    (connectors.refused_at, src/sync/retryability.ts: the scheduler holds the row, and its daily attempt
 *    is the same refusal), or when the connection failed and nothing in Postern runs it again until the
 *    person acts (a push stream's terminal stop — a dead token, no address, no credential, src/bootstrap.ts
 *    — and a provider with no registered poll). A failure Postern cannot classify is NOT this: ADR 0034 D3
 *    keeps it loud (`error`), and the scheduler polls it again at its cadence, which is what clears a false
 *    alarm.
 */
export interface FreshnessError {
  /** The recorded sentence (connectors.last_error), or the stream's, or Postern's own complaint. */
  message: string;
  /** When it began: for a failed run, the start of the present run of failures (connectors.failing_since). */
  since: string | null;
  retrying: boolean;
  needs_person: boolean;
}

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
// A run that stored what it read and said it could not finish (SyncContext.unfinished) is NOT a failed
// run: it leaves no start (the runner clears failing_since), stays calm, and says what was not read
// without saying that an attempt failed. A first load of a large source that arrives in parts is the
// common case.

/**
 * The instant (epoch ms) at which a connection that keeps retrying stops being calm: the start of its
 * present run of failures plus the far threshold of its cadence. A connection with no declared cadence
 * gets the floor alone. Exported so a reader that must act on the moment a state begins by the clock alone
 * (an agent being told, Part 2) computes it from the row exactly as deriveFreshness does.
 */
export function retryAlarmAtMs(failingSince: Date | string, intervalSec: number | null): number {
  return new Date(failingSince).getTime() + pollAlarmGraceMs(intervalSec ?? 0);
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

/** A finance connection's standing in the banks view (GET /api/finance/banks): the Console's consent cell. */
export type FinanceHealth = "ok" | "action_required" | "error" | "unknown";

/**
 * A finance connection's standing, derived HERE and nowhere else (small-debts item 2): it used to be a
 * second derivation in src/rest/finance-routes.ts, which read a passing fault as one that needs the person.
 * A Plaid Item's own health (src/plaid/health.ts classifyItemError) joins the connection's status word:
 *  - `action_required` (a login or consent the person must renew) → action_required: "Reconnect";
 *  - `dead` (the Item is gone: a fresh Link is needed) → error;
 *  - `ok` → ok;
 *  - `transient` (the institution is down or not answering, a rate limit: it heals by itself) → NO word of
 *    its own. The connection decides, as for any provider: an errored or removed connection reads error, a
 *    paused one unknown, anything else ok. A bank that is down never asks the person to reconnect.
 *  - no Item health yet → the connection decides, and a connection that is fine reads unknown (just linked).
 * Every other provider has no Item health: the connection decides (error/removed → error; paused → unknown;
 * else ok).
 * "Errored" here means what deriveFreshness means by needing the person (when-a-source-goes-quiet.md): a
 * connection in 'error' that the source did NOT refuse (`refused`, connectors.refused_at) is one the
 * scheduler tries again, so it reads as a connection whose sync failed in passing, never "Reconnect". Its
 * failure stays visible where the connection's own health is shown.
 */
export function financeHealth(input: {
  provider: string;
  status: string;
  itemStatus: string | null;
  refused: boolean;
}): FinanceHealth {
  const own = statusWord(input.status);
  const word = own === "error" && !input.refused ? "syncing" : own;
  const fromConnection = (fine: FinanceHealth): FinanceHealth =>
    word === "error" || word === "disconnected" ? "error" : word === "paused" ? "unknown" : fine;
  if (input.provider !== "plaid") return fromConnection("ok");
  switch (input.itemStatus) {
    case "action_required":
      return "action_required";
    case "dead":
      return "error";
    case "ok":
      return "ok";
    case "transient":
      return fromConnection("ok");
    default:
      return word === "error" || word === "disconnected" ? "error" : "unknown";
  }
}

export function deriveFreshness(
  input: {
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
    /** connectors.unreadable_count (migration 0019): entries the last successful run could not read. */
    unreadableCount?: number | null;
  },
  now?: Date,
): Freshness {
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

  // ── Non-active statuses win outright (the row's own word about itself). ──
  const word = statusWord(input.status);
  // A failed run's "since" is the start of the present run of failures (failing_since).
  const failingSince = toIso(input.failingSince);
  const nextExpected = input.mode === "poll" ? input.nextSyncAt : null;
  if (word === "error") {
    // Who brings it back: the scheduler polls an 'error' row again at its cadence, unless the source
    // refused the credential (src/sync/scheduler.ts pollable); a connection that is not polled has nothing
    // in Postern that tries it again (a push stream's terminal stop is undone only by a new credential or
    // address, src/bootstrap.ts). Either of those is the person's to fix, and only those ask for them.
    const retries = input.mode === "poll" && input.refusedAt == null;
    return tuple("error", {
      // An 'error' row with no start (none is known for a row older than migration 0026, whose backfill
      // fills the rows it can) falls back to its latest failure.
      error: {
        message: input.lastError ?? "sync failed",
        since: failingSince ?? toIso(input.lastErrorAt),
        retrying: retries,
        needs_person: !retries,
      },
    });
  }
  if (word === "syncing" && input.lastError != null) {
    if (failingSince == null) {
      // No run of failures: the last run stored what it read and said what it could not finish (the
      // runner's unfinished write). Calm for as long as it lasts, and no attempt is said to have failed:
      // the next poll reads the rest. Its time is the run that said so.
      return tuple("syncing", {
        error: { message: input.lastError, since: toIso(input.lastErrorAt), retrying: false, needs_person: false },
      });
    }
    // The last run failed in passing and the scheduler tries again: calm inside the bound, loud past it
    // (see "Retrying is not calm for ever" above).
    const failure = { message: input.lastError, since: failingSince, retrying: true, needs_person: false };
    if (nowMs > retryAlarmAtMs(failingSince, input.intervalSec)) {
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
    if (age > pollAlarmGraceMs(input.intervalSec)) {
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
