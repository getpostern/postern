/**
 * What a connector may say about its own write (ADR 0042, src/changes/claim.ts): `appeared` = "this
 * appearance is not news", `removed` = "this removal is not news". Nothing can silence a change to a
 * record or a record that came back.
 */
export type ClaimKind = "appeared" | "removed";

/** A single raw record pulled from a source, before normalization. */
export interface RawRecord {
  externalId: string;
  raw: unknown;
  /** Incremental checkpoint emitted after this record; the runner persists the last non-null value. */
  cursor?: string;
  /**
   * Destination object type. Unset → falls back to connector.objectType. Lets one connector yield
   * multiple object types (SimpleFIN: account + transaction), each routed to its own REGISTRY table.
   */
  object?: string;
  /** Deletion record: the source removed this object. The runner tombstones instead of upserting. */
  deleted?: boolean;
  /**
   * The connector's claim that this write is not news (src/changes/claim.ts): `appeared` on a live
   * record, `removed` on a deletion. It covers this one write of this one record, nothing beside it.
   * Set it only when the SOURCE says the record has not changed since before Postern began to watch
   * (SyncContext.watchingSince), and only for a claim the policy declares for this object
   * (SyncPolicy.claims) — anything else fails the run. It silences only the one kind it names; a real
   * difference or a return is still recorded. In doubt (no source time, a time near the start of
   * watching): no claim.
   */
  claim?: ClaimKind;
}

/**
 * Every sentence a connector may store as a needs-person complaint (SyncContext.needsPerson): named here, so no
 * run can store a sentence built from source data. Secret-free, no account detail; agents read them in
 * describe_context (freshness.error.message) and the Console draws them as a banner's detail.
 */
export const NEEDS_PERSON_SENTENCES = {
  /** A Plaid link that shares no account at all (src/connectors/plaid.ts). */
  plaidNoAccounts: "this bank link shares no accounts; disconnect it, or use SimpleFIN for a brokerage",
} as const;
export type NeedsPersonSentence = (typeof NEEDS_PERSON_SENTENCES)[keyof typeof NEEDS_PERSON_SENTENCES];

export interface SyncContext {
  userId: string;
  connectionId: string;
  secretRef: string | null; // pointer into the vault; the runner resolves `secretRef` -> `secret`.
  /** Resolved credential plaintext, populated by the runner from `secretRef` (never logged). */
  secret?: string | null;
  cursor?: string;
  /**
   * Store this cursor at the end of the run, when it succeeds (set by the runner). For a run that has
   * no record to carry its cursor (RawRecord.cursor): without it, what the run learned about the source
   * (a new UIDVALIDITY, the window it read) is lost and the next run does the same work again. Called
   * last, it wins over a cursor a record carried.
   */
  keepCursor?: (cursor: string) => void;
  /** When Postern last read this connection successfully. Never claim evidence: see `watchingSince`. */
  since?: Date;
  /**
   * When Postern began to watch this connection: the start of the full read that ended its first load
   * (after an erase, the first load after it), on the database clock. Undefined/null while the first
   * load is not over: nothing written then is news, so there is nothing to claim. The one anchor for a
   * claim (RawRecord.claim): a record the source says it last changed before this, less a margin, is
   * loaded history; anything made or changed after it is news, also when a window only now reaches it.
   * `since` proves nothing here: the last read may have covered another range of the source.
   */
  watchingSince?: Date | null;
  /**
   * The CONNECTION's sector (from the connectors row). One connector instance can serve multiple
   * sectors (google: calendar + contacts); a multi-sector connector branches on this. Optional —
   * single-sector connectors ignore it. (Wave 5 `connector-wave-enablers` threads it.)
   */
  sector?: string;
  /** Static identity for username-bearing credentials (e.g. the Gmail IMAP email). */
  username?: string | null;
  /**
   * The per-connection recency window in DAYS, resolved by the runner from connectors.sync_window_days
   * (wave 12a). Bounds an unbounded mail fetch (Microsoft/Gmail): the connector pulls only messages
   * within the window. null/undefined = NO window (all history — today's behaviour / back-compat).
   * The runner sets it ONLY for mail connectors (default 180 when the column is null); non-mail
   * connectors leave it null and ignore it.
   */
  windowDays?: number | null;
  /**
   * The record of changes (ADR 0042): call it when the SOURCE says that more of its past is still on
   * the way, so this run has not read the whole history (Plaid: `transactions_update_status` before
   * HISTORICAL_UPDATE_COMPLETE). The run still ends the connection's first load; from then on only an
   * appearance dated before that first load is history, while the source keeps saying so and for at
   * most CHANGE_BOUNDS.historyLoadingDays (src/changes/first-load.ts). Call it only on the source's own
   * word: a run that does not call it ends that state, which can report too much but never silences.
   * Set by the runner on every poll and on-demand run; absent elsewhere (call it as `?.()`).
   */
  historyStillLoading?: () => void;
  /**
   * Set BY THE CONNECTOR during sync(): what this run could not read, in words with no data in them
   * ("2 changed events could not be read; …"). The records it did yield are written and its cursor
   * saved, but the run is not reported as a plain success: the connection is left `syncing` with this
   * as its last error, so a person and an agent can see that part of the source was not read. Unset =
   * a complete run.
   */
  unfinished?: string;
  /**
   * Set BY THE CONNECTOR during sync(): the source answered, and what it shares cannot be read until the
   * PERSON acts at the source, as one of the named NEEDS_PERSON_SENTENCES (never a sentence built from data). Not a failure of the run: what it yielded is written and its cursor saved, and
   * `last_synced_at` says it ran to the end. But it is not a plain success either: the runner stores the
   * connection as `error` with this sentence and `needs_person`, so core/freshness.ts serves it as a
   * complaint the person must act on and the health word is `needs_person`, never `delivering`. The scheduler
   * still polls it at its cadence, so the next run clears it once the person has acted. A run that sets it and
   * writes no live record does not end the connection's first load (the source shares nothing yet). Wins over
   * `unfinished`. Unset = no such complaint.
   */
  needsPerson?: NeedsPersonSentence;
  /**
   * Set BY THE CONNECTOR during sync(): how many entries the source holds that this connection could
   * not read (a body refused or left out every time, or not calendar or contact data), still being
   * tried or given up (src/connectors/dav-unread.ts). It does not make the run fail: the runner stores
   * the count and core/freshness.ts serves it, so a person and an agent see it. Unset = the connector
   * does not count them (stored as none).
   */
  unreadable?: number;
}

export type SyncMode = "push" | "poll" | "on_demand";

/**
 * How freshness arrives for a source — declared data, never logic. The generic scheduler reads
 * this and orchestrates every connector the same way: `poll` runs sync() on the interval; `push`
 * registers the source's subscription/webhook; `on_demand` never auto-syncs.
 */
export interface SyncPolicy {
  mode: SyncMode;
  /**
   * How a `push` connector transports (#41, additive): `stream` = a live socket WE hold open (Home
   * Assistant WS), `webhook` = the device POSTs at will (Apple Health ingest). Declared data, never
   * logic — it drives the served `push_kind` on the connectors list/detail rows (the Console's
   * caption vocabulary: a webhook row says "Device controlled", a stream row never does). Push
   * connectors only; poll/on_demand connectors leave it undefined.
   */
  pushKind?: "stream" | "webhook";
  defaultIntervalSec?: number;
  /**
   * The FLOOR for user cadence overrides (ADR 0025): connectors.sync_interval_sec is clamped to at
   * least this many seconds by the one effectiveIntervalSec helper (scheduler, next_sync_at, and
   * freshness all share it). Declared policy-not-code because the constraint belongs to the SOURCE
   * (rate limits, billing, update-frequency reality). Poll connectors SHOULD declare it; absent →
   * the connector's defaultIntervalSec is also its floor, i.e. users may only slow down.
   */
  minIntervalSec?: number;
  freshnessToleranceSec?: number;
  supportsIncremental: boolean;
  /**
   * When true, EVERY rec.cursor this connector emits means all records up to AND including the
   * cursor-bearing record are committed, so the runner may persist it mid-stream. Default false.
   * Connectors that emit a batch/window-END cursor on every record (Plaid/SimpleFIN/Whoop) MUST
   * NOT set this.
   */
  cursorCommittedThrough?: boolean;
  /**
   * The claims this connector may put on a record (RawRecord.claim), per object, each with the reason
   * it is not news — e.g. `{ calendar_event: { appeared: "…" } }`. A claim not declared here, or
   * declared with an empty reason, fails the run. Undefined = no claims: every write is recorded.
   * Declaring `appeared` on an object that has a history date (REGISTRY `changes.historyTime`) also
   * takes that object's loaded history over from the 7-day history rule for this connector's writes:
   * its claims then decide alone, so cover every window and repair the connector has.
   */
  claims?: Readonly<Record<string, Readonly<Partial<Record<ClaimKind, string>>>>>;
}

/** A typed parameter of an action — the schema-as-contract for writes. */
export interface ActionParam {
  name: string;
  type: "string" | "number" | "boolean";
  required: boolean;
  description?: string;
}

/**
 * A capability a connector exposes to act ON the source (not read it). Declared, typed, and
 * discoverable via list_actions; the core validates params against it before dispatch. Read-only
 * connectors declare an empty catalog. Gated by the same domain grant that gates reads.
 */
export interface ActionSpec {
  /** Stable id, namespaced by sector, e.g. "home.turn_on" | "mail.send" | "home.<domain>.<service>". */
  id: string;
  description: string;
  params: ActionParam[];
  // ── Optional fields for the DYNAMIC, cache-served catalog (Home Assistant). ──
  // A static catalog leaves these undefined; existing connectors/stubs keep compiling.
  /** The sector's source domain (HA: the entity domain, e.g. "light", "lock", "scene"). */
  domain?: string;
  /** The source service this action invokes (HA: e.g. "turn_on", "lock"). */
  service?: string;
  /** Hint describing how this action is targeted (HA: which selector keys apply). */
  target?: { area?: boolean; entity?: boolean; domain?: string };
}

export interface ActionContext {
  userId: string;
  connectionId: string;
  secretRef: string | null;
  /**
   * Resolved credential plaintext, populated by the action runtime from `secretRef` (never logged).
   * Mirrors SyncContext.secret so the dispatch path has the token it needs.
   */
  secret?: string | null;
  /**
   * Set by `invokeAction` ONLY (never on the listActions context). A connector calls it the instant
   * its single dispatch has LEFT for the source, and never before. It is how the bounded wait tells
   * "sent, still running" from "we never got as far as sending" when the bound fires (ADR 0038) —
   * absence of the signal makes the answer WEAKER, never stronger, so a connector that ignores this
   * is still correct, just less precise. Must never throw and must never be called twice.
   */
  signalDispatched?: () => void;
}

/**
 * How ONE action call concluded — the honest tri-state (ADR 0038). `completed` and `failed` are the
 * connector's own verdict; `unconfirmed` is minted by core alone, when the bounded wait fires while
 * the source is still working. Unconfirmed is NOT a failure: the action was not cancelled and not
 * retried, and it may well succeed after we answer.
 */
export type ActionStatus = "completed" | "unconfirmed" | "failed";

export interface ActionResult {
  /**
   * The SOURCE confirmed success. False for BOTH `failed` and `unconfirmed`, because an unconfirmed
   * dispatch carries no confirmation — read `status` to tell them apart, and never treat `ok:false`
   * alone as "it did not happen".
   */
  ok: boolean;
  /**
   * The tri-state. A connector may omit it (core derives completed/failed from `ok`), or set it
   * itself when it knows more than `ok` can carry. Core stamps it on every result it returns, so
   * every adapter over `invokeAction` sees it.
   */
  status?: ActionStatus;
  /** Provider response or error summary — recorded in the (async) audit trail. */
  detail?: unknown;
}

/**
 * The one unit of extension. A connector authenticates, syncs + normalizes reads, declares strong
 * keys and a sync policy, and — where the source supports it — declares an action catalog and
 * executes them. Reads fill the normalized store; actions dispatch OUT to the source (then a
 * targeted re-sync reflects the result). It never correlates or derives. Permission is
 * domain-level: a granted sector covers read AND act, across every provider in it.
 */
export interface Connector<TNormalized = unknown> {
  readonly provider: string;
  readonly sector: string;
  readonly objectType: string;

  /** How the generic scheduler should keep this source fresh. */
  readonly policy: SyncPolicy;

  /** Actions this connector can perform on the source. Empty for read-only connectors. */
  readonly actions: ActionSpec[];

  /**
   * Dynamic, cache-served action catalog. Where the static `actions` array can't enumerate the
   * surface ahead of time (Home Assistant: the catalog is the cached entity×service join), a
   * connector implements this to serve it from cache — no live source call. Read-only connectors
   * and static-catalog connectors omit it. Optional ⇒ additive (existing connectors keep compiling).
   */
  listActions?(
    ctx: ActionContext,
    filter?: { area?: string; domain?: string; entityId?: string },
  ): Promise<ActionSpec[]>;

  /** Pull raw records from the source since the cursor. */
  sync(ctx: SyncContext): AsyncIterable<RawRecord>;

  /**
   * Fetch ONE object live from the source by its provider id (the `fetch_live {id}` drill).
   * Returns the raw provider payload; `null` means the source says the object is gone.
   * Optional — never required; footprint-limited connectors (mail) return without storing.
   * (Wave 5 `fetch-live` dispatches to it; HA is the proving implementation.)
   */
  fetchRecordLive?(ctx: SyncContext, sourceObjectId: string): Promise<unknown>;

  /**
   * Does this connection's cursor survive a change of its recency window (`setSyncWindow`)? Absent or
   * false: the cursor is cleared, and the next run reads the new window afresh. True only for a
   * connector that notices the change itself (it keeps the window it read with in its cursor) and needs
   * what else the cursor holds to tell loaded history from news (the IMAP mail watch line, ADR 0042).
   * `sector` is the connection's. Pure: no I/O.
   */
  keepsCursorOnWindowChange?(cursor: string, sector: string): boolean;

  /**
   * Decode a pushed webhook payload into RawRecords for ingestRecords. Push-ingest connectors
   * implement this; pull connectors omit it. Pure: no I/O, no secrets. The connector owns its
   * payload shape (and, for sources without native ids, synthesizes a deterministic externalId so
   * overlapping re-exports upsert idempotently); the generic ingest route stays payload-agnostic.
   * Optional ⇒ additive (existing connectors keep compiling).
   */
  decodePush?(rawBody: unknown): RawRecord[];

  /** Map a raw record to the normalized per-domain row shape. */
  normalize(raw: RawRecord): TNormalized;

  /** Deterministic strong keys — recorded now, used later for chapter-3 resolution. */
  strongKeys(raw: RawRecord): Record<string, string>;

  /** Dispatch a declared action to the source. Only ever called for an id present in `actions`. */
  execute(actionId: string, params: Record<string, unknown>, ctx: ActionContext): Promise<ActionResult>;
}
