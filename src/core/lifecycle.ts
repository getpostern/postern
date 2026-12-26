// Connection lifecycle + status — the operator's control plane over a connection's *liveness* and a
// *credential's* validity (wave 10A). Three independent verbs plus operator sync-now and an enriched
// status read:
//   - pause/resume  — stop/restart sync, keep data, reversible.
//   - revoke        — kill the account link (credential + all its connectors → 'revoked'; delete the
//                     vault secret(s)); the cached domain rows are KEPT as read-only orphaned cache,
//                     and the credential row LINGERS (deleting it would FK-cascade away connectors →
//                     domain rows, breaking verb independence). Erase (10B) destroys data separately.
//   - sync-now      — operator-initiated pull for poll/on_demand connectors (push reconciles itself).
//
// Every op is user_id-scoped: an operator only ever touches their OWN rows — a foreign/unknown id is
// a NotFoundError (→ 404), never a cross-user mutation. Each successful destructive op writes ONE
// async audit entry. No secret/token/plaintext is ever logged or returned.

import { pool } from "../db.js";
import { NotFoundError } from "./context.js";
import { QueryValidationError } from "./query.js";
import { tablesForSector, allDomainTables, type DomainTableRef } from "./schema.js";
import { dbNow, deriveFreshness, ITEM_REMOVED, pushKindOf, type Freshness } from "./freshness.js";
import { connectionWordOf, type ConnectorWordRow } from "./connection-word.js";
import type { HealthWord } from "./health-word.js";
import { reconcileFinance } from "./finance-dedup.js";
import { forgetChanges } from "../changes/forget.js";
import { withQuietTransaction } from "../changes/quiet.js";
import {
  getConnector,
  syncConnection,
  maskError,
  effectiveIntervalSec,
  intervalFloorSec,
  type SyncResult,
} from "../sync/index.js";
import { PLAID_NO_ACCOUNTS_MESSAGE, plaidHoldingsFacts, removePlaidItem, type PlaidHoldingsFact } from "../connectors/plaid.js";
import { deleteSecret } from "../secrets/store.js";
import { lockGoogleAccounts, otherGooglePath, readByBothPaths, sectorsReadBy } from "./google-accounts.js";
import { audit, type AuditTool } from "../audit/index.js";
import type { AuthContext } from "../auth/index.js";

/** A lifecycle op was rejected because the connector is in the wrong state (REST: 409). */
export class ConflictError extends Error {
  override name = "ConflictError";
  /** A stable machine code for a refusal a client answers (e.g. `read_by_both_paths`), when there is one. */
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** uuid syntax guard — a malformed id is a typed NotFoundError, never a bare pg cast error (22P02). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The bounded WAIT on an operator sync-now (mirrors fetch_live's FETCH_LIVE_WAIT_MS). */
const SYNC_NOW_WAIT_MS = 30_000;

/** The admin verbs recorded in audit_log.tool. The column is free text; the AuditTool union only
 *  enumerates the eight read/act primitives, so these widen the recorded vocabulary via a cast. */
export type AdminAuditTool =
  | "pause"
  | "resume"
  | "revoke"
  | "sync_now"
  | "disconnect"
  | "set_plaid_app"
  | "delete_plaid_app"
  | "set_sync_interval"
  | "set_exposure"
  | "clear_exposure"
  // The person's hand on what agents asked to be told (src/wake/console.ts, src/wake/origins.ts).
  | "wake_pause"
  | "wake_resume"
  | "wake_remove"
  | "wake_end_stream"
  | "set_private_origins"
  // The person states they hold a copy of the vault key (src/rest/vault-key-routes.ts).
  | "acknowledge_vault_key";

/** Fire one async audit line for an operator admin op (decision always 'allow' — loopback-trusted).
 *  Exported so the loopback REST handlers (e.g. plaid_app set/delete) reuse the ONE admin-audit shape
 *  rather than forking a second helper. */
export function auditAdmin(userId: string, tool: AdminAuditTool, args: unknown, outcome: "ok" | "error"): void {
  audit({
    userId,
    agentId: "operator",
    tool: tool as unknown as AuditTool,
    decision: "allow",
    args,
    outcome,
  });
}

/** Normalize a pg timestamp (Date | string | null) to an ISO string or null. */
function toIso(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

/** Best-effort: close a push connector's live socket on pause/revoke. Never throws (duck-typed stop). */
function bestEffortStop(provider: string, connectionId: string): void {
  try {
    const connector = getConnector(provider);
    if (connector?.policy.mode === "push") {
      (connector as { stop?: (id: string) => void }).stop?.(connectionId);
    }
  } catch {
    // best-effort only — a failed socket close must not fail the lifecycle op.
  }
}

// ── Status read ───────────────────────────────────────────────────────────────

/**
 * How this connection is RECONNECTED when its credential dies — the server-named discriminant the
 * attention banner switches on (#89 item 1, build-notes §16.1). The server names the state, the
 * client renders it (the ADR 0023 / dedup-`bankKey` discipline).
 *
 *   repaste_token     — the operator pastes a fresh token/app-password (POST /api/credentials).
 *   reauth_oauth      — re-run provider consent (GET /api/oauth/:provider/start).
 *   plaid_update_link — Plaid update-mode Link, carrying the stored token (POST /api/plaid/relink).
 *   device_push       — nothing to re-auth upstream: re-mint the webhook secret and re-point the
 *                       device (POST /api/connectors/:id/webhook).
 *   none              — this gateway can name no reconnect flow for this row (unrecognised custody
 *                       on an unregistered provider). NOT "nothing is wrong" — it is "we don't know",
 *                       so a client must fall back to the generic manage-this-connection route.
 */
export type ReconnectKind =
  | "repaste_token"
  | "reauth_oauth"
  | "plaid_update_link"
  | "device_push"
  | "none";

/**
 * Derive `reconnect_kind` from the STORED credential custody plus the connector's DECLARED transport.
 * Pure + exported so the rule is testable on its own.
 *
 * Custody alone is NOT sufficient, and that is the whole reason this is derived server-side rather
 * than mapped in the front end:
 *   - Device push is onboarded through POST /api/credentials with a sentinel secret, so its row is
 *     stamped custody `static_token` (apps/web/.../connectApi.ts). Trusting custody would tell the
 *     operator to "paste a fresh token" for a source that has no token at all. The connector's
 *     declared `push`+`webhook` transport is code truth and wins. Home Assistant is `push`+`stream`
 *     and therefore does NOT take that branch — its reconnect really is a re-pasted long-lived token.
 *   - Plaid stores custody `byo_app`, the same value a BYO OAuth app stores, so the Plaid branch must
 *     be taken BEFORE the OAuth branch. It keys on `external_item_id` (the per-Item DB fact) with the
 *     provider as the pre-exchange fallback. This is not the forbidden provider→custody map: it names
 *     the reconnect MECHANISM (update-mode Link, which only Plaid has and which we already serve at
 *     POST /api/plaid/relink), decided from this user's own rows, on the server.
 *   - `first_party` and `byo_app` deliberately collapse to ONE answer: whichever the callback stamped,
 *     the operator reconnects by re-running consent. That is why the discriminant is served instead of
 *     raw custody — it is correct either way, and does not wait on the open "is `first_party` right
 *     for a BYO-app consent?" question (#89 item 1, still open).
 */
export function reconnectKindOf(input: {
  custody: string | null;
  provider: string;
  externalItemId: string | null;
  mode: "poll" | "push" | "on_demand" | null;
  pushKind: "stream" | "webhook" | null;
}): ReconnectKind {
  // 1. Device push: the declared transport, or a correctly-stamped on-device credential.
  if ((input.mode === "push" && input.pushKind === "webhook") || input.custody === "on_device") {
    return "device_push";
  }
  // 2. Plaid, BEFORE the OAuth branch (Plaid's stored custody is 'byo_app').
  if (input.externalItemId != null || input.provider === "plaid") return "plaid_update_link";
  // 3. Any OAuth consent, however its custody was stamped.
  if (input.custody === "first_party" || input.custody === "byo_app") return "reauth_oauth";
  // 4. A pasted secret.
  if (input.custody === "static_token") return "repaste_token";
  // 5. Unknown — say so rather than guess a flow.
  return "none";
}

export interface ConnectorStatus {
  connectionId: string;
  /** The owning provider_credentials id — keys the Revoke action (#8). */
  credentialId: string;
  provider: string;
  sector: string;
  status: "active" | "paused" | "error" | "revoked";
  last_synced_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  policy_mode: "poll" | "push" | "on_demand";
  /**
   * How a push connection transports (#41, additive): from the registered connector's declared
   * `SyncPolicy.pushKind` (duck-typed fallback for undeclared push connectors); null for
   * poll/on_demand or unregistered providers. The Console's caption vocabulary hangs off this —
   * `webhook` → "Device controlled", `stream` → never that caption.
   */
  push_kind: "stream" | "webhook" | null;
  next_sync_at: string | null;
  scopes: string[];
  credential: { status: string; expires_at: string | null };
  webhook_secret_set_at: string | null;
  /**
   * The per-connection recency window in days (wave 12a) — mail connectors only; null = all-history
   * (or non-mail). Surfaces the stored connectors.sync_window_days verbatim (the runner applies the
   * 180-day default at sync time when null; this exposes the raw setting the Console edits).
   */
  sync_window_days: number | null;
  /** The per-connection poll cadence override in SECONDS (ADR 0025), stored verbatim; null = the
   *  connector's default. next_sync_at/freshness always use the EFFECTIVE (floor-clamped) value. */
  sync_interval_sec: number | null;
  /** The connector-declared cadence floor (poll only; null otherwise) — the Console builds the
   *  picker from these two, never hardcoding per-provider numbers. */
  min_interval_sec: number | null;
  /** The EFFECTIVE default cadence — policy.defaultIntervalSec FLOOR-CLAMPED (what the scheduler
   *  actually runs with no override), so the Console's "Default (…)" label can never understate
   *  reality. null for non-poll connections. */
  default_interval_sec: number | null;
  /** Count of LIVE domain rows cached for this connection (deleted_at is null) — the progress signal. */
  cached_count: number;
  /** The one server-derived freshness tuple (ADR 0023) — the Console renders THIS, never re-derives. */
  freshness: Freshness;
  /**
   * The one word for this connection's health, by the same rule describe_context serves it (src/core/connection-word.ts),
   * on the tuple above and the bank's standing; null only when it could not be derived. The Console asks the person
   * to act when it is `needs_person`.
   */
  health_word: HealthWord | null;
  /**
   * How this connection is reconnected (#89 item 1) — ALWAYS served, on every row, healthy or not:
   * it is a property of the credential's custody, never of the connection's state, so a client picks
   * the button from this one field and the freshness tuple independently. `none` = we cannot name a
   * flow (never "nothing to do"). See reconnectKindOf for why custody alone is not enough.
   */
  reconnect_kind: ReconnectKind;
}

/** The connectors⋈credential row shape the enriched status is built from. */
interface StatusRow {
  id: string;
  /** provider_credentials.item_status: a finance Item's own standing (Plaid), for the word. */
  cred_item_status?: string | null;
  credential_id: string;
  provider: string;
  sector: string;
  status: string;
  last_synced_at: unknown;
  last_error: string | null;
  last_error_at: unknown;
  /** connectors.failing_since / refused_at — read by the freshness derivation only, not served raw. */
  failing_since: unknown;
  refused_at: unknown;
  needs_person?: boolean | null;
  scopes: unknown;
  webhook_secret_set_at: unknown;
  sync_window_days: number | null;
  sync_interval_sec: number | null;
  stream_state: string | null;
  stream_error: string | null;
  stream_changed_at: unknown;
  unreadable_count?: number | null;
  cred_status: string;
  cred_expires_at: unknown;
  /** provider_credentials.custody — the reconnect_kind input (#89 item 1); read-only here. */
  cred_custody: string | null;
  /** provider_credentials.external_item_id — the per-Item Plaid fact reconnect_kind keys on. */
  cred_external_item_id: string | null;
  /** The database's clock when the row was read: freshness is judged on it, as describe_context judges. */
  db_now?: Date | string | null;
  /** connectors.activated_at (migration 0027): the calm after the person's act, read by the derivation only. */
  activated_at?: unknown;
}

/** SELECT list shared by the list + detail reads (connectors joined to their credential). */
const STATUS_SELECT = `
  select c.id, c.credential_id, c.provider, c.sector, c.status, c.last_synced_at, c.last_error,
         c.last_error_at, c.failing_since, c.refused_at, c.needs_person, c.scopes, c.webhook_secret_set_at,
         c.sync_window_days,
         c.sync_interval_sec,
         c.stream_state, c.stream_error, c.stream_changed_at, c.unreadable_count,
         pc.status as cred_status, pc.expires_at as cred_expires_at,
         pc.custody as cred_custody, pc.external_item_id as cred_external_item_id, pc.item_status as cred_item_status,
         c.activated_at, now() as db_now
    from connectors c
    join provider_credentials pc on pc.id = c.credential_id`;

/**
 * LIVE domain-row counts (deleted_at is null) for ALL of one user's connections, as
 * table → connection_id → count. The cached-count progress signal (wave 12a), re-shaped.
 *
 * ONE grouped statement per DISTINCT domain table — never one per connection × table. The old shape
 * awaited a per-connection, per-table `count(*)` serially, so the connectors surface cost
 * 1 + Σ(tables per connector) sequential round trips *every 15 seconds* (the Console polls it), and
 * every one of those counts had to heap-fetch each row just to test the tombstone (perf audit
 * `sql-1`/`sync-3`). Now the work is bounded by the REGISTRY (≤ 10 domain tables) instead of by how
 * many connections the operator owns, and migration 0017's
 * `(user_id, connection_id) where deleted_at is null` partial index serves each statement
 * index-only.
 *
 * Invariants untouched: `user_id` is parameterized and every statement is user-scoped, and the ONE
 * interpolated identifier is `DomainTableRef.table` — so the only thing that can reach SQL here is a
 * REGISTRY row, structurally, not by convention (the parameter type is the guard: a bare string is
 * not accepted). Keyed BY TABLE (not flattened to a per-connection total) so a caller sums only over
 * its connection's OWN sector's tables — the same arithmetic the per-connection loop did, so the
 * returned numbers are value-identical.
 *
 * Concurrency: `Promise.all` over a set bounded by the REGISTRY, each an index-only aggregate that
 * holds a pool connection for a fraction of the time the old serial walk did.
 */
async function cachedCountsByTable(
  userId: string,
  tables: readonly DomainTableRef[],
): Promise<Map<string, Map<string, number>>> {
  const perTable = await Promise.all(
    tables.map(async (t) => {
      const cr = await pool.query(
        `select connection_id, count(*)::int as n from "${t.table}"
          where user_id = $1 and deleted_at is null
          group by connection_id`,
        [userId],
      );
      const byConnection = new Map<string, number>();
      for (const row of cr.rows) byConnection.set(row.connection_id as string, row.n as number);
      return [t.table, byConnection] as const;
    }),
  );
  return new Map(perTable);
}

/** Map one row (+ its live cached-row count) to a ConnectorStatus, resolving policy_mode + next_sync_at. */
function toStatus(r: StatusRow, cachedCount: number): ConnectorStatus {
  const connector = getConnector(r.provider);
  const mode = connector?.policy.mode ?? "poll";
  // The ONE cadence derivation (ADR 0025): floor-clamped user override, else the connector default.
  // null for push/on_demand/unregistered — so the timer, next_sync_at, and staleness always agree.
  const intervalSec = effectiveIntervalSec(connector?.policy, r.sync_interval_sec);
  const lastSyncedAt = toIso(r.last_synced_at);
  // ONE resolved push kind, shared by the served `push_kind` field and reconnect_kind, so the two can
  // never disagree about the transport (the declared pushKind wins; pushKindOf duck-types an
  // undeclared push connector; null for poll/on_demand — the mode guard keeps a misdeclared non-push
  // pushKind from leaking through).
  const pushKind =
    connector?.policy.mode === "push" ? (connector.policy.pushKind ?? pushKindOf(connector)) : null;
  // next_sync_at is meaningful only for cadence (poll) connectors with a known interval + a prior sync.
  const nextSyncAt =
    mode === "poll" && intervalSec != null && lastSyncedAt != null
      ? new Date(new Date(lastSyncedAt).getTime() + intervalSec * 1000).toISOString()
      : null;
  const freshness = deriveFreshness({
    status: r.status,
    mode: connector?.policy.mode ?? null,
    pushKind: pushKindOf(connector),
    lastSyncedAt: lastSyncedAt,
    nextSyncAt,
    intervalSec: intervalSec ?? null,
    cachedCount,
    streamState: r.stream_state ?? null,
    streamError: r.stream_error ?? null,
    streamChangedAt: (r.stream_changed_at ?? null) as Date | string | null,
    lastError: r.last_error ?? null,
    lastErrorAt: (r.last_error_at ?? null) as Date | string | null,
    failingSince: (r.failing_since ?? null) as Date | string | null,
    refusedAt: (r.refused_at ?? null) as Date | string | null,
    needsPerson: r.needs_person ?? null,
    activatedAt: (r.activated_at ?? null) as Date | string | null,
    unreadableCount: r.unreadable_count ?? null,
    itemStatus: r.cred_item_status ?? null,
  }, dbNow(r.db_now));
  return {
    connectionId: r.id,
    credentialId: r.credential_id,
    provider: r.provider,
    sector: r.sector,
    status: r.status as ConnectorStatus["status"],
    last_synced_at: lastSyncedAt,
    last_error: r.last_error ?? null,
    last_error_at: toIso(r.last_error_at),
    policy_mode: mode,
    // #41: resolved once above and shared with reconnect_kind.
    push_kind: pushKind,
    next_sync_at: nextSyncAt,
    scopes: Array.isArray(r.scopes) ? (r.scopes as string[]) : [],
    credential: { status: r.cred_status, expires_at: toIso(r.cred_expires_at) },
    webhook_secret_set_at: toIso(r.webhook_secret_set_at),
    sync_window_days: r.sync_window_days ?? null,
    sync_interval_sec: r.sync_interval_sec ?? null,
    min_interval_sec: intervalFloorSec(connector?.policy),
    // The effective default = clamp(defaultIntervalSec, floor) — exactly effectiveIntervalSec with
    // no stored override, so the served label and the no-override scheduler can never disagree.
    default_interval_sec: effectiveIntervalSec(connector?.policy, null),
    cached_count: cachedCount,
    freshness,
    health_word: wordOf(r, freshness),
    // #89 item 1 — the stored custody + the DECLARED transport, never a provider→custody map.
    reconnect_kind: reconnectKindOf({
      custody: r.cred_custody ?? null,
      provider: r.provider,
      externalItemId: r.cred_external_item_id ?? null,
      mode: connector ? mode : null,
      pushKind,
    }),
  };
}

/** The word beside a row's tuple, by the one rule (describe_context's); null when it cannot be derived. */
function wordOf(r: StatusRow, freshness: Freshness): HealthWord | null {
  try {
    return connectionWordOf({ ...r, needs_person: r.needs_person ?? null, item_status: r.cred_item_status ?? null } as ConnectorWordRow, dbNow(r.db_now) ?? new Date(), freshness);
  } catch {
    return null;
  }
}

/** Every connector for the operator, with freshness, error reason, scopes, policy + credential status. */
export async function listConnectorsEnriched(ctx: AuthContext): Promise<ConnectorStatus[]> {
  const res = await pool.query(`${STATUS_SELECT} where c.user_id = $1 order by c.created_at desc`, [
    ctx.userId,
  ]);
  const rows = res.rows as StatusRow[];
  // Per-connector live cached-row count (the progress signal), in 1 + (DISTINCT domain tables)
  // statements rather than 1 + Σ(tables per connector): the count fan-out is bounded by the REGISTRY,
  // not by how many connections exist. Each connector still sums ONLY its own sector's tables, so the
  // numbers are identical to the per-connection loop this replaces.
  // REGISTRY rows, deduped by table name (two mail connections share one table, one finance
  // connection reaches three) — never bare strings, so nothing but a REGISTRY table can reach SQL.
  const tables = new Map<string, DomainTableRef>();
  for (const r of rows) for (const t of tablesForSector(r.sector)) tables.set(t.table, t);
  const counts = await cachedCountsByTable(ctx.userId, [...tables.values()]);
  return rows.map((r) => {
    let cachedCount = 0;
    for (const t of tablesForSector(r.sector)) cachedCount += counts.get(t.table)?.get(r.id) ?? 0;
    return toStatus(r, cachedCount);
  });
}

/** One connection's enriched status PLUS per-domain-table live-row counts (the detail-only count). */
export async function getConnectionDetail(
  ctx: AuthContext,
  connectionId: string,
): Promise<ConnectorStatus & { counts: Record<string, number>; holdings: PlaidHoldingsFact | null; shares_no_accounts: boolean }> {
  if (!UUID_RE.test(connectionId)) throw new NotFoundError(`no connection with id '${connectionId}'`);
  const res = await pool.query(`${STATUS_SELECT} where c.id = $1 and c.user_id = $2`, [
    connectionId,
    ctx.userId,
  ]);
  const row = res.rows[0] as StatusRow | undefined;
  if (!row) throw new NotFoundError(`no connection with id '${connectionId}'`);

  // A connection only ever holds rows in its OWN sector's tables; count live rows there (tombstones
  // excluded). Table names come from the frozen REGISTRY (never raw input); values are parameterized.
  // The detail read wants ONE connection, so it keeps the tight `connection_id = $1` equality (a
  // narrow range on migration 0017's (user_id, connection_id) partial index, served index-only)
  // rather than the list's grouped scan — but the sector's 1–3 statements now go out CONCURRENTLY,
  // so the drill costs one round trip instead of one per table.
  const tables = tablesForSector(row.sector);
  const perTable = await Promise.all(
    tables.map((t) =>
      pool.query(
        `select count(*)::int as n from "${t.table}" where connection_id = $1 and user_id = $2 and deleted_at is null`,
        [connectionId, ctx.userId],
      ),
    ),
  );
  const counts: Record<string, number> = {};
  let cachedCount = 0;
  perTable.forEach((cr, i) => {
    const n = cr.rows[0].n as number;
    counts[tables[i].key] = n;
    cachedCount += n;
  });
  const status = toStatus(row, cachedCount);
  // A Plaid link that lists an investment account says whether its holdings are read (plaidHoldingsFacts): the
  // Console tells the person beside the bank's controls. null for every other connection.
  const holdings = row.provider === "plaid" ? ((await plaidHoldingsFacts(ctx.userId, [connectionId])).get(connectionId) ?? null) : null;
  // The complaint is the Plaid connector's own named sentence for a link that shares no account (the runner stored
  // it as written): the Console then says that, and offers only what works for certain (disconnect; SimpleFIN).
  const sharesNoAccounts =
    row.provider === "plaid" && row.status === "error" && row.needs_person === true && row.last_error === PLAID_NO_ACCOUNTS_MESSAGE;
  return { ...status, counts, holdings, shares_no_accounts: sharesNoAccounts };
}

// ── Lifecycle verbs ─────────────────────────────────────────────────────────────

/**
 * Pause a connection (active|error|syncing → paused), so the scheduler/push re-scan drops it within
 * ~60s. Push connectors also get a best-effort stop() to close the live socket. Already-paused → 200
 * no-op; revoked → 409; unknown → 404.
 *
 * 'syncing' is a connection whose last run failed and that Postern tries again (ADR 0016, ADR 0034): the
 * failing source the person most wants to silence (when-a-source-goes-quiet.design.md, section 1.9). A run
 * in progress never writes 'syncing', and every runner write refuses to overwrite 'paused'
 * (src/sync/runner.ts), so a run that ends after the pause cannot undo it.
 */
export async function pauseConnection(
  ctx: AuthContext,
  connectionId: string,
): Promise<{ connectionId: string; status: "paused" }> {
  if (!UUID_RE.test(connectionId)) throw new NotFoundError(`no connection with id '${connectionId}'`);
  const res = await pool.query(
    `update connectors set status = 'paused'
       where id = $1 and user_id = $2 and status in ('active', 'error', 'syncing')
       returning provider`,
    [connectionId, ctx.userId],
  );
  if (!res.rows[0]) {
    // No flip — either the connector doesn't exist (for this user), is already paused, or revoked.
    const existing = await pool.query(
      `select status from connectors where id = $1 and user_id = $2`,
      [connectionId, ctx.userId],
    );
    const row = existing.rows[0];
    if (!row) throw new NotFoundError(`no connection with id '${connectionId}'`);
    if (row.status === "paused") return { connectionId, status: "paused" }; // idempotent no-op
    throw new ConflictError(`cannot pause a ${row.status} connection`);
  }
  bestEffortStop(res.rows[0].provider as string, connectionId);
  auditAdmin(ctx.userId, "pause", { connectionId }, "ok");
  return { connectionId, status: "paused" };
}

/**
 * Resume a connection — ONLY from paused (a revoked connection requires re-onboarding). The re-scan
 * picks it up within ~60s (poll + push); no proactive start. Not-paused → 409; unknown → 404.
 *
 * A Google connection whose sector the OTHER Google path also reads (one app password and Google
 * sign-in, core/google-accounts.ts) resumes only with the person's answer that they are different
 * Google accounts (`anotherAccount: true`); without it → 409 `read_by_both_paths`, nothing changed.
 */
export async function resumeConnection(
  ctx: AuthContext,
  connectionId: string,
  opts: { anotherAccount?: boolean } = {},
): Promise<{ connectionId: string; status: "active" }> {
  if (!UUID_RE.test(connectionId)) throw new NotFoundError(`no connection with id '${connectionId}'`);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const cur = await client.query(`select provider, sector from connectors where id = $1 and user_id = $2`, [
      connectionId,
      ctx.userId,
    ]);
    if (!cur.rows[0]) throw new NotFoundError(`no connection with id '${connectionId}'`);
    const provider = cur.rows[0].provider as string;
    const sector = cur.rows[0].sector as string;
    const other = otherGooglePath(provider);
    if (other != null && opts.anotherAccount !== true) {
      await lockGoogleAccounts(client, ctx.userId);
      if ((await sectorsReadBy(client, ctx.userId, other, [sector])).length > 0) {
        const st = await client.query(`select status from connectors where id = $1`, [connectionId]);
        if (st.rows[0]?.status === "paused") {
          throw new ConflictError(readByBothPaths(provider as "gmail" | "google", sector), "read_by_both_paths");
        }
      }
    }
    // `activated_at`: the person's act (migration 0027), at the moment of this write. The freshness derivation
    // stays calm from it until its first run after it ends (src/core/freshness.ts), so a resume is never told
    // as a fault.
    const res = await client.query(
      `update connectors set status = 'active', activated_at = clock_timestamp()
         where id = $1 and user_id = $2 and status = 'paused'
         returning id`,
      [connectionId, ctx.userId],
    );
    if (!res.rows[0]) {
      const existing = await client.query(`select status from connectors where id = $1 and user_id = $2`, [
        connectionId,
        ctx.userId,
      ]);
      throw new ConflictError(`cannot resume a ${existing.rows[0]?.status} connection (resume only from paused)`);
    }
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  auditAdmin(ctx.userId, "resume", { connectionId }, "ok");
  return { connectionId, status: "active" };
}

/**
 * Revoke a credential — kill the account link. In one transaction: flip the credential AND all its
 * connectors to 'revoked' and null the credential's vault refs (so the secrets can be deleted without
 * violating the FK); after commit, best-effort stop() each push connector and deleteSecret each ref.
 * KEEPS the cached domain rows (read-only orphaned cache) and the credential row itself (deleting it
 * would FK-cascade connectors → domain rows). Unknown/foreign id → 404.
 */
export async function revokeCredential(
  ctx: AuthContext,
  credentialId: string,
): Promise<{ credentialId: string; provider: string; revokedConnectors: string[]; secretsDeleted: number }> {
  if (!UUID_RE.test(credentialId)) throw new NotFoundError(`no credential with id '${credentialId}'`);

  const client = await pool.connect();
  let provider: string;
  let refs: string[];
  let revokedRows: Array<{ id: string; provider: string }>;
  try {
    await client.query("begin");
    const credRes = await client.query(
      `select provider, secret_ref, refresh_ref, client_app_ref
         from provider_credentials where id = $1 and user_id = $2 for update`,
      [credentialId, ctx.userId],
    );
    const cred = credRes.rows[0];
    if (!cred) {
      await client.query("rollback");
      throw new NotFoundError(`no credential with id '${credentialId}'`);
    }
    provider = cred.provider as string;
    // Distinct, non-null refs — the secrets this credential owns (access / refresh / byo client app).
    refs = [
      ...new Set(
        [cred.secret_ref, cred.refresh_ref, cred.client_app_ref].filter(
          (r): r is string => typeof r === "string" && r.length > 0,
        ),
      ),
    ];
    // Revoke the credential + null its refs (so deleteSecret won't trip the secrets FK), keep the row.
    await client.query(
      `update provider_credentials
         set status = 'revoked', secret_ref = null, refresh_ref = null, client_app_ref = null
       where id = $1 and user_id = $2`,
      [credentialId, ctx.userId],
    );
    // Revoke every connector on this credential; capture ids/providers for the response + stop().
    const connRes = await client.query(
      `update connectors set status = 'revoked' where credential_id = $1 and user_id = $2
         returning id, provider`,
      [credentialId, ctx.userId],
    );
    revokedRows = connRes.rows.map((r) => ({ id: r.id as string, provider: r.provider as string }));
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  // Post-commit side-effects: close live sockets, delete the vault secret(s). Both best-effort —
  // deleteSecret is idempotent and the credential no longer references the secrets after commit.
  for (const c of revokedRows) bestEffortStop(c.provider, c.id);
  let secretsDeleted = 0;
  for (const ref of refs) {
    try {
      await deleteSecret(ref);
      secretsDeleted++;
    } catch {
      // best-effort: the credential is already revoked + its refs nulled (the token is functionally
      // dead), so a failed delete only leaves an orphaned, now-unreferenced encrypted blob — never
      // block the revoke response or skip the audit line over it (the blob still needs the master key).
    }
  }

  // Cross-provider finance dedup (#34b): a revoked finance credential removes a provider from the
  // overlap, so re-reconcile — a group that fell below 2 providers DROPS its synthetic and the sole
  // survivor un-shadows immediately. Best-effort: never fail the revoke over a reconcile hiccup.
  if (provider === "plaid" || provider === "simplefin") {
    try {
      await reconcileFinance(ctx.userId);
    } catch {
      // best-effort — the survivor still auto-un-shadows via the shadowed_by_id FK on the next sync.
    }
  }

  auditAdmin(ctx.userId, "revoke", { credentialId }, "ok");
  return { credentialId, provider, revokedConnectors: revokedRows.map((r) => r.id), secretsDeleted };
}

export interface SyncNowResult {
  connectionId: string;
  provider: string;
  mode: "poll" | "on_demand" | "push";
  ran: boolean;
  ok?: boolean;
  upserted?: number;
  deleted?: number;
  timed_out?: boolean;
  error?: string;
  note?: string;
  /** Push-stream transport truth (#39): connected | retrying | down (absent for non-stream connections). */
  stream_state?: string;
  /** When the stream entered its current state (stream_changed_at). */
  stream_since?: string | null;
}

/**
 * Operator sync-now for ONE connection. poll/on_demand → run syncConnection with a 30s bounded WAIT
 * (the syncs continue in the background past the bound, like fetch_live) and return its result.
 * push → no manual pull, but the answer is HONEST (#39): a live stream (or a webhook connection)
 * reports ok:true with the stream fields; a retrying/down stream reports ok:false + the masked
 * stream_error — no active probe (the retry loop already probes every ≤60s; the row IS the freshest
 * truth). revoked → 409; unknown → 404.
 */
export async function syncNowConnection(ctx: AuthContext, connectionId: string): Promise<SyncNowResult> {
  if (!UUID_RE.test(connectionId)) throw new NotFoundError(`no connection with id '${connectionId}'`);
  const res = await pool.query(
    `select provider, sector, status, stream_state, stream_error, stream_changed_at
       from connectors where id = $1 and user_id = $2`,
    [connectionId, ctx.userId],
  );
  const row = res.rows[0];
  if (!row) throw new NotFoundError(`no connection with id '${connectionId}'`);
  const provider = row.provider as string;
  if (row.status === "revoked") throw new ConflictError("cannot sync a revoked connection");
  // A paused Google connection held because the other Google path reads its sector: a manual pull
  // would read that sector twice, which only the person's answer on resume allows.
  const other = otherGooglePath(provider);
  if (other != null && row.status === "paused") {
    const sector = row.sector as string;
    if ((await sectorsReadBy(pool, ctx.userId, other, [sector])).length > 0) {
      throw new ConflictError(readByBothPaths(provider as "gmail" | "google", sector), "read_by_both_paths");
    }
  }

  const connector = getConnector(provider);
  const mode = connector?.policy.mode ?? "poll";

  if (mode === "push") {
    const streamState = (row.stream_state ?? null) as string | null;
    const streamSince = toIso(row.stream_changed_at);
    if (streamState === "retrying" || streamState === "down") {
      auditAdmin(ctx.userId, "sync_now", { connectionId }, "error");
      return {
        connectionId,
        provider,
        mode,
        ran: false,
        ok: false,
        error: row.stream_error ? maskError(row.stream_error as string) : `push stream ${streamState}`,
        stream_state: streamState,
        stream_since: streamSince,
        note: "push stream not connected — Postern keeps trying; the connection's health says whether you must act",
      };
    }
    auditAdmin(ctx.userId, "sync_now", { connectionId }, "ok");
    return {
      connectionId,
      provider,
      mode,
      ran: false,
      ok: true,
      ...(streamState != null ? { stream_state: streamState, stream_since: streamSince } : {}),
      note: "event-driven connector; no manual pull",
    };
  }

  // poll / on_demand: a bounded wait on syncConnection (which never throws — returns a SyncResult).
  let timer: NodeJS.Timeout | undefined;
  const running = syncConnection(connectionId);
  const wait = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), SYNC_NOW_WAIT_MS);
  });
  const raced = await Promise.race([running, wait]);
  if (timer) clearTimeout(timer);

  if (raced === "timeout") {
    void running.catch(() => {}); // background sync continues; never an unhandled rejection
    auditAdmin(ctx.userId, "sync_now", { connectionId }, "error");
    return { connectionId, provider, mode, ran: true, timed_out: true, note: "sync still running" };
  }

  const result = raced as SyncResult;
  auditAdmin(ctx.userId, "sync_now", { connectionId }, result.ok ? "ok" : "error");
  return {
    connectionId,
    provider,
    mode,
    ran: true,
    ok: result.ok,
    upserted: result.upserted,
    deleted: result.deleted,
    ...(result.ok ? {} : { error: result.error ? maskError(result.error) : result.error }),
  };
}

export interface DisconnectResult {
  connectionId: string;
  /** Per backing-table deleted row counts (non-zero only, like erase). */
  deleted: Record<string, number>;
  /** True ONLY when this was the credential's LAST connector (credential + vault secret removed). */
  credentialRemoved: boolean;
  /**
   * A Plaid bank: whether Plaid confirmed that its link is gone (now, or at an earlier erase). False only
   * when the caller chose `removeEvenIfStillLinked`, or Postern held no token to ask with. null for every
   * other provider.
   */
  plaid: { unlinked: boolean } | null;
}

/** The refusal code of a Plaid disconnect whose unlink Plaid did not confirm (REST: 409, nothing removed). */
export const PLAID_NOT_UNLINKED = "plaid_not_unlinked";

/**
 * Disconnect a connection — the clean-slate, connectionId-scoped HARD remove (#18). NOT a tombstone:
 * an intentional operator delete, like erase (ADR 0012). Order:
 *   1. uuid-shape + ownership: the connector must be THIS user's, else NotFoundError (404) — no
 *      cross-user reach, no existence oracle (mirrors erase.ts).
 *   2. confirm token: a fat-finger guard (must echo the connectionId — the SAME convention erase uses
 *      for scope 'connection'), NOT auth — a mismatch is a QueryValidationError (400) BEFORE any read
 *      or delete. Reaching this loopback path already implies operator trust.
 *   3. best-effort stop() the live connector (close a push socket so it doesn't linger).
 *   3a. a Plaid bank: ask Plaid to remove the Item. When Plaid does not confirm, NOTHING is removed and
 *      a ConflictError (409, PLAID_NOT_UNLINKED) says so, unless the caller passed
 *      `removeEvenIfStillLinked` — the person's deliberate choice to remove it here anyway. Deleting the
 *      token is what would leave a live, billed Item that Postern could never reach again
 *      (after-an-erase-a-bank-is-told-truly.md, Disconnect).
 *   4. delete every domain row for the connection (per frozen REGISTRY table; counted, like erase).
 *   5. delete the connectors row.
 *   6. if this was the credential's LAST connector, delete the provider_credentials row AND its vault
 *      secret(s) — best-effort + guarded, so vault bookkeeping can never throw past the delete.
 * Returns the per-table delete counts + whether the shared credential was removed. One async audit.
 */
export async function disconnectConnection(
  ctx: AuthContext,
  connectionId: string,
  opts: { confirmToken?: string; removeEvenIfStillLinked?: boolean } = {},
): Promise<DisconnectResult> {
  if (!UUID_RE.test(connectionId)) throw new NotFoundError(`no connection with id '${connectionId}'`);

  // Fat-finger guard FIRST (before any read/delete): the operator must echo the connectionId. This is
  // the SAME confirm convention erase uses for scope 'connection' (mint + echo); it is NOT authz —
  // loopback is the only authz. A bad/absent token is a 400 with ZERO rows touched.
  if (opts.confirmToken !== connectionId) {
    throw new QueryValidationError("confirmation token does not match the connection");
  }

  // Ownership — the connection must belong to ctx.userId, else 404 (no cross-user delete / no oracle).
  const owns = await pool.query(
    `select credential_id, provider, sector from connectors where id = $1 and user_id = $2`,
    [connectionId, ctx.userId],
  );
  const row = owns.rows[0];
  if (!row) throw new NotFoundError(`no connection with id '${connectionId}'`);
  const credentialId = row.credential_id as string;
  const provider = row.provider as string;
  const sector = row.sector as string;

  // Close a live push socket (e.g. HA WS) so it doesn't linger past the row's deletion. Never throws.
  bestEffortStop(provider, connectionId);

  // Plaid OUT-bound /item/remove BEFORE dropping rows (wave 13): invalidate the token + STOP the paid
  // Production monthly Transactions subscription — deleting local rows alone leaves a billable zombie
  // Item. The bank leaves Postern only once Plaid confirmed (or the person chose to remove it anyway):
  // the token deleted below is the only handle on a live Item. An Item an erase already removed is not
  // asked again; a credential with no token cannot be asked, so nothing waits on it. NOT an agent action.
  let plaid: DisconnectResult["plaid"] = null;
  // The link was gone before this disconnect (an erase removed it): the audit line says so, not "unlinked now".
  let plaidAlready = false;
  if (provider === "plaid") {
    const credForRemove = await pool.query(
      `select secret_ref, item_status from provider_credentials where id = $1 and user_id = $2`,
      [credentialId, ctx.userId],
    );
    const cred = credForRemove.rows[0] as { secret_ref: string | null; item_status: string | null } | undefined;
    const ref = cred?.secret_ref ?? null;
    plaidAlready = cred?.item_status === ITEM_REMOVED;
    const unlinked = plaidAlready || (ref != null && (await removePlaidItem(ref, ctx.userId)));
    if (!unlinked && ref != null && opts.removeEvenIfStillLinked !== true) {
      auditAdmin(ctx.userId, "disconnect", { connectionId, sector, plaidUnlinked: false }, "error");
      throw new ConflictError(
        "Plaid did not confirm the unlink, so nothing was removed. Try again, or remove it here anyway (removeEvenIfStillLinked).",
        PLAID_NOT_UNLINKED,
      );
    }
    plaid = { unlinked };
  }

  // Delete every domain row for THIS connection (live + tombstoned), counted per backing table. Only
  // frozen REGISTRY table names ever reach SQL; all values are parameterized. The connectors → domain
  // FK is ON DELETE CASCADE, but we delete explicitly first for an accurate count.
  //
  // The record of changes (ADR 0042): each delete runs in its own short transaction with the record
  // silenced, so neither the delete nor the `shadowed_by_id … on delete set null` it fires on merged
  // finance rows records anything; the entries about this connection go right after (and the connector
  // delete below cascades whatever a racing sync wrote since).
  const deleted: Record<string, number> = {};
  for (const t of allDomainTables()) {
    const res = await withQuietTransaction(pool, (c) =>
      c.query(`delete from "${t.table}" where connection_id = $1 and user_id = $2`, [connectionId, ctx.userId]),
    );
    const n = res.rowCount ?? 0;
    if (n > 0) deleted[t.table] = n;
  }
  await forgetChanges(pool, ctx.userId, { kind: "connection", connectionId, sector });

  // Delete the connector row itself (user-scoped).
  await pool.query(`delete from connectors where id = $1 and user_id = $2`, [connectionId, ctx.userId]);

  // Shared-credential rule: remove the credential (+ its vault secret(s)) ONLY when this was its last
  // connector. The count is taken AFTER the connector delete, so a concurrent sibling-disconnect is
  // observed; a credential is removed only when ZERO connectors remain → a LIVE sibling can never be
  // FK-cascaded away (deleting the credential cascades connectors, but there are none left to cascade).
  let credentialRemoved = false;
  const siblings = await pool.query(
    `select count(*)::int as n from connectors where credential_id = $1 and id <> $2`,
    [credentialId, connectionId],
  );
  if ((siblings.rows[0]?.n ?? 0) === 0) {
    // Read the refs BEFORE deleting the credential row; delete the row (which drops the secrets FK
    // reference) and only THEN deleteSecret each ref — so a failed vault delete leaves at most an
    // orphaned, now-unreferenced encrypted blob, never a half-deleted credential or a leaked secret.
    const credRes = await pool.query(
      `select secret_ref, refresh_ref, client_app_ref from provider_credentials where id = $1 and user_id = $2`,
      [credentialId, ctx.userId],
    );
    const cred = credRes.rows[0];
    await pool.query(`delete from provider_credentials where id = $1 and user_id = $2`, [
      credentialId,
      ctx.userId,
    ]);
    credentialRemoved = true;
    if (cred) {
      const refs = [
        ...new Set(
          [cred.secret_ref, cred.refresh_ref, cred.client_app_ref].filter(
            (r): r is string => typeof r === "string" && r.length > 0,
          ),
        ),
      ];
      for (const ref of refs) {
        try {
          await deleteSecret(ref);
        } catch {
          // best-effort: the credential row is already gone, so a failed delete only leaves an
          // orphaned, unreferenced encrypted blob (still useless without the master key) — never
          // block the disconnect or leave a half state over vault bookkeeping.
        }
      }
    }
  }

  // Cross-provider finance dedup (#34b): this connection's rows were just HARD-removed, so re-reconcile
  // — a dedup group that fell below 2 providers DROPS its synthetic and the sole survivor un-shadows and
  // serves IMMEDIATELY (no waiting for a sync), a still-2+ group RECOMPUTES. Best-effort (the survivor
  // also auto-un-shadows via the shadowed_by_id FK if the dropped synthetic lived on this connection).
  if (sector === "finance") {
    try {
      await reconcileFinance(ctx.userId, { quiet: true });
    } catch {
      // best-effort — never fail the disconnect over a reconcile hiccup.
    }
  }

  auditAdmin(
    ctx.userId,
    "disconnect",
    { connectionId, sector, ...(plaid ? { plaidUnlinked: plaid.unlinked && !plaidAlready, plaidAlreadyUnlinked: plaidAlready } : {}) },
    "ok",
  );
  return { connectionId, deleted, credentialRemoved, plaid };
}

// ── Sync window (wave 12a) ───────────────────────────────────────────────────────

/** Inclusive bounds on a recency window in days: a week … ~100 years ("All history" = a large value). */
export const MIN_SYNC_WINDOW_DAYS = 7;
export const MAX_SYNC_WINDOW_DAYS = 36500;

/**
 * Set a connection's recency window (wave 12a) — `days` is an integer in [7, 36500], or null to
 * clear the override. Persists connectors.sync_window_days (the runner reads it at the next sync and
 * threads it into SyncContext.windowDays; a mail connection with null falls back to the 180-day code
 * default — all-history is an explicit large `days`, e.g. 36500, never null; non-mail ignores it).
 * Non-destructive (shrink keeps already-cached older rows; grow widens the next delta). User-scoped:
 * an unknown/foreign id → NotFoundError (404); a bad value → QueryValidationError (400) BEFORE any write.
 *
 * A window change ALSO clears the delta cursor (`cursor = null`): the stored Graph deltaLink encodes the
 * OLD narrow filter, so without this reset GROWING the window would be a silent no-op (the next delta
 * keeps the old narrow range). Clearing the cursor makes the next sync issue a FRESH windowed delta with
 * the new filter — grow backfills the wider range, shrink re-pulls the narrower range — both reconcile via
 * the idempotent upsert. The cursor reset deletes NO domain rows, so shrink KEEPS already-cached older rows.
 * The one exception: a connector that says its cursor survives (Connector.keepsCursorOnWindowChange — the
 * IMAP mail connectors, which compare the window themselves and keep their watch line in the cursor).
 */
export async function setSyncWindow(
  ctx: AuthContext,
  connectionId: string,
  days: number | null,
): Promise<{ connectionId: string; sync_window_days: number | null }> {
  if (!UUID_RE.test(connectionId)) throw new NotFoundError(`no connection with id '${connectionId}'`);
  if (days !== null) {
    if (
      typeof days !== "number" ||
      !Number.isInteger(days) ||
      days < MIN_SYNC_WINDOW_DAYS ||
      days > MAX_SYNC_WINDOW_DAYS
    ) {
      throw new QueryValidationError(
        `days must be an integer between ${MIN_SYNC_WINDOW_DAYS} and ${MAX_SYNC_WINDOW_DAYS}, or null`,
      );
    }
  }
  // The record of changes (ADR 0042): a connector may keep its cursor across the change, when it notices
  // the change itself and the cursor holds what tells loaded history from news (the IMAP watch line).
  // Asked per cursor, so a cursor written before that build is still cleared. A sync that writes its
  // cursor between the read and the update is safe either way: a kept cursor still names its window, and
  // a cleared one only reads the window again.
  const cur = await pool.query(`select provider, sector, cursor from connectors where id = $1 and user_id = $2`, [
    connectionId,
    ctx.userId,
  ]);
  const row = cur.rows[0] as { provider: string; sector: string; cursor: string | null } | undefined;
  if (!row) throw new NotFoundError(`no connection with id '${connectionId}'`);
  const keep = row.cursor != null && getConnector(row.provider)?.keepsCursorOnWindowChange?.(row.cursor, row.sector) === true;
  const res = await pool.query(
    `update connectors set sync_window_days = $3, cursor = case when $4::boolean then cursor end
      where id = $1 and user_id = $2 returning id`,
    [connectionId, ctx.userId, days, keep],
  );
  if (!res.rows[0]) throw new NotFoundError(`no connection with id '${connectionId}'`);
  return { connectionId, sync_window_days: days };
}

// ── Sync cadence (ADR 0025) ─────────────────────────────────────────────────────

/** Anti-typo upper bound on a cadence override: long cadences are legitimate (the freshness grammar
 *  recalibrates), but nothing sane exceeds 14 days. Also hard-required, not just hygiene: Node's
 *  setTimeout/setInterval overflow past 2^31−1 ms (~24.8 days) and fire every ~1ms, so the API bound
 *  must sit comfortably below that ceiling (the scheduler carries its own belt-clamp for
 *  hand-edited rows). */
export const MAX_SYNC_INTERVAL_SEC = 14 * 24 * 3600;

/**
 * Set a connection's poll cadence override (ADR 0025) — `intervalSec` is an integer in
 * [connector floor, 14 days], or null to reset to the connector's default. POLL connections only
 * (push/webhook/on_demand cadence is not ours to control → ConflictError, 409). Below-floor
 * explicit input is REJECTED with a typed 400 naming the field and the floor — never silently
 * clamped (#1/#2 discipline); the scheduler's read-time clamp guards hand-edited rows separately.
 * The scheduler's ~60s re-scan picks the change up without a restart (reschedule-on-drift);
 * next_sync_at + freshness recalibrate immediately via the shared effectiveIntervalSec. Audited.
 */
export async function setSyncInterval(
  ctx: AuthContext,
  connectionId: string,
  intervalSec: number | null,
): Promise<void> {
  if (!UUID_RE.test(connectionId)) throw new NotFoundError(`no connection with id '${connectionId}'`);
  const res = await pool.query(`select provider from connectors where id = $1 and user_id = $2`, [
    connectionId,
    ctx.userId,
  ]);
  const row = res.rows[0];
  if (!row) throw new NotFoundError(`no connection with id '${connectionId}'`);

  const connector = getConnector(row.provider as string);
  if (connector?.policy.mode !== "poll") {
    throw new ConflictError("cadence applies only to poll connections");
  }

  if (intervalSec !== null) {
    const floor = intervalFloorSec(connector.policy) ?? 1;
    if (typeof intervalSec !== "number" || !Number.isInteger(intervalSec) || intervalSec < floor) {
      throw new QueryValidationError(
        `interval_sec must be an integer ≥ ${floor} (the ${row.provider} floor), or null to reset to the default`,
      );
    }
    if (intervalSec > MAX_SYNC_INTERVAL_SEC) {
      throw new QueryValidationError(
        `interval_sec must be ≤ ${MAX_SYNC_INTERVAL_SEC} (14 days), or null to reset to the default`,
      );
    }
  }

  await pool.query(`update connectors set sync_interval_sec = $3 where id = $1 and user_id = $2`, [
    connectionId,
    ctx.userId,
    intervalSec,
  ]);
  auditAdmin(ctx.userId, "set_sync_interval", { connectionId, intervalSec }, "ok");
}
