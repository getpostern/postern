// iCloud (Apple Mail) connector — read-only mail over IMAP (imapflow) with an APPLE ID + an
// APP-SPECIFIC PASSWORD (ASP; static_token custody — iCloud IMAP has no OAuth for self-host). Per
// folder the connector caches the RFC-5322 ENVELOPE only (ADR 0001) — sender/subject/dates/flags —
// never the body or attachment content. The body is fetched on demand by `folder:uid` via
// fetchRecordLive (stores NOTHING).
//
// WARM BODY DRILL (perf `live-2`): sync() still opens ONE short-lived connection per run and logs out
// in `finally` — unchanged. fetchRecordLive rides the shared warm pool (imap-warm.ts), which holds ONE
// authenticated session per connection for a bounded idle window and memoizes the discovered Sent
// path, so a burst of body reads pays the TCP+TLS+LOGIN once instead of every time. The pool owns the
// session's lifetime rules (one per credential, idle close, teardown the moment the credential stops
// being consented); the drill's observable contract is untouched.
//
// DELETION DETECTION — QRESYNC (better than the Gmail census). iCloud advertises CONDSTORE **and**
// QRESYNC (unlike Gmail, which lacks QRESYNC and forces a daily UID census), so a
// `SELECT ... (QRESYNC (uidvalidity highestmodseq))` open yields both MODSEQ flag-deltas AND
// `VANISHED (EARLIER)` expunge deltas. VANISHED UIDs become ADR-0004 tombstones directly — no census
// clock, no periodic full-UID diff. A later live sighting resurrects (the runner's upsert always
// writes deleted_at = null). A UIDVALIDITY reset (the whole generation's UIDs are invalidated) is
// handled before the folder's new generation is written: the rows Postern holds for it are re-keyed in
// place by Message-ID (src/sync/rekey.ts), so the same mail keeps its row, nothing false is recorded,
// and the old generation is never left live beside the new one (it used to be, until every folder
// reset in one run). On a run where EVERY discovered folder took the windowed full branch, the
// window-scoped reconcileObjectSnapshot still sweeps what that complete enumeration did not see
// (resurrectPresent: a census sighting clears a stale tombstone). A mixed run (any
// incremental/unwindowed folder) NEVER sweeps — an incremental fetch is not a complete enumeration.
//
// RECENCY WINDOW (ADR 0017): when ctx.windowDays is set (runner: mail-sector default 180 — the runner
// gates "apple" into MAIL_PROVIDERS), the full-resync branch bounds the backfill with a server-side
// `UID SEARCH SINCE (windowStart − 1d)` and fetches EXACTLY the returned UID set (range-compacted,
// ≤1000 UIDs per sequential fetch command); the incremental CHANGEDSINCE path stays one command and
// drops out-of-window records client-side. The window bounds FETCH, not retention: out-of-window rows
// are never tombstoned or pruned and stay reachable on demand via fetchRecordLive. windowDays null/≤0
// ⇒ the historical unbounded `1:*` behaviour exactly (no SEARCH, no sweep).
//
// DEFENSIVE against documented iCloud IMAP quirks (recon): we do NOT hard-require the
// `* ENABLED CONDSTORE QRESYNC` echo — imapflow negotiates QRESYNC and we rely on observed BEHAVIOUR
// (VANISHED events + highestModseq), never on parsing that untagged response; a malformed FETCH
// carrying an illegal sequence number (-1) with no real UID is skipped (we key on UID, never seq);
// LANGUAGE responses are ignored (imapflow handles them; nothing here parses them).
//
// SECURITY: ctx.secret is the app-specific password and ctx.username the Apple ID — both are
// CREDENTIALS. `logger:false` is REQUIRED (imapflow logs via pino otherwise — the ASP/body must never
// hit logs). Every connect/fetch failure throws a clean, secret-free Error (no ASP, Apple ID, folder
// body, or original IMAP message echoed). All diagnostics go to stderr; we emit none.

import { ImapFlow } from "imapflow";
import type {
  ImapFlowOptions,
  ListResponse,
  MailboxObject,
  FetchMessageObject,
  FetchQueryObject,
  FetchOptions,
  MessageEnvelopeObject,
  MessageStructureObject,
  ExpungeEvent,
  SearchObject,
} from "imapflow";
import { reconcileObjectSnapshot } from "../sync/runner.js";
import { sweepFence } from "../sync/fence.js";
import { heldInFolder, rekeyFolder } from "../sync/rekey.js";
import {
  credentialFingerprint,
  warmImap,
  type PathMemo,
  type WarmImapPool,
} from "./imap-warm.js";
import type {
  Connector,
  RawRecord,
  SyncContext,
  SyncPolicy,
  ActionSpec,
  ActionResult,
} from "./types.js";

// ── IMAP constants ───────────────────────────────────────────────────────────────
const IMAP_HOST = "imap.mail.me.com";
const IMAP_PORT = 993;

// Fixed synced set: INBOX + Sent, matching the Gmail/Outlook connectors. INBOX is the well-known root
// path; the Sent path is DISCOVERED via the RFC-6154 SPECIAL-USE flag (iCloud localizes "Sent
// Messages" — never hardcode it).
const SPECIAL_USE_INBOX = "\\Inbox";
const SPECIAL_USE_SENT = "\\Sent";

// The warm session's memo key for the DISCOVERED Sent path (iCloud localizes "Sent Messages"). The
// value is a folder name, never a credential; it is per connection and a miss always falls back to
// rediscovery, so a renamed/re-localized folder self-heals instead of breaking Sent reads.
const SENT_PATH_MEMO = "sent-path";

// Neutral REGISTRY `folder` enum — normalize() maps the threaded enum through this whitelist
// (Object.hasOwn lookup) so a stray key resolves to null, never a SQL surprise.
const FOLDER_ENUM: Record<string, string> = { inbox: "inbox", sent: "sent" };

// Synthetic key threaded into the stored envelope `raw` so normalize() — a pure function of a single
// record — knows the folder enum (UID is per-folder; the message itself carries no folder). Mirrors
// the Gmail `__pci_folder` pattern: ADDS a key, original fields stay.
const FOLDER_KEY = "__pci_folder";

// Envelope-metadata fetch (ADR 0001 — never the body). NOTE: no Gmail X-GM-EXT-1 fields (threadId /
// labels / emailId) — those are a Gmail extension; standard iCloud IMAP has none.
const ENVELOPE_QUERY: FetchQueryObject = {
  uid: true,
  flags: true,
  envelope: true,
  internalDate: true,
  bodyStructure: true,
};

// The by-id body drill (fetchRecordLive) — the full RFC822 source, fetched live, stored NOWHERE.
const BODY_QUERY: FetchQueryObject = {
  uid: true,
  source: true,
  envelope: true,
  bodyStructure: true,
};

const SEEN_FLAG = "\\Seen";

const DAY_MS = 24 * 60 * 60 * 1000;

// Max UIDs per windowed-backfill fetch command. Chunks are SEQUENTIAL — no IMAP command is ever
// issued while a fetch generator is mid-stream (documented imapflow deadlock); each chunk's generator
// fully drains before the next command.
const MAX_UIDS_PER_FETCH = 1000;

// ── Injectable client seam (duplicated from gmail.ts — do NOT refactor gmail.ts; small duplication
// is accepted per the spec so this connector stays self-contained). ─────────────────────────────

export interface MailboxOpenQresyncOptions {
  readOnly?: boolean;
  /** QRESYNC: the last-known HIGHESTMODSEQ (string). Triggers VANISHED (EARLIER) on open. */
  changedSince?: string;
  /** QRESYNC: the last-known UIDVALIDITY. VANISHED only flows when this matches the live value. */
  uidValidity?: bigint;
}

export interface ImapClient {
  connect(): Promise<void>;
  logout(): Promise<void>;
  /**
   * Hard socket destroy (ImapFlow has it). The warm pool's process-exit path uses it: `logout()` is
   * a round trip that cannot complete inside an 'exit' handler. Optional — nothing else needs it.
   */
  close?(): void;
  /**
   * ImapFlow's own liveness flag: false once the socket is gone. The warm pool reads it so a client
   * the library has already given up on is evicted rather than handed to the next drill. Optional.
   */
  usable?: boolean;
  list(): Promise<ListResponse[]>;
  mailboxOpen(path: string, options?: MailboxOpenQresyncOptions): Promise<MailboxObject>;
  /**
   * UID SEARCH over the open mailbox (the imapflow subset; the windowed backfill issues
   * `{since}, {uid:true}` → ascending UID array). imapflow resolves `false` on failure — the connector
   * treats that as a failed search (the backfill run fails, masked secret-free).
   */
  search(query: SearchObject, options?: { uid?: boolean }): Promise<number[] | false>;
  fetch(
    range: string,
    query: FetchQueryObject,
    options?: FetchOptions,
  ): AsyncIterableIterator<FetchMessageObject>;
  fetchOne(
    seq: string,
    query: FetchQueryObject,
    options?: FetchOptions,
  ): Promise<FetchMessageObject | false>;
  on(event: "expunge", listener: (e: ExpungeEvent) => void): unknown;
}

export type ImapClientFactory = (options: ImapFlowOptions) => ImapClient;

/** Build the imapflow connection options. `logger:false` is REQUIRED (no pino → no secret in logs);
 * `qresync:true` negotiates CONDSTORE+QRESYNC (VANISHED deletion detection). */
function buildClientOptions(user: string, pass: string): ImapFlowOptions {
  return {
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: true,
    auth: { user, pass },
    logger: false,
    qresync: true,
  };
}

/** Default factory: the real imapflow client. Tests inject a fake via the constructor. */
function defaultClientFactory(options: ImapFlowOptions): ImapClient {
  return new ImapFlow(options);
}

// ── Stored envelope `raw` shape (envelope-level only — NEVER the body) ──────────────
interface IcloudEnvelopeRaw {
  uid: number;
  envelope: MessageEnvelopeObject;
  flags: string[];
  internalDate: string | null; // ISO; the INTERNALDATE → received_at (primaryTime)
  bodyStructure?: MessageStructureObject; // MIME tree (structure metadata; no content) → has_attachments
  [FOLDER_KEY]: string; // neutral folder enum
}

/** A folder's persisted CONDSTORE/QRESYNC state (BigInts carried as strings — JSON can't hold BigInt). */
interface FolderCursor {
  uidValidity: string;
  modseq: string;
}

// ── Helpers (module-private; small duplication of gmail's pure helpers, spec-accepted) ────────

/** A Date/string IMAP timestamp → ISO 8601; null / unparseable → null. */
function toIso(v: Date | string | undefined | null): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * has_attachments from the BODYSTRUCTURE MIME tree: any attachment-disposition (or non-inline) leaf.
 * A multipart node recurses into its children; a leaf with disposition "attachment" — or any
 * disposition that isn't "inline" — counts. A plain text/plain message (no disposition) → false.
 */
function hasAttachments(node: MessageStructureObject | undefined): boolean {
  if (node == null) return false;
  if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
    return node.childNodes.some(hasAttachments);
  }
  const disp = typeof node.disposition === "string" ? node.disposition.toLowerCase() : null;
  return disp != null && disp !== "inline";
}

/** True when a FETCH response carries a usable positive-integer UID (guards the iCloud illegal
 * sequence-number `-1` quirk — a malformed untagged FETCH with no real UID is skipped). */
function hasUsableUid(msg: FetchMessageObject): boolean {
  return typeof msg.uid === "number" && Number.isInteger(msg.uid) && msg.uid > 0;
}

// ── The record of changes (ADR 0042; docs/specs/know-what-changed.windows.design.md, section 11) ──
// Two reserved cursor keys (iCloud has no census clock; VANISHED is the deletion path):
//   `_window` — the window, in days, for which the folder state in this cursor is complete. A window that
//     grows past it makes every folder read again over the new window (a backfill). Its presence is also
//     what lets a window change keep this cursor (keepsCursorOnWindowChange): a cursor without it was
//     written before this build and is cleared, exactly as before.
//   `_watch` — per folder, the UIDVALIDITY and HIGHESTMODSEQ that the FIRST LOAD read: the watch line.
//     It is set by every run while the first load is not over (ctx.watchingSince === null, also after an
//     erase), kept after it, and dropped for a folder whose UIDVALIDITY changes.
// A mail that a backfill brings in is loaded history only when the SOURCE says it was in this folder,
// unchanged, when the first load read the folder: its MODSEQ is at or below the folder's watch line, in
// the same UIDVALIDITY. RFC 7162 gives a mail delivered, copied or moved into a folder a MODSEQ above
// every earlier one, and any flag change raises it, so a mail moved in or changed while Postern watched is
// above the line and is recorded. No watch line, no MODSEQ, another UIDVALIDITY: no claim (recorded).
const WINDOW_KEY = "_window";
const WATCH_KEY = "_watch";

/** The claim's declared reason (SyncPolicy.claims; the Apple composite declares it for its mail part). */
export const ICLOUD_MAIL_BACKFILL_CLAIM =
  "the mail window grew: the source says the mail was in this folder, unchanged, when the first load read " +
  "it (its MODSEQ is at or below the folder's highest MODSEQ at the first load, in the same UIDVALIDITY)";

interface ParsedCursor {
  folders: Record<string, FolderCursor>;
  /** `_window`: the window (days) the folder state is complete for; null in a cursor from before it. */
  windowDays: number | null;
  /** `_watch`: per folder, what the first load read. */
  watch: Record<string, FolderCursor>;
}

/** `{folder: {uidValidity, modseq}}` from untrusted JSON; anything else is dropped. */
function folderStates(v: unknown): Record<string, FolderCursor> {
  const out: Record<string, FolderCursor> = {};
  if (v == null || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, f] of Object.entries(v as Record<string, unknown>)) {
    if (f == null || typeof f !== "object" || Array.isArray(f)) continue;
    const o = f as Record<string, unknown>;
    if (typeof o.uidValidity === "string" && typeof o.modseq === "string" && /^[0-9]+$/.test(o.modseq)) {
      out[k] = { uidValidity: o.uidValidity, modseq: o.modseq };
    }
  }
  return out;
}

/**
 * Parse the per-folder CONDSTORE cursor map; a missing/garbled cursor starts fresh (full resync).
 * Keys starting with `_` are reserved, never folders (folder keys come from FOLDER_ENUM).
 */
function parseCursor(cursor: string | undefined): ParsedCursor {
  const out: ParsedCursor = { folders: {}, windowDays: null, watch: {} };
  if (!cursor) return out;
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (k === WINDOW_KEY) {
          if (typeof v === "number" && Number.isInteger(v) && v > 0) out.windowDays = v;
        } else if (k === WATCH_KEY) {
          out.watch = folderStates(v);
        } else if (!k.startsWith("_")) {
          const one = folderStates({ [k]: v });
          if (one[k]) out.folders[k] = one[k];
        }
      }
    }
  } catch {
    // garbled cursor → fall through to a fresh delta (full resync)
  }
  return out;
}

/**
 * Compact an ascending, deduped UID array into IMAP UID-set range strings ("101:103,107"), with at
 * most `maxPerChunk` UIDs per chunk — the windowed backfill fetches EXACTLY the searched set, never
 * `1:*`, and never more than MAX_UIDS_PER_FETCH UIDs in one fetch command. Empty input → no chunks.
 */
function compactUidRanges(uids: number[], maxPerChunk: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < uids.length; i += maxPerChunk) {
    const slice = uids.slice(i, i + maxPerChunk);
    const parts: string[] = [];
    let start = slice[0];
    let prev = slice[0];
    for (let j = 1; j < slice.length; j++) {
      const u = slice[j];
      if (u === prev + 1) {
        prev = u;
        continue;
      }
      parts.push(start === prev ? String(start) : `${start}:${prev}`);
      start = prev = u;
    }
    parts.push(start === prev ? String(start) : `${start}:${prev}`);
    chunks.push(parts.join(","));
  }
  return chunks;
}

/** Build an envelope RawRecord — envelope raw + threaded folder enum (NEVER the body). */
function toRawRecord(msg: FetchMessageObject, folderEnum: string): RawRecord {
  const raw: IcloudEnvelopeRaw = {
    uid: msg.uid,
    envelope: msg.envelope ?? {},
    flags: msg.flags ? Array.from(msg.flags) : [],
    internalDate: toIso(msg.internalDate),
    bodyStructure: msg.bodyStructure,
    [FOLDER_KEY]: folderEnum,
  };
  return { object: "message", externalId: `${folderEnum}:${msg.uid}`, raw };
}

/** Best-effort logout; never lets a teardown failure escape (and never logs a secret). */
async function safeLogout(client: ImapClient): Promise<void> {
  try {
    await client.logout();
  } catch {
    // best-effort — the short-lived connection is being discarded anyway
  }
}

/** What `openDrillMailbox` resolved: whether a mailbox is open, which path, and via the memo or not. */
interface OpenedMailbox {
  ok: boolean;
  path: string | null;
  /** True when the path came from the memo rather than a fresh SPECIAL-USE discovery. */
  fromMemo: boolean;
}

/**
 * Open the drill's mailbox (per drill — SELECT is how UIDVALIDITY is re-checked, and skipping it is
 * how a stale UID would be served against a new generation). INBOX is the well-known root. Sent is
 * DISCOVERED via the RFC-6154 SPECIAL-USE flag — iCloud localizes "Sent Messages", so it is never
 * hardcoded — but the discovered path is memoized per connection, so only the FIRST Sent drill pays
 * the LIST round trip. A memoized path that no longer OPENS (renamed away, or a dead session) is
 * forgotten and rediscovered; when it was the session that died, the LIST throws too and the warm
 * pool degrades the whole drill to a fresh dial.
 *
 * `ok: false` means no Sent folder could be resolved at all — the drill then reports the record gone
 * (ADR 0004), exactly as before.
 */
async function openDrillMailbox(
  client: ImapClient,
  folderEnum: string,
  memo: PathMemo,
): Promise<OpenedMailbox> {
  if (folderEnum === "inbox") {
    await client.mailboxOpen("INBOX", { readOnly: true });
    return { ok: true, path: "INBOX", fromMemo: false };
  }
  const memoized = memo.get(SENT_PATH_MEMO);
  if (memoized != null) {
    try {
      await client.mailboxOpen(memoized, { readOnly: true });
      return { ok: true, path: memoized, fromMemo: true };
    } catch {
      memo.clear(SENT_PATH_MEMO); // stale memo — fall through to rediscovery
    }
  }
  const boxes = await client.list();
  const sent = boxes.find((b) => b.specialUse === SPECIAL_USE_SENT);
  if (!sent) return { ok: false, path: null, fromMemo: false }; // unresolvable → truthfully "gone"
  memo.set(SENT_PATH_MEMO, sent.path);
  await client.mailboxOpen(sent.path, { readOnly: true });
  return { ok: true, path: sent.path, fromMemo: false };
}

/**
 * Fetch the body, and do not believe a miss that the MEMO could have caused.
 *
 * A remembered Sent path that no longer opens is self-healing (the open throws, the memo is
 * dropped). The dangerous case is the one that does NOT throw: a folder renamed OVER the remembered
 * path. The open succeeds, the wrong mailbox is selected, the UID is absent, and the drill reports a
 * live message as gone — permanently, because nothing ever invalidates a memo that still opens. So
 * when a miss comes from a memoized path, drop the memo, rediscover, and ask once more; only a miss
 * in the genuinely rediscovered folder is a truthful "gone". The extra LIST is paid only on a Sent
 * miss, never on the hit path.
 */
async function fetchBodyByUid(
  client: ImapClient,
  folderEnum: string,
  uid: number,
  memo: PathMemo,
): Promise<FetchMessageObject | null> {
  const opened = await openDrillMailbox(client, folderEnum, memo);
  if (!opened.ok) return null;
  const msg = await client.fetchOne(String(uid), BODY_QUERY, { uid: true });
  if (msg) return msg;
  if (!opened.fromMemo) return null; // a fresh discovery already saw the real folder — truly gone

  memo.clear(SENT_PATH_MEMO);
  const rediscovered = await openDrillMailbox(client, folderEnum, memo);
  if (!rediscovered.ok || rediscovered.path === opened.path) return null; // same folder, same answer
  const retried = await client.fetchOne(String(uid), BODY_QUERY, { uid: true });
  return retried ? retried : null;
}

// ── Connector ────────────────────────────────────────────────────────────────────────

/**
 * The REGISTRY `mail` scalars minus `id` (the runner injects `id`). Shape-identical to the Gmail /
 * Microsoft rows — iCloud leaves `thread_id`/`snippet`/`importance` null (standard IMAP has no
 * thread id or snippet; importance is an Outlook-only enrichment).
 */
export interface MailMessageRow {
  source_object_id: string; // "<folderEnum>:<uid>" (UID is per-folder + UIDVALIDITY)
  thread_id: string | null; // null (standard IMAP has no thread id)
  message_id_header: string | null; // ENVELOPE.messageId (RFC 5322 Message-ID)
  from_address: string | null; // ENVELOPE.from[0].address
  from_name: string | null; // ENVELOPE.from[0].name
  sender_address: string | null; // ENVELOPE.sender[0].address when ≠ from, else null
  subject: string | null;
  snippet: string | null; // null in V0 (IMAP has no snippet)
  sent_at: string | null; // ENVELOPE.date
  received_at: string | null; // INTERNALDATE (primaryTime / default sort)
  is_read: boolean | null; // FLAGS has \Seen
  has_attachments: boolean | null; // derived from BODYSTRUCTURE
  folder: string | null; // neutral enum: inbox | sent
  importance: string | null; // null (Outlook-only enrichment)
}

/** iCloud (Apple) IMAP mail connector (read-only; envelope-only cache; body on demand). */
export class IcloudMailConnector implements Connector<MailMessageRow> {
  readonly provider = "apple";
  readonly sector = "mail";
  readonly objectType = "message"; // matches REGISTRY mail.object

  // Poll source (no IDLE). iCloud publishes no documented IMAP rate limits — a conservative 10-min
  // default with a 5-min floor keeps a short-lived sequential envelope poll well inside any reality.
  readonly policy: SyncPolicy = {
    mode: "poll",
    defaultIntervalSec: 600,
    minIntervalSec: 300,
    freshnessToleranceSec: 600,
    supportsIncremental: true,
    // The record of changes: the one claim, made only by a backfill of a grown window (see WATCH_KEY).
    claims: { message: { appeared: ICLOUD_MAIL_BACKFILL_CLAIM } },
  };

  // Read-only this wave (send/flag/move would trigger the read|act split first).
  readonly actions: ActionSpec[] = [];

  private readonly makeClient: ImapClientFactory;
  private readonly warm: WarmImapPool;

  /**
   * `makeClient` is injectable for tests; production uses the real imapflow client. `warm` is the
   * held-session pool the BODY DRILL rides (sync() never reuses a session — it is a long, bounded
   * run of its own); production shares the one process-wide pool with the Gmail connector, tests
   * pass their own so no suite inherits another's held session and no unit test reaches the
   * DB-backed consent probe.
   */
  constructor(makeClient: ImapClientFactory = defaultClientFactory, warm: WarmImapPool = warmImap) {
    this.makeClient = makeClient;
    this.warm = warm;
  }

  /**
   * Walk INBOX + Sent per-folder CONDSTORE/QRESYNC, yielding envelope-metadata RawRecords (+ VANISHED
   * tombstones). ctx.username/ctx.secret authenticate; ctx.cursor is a JSON map
   * { folderEnum: {uidValidity, modseq} }.
   * Per folder, sequentially:
   *   - open with QRESYNC params when a cursor exists (→ VANISHED EARLIER on open);
   *   - UIDVALIDITY mismatch → re-key the held rows to the new UIDs first (rekeyAfterReset), then a
   *     FULL read; a first run (an erase clears the cursor, so also the first run after it) and a window
   *     grown past `_window` are FULL reads too — windowed (ctx.windowDays > 0): UID SEARCH SINCE (windowStart − 1d pad) then fetch
   *     EXACTLY that UID set (range-compacted, ≤1000 UIDs per sequential fetch command); unwindowed: the
   *     historical `1:*` fetch. A mail a grown window brings in is claimed as loaded history only below
   *     the folder's watch line (`_watch`);
   *   - else INCREMENTAL: fetch("1:*", …, changedSince:<storedModseq>) — one pass catches new messages
   *     AND flag changes (\Seen → is_read); messages older than the kept window are skipped client-side.
   * The sweep: ONLY on a run where EVERY discovered folder took the windowed full branch (a complete
   * windowed enumeration across the connection), rows that enumeration did not see are swept via the
   * window-scoped reconcileObjectSnapshot (resurrectPresent: a census sighting clears a stale
   * tombstone). A mixed run (any incremental/unwindowed folder, or a folder present in the stored
   * cursor but missing from discovery) NEVER sweeps — an incremental fetch is not a complete
   * enumeration, and a mass-tombstone off a partial enumeration is the hazard.
   * The cursor map rides the LAST record (one-record look-behind; O(1) buffer). ONE short-lived
   * connection per run, logout() in finally; no IDLE.
   */
  async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
    const username = ctx.username;
    const pass = ctx.secret;
    if (!username || !pass) throw new Error("icloud-mail: missing app-specific password or username");

    // Window derivation (per run — the window slides forward every poll).
    // windowDays null/undefined/≤0 ⇒ historical behaviour EXACTLY: unbounded 1:*, no SEARCH, no sweep.
    const windowDays = ctx.windowDays;
    const windowed = typeof windowDays === "number" && Number.isFinite(windowDays) && windowDays > 0;
    const runStartedAt = new Date();
    // The sweep's fence, apart from the window's clock: sweepFence orders it against the rows' stamps
    // (src/sync/fence.ts). The window and both its bounds stay on the wall clock. Taken before the first record.
    const sweptFrom = sweepFence();
    const windowStartMs = windowed ? runStartedAt.getTime() - windowDays * DAY_MS : 0;
    // The 1-day pad absorbs INTERNALDATE date-granularity (RFC 3501 SINCE is date-granular).
    const searchSince = new Date(windowStartMs - DAY_MS);

    const client = this.makeClient(buildClientOptions(username, pass));
    // VANISHED UIDs land here keyed by mailbox path (QRESYNC EXPUNGE carries the uid).
    const vanishedByPath = new Map<string, number[]>();

    try {
      await client.connect();
      client.on("expunge", (e: ExpungeEvent) => {
        if (e.vanished && typeof e.uid === "number") {
          const arr = vanishedByPath.get(e.path) ?? [];
          arr.push(e.uid);
          vanishedByPath.set(e.path, arr);
        }
      });

      const folders = await this.discoverFolders(client);
      const { folders: cursorMap, windowDays: keptDays, watch } = parseCursor(ctx.cursor);
      const nextMap: Record<string, FolderCursor> = { ...cursorMap };
      // The record of changes (section 11 of the design note). The runner says `null` while the first
      // load is not over (a Date after it; undefined only for a caller that is not the runner).
      const firstLoad = ctx.watchingSince === null;
      const watching = ctx.watchingSince instanceof Date;
      // The window grew past what the folder state is complete for: read every folder again over it.
      const grown = windowed && keptDays != null && windowDays > keptDays;
      // The incremental pass keeps the larger of the two windows fresh while the cursor still says the
      // larger one, so a window shrunk and grown back with no cursor write in between misses nothing.
      const keepFromMs = windowed ? runStartedAt.getTime() - Math.max(windowDays, keptDays ?? 0) * DAY_MS : 0;
      const nextWatch: Record<string, FolderCursor> = { ...watch };
      // One-record look-behind so the final, fully-built cursor map rides the LAST yielded record.
      let pending: RawRecord | null = null;

      // UIDVALIDITY-reset cleanup accounting. The sweep runs ONLY on a run where every discovered
      // folder produced a COMPLETE windowed enumeration (every folder took the windowed full-resync
      // branch) — otherwise a partial enumeration could mass-tombstone real rows.
      const censusSoids = new Set<string>();
      let completeEnumeration = windowed; // false the moment any folder is incremental/unwindowed

      // Folder-vanish guard: a folder present in the STORED cursor that is absent from THIS run's
      // discovered set means we have no enumeration for it — sweeping would falsely tombstone its
      // rows. Withhold the sweep.
      if (windowed) {
        const discovered = new Set(folders.map((f) => f.enum));
        for (const key of Object.keys(cursorMap)) {
          if (!discovered.has(key)) completeEnumeration = false;
        }
      }

      for (const folder of folders) {
        const stored = Object.hasOwn(cursorMap, folder.enum) ? cursorMap[folder.enum] : undefined;
        const mbox = stored
          ? await client.mailboxOpen(folder.path, {
              readOnly: true,
              changedSince: stored.modseq,
              uidValidity: BigInt(stored.uidValidity),
            })
          : await client.mailboxOpen(folder.path, { readOnly: true });

        const liveUidValidity = mbox.uidValidity.toString();
        // A reset: the folder's UIDs were renumbered (UIDVALIDITY moved). Not a folder of new mail.
        const reset = stored != null && stored.uidValidity !== liveUidValidity;
        // A FULL read of the folder over the window: its first read (also the first after an erase, which
        // clears the cursor: src/changes/first-load.ts), a reset, a window that grew.
        const full = stored == null || reset || grown;

        // The watch line: what the first load reads; dropped when the folder's UIDVALIDITY moves.
        if (firstLoad) {
          if (mbox.highestModseq != null) {
            nextWatch[folder.enum] = { uidValidity: liveUidValidity, modseq: mbox.highestModseq.toString() };
          } else {
            delete nextWatch[folder.enum];
          }
        } else if (Object.hasOwn(nextWatch, folder.enum) && nextWatch[folder.enum].uidValidity !== liveUidValidity) {
          delete nextWatch[folder.enum];
        }
        const line =
          watching && full && !reset && Object.hasOwn(nextWatch, folder.enum)
            ? BigInt(nextWatch[folder.enum].modseq)
            : null;
        /** The record for one fetched mail, claimed only as loaded history below the watch line. */
        const record = (msg: FetchMessageObject): RawRecord => {
          const rec = toRawRecord(msg, folder.enum);
          if (line != null && typeof msg.modseq === "bigint" && msg.modseq <= line) rec.claim = "appeared";
          return rec;
        };

        // Re-key the rows Postern holds for a reset folder BEFORE its new generation is written, so each
        // mail keeps its own row (src/sync/rekey.ts). Matched by a Message-ID unique in the folder.
        if (reset) {
          await this.rekeyAfterReset(
            client,
            ctx.connectionId,
            folder.enum,
            stored.uidValidity,
            windowed ? searchSince : null,
            typeof mbox.exists === "number" ? mbox.exists : null,
          );
        }

        // VANISHED → tombstones, but only when UIDVALIDITY is stable (on a reset the old UIDs are
        // meaningless; the server sends no VANISHED for a mismatched UIDVALIDITY anyway).
        if (stored != null && !reset) {
          for (const uid of vanishedByPath.get(folder.path) ?? []) {
            const del: RawRecord = {
              object: "message",
              deleted: true,
              externalId: `${folder.enum}:${uid}`,
              raw: null,
            };
            if (pending) yield pending;
            pending = del;
          }
        }

        if (full && windowed) {
          // WINDOWED FULL RESYNC (first run / UIDVALIDITY reset / first load / a grown window): UID SEARCH SINCE (window − 1d pad),
          // then fetch EXACTLY the returned set — never 1:*. A `false` result means the search itself
          // failed: the backfill can't proceed (throw; the catch masks it secret-free). An EMPTY
          // array is a complete, legitimate enumeration (zero in-window messages).
          const found = await client.search({ since: searchSince }, { uid: true });
          if (found === false) throw new Error("icloud-mail: sync failed");
          const uids = [...new Set(found)].sort((a, b) => a - b);
          for (const uid of uids) censusSoids.add(`${folder.enum}:${uid}`);
          for (const range of compactUidRanges(uids, MAX_UIDS_PER_FETCH)) {
            // Sequential chunks: each fetch generator fully drains before the next IMAP command.
            for await (const msg of client.fetch(range, ENVELOPE_QUERY, { uid: true })) {
              if (!hasUsableUid(msg)) continue; // iCloud illegal-seq -1 guard
              const rec = record(msg);
              if (pending) yield pending;
              pending = rec;
            }
          }
        } else if (full) {
          // UNWINDOWED FULL RESYNC — the historical all-history behaviour: one 1:* fetch, no SEARCH.
          // No complete windowed enumeration ⇒ no sweep this run.
          completeEnumeration = false;
          for await (const msg of client.fetch("1:*", ENVELOPE_QUERY, { uid: true })) {
            if (!hasUsableUid(msg)) continue;
            const rec = record(msg);
            if (pending) yield pending;
            pending = rec;
          }
        } else {
          // INCREMENTAL — the single CHANGEDSINCE command (response proportional to changed messages
          // per RFC 7162). Not a complete enumeration ⇒ no sweep this run. Skip (don't yield)
          // out-of-window messages — a flag flip on ancient mail no longer pulls it into the cache.
          completeEnumeration = false;
          const iter = client.fetch("1:*", ENVELOPE_QUERY, {
            uid: true,
            changedSince: BigInt(stored.modseq),
          });
          for await (const msg of iter) {
            if (!hasUsableUid(msg)) continue;
            if (windowed) {
              const ms = msg.internalDate ? new Date(msg.internalDate).getTime() : NaN;
              // Skip only when provably older than the kept window − 1d (same pad as the search);
              // a missing/garbled INTERNALDATE flows (fail-open — never silently drop data).
              if (Number.isFinite(ms) && ms < keepFromMs - DAY_MS) continue;
            }
            const rec = toRawRecord(msg, folder.enum);
            if (pending) yield pending;
            pending = rec;
          }
        }

        const newModseq =
          mbox.highestModseq != null ? mbox.highestModseq.toString() : (stored?.modseq ?? "0");
        nextMap[folder.enum] = { uidValidity: liveUidValidity, modseq: newModseq };
      }

      // The complete-enumeration sweep — only on a fully-enumerated run (every discovered folder took
      // the windowed full branch). A reset's old generation is already re-keyed or removed by then. Runs before the final `pending` yield, and
      // reconcileObjectSnapshot FLUSHES the runner's open write buffer for this connection before it
      // sweeps (perf-ingest-batching), so every earlier record of this run is on disk with
      // ingested_at ≥ sweptFrom — inside the fence. A live `pending` is in censusSoids (its fetch
      // was censused), so it can never be swept either.
      // `from = windowStart + 1d` sits one day INSIDE the padded search bound, so a date-skewed
      // boundary row can never be falsely tombstoned. resurrectPresent clears a stale tombstone on a
      // census sighting (ADR 0004 self-healing).
      if (windowed && completeEnumeration) {
        await reconcileObjectSnapshot(
          ctx.connectionId,
          "mail",
          "message",
          censusSoids,
          sweptFrom,
          {
            column: "received_at",
            from: new Date(windowStartMs + DAY_MS),
            to: runStartedAt,
            resurrectPresent: true,
          },
        );
      }

      const cursorOut: Record<string, unknown> = { ...nextMap };
      if (windowed) cursorOut[WINDOW_KEY] = windowDays;
      if (Object.keys(nextWatch).length > 0) cursorOut[WATCH_KEY] = nextWatch;
      if (pending) {
        pending.cursor = JSON.stringify(cursorOut);
        yield pending;
      } else {
        // Zero-record run: no record to carry the cursor, and we never invent one. What the run learned
        // (a new UIDVALIDITY after a reset, the window) is still stored, through the runner
        // (SyncContext.keepCursor): without it every later run would be a reset again.
        ctx.keepCursor?.(JSON.stringify(cursorOut));
      }
    } catch (err) {
      // Keep our own clean guards; mask any IMAP/library error to a secret-free message.
      if (err instanceof Error && err.message.startsWith("icloud-mail:")) throw err;
      throw new Error("icloud-mail: sync failed");
    } finally {
      await safeLogout(client);
    }
  }

  /** Map an IMAP envelope record → the REGISTRY `mail` scalars (never `id`/`raw`). */
  normalize(rec: RawRecord): MailMessageRow {
    const r = rec.raw as IcloudEnvelopeRaw;
    const env: MessageEnvelopeObject = r.envelope ?? {};
    const from0 = env.from?.[0];
    const sender0 = env.sender?.[0];
    const fromAddr = from0?.address ?? null;
    const senderAddr = sender0?.address ?? null;
    const folderEnum = typeof r[FOLDER_KEY] === "string" ? r[FOLDER_KEY] : "";
    const folder = Object.hasOwn(FOLDER_ENUM, folderEnum) ? FOLDER_ENUM[folderEnum] : null;
    return {
      source_object_id: `${folderEnum}:${r.uid}`,
      thread_id: null, // standard IMAP has no thread id
      message_id_header: env.messageId ?? null,
      from_address: fromAddr,
      from_name: from0?.name ?? null,
      // sender only when it genuinely differs from `from` (delegate/shared), else null.
      sender_address: senderAddr != null && senderAddr !== fromAddr ? senderAddr : null,
      subject: env.subject ?? null,
      snippet: null, // V0: IMAP has no snippet
      sent_at: toIso(env.date),
      received_at: r.internalDate ?? null, // INTERNALDATE → primaryTime / default sort
      is_read: Array.isArray(r.flags) ? r.flags.includes(SEEN_FLAG) : null,
      has_attachments: hasAttachments(r.bodyStructure),
      folder,
      importance: null, // Outlook-only enrichment
    };
  }

  /** Deterministic strong keys: { message_id: RFC 5322 Message-ID header }. */
  strongKeys(rec: RawRecord): Record<string, string> {
    const r = rec.raw as IcloudEnvelopeRaw | undefined;
    const out: Record<string, string> = {};
    const header = r?.envelope?.messageId; // RFC 5322 Message-ID
    if (header != null && header !== "") out.message_id = String(header);
    return out;
  }

  /**
   * The fetch_live {id} drill: parse "<folder>:<uid>", get a client (ctx.username + ctx.secret), open
   * the folder, FETCH the full RFC822 source by UID, and return it as the raw payload. Stores NOTHING
   * (footprint-limited; ADR 0001). A UID miss — including a changed UIDVALIDITY since the cache write —
   * returns null (truthful "gone"; ADR 0004).
   *
   * WARM SESSION (perf `live-2`): mail bodies are never cached, so every "read this email" lands here
   * and used to pay a fresh TCP+TLS+LOGIN against imap.mail.me.com. The client now comes from a pool
   * that holds ONE authenticated session per connection for a bounded idle window and memoizes the
   * discovered Sent path, so the second and third drill of a burst skip both the dial and the LIST.
   * The observable contract is unchanged: same bodies, same null on a UID/UIDVALIDITY miss, same
   * secret-free errors, and the FIRST drill runs exactly the sequence it always did. A held session
   * that has gone stale degrades to a fresh dial inside the pool. Its lifetime rules (one per
   * credential, idle close, teardown the moment the credential stops being consented) live in
   * imap-warm.ts.
   */
  async fetchRecordLive(ctx: SyncContext, sourceObjectId: string): Promise<unknown> {
    const username = ctx.username;
    const pass = ctx.secret;
    if (!username || !pass) throw new Error("icloud-mail: missing app-specific password or username");

    const sep = sourceObjectId.indexOf(":");
    if (sep <= 0) throw new Error("icloud-mail: malformed record id");
    const folderEnum = sourceObjectId.slice(0, sep);
    if (!Object.hasOwn(FOLDER_ENUM, folderEnum)) throw new Error("icloud-mail: unknown folder");
    // A parked key (`folder:uid@<old UIDVALIDITY>.<n>`, src/sync/rekey.ts): the folder's ids were reset
    // and no mail of the new generation could be named for this row. Its UID means nothing now: asking for
    // it would serve another mail's body. The mail may still be in the folder (no Message-ID, or one that
    // mails share), so the honest answer is "cannot be read by this id", not "gone". A parked row whose mail
    // is provably gone was already marked removed by the re-key.
    if (/^[0-9]+@/.test(sourceObjectId.slice(sep + 1))) {
      throw new Error("icloud-mail: this mail's folder was renumbered by the server; it can no longer be read by this id");
    }
    const uid = Number(sourceObjectId.slice(sep + 1));
    if (!Number.isInteger(uid) || uid <= 0) throw new Error("icloud-mail: malformed record id");

    try {
      return await this.warm.use<ImapClient, unknown>({
        // Namespaced by provider so the two IMAP connectors can never collide on one connection id.
        key: `apple-mail:${ctx.connectionId}`,
        userId: ctx.userId,
        connectionId: ctx.connectionId,
        secretRef: ctx.secretRef,
        // The pool compares credential material without ever holding it: a re-pasted app-specific
        // password changes the digest, so the session it authenticated is closed rather than reused.
        fingerprint: credentialFingerprint(username, pass),
        dial: async () => {
          const client = this.makeClient(buildClientOptions(username, pass));
          try {
            await client.connect();
          } catch (err) {
            // The pre-warm code logged out in `finally`, so a half-open client from a failed
            // connect was always torn down here. Keep that exactly — then rethrow untouched.
            await safeLogout(client);
            throw err;
          }
          return client;
        },
        run: async (client, memo) => {
          const msg = await fetchBodyByUid(client, folderEnum, uid, memo);
          if (!msg) return null; // UID miss (incl. UIDVALIDITY changed) → source says gone (ADR 0004)
          return {
            uid: msg.uid,
            source: msg.source ? msg.source.toString("utf8") : null,
            envelope: msg.envelope ?? null,
            bodyStructure: msg.bodyStructure ?? null,
          };
        },
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("icloud-mail:")) throw err;
      throw new Error("icloud-mail: live record fetch failed");
    }
  }

  /** Read-only: no actions on the source side (IMAP read path only). */
  async execute(): Promise<ActionResult> {
    throw new Error("IcloudMailConnector has no actions (mail is read-only this wave)");
  }

  /**
   * A window change keeps a cursor of this build (it carries `_window`): the next run compares the
   * window and reads the folders again itself, and the watch line survives. A cursor from before is
   * cleared, exactly as before (it holds no watch line and does not say its window).
   */
  keepsCursorOnWindowChange(cursor: string): boolean {
    return parseCursor(cursor).windowDays != null;
  }

  /**
   * A folder's UIDVALIDITY moved: move the rows Postern holds for it to the new UIDs of the same mails
   * (src/sync/rekey.ts) before the new generation is written. The identity is the Message-ID, read with
   * the ENVELOPE (the same parse that filled `message_id_header`), over the dates Postern holds for the
   * folder, or the window when that reaches back further. A Message-ID that two mails of the new
   * generation share matches nothing; a mail without one matches nothing. `windowSince` is the window's
   * search date (null: unwindowed, the whole folder). Commands run one after another.
   */
  private async rekeyAfterReset(
    client: ImapClient,
    connectionId: string,
    folderEnum: string,
    oldUidValidity: string,
    windowSince: Date | null,
    exists: number | null,
  ): Promise<void> {
    const prefix = `${folderEnum}:`;
    const held = await heldInFolder({ connectionId, sector: "mail", object: "message", prefix, dateColumn: "received_at" });
    if (held.rows === 0) return;
    let ranges = ["1:*"];
    // How many mails the scan must see to be complete: the SEARCH's count, or the folder's size.
    let expected = exists;
    if (windowSince != null && held.oldest != null) {
      const since = new Date(Math.min(windowSince.getTime(), held.oldest.getTime() - DAY_MS));
      const found = await client.search({ since }, { uid: true });
      if (found === false) throw new Error("icloud-mail: sync failed");
      const uids = [...new Set(found)].sort((a, b) => a - b);
      expected = uids.length;
      ranges = compactUidRanges(uids, MAX_UIDS_PER_FETCH);
    }
    // identity → key; null when two mails of the new generation share one (then neither is matched).
    const seen = new Map<string, string | null>();
    let fetched = 0;
    for (const range of ranges) {
      for await (const msg of client.fetch(range, { uid: true, envelope: true }, { uid: true })) {
        if (!hasUsableUid(msg)) continue;
        fetched++;
        const id = msg.envelope?.messageId;
        if (typeof id !== "string" || id === "") continue;
        seen.set(id, seen.has(id) ? null : `${prefix}${msg.uid}`);
      }
    }
    const found = new Map<string, string>();
    for (const [id, key] of seen) if (key != null) found.set(id, key);
    await rekeyFolder({
      connectionId,
      sector: "mail",
      object: "message",
      prefix,
      generation: oldUidValidity,
      identity: { column: "message_id_header" },
      found,
      // Every identity the folder holds, over every date Postern holds for it, only when the scan saw
      // every mail it asked for: then a held row whose identity is not among them is provably gone. A
      // scan that came back short proves nothing, and nothing is removed for its absence.
      present: expected != null && fetched >= expected ? new Set(seen.keys()) : null,
      // The span this run reads again: an unmatched row dated inside it is gone, or comes back as new.
      removeFrom: windowSince ?? new Date(0),
      dateColumn: "received_at",
    });
  }

  /**
   * Discover the synced folders: INBOX (well-known root) + the localized Sent folder, found via the
   * RFC-6154 SPECIAL-USE `\Sent` flag (NEVER hardcode "Sent Messages"). Sent is optional — if the
   * account exposes none, only INBOX is synced.
   */
  private async discoverFolders(client: ImapClient): Promise<Array<{ path: string; enum: string }>> {
    const boxes = await client.list();
    const out: Array<{ path: string; enum: string }> = [];
    const inbox =
      boxes.find((b) => b.specialUse === SPECIAL_USE_INBOX) ??
      boxes.find((b) => b.path.toUpperCase() === "INBOX");
    out.push({ path: inbox?.path ?? "INBOX", enum: "inbox" });
    const sent = boxes.find((b) => b.specialUse === SPECIAL_USE_SENT);
    if (sent) out.push({ path: sent.path, enum: "sent" });
    return out;
  }
}
