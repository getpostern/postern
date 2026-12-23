// One connector row → its freshness tuple and its one health word, the same way for every reader (ADR 0047
// decision 1): describe_context serves the word beside the tuple, and the check (src/wake/health-check.ts) records
// it. Both call this module, so the word an agent is told is the word it can read.
//
// The tuple is derived here with the connector's registered policy (mode, push kind, the one cadence derivation),
// exactly as describe_context derives it. The check never counts cached rows: that count only tells `syncing` from
// `never_synced` for a connection never heard from, and both are calm, so the word is the same either way.

import { getConnector, effectiveIntervalSec } from "../sync/index.js";
import { deriveFreshness, pushKindOf, type Freshness } from "./freshness.js";
import { healthWordOfRow, type HealthWord, type WordRow } from "./health-word.js";

/** The connector columns the tuple and the word read. */
export interface ConnectorWordRow {
  provider: string;
  status: string;
  last_synced_at: unknown;
  last_error: string | null;
  last_error_at: unknown;
  failing_since: unknown;
  refused_at: unknown;
  /** connectors.needs_person (migration 0026): the failure's classification says a human must act. */
  needs_person?: boolean | null;
  sync_interval_sec: number | null;
  stream_state: string | null;
  stream_error: string | null;
  stream_changed_at: unknown;
  unreadable_count?: number | null;
  /** connectors.activated_at (migration 0027): the person's last act that made it deliver again. */
  activated_at?: unknown;
  /** provider_credentials.item_status: a finance Item's own health (Plaid). */
  item_status?: string | null;
}

const at = (v: unknown): Date | string | null => (v == null ? null : (v as Date | string));
const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

/** The registered policy facts of a row's provider. */
function policyOf(row: ConnectorWordRow): Pick<WordRow, "mode" | "pushKind" | "intervalSec"> {
  const connector = getConnector(row.provider);
  return {
    mode: connector?.policy.mode ?? null,
    pushKind: pushKindOf(connector),
    intervalSec: effectiveIntervalSec(connector?.policy, row.sync_interval_sec),
  };
}

/** The freshness tuple of a row on `now` (the database's clock). `cachedCount`: only for a row never heard from. */
export function tupleOfRow(row: ConnectorWordRow, now: Date, cachedCount: number | null = 0): Freshness {
  const { mode, pushKind, intervalSec } = policyOf(row);
  const lastSyncedAt = iso(row.last_synced_at);
  const nextSyncAt =
    mode === "poll" && intervalSec != null && lastSyncedAt != null ? new Date(new Date(lastSyncedAt).getTime() + intervalSec * 1000).toISOString() : null;
  return deriveFreshness(
    {
      status: row.status,
      mode,
      pushKind,
      lastSyncedAt,
      nextSyncAt,
      intervalSec,
      cachedCount,
      streamState: row.stream_state ?? null,
      streamError: row.stream_error ?? null,
      streamChangedAt: at(row.stream_changed_at),
      lastError: row.last_error ?? null,
      lastErrorAt: at(row.last_error_at),
      failingSince: at(row.failing_since),
      refusedAt: at(row.refused_at),
      needsPerson: row.needs_person ?? null,
      unreadableCount: row.unreadable_count ?? null,
    },
    now,
  );
}

/** The one word of a row on `now`, from its tuple (derived here when not given). */
export function connectionWordOf(row: ConnectorWordRow, now: Date, tuple: Freshness = tupleOfRow(row, now)): HealthWord {
  return healthWordOfRow(
    {
      provider: row.provider,
      status: row.status,
      ...policyOf(row),
      lastSyncedAt: at(row.last_synced_at),
      lastErrorAt: at(row.last_error_at),
      activatedAt: at(row.activated_at),
      itemStatus: row.item_status ?? null,
    },
    tuple,
    now,
  );
}
