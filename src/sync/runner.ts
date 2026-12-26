// The generic sync engine. One code path for every sector: load a connector's connection,
// resolve its token from the vault, stream raw records through normalize(), idempotently upsert
// them into the domain table, and advance the cursor. No per-sector logic.
//
// Deletions (ADR 0004): a RawRecord with deleted:true takes a dedicated tombstone UPDATE — never
// the upsert — stamping deleted_at and leaving normalized columns + raw untouched. Live upserts
// always write deleted_at = null, so the last writer of a live record resurrects.

import type { Connector, RawRecord, SyncContext } from "../connectors/types.js";
import { REGISTRY } from "../core/schema.js";
import { reconcileFinance } from "../core/finance-dedup.js";
import { pool } from "../db.js";
import { resolveAccessToken } from "../oauth/refresh.js";
import { classifySyncError, explainSyncError, type SyncErrorClass } from "./retryability.js";
import { recordedMessage } from "./recorded.js";
import { getConnector } from "./registry.js";
import { finishFullRead, startFullRead } from "../changes/first-load.js";
import { claimRefusal, declaresAppeared, registryEntryOf, writeClaimed, type ClaimWriter } from "../changes/claim.js";
import { rowStamp } from "./fence.js";

/**
 * Cross-provider finance dedup (#34b) — the final, awaited step of a finance sync/ingest, OFF the
 * response hot path. BEST-EFFORT: a reconcile hiccup must never flip a connection to 'error' after a
 * SUCCESSFUL sync (the data is fine; only the synthetic-union is momentarily stale until the next run).
 */
async function reconcileFinanceBestEffort(sector: string, userId: string): Promise<void> {
  if (sector !== "finance") return;
  try {
    await reconcileFinance(userId);
  } catch {
    // swallow — sync already succeeded; dedup converges on the next sync/ingest.
  }
}

export interface SyncResult {
  connectionId: string;
  provider: string;
  ok: boolean;
  upserted: number;
  /** Rows tombstoned this run (deletion records applied; no-op deletions NOT counted). */
  deleted: number;
  newCursor: string | null;
  error?: string; // set when ok === false; syncConnection NEVER throws (scheduler-safe)
  /**
   * Set only when ok === false AND the failure was a THROW the classifier saw (#99): how the final
   * attempt was classified. Absent on the two non-throwing early returns ('unknown connection', 'no
   * connector registered'), which never reach the retry loop.
   */
  errorClass?: SyncErrorClass;
  /** Set when ok === true but the connector could not read all of it (SyncContext.unfinished, masked). */
  unfinished?: string;
  /** Set when ok === true but what the source shares needs the person first (SyncContext.needsPerson, masked). */
  needsPerson?: string;
  /** Set when ok === true and the connector holds entries it could not read (SyncContext.unreadable). */
  unreadable?: number;
}

/** Quote a SQL identifier (double-quote, escape embedded quotes). */
function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

// The two conflict keys never appear in the UPDATE SET clause.
const CONFLICT_KEYS = ["connection_id", "source_object_id"] as const;

// Unbounded mail connectors (envelope-only cache; ADR 0001). Only these get a recency window
// (wave 12a): ctx.windowDays = connectors.sync_window_days ?? MAIL_DEFAULT_WINDOW_DAYS. Every other
// connector caches its whole (bounded) surface, so windowDays stays null/ignored.
const MAIL_PROVIDERS = new Set(["microsoft", "gmail", "apple"]);

// The code default applied when a mail connector's sync_window_days is null (no migration backfill):
// existing + new mail connections sync the most-recent 6 months. All-history is an explicit LARGE
// value (setSyncWindow caps at 36500), never null — null always means "use this default" (#138
// reconcile: the old "null = all-history opt-in" claim here contradicted resolveWindowDays).
const MAIL_DEFAULT_WINDOW_DAYS = 180;

/**
 * Resolve the recency window (in days) for one connection from its provider + SECTOR + stored
 * sync_window_days. The ADR-0017 recency window is a MAIL-sector concept: only a mail-sector
 * connection of a mail (unbounded) provider gets one — the stored value, or the 180-day default when
 * null. A calendar/contacts connection of the SAME provider (microsoft fans out, ADR 0006) and every
 * non-mail provider get null (no window — they cache their full bounded surface). Exported for the
 * runner's unit test.
 */
export function resolveWindowDays(
  provider: string,
  sector: string,
  syncWindowDays: number | null,
): number | null {
  if (sector !== "mail") return null;
  if (!MAIL_PROVIDERS.has(provider)) return null;
  return syncWindowDays ?? MAIL_DEFAULT_WINDOW_DAYS;
}

/**
 * Find the REGISTRY entry whose `object` === objectType AND whose key's sector-prefix === sector.
 * Returns { key, table, fields }. Throws (fail-closed) if no match — never guess a table.
 *
 * Object-agnostic and pure (no Connector dependency) so the runner can route PER RECORD: a
 * multi-object connector (SimpleFIN → account + transaction) resolves the destination table for
 * each record from `rec.object`, falling back to `connector.objectType` when the record sets none.
 */
export function tableForObject(
  sector: string,
  objectType: string,
): { key: string; table: string; fields: string[] } {
  for (const [key, entry] of Object.entries(REGISTRY)) {
    if (entry.object !== objectType) continue;
    // Sector prefix: dotted keys ("finance.transaction") -> "finance"; bare keys ("home") -> "home".
    const keySector = key.includes(".") ? key.slice(0, key.indexOf(".")) : key;
    if (keySector === sector) {
      return { key, table: entry.table, fields: Object.keys(entry.fields) };
    }
  }
  throw new Error(`no REGISTRY table for { sector: '${sector}', object: '${objectType}' }`);
}

/**
 * The ingest buffers currently OPEN for a connection (perf-ingest-batching, review blocker B1).
 * Keyed by connection because that is the scope everything downstream of a buffer cares about, and
 * because two runs of the same connection can legitimately overlap (sync-now racing the scheduler) —
 * a Set, so the second never hides the first.
 */
const openIngestBuffers = new Map<string, Set<IngestBatcher>>();

/** Track one open buffer for the life of an ingest run. */
function openIngestBuffer(connectionId: string, batcher: IngestBatcher): void {
  const open = openIngestBuffers.get(connectionId) ?? new Set<IngestBatcher>();
  open.add(batcher);
  openIngestBuffers.set(connectionId, open);
}

/** Stop tracking one buffer; drop the connection's entry when the last run finishes. */
function closeIngestBuffer(connectionId: string, batcher: IngestBatcher): void {
  const open = openIngestBuffers.get(connectionId);
  if (!open) return;
  open.delete(batcher);
  if (open.size === 0) openIngestBuffers.delete(connectionId);
}

/**
 * Make this connection's accepted-but-buffered records DURABLE before something reads the table it
 * writes to. Exported because it is a property other write paths may need, but the caller that
 * matters today is reconcileObjectSnapshot — see the note on its fence. A no-op when no ingest run
 * is open (every non-sync call site: disconnect, revoke, erase).
 */
export async function flushPendingIngest(connectionId: string): Promise<void> {
  const open = openIngestBuffers.get(connectionId);
  if (!open || open.size === 0) return;
  for (const batcher of [...open]) await batcher.flush();
}

/**
 * Generic snapshot-tombstone reconcile (finance-holding, #36) — HA's proven connection-scoped fence
 * semantics, generalized for any snapshot-complete object (both finance providers deliver the FULL
 * holdings set every sync). Tombstones (ADR 0004) every row of the object's REGISTRY-resolved table
 * that the fresh snapshot no longer contains: `connection_id = $1 AND deleted_at is null AND
 * ingested_at < startedAt AND source_object_id ∉ liveSourceIds AND source_object_id not like
 * 'union:%'`. The `ingested_at < startedAt` fence protects rows upserted DURING this sync (they carry
 * ingested_at >= startedAt and survive) and only those, when `startedAt` comes from sweepFence()
 * (src/sync/fence.ts: a plain `new Date()` can tie with an earlier run's row of the same
 * millisecond); an already-tombstoned row keeps its original deleted_at; a
 * later live upsert resurrects (the runner's upsert always writes deleted_at = null). `union:%` is
 * the ENGINE's reserved soid namespace (finance-dedup synthetics) — engine-owned rows are never
 * source-reported, so they MUST be invisible to the sweep (review fold, spec finance-holding: without
 * the exclusion the anchor connection's next sync tombstones the dedup winner, and the zombie's
 * unique(connection_id, source_object_id) key then collides with the next reconcile's create —
 * freezing all finance dedup). Returns the tombstoned count (synthetics never included).
 *
 * Callers MUST invoke this only after a COMPLETE enumeration — NEVER after a skipped/failed fetch —
 * so a transient miss can never mass-tombstone real rows (the connector's responsibility, mirroring
 * HA's zero-state skip). Table resolved via the REGISTRY ONLY (tableForObject throws on an unknown
 * pair — never string-built from input); both values parameterized (the SQL-safety invariant holds).
 *
 * Optional `window` (outlook-calendar-contacts, #26a): scope the sweep to rows whose `column` lies in
 * [from, to] — a windowed enumeration (Graph calendarView delta enumerates ONLY its window) is
 * complete only INSIDE its bounds, so rows outside stay untouched (accumulated history). The column
 * is validated against the REGISTRY `fields` of the object's table (fail-closed throw on an unknown
 * column — never string-built into SQL from input); the bounds are parameterized.
 *
 * `window.resurrectPresent` (gmail-recency-window BLOCK fold #2): a census enumeration is a LIVE
 * sighting, and ADR 0004 says every live sighting clears a tombstone. When true, BEFORE the
 * tombstone pass a second UPDATE clears `deleted_at` on rows whose soid IS in `liveSourceIds`,
 * currently tombstoned, inside the same window scope — never `union:%` (engine-owned synthetics are
 * invisible to the sweep in BOTH directions). This closes the resurrect gap for UNCHANGED messages
 * (a changed message already resurrects via its upsert, so resurrect-by-census can never serve
 * stale data). The return value stays the TOMBSTONED count; existing callers are unchanged.
 *
 * THE FENCE NEEDS THE ROWS ON DISK (perf-ingest-batching, review blocker B1). Five of the six
 * callers are connectors calling this from INSIDE their own sync() generator — i.e. while the runner
 * still holds this run's most recent records in a write buffer. Their written safety argument is
 * "every earlier record is already upserted with ingested_at ≥ runStartedAt, so the fence protects
 * it", and that is only true if those records have actually been written: a buffered record's row in
 * the table is the PREVIOUS run's, carrying an ingested_at from before this run started, so the
 * fence lets the sweep tombstone something the source reported LIVE. So this flushes the
 * connection's open ingest buffers first — the fence is then exactly as strong as it always was, for
 * every connector, whether or not its own live set happens to cover the gap.
 */
export async function reconcileObjectSnapshot(
  connectionId: string,
  sector: string,
  object: string,
  liveSourceIds: Set<string>,
  startedAt: Date,
  window?: { column: string; from: Date; to: Date; resurrectPresent?: boolean },
): Promise<number> {
  const { table, fields } = tableForObject(sector, object); // fail-closed REGISTRY resolution
  if (window && !fields.includes(window.column)) {
    throw new Error(
      `reconcileObjectSnapshot: unknown window column '${window.column}' for table ${table}`,
    );
  }
  // AFTER the fail-closed validation (nothing is written for a sweep that is going to be refused),
  // BEFORE the first read of the table: put this run's already-accepted records inside the fence.
  await flushPendingIngest(connectionId);
  if (window?.resurrectPresent) {
    // Resurrect census-present tombstoned rows FIRST (parameterized; column REGISTRY-validated
    // above). Window-scoped like the sweep itself; `union:%` synthetics are never touched.
    await pool.query(
      `update ${quoteIdent(table)} set deleted_at = null
        where connection_id = $1 and deleted_at is not null
          and source_object_id = any($2)
          and source_object_id not like 'union:%'
          and ${quoteIdent(window.column)} >= $3 and ${quoteIdent(window.column)} <= $4`,
      [connectionId, [...liveSourceIds], window.from, window.to],
    );
  }
  const params: unknown[] = [connectionId, startedAt, [...liveSourceIds]];
  let windowClause = "";
  if (window) {
    params.push(window.from, window.to);
    windowClause = ` and ${quoteIdent(window.column)} >= $4 and ${quoteIdent(window.column)} <= $5`;
  }
  const res = await pool.query(
    `update ${quoteIdent(table)} set deleted_at = now()
      where connection_id = $1 and deleted_at is null and ingested_at < $2
        and not (source_object_id = any($3))
        and source_object_id not like 'union:%'${windowClause}`,
    params,
  );
  return res.rowCount ?? 0;
}

/**
 * Rows per flushed statement (perf-ingest-batching). Before this, every record cost its own
 * `pool.query` — its own round trip, its own parse, and (nothing wrapped the loop) its own implicit
 * transaction and WAL fsync; a 500-record page was ~500 of each. The size is a balance, not a
 * measurement: bigger batches amortize the round trip but hold more work behind one statement (and
 * one failure), and the win is already asymptotic well below this. Overridable per call as a TEST
 * SEAM (SyncOptions.batchRows) so a flush boundary can be forced without a 200-record fixture.
 */
export const DEFAULT_INGEST_BATCH_ROWS = 200;

/**
 * Hard ceiling on bind parameters in ONE statement. Postgres' wire protocol caps at 65535; a wide
 * table (mail_messages: ~18 columns) × 200 rows is far below it, but the cap is per-STATEMENT and the
 * column count is the connector's, not ours — so the effective batch size is min(batchRows,
 * floor(MAX_BIND_PARAMS / columns)). Never let a wide table silently cross the protocol limit.
 */
const MAX_BIND_PARAMS = 30_000;

/**
 * Build an idempotent MULTI-ROW upsert: insert ... values (…),(…),… on conflict
 * (connection_id, source_object_id) do update set ... All values parameterized; all identifiers
 * quoted. Requires `source_object_id` in the row, else throws.
 *
 * Every row MUST carry the SAME column set (fail-closed check below). That is not fussiness: the
 * single-row upsert only writes the columns the row actually has, so a row missing column X leaves
 * the stored X untouched. Unioning divergent shapes into one statement would bind NULL for the
 * absent ones and WIPE stored values — so the caller flushes on a column-set change instead.
 *
 * The caller must also dedupe by `source_object_id` within one call: two rows with the same conflict
 * key in ONE statement raise Postgres' `ON CONFLICT DO UPDATE command cannot affect row a second
 * time`. (applyRecords does it last-writer-wins, matching the per-record behaviour it replaces.)
 *
 * `opts.updateWhere` (Home Assistant only): a CONSTANT condition on the conflict arm (`do update set …
 * where <it>`), owned by the calling connector's code and never built from a record or agent input. It
 * may name only the table and `excluded`. A stored row is replaced only when it holds.
 */
export function buildBatchUpsert(
  table: string,
  rows: ReadonlyArray<Record<string, unknown>>,
  opts?: { updateWhere?: string },
): { sql: string; values: unknown[] } {
  const first = rows[0];
  if (!first) throw new Error("buildBatchUpsert: no rows");
  const cols = Object.keys(first);
  if (!cols.includes("source_object_id")) {
    throw new Error("buildBatchUpsert: row is missing required column 'source_object_id'");
  }

  const values: unknown[] = [];
  const tuples: string[] = [];
  for (const row of rows) {
    // Fail-closed uniformity check (see the doc comment): a divergent shape is a caller bug, and
    // silently binding null for a missing column would erase stored data.
    if (Object.keys(row).length !== cols.length || !cols.every((c) => Object.hasOwn(row, c))) {
      throw new Error(`buildBatchUpsert: rows for ${table} do not share one column set`);
    }
    const placeholders = cols.map((col) => {
      values.push(row[col]);
      return `$${values.length}`;
    });
    tuples.push(`(${placeholders.join(", ")})`);
  }

  const colList = cols.map(quoteIdent).join(", ");
  const updateCols = cols.filter((col) => !CONFLICT_KEYS.includes(col as (typeof CONFLICT_KEYS)[number]));
  const updateSet = updateCols
    .map((col) => `${quoteIdent(col)} = excluded.${quoteIdent(col)}`)
    .join(", ");

  const conflictList = CONFLICT_KEYS.map(quoteIdent).join(", ");

  const sql =
    `insert into ${quoteIdent(table)} (${colList}) values ${tuples.join(", ")} ` +
    `on conflict (${conflictList}) do update set ${updateSet}` +
    (opts?.updateWhere ? ` where ${opts.updateWhere}` : "");

  return { sql, values };
}

/**
 * Build an idempotent upsert for ONE row: insert ... on conflict (connection_id, source_object_id)
 * do update set ... All values parameterized; all identifiers quoted. Requires `source_object_id` in
 * the row, else throws. (The one-row case of buildBatchUpsert — byte-identical SQL to what it always
 * emitted; kept as the single-row seam the SDK conformance harness and the finance db tests use.)
 */
export function buildUpsert(table: string, row: Record<string, unknown>): { sql: string; values: unknown[] } {
  return buildBatchUpsert(table, [row]);
}

/**
 * A buffered write waiting to be flushed as ONE statement. Upserts and tombstones never mix. A claim
 * (src/changes/claim.ts) does not split a batch: it names its own rows, so a claimed and an unclaimed
 * record share one statement and keep their order. `claimed` holds the soids whose EVERY write in the
 * batch claimed (in doubt, record): one unclaimed write of a soid makes the batch's write of it unclaimed.
 */
type PendingWrite =
  | {
      kind: "upsert";
      table: string;
      claimed: Set<string>;
      /** The writer declared `appeared` on this object and its history date: its claims decide alone. */
      stamp: boolean;
      /** The column set this batch is bound to — a change flushes (see buildBatchUpsert). */
      signature: string;
      maxRows: number;
      rows: Record<string, unknown>[];
      /** source_object_id → index in `rows`, for intra-batch last-writer-wins dedupe. */
      at: Map<string, number>;
    }
  | { kind: "tombstone"; table: string; claimed: Set<string>; ids: string[]; seen: Set<string> };

/**
 * SQL: the connection's erase epoch (src/changes/first-load.ts) is still the one bound as `$3`. A run
 * writes its cursor only then: an erase clears the cursor (resetFirstLoad), and a run that began before it
 * must not write its own back, or the next run would read only changes and the erased mail never return.
 */
const EPOCH_IS_CURRENT = `coalesce((select l.epoch from change_log_load l where l.connection_id = $1), 0) = $3::bigint`;

/**
 * SQL: when the present run of failures began (connectors.failing_since, migration 0026), for every write
 * of a failed run (markSyncing, markError). A row that is already 'syncing' or 'error' keeps its start: ten
 * failed runs in a row are one run of failures, begun at the first, and a held refusal's daily attempt does
 * not move it. A row that fails from any other status (after a good run, a resume or a reconnect), or from
 * an unfinished run (which leaves none), starts a new one. The SET reads the row as it was before this
 * write. A good or an unfinished run clears the column. core/freshness.ts serves it as error.since and
 * counts the bound of a retrying row from it.
 */
const FAILING_SINCE = `failing_since = case when status in ('syncing', 'error') then coalesce(failing_since, now()) else now() end`;

/**
 * The write buffer behind applyRecords: turns a stream of per-record writes into one statement per
 * batch, WITHOUT moving any semantics except the durability boundary.
 *
 * What is preserved, deliberately:
 *  - ORDER. A live upsert and a tombstone for the same soid must not be reordered relative to each
 *    other, and the destination table is resolved PER RECORD — so a change of kind, of table, or of
 *    column set flushes what is pending before the new record is buffered.
 *  - COUNTS. `upserted` counts RECORDS accepted (as it always did — a repeated soid in one stream
 *    counted twice), while `deleted` counts ROWS the tombstone UPDATE actually stamped (rowCount),
 *    which is identical to the per-record sum: the `deleted_at is null` guard means a re-delivered
 *    soid matched zero rows before and is deduped into one array member now.
 *  - THE CURSOR CONTRACT (ADR 0016). A committed-through cursor CLOSES the batch: the rows are
 *    written, then the cursor, so connectors.cursor can never point past durable rows — and the
 *    checkpoint is never DELAYED past where the connector asked for it either. That second half
 *    matters as much as the first: the flag exists so a large initial sync resumes near where it
 *    died, and Microsoft (the only connector that sets it) checkpoints once per Graph page, so a
 *    page is now one insert + one cursor UPDATE instead of 50 + 50 — the win, with the resume
 *    granularity byte-identical to before. A connector that checkpointed on every record would keep
 *    checkpointing on every record: batching is never worse than what it replaced, for anyone.
 *    If the cursor write itself fails, the cursor stays BEHIND — the next run re-fetches from it and
 *    every upsert is idempotent, so behind is always safe and ahead never is.
 *
 * EXPORTED so a SELF-MANAGED writer can reuse it instead of growing a twin: Home Assistant's
 * (re)connect snapshot writes hundreds of entities the same way and now feeds them through this
 * (cursor left null — HA holds no runner cursor). One dedupe, one chunker, one param-cap. Home
 * Assistant passes no claim writer and `opts`: its own Postgres session (`db`, the one its single
 * writer holds the connection's lock on; every statement of an unclaimed batch runs there) and the
 * condition of its conflict arm (`updateWhere`, see buildBatchUpsert).
 */
export class IngestBatcher {
  upserted = 0;
  deleted = 0;
  private pending: PendingWrite | null = null;
  private pendingCursor: string | null = null;

  /**
   * `writer` is who makes the claims: the connector, whose declaration (`policy.claims`) every claim is
   * checked against. A writer that passes none (a self-managed writer like Home Assistant) can claim
   * nothing: a claim from it fails.
   */
  constructor(
    private readonly connectionId: string,
    private readonly batchRows: number,
    private readonly writer?: ClaimWriter,
    private readonly opts?: {
      updateWhere?: string;
      db?: { query(sql: string, values?: unknown[]): Promise<{ rowCount: number | null }> };
      /** The erase epoch the run started in (src/changes/first-load.ts): a checkpoint is written only while it is current. */
      epoch?: string;
    },
  ) {}

  /** The one check, before a claimed record can enter a batch: throws on any claim the writer may not make. */
  private checkClaim(table: string, claim: unknown, deleted: boolean): void {
    const entry = registryEntryOf(table);
    if (!entry) throw new Error(`a claim on '${table}', which is not a REGISTRY table`);
    if (!this.writer) throw new Error(`a claim on '${entry.object}' from a writer that declares no claims`);
    const refused = claimRefusal(this.writer, entry, claim, deleted);
    if (refused) throw new Error(refused);
  }

  /**
   * Buffer one live record; `cursor` is the committed-through cursor it carries (or null). `claim` is
   * the record's own claim, if any (RawRecord.claim): checked here, against the writer's declaration.
   */
  async addUpsert(
    table: string,
    row: Record<string, unknown>,
    cursor: string | null,
    claim: unknown = null,
  ): Promise<void> {
    if (claim != null) this.checkClaim(table, claim, false);
    const cols = Object.keys(row);
    const signature = cols.join(",");
    const p = this.pending;
    if (p && (p.kind !== "upsert" || p.table !== table || p.signature !== signature)) {
      await this.flush();
    }
    if (!this.pending) {
      const entry = this.writer?.policy.claims != null ? registryEntryOf(table) : undefined;
      this.pending = {
        kind: "upsert",
        table,
        claimed: new Set(),
        stamp: entry?.changes?.historyTime != null && declaresAppeared(this.writer, entry),
        signature,
        // Never let a wide table cross the wire protocol's bind-parameter cap.
        maxRows: Math.max(1, Math.min(this.batchRows, Math.floor(MAX_BIND_PARAMS / cols.length))),
        rows: [],
        at: new Map(),
      };
    }
    const batch = this.pending as Extract<PendingWrite, { kind: "upsert" }>;
    const soid = String(row.source_object_id);
    const seen = batch.at.get(soid);
    if (seen === undefined) {
      batch.at.set(soid, batch.rows.length);
      batch.rows.push(row);
      if (claim != null) batch.claimed.add(soid);
    } else {
      batch.rows[seen] = row; // last writer wins, exactly like two successive single-row upserts
      if (claim == null) batch.claimed.delete(soid); // one unclaimed write: recorded
    }
    this.upserted++;
    if (cursor != null) {
      // A committed-through checkpoint closes the batch (see the class doc): rows first, cursor
      // second, both now — the connector asked to be resumable from here, so don't defer it.
      this.pendingCursor = cursor;
      await this.flush();
      return;
    }
    if (batch.rows.length >= batch.maxRows) await this.flush();
  }

  /** Buffer one deletion record (ADR 0004) — the dedicated tombstone UPDATE, never the upsert. */
  async addTombstone(
    table: string,
    sourceObjectId: string,
    cursor: string | null,
    claim: unknown = null,
  ): Promise<void> {
    if (claim != null) this.checkClaim(table, claim, true);
    const p = this.pending;
    if (p && (p.kind !== "tombstone" || p.table !== table)) await this.flush();
    if (!this.pending) this.pending = { kind: "tombstone", table, claimed: new Set(), ids: [], seen: new Set() };
    const batch = this.pending as Extract<PendingWrite, { kind: "tombstone" }>;
    if (!batch.seen.has(sourceObjectId)) {
      batch.seen.add(sourceObjectId);
      batch.ids.push(sourceObjectId);
      if (claim != null) batch.claimed.add(sourceObjectId);
    } else if (claim == null) {
      batch.claimed.delete(sourceObjectId); // one unclaimed write: recorded
    }
    if (cursor != null) {
      this.pendingCursor = cursor; // a checkpoint closes the batch — see addUpsert
      await this.flush();
      return;
    }
    if (batch.ids.length >= this.batchRows) await this.flush();
  }

  /** Write what is buffered, then (and only then) the cursor those rows made durable. */
  async flush(): Promise<void> {
    const batch = this.pending;
    const cursor = this.pendingCursor;
    // Both taken BEFORE the first await: a flush that throws must leave nothing replayable behind —
    // above all no pending checkpoint that a later flush could write for rows that never landed.
    this.pending = null;
    this.pendingCursor = null;
    const db = this.opts?.db ?? pool;
    if (batch) {
      // A batch that claims nothing is one statement on the pool, exactly as before claims existed. One
      // that claims rows (or whose writer owns the object's history, `stamp`) is the same ONE statement
      // in its own transaction, stamped for exactly the rows it claims (src/changes/claim.ts).
      const writer = this.writer;
      const run = (kind: "appeared" | "removed", claimed: Set<string>, stamp: boolean, sql: string, values: unknown[]) =>
        writer !== undefined && (claimed.size > 0 || stamp)
          ? writeClaimed(pool, writer, { kind, table: batch.table, connectionId: this.connectionId, sourceObjectIds: claimed }, { sql, values })
          : db.query(sql, values);
      if (batch.kind === "upsert") {
        const { sql, values } = buildBatchUpsert(batch.table, batch.rows, this.opts);
        await run("appeared", batch.claimed, batch.stamp, sql, values);
      } else {
        // Table name is REGISTRY-derived; both values parameterized (the SQL-safety invariant is
        // unchanged). `deleted_at is null` keeps the original tombstone timestamp on re-delivery.
        const res = await run(
          "removed",
          batch.claimed,
          false,
          `update ${quoteIdent(batch.table)} set deleted_at = now() where connection_id = $1 and source_object_id = any($2) and deleted_at is null`,
          [this.connectionId, batch.ids],
        );
        this.deleted += res.rowCount ?? 0;
      }
    }
    if (cursor != null) {
      // Incremental checkpoint (ADR 0016) — OPT-IN, and ONLY reached for a connector that declared
      // its cursor committed-through. One write per flush, AFTER the batch it covers committed. Not
      // after an erase that this run did not start in: the erase cleared the cursor, and a checkpoint
      // of this run would resume a read whose earlier rows the erase removed.
      if (this.opts?.epoch != null) {
        await db.query(`update connectors set cursor = $2 where id = $1 and ${EPOCH_IS_CURRENT}`, [
          this.connectionId,
          cursor,
          this.opts.epoch,
        ]);
      } else {
        await db.query(`update connectors set cursor = $2 where id = $1`, [this.connectionId, cursor]);
      }
    }
  }
}

/**
 * The shared per-record path: stream raw records -> normalize -> REGISTRY-validate -> generic upsert
 * (or, for deletion records, the dedicated tombstone UPDATE). The destination table is resolved PER
 * RECORD from rec.object (falling back to connector.objectType) and the CONNECTION's sector — not the
 * connector's static one — so one connector can fan a single stream out across multiple domain tables
 * (SimpleFIN: finance_accounts + finance_transactions) AND one connector instance can serve multiple
 * sectors (google: calendar + contacts connections). The cursor stays GLOBAL per connection (it tracks
 * progress through the source stream, not per table).
 *
 * Drives BOTH the pull path (syncConnection, recs = connector.sync(ctx)) and the push path
 * (ingestRecords, recs = a pushed batch) off ONE implementation — no duplication. THROWS (fail-closed)
 * on an unknown (sector, object), a deletion record without an externalId, a normalized record missing
 * source_object_id, or an unknown normalized column; the caller's try/catch flips status='error'.
 *
 * WRITES ARE BATCHED (perf-ingest-batching): records are buffered and flushed as ONE multi-row
 * statement per batch instead of one round trip + one implicit transaction per record. Every
 * per-record CHECK stays per record and stays BEFORE the buffer — the reserved `union:%` rejection,
 * the REGISTRY column allow-list, the missing-soid and missing-externalId throws — so a poisoned
 * record can never enter a batch, let alone reach SQL. The durability boundary is the batch, not the
 * record: after a mid-page failure everything up to the LAST FLUSH is durable, nothing past it is,
 * and the cursor never points past durable rows (see IngestBatcher). That is safe because the
 * existing semantics already require it: a failed page re-fetches from the last committed cursor and
 * every upsert is idempotent, so replaying a flushed batch is a no-op.
 *
 * While the stream is running the buffer is REGISTERED as open for this connection, because the
 * connector itself can read the table it is writing to mid-stream (reconcileObjectSnapshot's fence
 * depends on it — review blocker B1). Deregistered in a finally: a failed run must not leave a dead
 * buffer that a later sweep would try to flush.
 */
async function applyRecords(
  connector: Connector,
  connectionId: string,
  userId: string,
  sector: string,
  recs: AsyncIterable<RawRecord> | Iterable<RawRecord>,
  batchRows?: number,
  epoch?: string,
): Promise<{ upserted: number; deleted: number; lastCursor: string | null }> {
  const batcher = new IngestBatcher(
    connectionId,
    Math.max(1, Math.floor(batchRows ?? DEFAULT_INGEST_BATCH_ROWS)),
    connector,
    epoch != null ? { epoch } : undefined,
  );
  let lastCursor: string | null = null;
  // Mid-stream cursor persistence is OPT-IN (ADR 0016): only a connector that declares its cursor
  // committed-through may checkpoint before cycle end. For every other connector the cursor is
  // written ONCE, at cycle end, on success — today's safe behaviour, unchanged by batching.
  const committedThrough = connector.policy.cursorCommittedThrough === true;
  openIngestBuffer(connectionId, batcher);
  try {
    for await (const rec of recs) {
      const objectType = rec.object ?? connector.objectType;
      // Throws (fail-closed) for an unknown (sector, object) — the caller's catch flips status='error'.
      const { table, fields } = tableForObject(sector, objectType);
      // A claim (src/changes/claim.ts) is checked by the batcher, against this connector's declaration,
      // before the record can enter a batch: one it may not make fails the run.
      const claim: unknown = rec.claim ?? null;

      if (rec.deleted === true) {
        // Deletion record (ADR 0004): skip normalize() entirely and take a dedicated UPDATE —
        // never the upsert. A deletion stub must not overwrite normalized columns/raw, and an
        // unknown id must not insert a ghost row. The `deleted_at is null` guard keeps the
        // original tombstone timestamp on re-delivery. Table name is REGISTRY-derived; both
        // values parameterized (the SQL-safety invariant is unchanged).
        if (typeof rec.externalId !== "string" || rec.externalId === "") {
          throw new Error("deletion record missing externalId");
        }
        // 'union:' is the finance-dedup engine's reserved soid namespace (#37; see the sweep exemption
        // in reconcileObjectSnapshot). A provider deletion record must never tombstone an engine-owned
        // synthetic winner (synthetics carry a real member connection_id, so the UPDATE would match).
        // Exact-case check on purpose: only the exact 'union:' prefix is sweep-exempt/engine-visible,
        // so a case-variant has no forgery value.
        if (rec.externalId.startsWith("union:")) {
          throw new Error(`deletion externalId '${rec.externalId}' uses the reserved 'union:' namespace`);
        }
        if (rec.cursor != null) lastCursor = rec.cursor;
        // A cursor on a record means everything streamed up to AND including it is committed — for a
        // committed-through connector it rides the batch and is persisted when that batch commits, so
        // a mid-enumeration failure resumes from the last DURABLE flush instead of restarting from
        // zero. Connectors that emit a batch/window-END cursor on every record (Plaid/SimpleFIN/Whoop)
        // don't set the flag → cursor written once at cycle end on success.
        await batcher.addTombstone(table, rec.externalId, committedThrough ? (rec.cursor ?? null) : null, claim);
        continue;
      }

      const allowed = new Set(fields);
      const norm = connector.normalize(rec) as Record<string, unknown>;
      if (norm.source_object_id == null || norm.source_object_id === "") {
        throw new Error("normalized record missing source_object_id");
      }
      // Reserved-namespace rejection (#37): a provider payload must never PLANT a 'union:%' row — a
      // forged synthetic would be exempt from snapshot sweeps AND read as a dedup winner. Checked on
      // the NORMALIZED soid (connectors derive it from raw, so a poisoned raw with a clean externalId
      // would bypass an externalId-only check). Exact-case, matching the sweep's literal.
      if (String(norm.source_object_id).startsWith("union:")) {
        throw new Error(
          `source_object_id '${String(norm.source_object_id)}' uses the reserved 'union:' namespace`,
        );
      }
      for (const col of Object.keys(norm)) {
        if (!allowed.has(col)) {
          throw new Error(`normalized record has unknown column '${col}' for table ${table}`);
        }
      }
      const insertRow = {
        connection_id: connectionId,
        user_id: userId,
        ...norm,
        raw: rec.raw,
        ingested_at: rowStamp(), // the fence's clock (sweepFence)
        deleted_at: null, // last writer of a live record RESURRECTS a tombstoned row (ADR 0004 #3)
      };
      if (rec.cursor != null) lastCursor = rec.cursor;
      // See the deletion branch: the committed-through cursor rides this record's batch and is
      // persisted only once that batch has committed.
      await batcher.addUpsert(table, insertRow, committedThrough ? (rec.cursor ?? null) : null, claim);
    }
    await batcher.flush(); // the tail batch — nothing is durable until it lands
  } finally {
    closeIngestBuffer(connectionId, batcher);
  }
  return { upserted: batcher.upserted, deleted: batcher.deleted, lastCursor };
}

/** Injectable seam so the retry loop is unit-testable without real elapsed time. */
export interface SyncOptions {
  /** Total attempts including the first. Default MAX_SYNC_ATTEMPTS (3). Clamped to >= 1. */
  attempts?: number;
  /** Backoff sleeper. Default: a real (unref'd) timer. Tests inject a recorder. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Rows per flushed ingest statement. Default DEFAULT_INGEST_BATCH_ROWS; clamped to >= 1. A TEST
   * SEAM (like `sleep`): the flush boundary is where durability now lives, so a test must be able to
   * put one in the middle of a small fixture instead of streaming 200 records to reach it.
   */
  batchRows?: number;
}

/** 1 initial attempt + 2 retries. */
export const MAX_SYNC_ATTEMPTS = 3;
/** Backoff before retry i (0-based); the last entry repeats if the budget ever grows. */
export const RETRY_BACKOFF_MS: readonly number[] = [1_000, 4_000];
/** ± this fraction of the nominal backoff. Same thundering-herd reason as scheduler.ts:76. */
export const RETRY_JITTER_FRACTION = 0.25;

/** Jittered backoff for retry `i` (0-based), floored at 0. */
function backoffFor(i: number): number {
  const base = RETRY_BACKOFF_MS[Math.min(i, RETRY_BACKOFF_MS.length - 1)] ?? 0;
  const jittered = base * (1 + (Math.random() * 2 - 1) * RETRY_JITTER_FRACTION);
  return Math.max(0, jittered);
}

/**
 * The default sleeper. `unref` matters: a pending retry timer must never hold the process open
 * through buildShutdown (src/index.ts).
 */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === "function") t.unref();
  });
}

/**
 * Is this connection still worth hitting the provider for? Stops a retry budget from hammering a
 * source after an operator pause/revoke landed MID-RETRY. Best-effort like markError: a DB failure
 * here returns true — bookkeeping must never change the sync outcome. A vanished row (deleted
 * connection) is NOT schedulable.
 */
async function stillSchedulable(connectionId: string): Promise<boolean> {
  try {
    const res = await pool.query(`select status from connectors where id = $1`, [connectionId]);
    const status = res.rows[0]?.status as string | undefined;
    return status === "active" || status === "error" || status === "syncing";
  } catch {
    return true; // never let a bookkeeping read decide the outcome
  }
}

/**
 * ONE sync attempt, end to end: resolve secret -> sync() -> normalize() -> generic upsert (or, for
 * deletion records, the dedicated tombstone UPDATE) -> cursor + last_synced_at write-back. RETHROWS
 * on failure — the retry loop in syncConnection owns classification and the status write. Reports
 * the loaded provider through `ctxOut` so the caller can name it even when a later attempt throws.
 */
async function attemptSync(
  connectionId: string,
  ctxOut: { provider: string },
  batchRows?: number,
): Promise<SyncResult> {
  let provider = "";
  {
    // 1. Load the connection + its credential's token refs (access/refresh) + expiry + custody. The
    //    refresh fields feed resolveAccessToken's proactive OAuth refresh; static credentials ignore them.
    const connRes = await pool.query(
      `select c.id, c.user_id, c.provider, c.sector, c.cursor, c.last_synced_at, c.sync_window_days,
              c.credential_id, pc.secret_ref, pc.refresh_ref, pc.expires_at, pc.custody, pc.username
         from connectors c
         join provider_credentials pc on pc.id = c.credential_id
        where c.id = $1`,
      [connectionId],
    );
    const row = connRes.rows[0];
    if (!row) {
      return { connectionId, provider, ok: false, upserted: 0, deleted: 0, newCursor: null, error: "unknown connection" };
    }
    provider = row.provider as string;
    ctxOut.provider = provider; // so a later attempt's throw can still be reported by provider
    // The record of changes (ADR 0042): this run is a full read of the source, and it starts HERE,
    // before anything is read. Taken per attempt, so an erase that lands during a run (or between two
    // attempts) keeps this run from ending the first load (src/changes/first-load.ts).
    const read = await startFullRead(pool, connectionId);
    const userId = row.user_id as string;
    const sector = row.sector as string;
    const credentialId = row.credential_id as string;
    const secretRef = (row.secret_ref ?? null) as string | null;
    const refreshRef = (row.refresh_ref ?? null) as string | null;
    const expiresAt = (row.expires_at ?? null) as Date | null;

    // 2. Resolve the connector.
    const connector = getConnector(provider);
    if (!connector) {
      const error = `no connector registered for ${provider}`;
      await markError(connectionId, error);
      return {
        connectionId,
        provider,
        ok: false,
        upserted: 0,
        deleted: 0,
        newCursor: null,
        error,
      };
    }

    // 3. Resolve the credential token (plaintext, never logged). For OAuth credentials this
    //    proactively refreshes + re-seals a near-expiry access token before handing it on; static
    //    credentials open as before. A refresh failure throws → the outer catch flips status='error'.
    const resolved = await resolveAccessToken({
      credentialId,
      userId,
      provider,
      secretRef,
      refreshRef,
      expiresAt,
    });

    // 4. Build the connector's context. secretRef is the CURRENT vault ref (new after a refresh —
    //    the boot-loaded one is retired then); sector is the CONNECTION's (one google connector
    //    instance serves calendar AND contacts connections); username is the credential's static
    //    identity (e.g. the Gmail IMAP email).
    let historyComplete = true;
    let keptCursor: string | null = null;
    const ctx: SyncContext = {
      historyStillLoading: () => {
        historyComplete = false;
      },
      keepCursor: (cursor: string) => {
        if (typeof cursor === "string" && cursor !== "") keptCursor = cursor;
      },
      userId,
      connectionId,
      secretRef: resolved.secretRef,
      secret: resolved.token,
      cursor: row.cursor ?? undefined,
      since: row.last_synced_at ?? undefined,
      // When Postern began to watch this connection (src/changes/first-load.ts): the one anchor for a
      // claim's evidence. Null while the first load is not over.
      watchingSince: read.watchingSince ?? null,
      sector,
      username: row.username ?? null,
      // wave 12a: a recency window for MAIL-sector connections of mail providers only (default 180d
      // when null); null elsewhere — incl. calendar/contacts connections of a mail provider (#26a).
      windowDays: resolveWindowDays(provider, sector, (row.sync_window_days ?? null) as number | null),
    };

    // 5. Stream raw records -> normalize -> batched upsert (or tombstone) via the shared path.
    const applied = await applyRecords(connector, connectionId, userId, sector, connector.sync(ctx), batchRows, read.epoch);
    const { upserted, deleted } = applied;
    // The cursor to store: the one the connector kept for the end of the run (SyncContext.keepCursor, for
    // a run that yielded no record to carry it), else the last one a record carried.
    const lastCursor: string | null = keptCursor ?? applied.lastCursor;

    // 6. Advance cursor + freshness, mark active, and CLEAR any prior last_error (the connection recovered).
    //    Status guard (#41, the markError pattern): a slow sync that lands AFTER an operator
    //    pause/revoke must not resurrect the row — the operator verb wins, the whole write is skipped.
    //    A run the connector says it could not finish (ctx.unfinished) is written the same way, but is
    //    left 'syncing' with that reason: what it read is stored, and it is not a plain success. It is
    //    not a finished full read either, so it never ends the first load (step 8 is not reached).
    //    The count of entries the connector could not read (ctx.unreadable) is stored either way: it is
    //    not a failure, and core/freshness.ts serves it on the connection's health. An unfinished run is
    //    not a failed run either: it ends a run of failures (failing_since = null), and core/freshness.ts
    //    serves it calm, with its reason, never as an attempt that failed.
    const unreadable = ctx.unreadable != null && ctx.unreadable > 0 ? Math.floor(ctx.unreadable) : null;
    // A run whose source answered but shares nothing readable until the person acts (ctx.needsPerson): what it
    // read is stored, its cursor saved and last_synced_at stamped (it ran to the end), and the row is left
    // 'error' with that sentence and needs_person, which core/freshness.ts serves as a complaint the person must
    // act on (never `delivering`). It is not a failed run: no retry, no classification, no refusal hold, so the
    // scheduler polls it at its cadence and the next run clears it once the person has acted. The same sentence
    // keeps its start (failing_since); a new one starts now. Wins over ctx.unfinished.
    if (ctx.needsPerson != null) {
      const reason = maskError(ctx.needsPerson);
      await pool.query(
        `update connectors set cursor = case when ${EPOCH_IS_CURRENT.replace("$3", "$5")} then coalesce($2, cursor) else cursor end,
                last_synced_at = now(), status = 'error', last_error = $3, last_error_at = now(), unreadable_count = $4,
                failing_since = case when status = 'error' and needs_person and last_error = $3
                                     then coalesce(failing_since, now()) else now() end,
                refused_at = null, needs_person = true
          where id = $1 and status not in ('paused', 'revoked')`,
        [connectionId, lastCursor, reason, unreadable, read.epoch],
      );
      await reconcileFinanceBestEffort(sector, userId);
      // A read that wrote nothing because the source shares nothing yet is not a full read of the person's data,
      // so it does not end the first load: what arrives once the person shares is history, not news. A read that
      // wrote records (the rest of the source was shared) is a finished full read, as a success is.
      if (upserted > 0 && connector.policy.mode !== "push") {
        await finishFullRead(pool, read, { historyStillLoading: !historyComplete });
      }
      return {
        connectionId,
        provider,
        ok: true,
        upserted,
        deleted,
        newCursor: lastCursor,
        needsPerson: reason,
        ...(unreadable != null ? { unreadable } : {}),
      };
    }
    if (ctx.unfinished != null && ctx.unfinished !== "") {
      const reason = maskError(ctx.unfinished);
      await pool.query(
        `update connectors set cursor = case when ${EPOCH_IS_CURRENT.replace("$3", "$5")} then coalesce($2, cursor) else cursor end,
                last_synced_at = now(), status = 'syncing', last_error = $3, last_error_at = now(), unreadable_count = $4,
                failing_since = null
          where id = $1 and status not in ('paused', 'revoked')`,
        [connectionId, lastCursor, reason, unreadable, read.epoch],
      );
      await reconcileFinanceBestEffort(sector, userId);
      return { connectionId, provider, ok: true, upserted, deleted, newCursor: lastCursor, unfinished: reason };
    }
    // An erase that landed while this run read cleared the cursor (resetFirstLoad): it stays cleared.
    await pool.query(
      `update connectors set cursor = case when ${EPOCH_IS_CURRENT} then coalesce($2, cursor) else cursor end,
              last_synced_at = now(), status = 'active', last_error = null, last_error_at = null, unreadable_count = $4,
              failing_since = null
        where id = $1 and status not in ('paused', 'revoked')`,
      [connectionId, lastCursor, read.epoch, unreadable],
    );

    // 7. Cross-provider finance dedup — final awaited step (best-effort, off the hot path).
    await reconcileFinanceBestEffort(sector, userId);

    // 8. The record of changes: a successful run is a finished full read, so it ends the first load (a
    //    no-op once it is over, or when an erase overtook this run). Last, after the dedup, so the dedup's
    //    own writes for this run are still judged as first load. When the source said that more of its
    //    history is on the way (SyncContext.historyStillLoading: Plaid until its history is complete),
    //    the first load ends all the same, and only an appearance dated before it is history, for a
    //    bounded time (finishFullRead). A push connector says it itself (ingestRecords, its own stream),
    //    never through an empty pull.
    if (connector.policy.mode !== "push") {
      await finishFullRead(pool, read, { historyStillLoading: !historyComplete });
    }

    // 9. Done.
    return {
      connectionId,
      provider,
      ok: true,
      upserted,
      deleted,
      newCursor: lastCursor,
      ...(unreadable != null ? { unreadable } : {}),
    };
  }
}

/**
 * Run ONE connector end to end, with a BOUNDED in-run retry for TRANSIENT failures (#99, ADR 0034).
 * NEVER throws — the scheduler depends on this (scheduler.ts:179).
 *
 * The point of the retry: before this, EVERY error that was not a RetryableError went straight to
 * markError → connectors.status='error' → deriveFreshness 'error' → the Console rendered
 * "needs you / Reconnect". Only microsoft ever threw RetryableError, so a single 503 from Plaid,
 * SimpleFIN, Whoop or Google flipped a perfectly healthy connection to "needs you" for a whole
 * cadence (6h for finance). Now a transient blip is retried inside the run and, in the common case,
 * never reaches a status write at all.
 *
 * Each retry re-runs the WHOLE attempt including the connection-row load. That is deliberate: a
 * `cursorCommittedThrough` connector (Microsoft) persists its cursor mid-stream (IngestBatcher: a
 * committed-through cursor closes its batch — rows written, then the cursor), so a retry reusing
 * attempt 1's ctx.cursor would restart the delta chain from a stale checkpoint. Re-loading costs one
 * indexed SELECT and picks up the committed cursor; every upsert is idempotent (buildBatchUpsert),
 * so a partial attempt followed by a full one is safe by construction.
 *
 * A TERMINAL error is retried ZERO times — a dead credential must reach "Reconnect" immediately, and
 * hammering a provider over one is strictly worse than failing fast.
 *
 * Latency: both non-scheduler call sites already race this against a bounded wait
 * (core/context.ts:277 FETCH_LIVE_WAIT_MS, core/lifecycle.ts:507 SYNC_NOW_WAIT_MS), so the added
 * retry time can never extend a user- or agent-facing wait — only the background run.
 */
export async function syncConnection(connectionId: string, opts?: SyncOptions): Promise<SyncResult> {
  const ctxOut = { provider: "" };
  const attempts = Math.max(1, opts?.attempts ?? MAX_SYNC_ATTEMPTS);
  const sleep = opts?.sleep ?? defaultSleep;
  let lastErr: unknown;

  try {
    for (let i = 0; i < attempts; i++) {
      try {
        return await attemptSync(connectionId, ctxOut, opts?.batchRows); // success (or a non-throwing early return)
      } catch (err) {
        lastErr = err;
        if (classifySyncError(ctxOut.provider, err) === "terminal") break; // never retry terminal
        if (i === attempts - 1) break; // budget exhausted
        if (!(await stillSchedulable(connectionId))) break; // operator verb landed mid-retry
        await sleep(backoffFor(i));
      }
    }
  } catch (err) {
    // Nothing above is supposed to throw (classifySyncError never throws, stillSchedulable swallows,
    // an injected sleep might not) — but syncConnection's no-throw contract is absolute, so any
    // escape lands on the failure path below rather than on the scheduler.
    lastErr = err;
  }

  // Best-effort: flag the connection + record the (masked) reason so the scheduler/Console can
  // surface it. A TRANSIENT final failure is a RESUMABLE mid-sync, not a broken connector: it reads
  // status='syncing' (ADR 0016 — the scheduler keeps re-polling, the next run resumes from the
  // checkpointed cursor) while still recording the reason; deriveFreshness serves it as `syncing` with the
  // failure and "Postern tries again", and as loud as an overdue connection once it has gone too long
  // without a complete run (src/core/freshness.ts). TERMINAL stays status='error'. A terminal failure that
  // is the source REFUSING the credential also stamps refused_at, and the scheduler then stops sending it
  // (src/sync/scheduler.ts) until the person acts: only that one asks the person to reconnect.
  // What is RECORDED (and returned: fetch_live's errors[], "Sync now") is the connector's own sentence about
  // the source, or the one fixed sentence for anything else (src/sync/recorded.ts, the closed list), with
  // the detail in the log: a database driver's message carries a host and a port.
  const error = recordedMessage(ctxOut.provider, connectionId, lastErr);
  const verdict = explainSyncError(ctxOut.provider, lastErr);
  const errorClass = verdict.class;
  if (errorClass === "transient") {
    await markSyncing(connectionId, error);
  } else {
    await markError(connectionId, error, { refused: verdict.refused, needsPerson: verdict.needsPerson });
  }
  return {
    connectionId,
    provider: ctxOut.provider,
    ok: false,
    upserted: 0,
    deleted: 0,
    newCursor: null,
    error,
    errorClass,
  };
}

/**
 * Run a pushed batch through the SAME per-record path as a pull sync (normalize→validate→upsert/
 * tombstone), with a LIGHT connection load (user_id/provider/sector only — NO credential join, NO
 * vault/token resolve: pushed data carries its own payload and needs neither). The destination table,
 * connection_id, and user_id come from the connectors ROW — never from the pushed records — so a
 * pusher cannot choose its own owner/table. NEVER throws (returns a SyncResult). `last_synced_at`
 * becomes "when the last push landed" (what describe_context surfaces); same cursor/freshness
 * write-back as syncConnection.
 *
 * NO ERROR LOCKOUT (wave 8b): unlike syncConnection, a bad/oversized batch must NOT flip the
 * connection to status='error'. The LIGHT load filters on `status = 'active'`, so flipping to 'error'
 * here would make every subsequent push 401 (an unauthenticated device can't self-heal). A malformed
 * batch returns { ok:false, error } and leaves the connection ACTIVE so the next good push succeeds.
 */
export async function ingestRecords(
  connectionId: string,
  records: RawRecord[],
  opts?: Pick<SyncOptions, "batchRows">,
): Promise<SyncResult> {
  let provider = "";
  try {
    // LIGHT load — no provider_credentials join, no token resolve.
    const connRes = await pool.query(
      `select user_id, provider, sector from connectors where id = $1 and status = 'active'`,
      [connectionId],
    );
    const row = connRes.rows[0];
    if (!row) {
      return { connectionId, provider, ok: false, upserted: 0, deleted: 0, newCursor: null, error: "unknown connection" };
    }
    provider = row.provider as string;
    const userId = row.user_id as string;
    const sector = row.sector as string;
    // The record of changes: the first push is the first load (src/changes/first-load.ts). Taken before
    // a record is written, so an erase that lands during this push keeps it from ending the first load.
    const read = await startFullRead(pool, connectionId);

    const connector = getConnector(provider);
    if (!connector) {
      // No lockout: leave status='active' (see the no-error-lockout note above). Just report.
      return {
        connectionId,
        provider,
        ok: false,
        upserted: 0,
        deleted: 0,
        newCursor: null,
        error: `no connector registered for ${provider}`,
      };
    }

    const { upserted, deleted, lastCursor } = await applyRecords(
      connector,
      connectionId,
      userId,
      sector,
      records,
      opts?.batchRows,
    );

    // Same write-back as syncConnection: advance cursor + freshness ("last push landed"), mark active,
    // and clear any prior last_error (a good push means the connection recovered). Status guard (#41):
    // a pause/revoke landing mid-batch (the light load checked 'active' BEFORE the records streamed)
    // must not be resurrected by this write — the operator verb wins.
    await pool.query(
      `update connectors set cursor = coalesce($2, cursor), last_synced_at = now(), status = 'active',
              last_error = null, last_error_at = null, failing_since = null
        where id = $1 and status not in ('paused', 'revoked')`,
      [connectionId, lastCursor],
    );

    // Cross-provider finance dedup — final awaited step (best-effort, off the hot path).
    await reconcileFinanceBestEffort(sector, userId);

    // The record of changes: the first push that wrote a live record ends the first load. A push carries
    // no list, so one that wrote nothing ends nothing. From then on, an appearance dated before this push
    // started is the rest of the same export (one export can arrive as several pushes), not news.
    if (upserted > 0) await finishFullRead(pool, read, { historyBefore: read.startedAtExact });

    return { connectionId, provider, ok: true, upserted, deleted, newCursor: lastCursor };
  } catch (err) {
    // No lockout: a malformed/oversized batch must NOT disable the connection (it would 401 every
    // later push). Report the error but leave status='active'. Never rethrow (the push edge must not
    // 500 on a bad record).
    const error = err instanceof Error ? err.message : String(err);
    return { connectionId, provider, ok: false, upserted: 0, deleted: 0, newCursor: null, error };
  }
}

/**
 * Mask a sync error message before it is PERSISTED to connectors.last_error. Connector/refresh
 * messages are secret-free by construction, but last_error is operator-visible and durable, so we
 * redact defensively: strip URL userinfo (the SimpleFIN access URL embeds basic-auth as
 * `https://user:pass@host`) and obvious secret query params, then cap the length. Never logs.
 */
export function maskError(msg: string): string {
  return msg
    .replace(/\/\/[^/\s@]+@/g, "//***@") // scheme://user:pass@host -> scheme://***@host
    .replace(/([?&](?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|key|secret|password|auth)=)[^&\s]+/gi, "$1***")
    .slice(0, 500);
}

/**
 * Best-effort status flip to 'error'; swallows its own failure so syncConnection can't throw. When a
 * reason is supplied it is MASKED (secret-free) and recorded with a timestamp into last_error /
 * last_error_at (cleared by the next successful sync write-back), and the start of the run of failures
 * is kept or begun (FAILING_SINCE). Exported (#39) for the HA connector's mid-run terminal auth death:
 * status='error' on a connection Postern does not poll is one that only the person can bring back.
 *
 * `refused` (migration 0025): the source refused the credential for good (explainSyncError). It is
 * written on EVERY call, now() or null, so refused_at always speaks for the failure that put the row in
 * 'error': the scheduler does not poll a row that is 'error' with refused_at set. Any write that moves
 * the row out of 'error' (a good run, a reconnect, a resume) ends that without touching the column.
 *
 * `needsPerson` (migration 0026): the rule that classified the failure says a human must act
 * (explainSyncError). Written on every call, like refused_at (a refusal always needs the person), read only
 * with status 'error'. The writers outside the poll path (Home Assistant) pass neither: the health tuple
 * already says that nothing in Postern runs a push connection again (src/core/freshness.ts).
 */
export async function markError(
  connectionId: string,
  error?: string,
  opts?: { refused?: boolean; needsPerson?: boolean },
): Promise<void> {
  try {
    const masked = error != null && error !== "" ? maskError(error) : null;
    await pool.query(
      // status guard: an event-driven writer (HA mid-run death) can race an operator pause/revoke —
      // the operator verb must win, and a revoked row must never re-enter the push scan via 'error'.
      `update connectors set status = 'error', last_error = $2, last_error_at = now(), ${FAILING_SINCE},
              refused_at = case when $3::boolean then now() else null end, needs_person = $4::boolean
        where id = $1 and status not in ('paused', 'revoked')`,
      [connectionId, masked, opts?.refused === true, opts?.refused === true || opts?.needsPerson === true],
    );
  } catch {
    // best-effort only — never let bookkeeping escape syncConnection
  }
}

/**
 * Push-stream health write-back (#39/#40, ADR 0023). Persists the stream's transport state into the
 * three migration-0011 columns — and ONLY those: it NEVER touches `status`, so the pause/revoke
 * resurrection guard (#4/#5) holds by construction and the scan/ingest/describe status filters keep
 * their exact semantics. `stream_error` is always MASKED (secret-free) and nulled when no reason is
 * given (a 'connected' write clears it); `stream_changed_at` re-stamps ONLY on a state TRANSITION
 * (compare-and-set against the row's current stream_state), so a retry loop re-reporting 'retrying'
 * keeps the original "since" timestamp. Best-effort like markError: swallows its own failure so
 * stream bookkeeping can never escape into a caller.
 */
export async function markStreamState(
  connectionId: string,
  state: "connected" | "retrying" | "down",
  error?: string | null,
): Promise<void> {
  try {
    const masked = error != null && error !== "" ? maskError(error) : null;
    await pool.query(
      `update connectors
          set stream_error = $3,
              stream_changed_at = case when stream_state is distinct from $2 then now() else stream_changed_at end,
              stream_state = $2
        where id = $1`,
      [connectionId, state, masked],
    );
  } catch {
    // best-effort only — never let stream bookkeeping escape the caller
  }
}

/**
 * Best-effort status flip to 'syncing' for a RETRYABLE mid-sync failure (ADR 0016): the connection
 * is resumable, not broken, so it never asks the person to reconnect, the scheduler keeps re-polling it,
 * and the next run resumes from the incrementally-checkpointed cursor. The (masked) reason is recorded in
 * last_error/last_error_at and served with the start of the run of failures (FAILING_SINCE), so the
 * person and the agent see that the last attempt failed; last_synced_at is left untouched (stamped ONLY
 * on a fully-successful cycle). Swallows its own failure (never throws).
 */
async function markSyncing(connectionId: string, error?: string): Promise<void> {
  try {
    const masked = error != null && error !== "" ? maskError(error) : null;
    await pool.query(
      // Status guard (#41, the markError pattern): a retryable failure racing an operator
      // pause/revoke must not flip the row back to 'syncing' — the operator verb wins.
      `update connectors set status = 'syncing', last_error = $2, last_error_at = now(), ${FAILING_SINCE}
        where id = $1 and status not in ('paused', 'revoked')`,
      [connectionId, masked],
    );
  } catch {
    // best-effort only — never let bookkeeping escape syncConnection
  }
}
