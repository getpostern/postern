// iCloud Mail IMAP fixtures — production string forms of the IMAP ENVELOPE / FLAGS / BODYSTRUCTURE
// the imapflow `fetch` call yields, plus a small configurable FAKE imapflow client for the
// network-free unit tests and the DB round-trip.
//
// Message shapes mirror what imapflow returns for `{ envelope, flags, internalDate, bodyStructure,
// uid }` — NOTE: no Gmail X-GM extensions (threadId/labels/emailId); standard iCloud IMAP has none.
// An ENVELOPE carries from/sender (name+address), subject, messageId, and a Date `date`; FLAGS is a
// Set ("\\Seen" → read); BODYSTRUCTURE is a MIME tree (an attachment leaf has a non-inline
// disposition). The by-id body result adds `source` (the RFC822 Buffer) — fetched on demand, never
// stored. The fake client supports per-run "rounds" so the DB test can drive initial → VANISHED →
// re-sighting against one registered connector. UID SEARCH (the windowed backfill) is served per
// folder — `searchUids` (default: the uids of `messages`), `searchFails` (resolves false), or
// `searchThrows` (rejects, embedding the ASP to prove masking) — and every search call is recorded on
// the handle ({path, query}). fetch() honors the requested UID range, so exact-set windowed fetches
// are meaningfully asserted.
//
// WARM-SESSION SUPPORT: `handle.connects` / `handle.listCalls` are the counters the warm-client tests
// read (a reused session dials zero more times and re-LISTs zero more times);
// `handle.killOpenConnections()` drops every live client the way a server-side idle disconnect does,
// and `handle.renameFolder()` mutates a folder path in place so a memoized Sent path can be falsified
// against a session that is still open.

import type {
  ImapFlowOptions,
  ListResponse,
  MailboxObject,
  FetchMessageObject,
  FetchOptions,
  ExpungeEvent,
  SearchObject,
} from "imapflow";
import type { ImapClient, ImapClientFactory } from "./icloud-mail.js";

// ── Folder identity ─────────────────────────────────────────────────────────────────
export const INBOX_PATH = "INBOX";
// A LOCALIZED Sent path — the connector must DISCOVER it via SPECIAL-USE `\Sent`, never hardcode it.
export const SENT_PATH = "Sent Messages";
export const ARCHIVE_PATH = "Archive"; // a decoy: present in LIST, must NOT be synced

export const UIDVALIDITY_INBOX = 30_000n;
export const UIDVALIDITY_SENT = 40_000n;

// ── Messages (envelope only — no body) ────────────────────────────────────────────────

/** Unread, with a PDF attachment. from === sender (no delegate). uid 501. */
export const INBOX_MSG_1: FetchMessageObject = {
  seq: 1,
  uid: 501,
  flags: new Set<string>(), // unread (no \Seen)
  internalDate: new Date("2026-06-12T09:30:00.000Z"),
  envelope: {
    date: new Date("2026-06-12T09:29:55.000Z"),
    subject: "Family trip itinerary",
    messageId: "<icloud-inbox-0001@mail.me.com>",
    from: [{ name: "Alice Sender", address: "alice@icloud.example.com" }],
    sender: [{ name: "Alice Sender", address: "alice@icloud.example.com" }],
    to: [{ name: "Operator", address: "operator@icloud.com" }],
  },
  bodyStructure: {
    type: "multipart/mixed",
    childNodes: [
      { type: "text/plain" },
      {
        type: "application/pdf",
        disposition: "attachment",
        dispositionParameters: { filename: "itinerary.pdf" },
      },
    ],
  },
};

/** Read, no attachment, DELEGATE sender (≠ from). uid 502. */
export const INBOX_MSG_2: FetchMessageObject = {
  seq: 2,
  uid: 502,
  flags: new Set<string>(["\\Seen"]), // read
  internalDate: new Date("2026-06-11T15:05:00.000Z"),
  envelope: {
    date: new Date("2026-06-11T15:04:30.000Z"),
    subject: "Dinner?",
    messageId: "<icloud-inbox-0002@partner.example.org>",
    from: [{ name: "Carol Friend", address: "carol@partner.example.org" }],
    sender: [{ name: "Assistant On Behalf", address: "assistant@partner.example.org" }],
    to: [{ name: "Operator", address: "operator@icloud.com" }],
  },
  bodyStructure: { type: "text/plain" },
};

/** A message in the Sent folder — folder enum must resolve to `sent`. uid 601. */
export const SENT_MSG_1: FetchMessageObject = {
  seq: 1,
  uid: 601,
  flags: new Set<string>(["\\Seen"]),
  internalDate: new Date("2026-06-11T15:20:00.000Z"),
  envelope: {
    date: new Date("2026-06-11T15:20:00.000Z"),
    subject: "RE: Dinner?",
    messageId: "<icloud-sent-0001@mail.me.com>",
    from: [{ name: "Operator", address: "operator@icloud.com" }],
    sender: [{ name: "Operator", address: "operator@icloud.com" }],
    to: [{ name: "Carol Friend", address: "carol@partner.example.org" }],
  },
  bodyStructure: { type: "text/plain" },
};

/**
 * A minimal production-shaped envelope message whose INTERNALDATE sits `daysAgo` days in the past —
 * the recency-window tests (in-window skip, sweep scope) need dates relative to NOW because the
 * connector derives the window from Date.now() per run.
 */
export function msgAt(uid: number, daysAgo: number): FetchMessageObject {
  const d = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  return {
    seq: uid,
    uid,
    flags: new Set<string>(),
    internalDate: d,
    envelope: {
      date: d,
      subject: `synthetic message ${uid}`,
      messageId: `<synthetic-${uid}@icloud.example.com>`,
      from: [{ name: "Synthetic Sender", address: "sender@icloud.example.com" }],
      sender: [{ name: "Synthetic Sender", address: "sender@icloud.example.com" }],
      to: [{ name: "Operator", address: "operator@icloud.com" }],
    },
    bodyStructure: { type: "text/plain" },
  };
}

// ── By-id body result (fetchRecordLive) — includes the RFC822 `source`, never stored ──────
export const BODY_RFC822 =
  "From: Alice Sender <alice@icloud.example.com>\r\n" +
  "To: Operator <operator@icloud.com>\r\n" +
  "Subject: Family trip itinerary\r\n" +
  "Message-ID: <icloud-inbox-0001@mail.me.com>\r\n" +
  "\r\n" +
  "Here is the proposed itinerary for the family trip next month.\r\n";

export const MESSAGE_BODY_RESULT: FetchMessageObject = {
  seq: 1,
  uid: 501,
  source: Buffer.from(BODY_RFC822, "utf8"),
  envelope: INBOX_MSG_1.envelope,
  bodyStructure: INBOX_MSG_1.bodyStructure,
};

/** A SECOND inbox body (uid 502) — two drills on DIFFERENT ids is the warm-reuse shape. */
export const SECOND_BODY_RESULT: FetchMessageObject = {
  seq: 2,
  uid: 502,
  source: Buffer.from(
    "From: Carol Friend <carol@partner.example.org>\r\n" +
      "To: Operator <operator@icloud.com>\r\n" +
      "Subject: Dinner?\r\n" +
      "\r\n" +
      "Are you free for dinner on Friday?\r\n",
    "utf8",
  ),
  envelope: INBOX_MSG_2.envelope,
  bodyStructure: INBOX_MSG_2.bodyStructure,
};

/** The Sent-folder body (uid 601) — the drill that used to pay a LIST on every call. */
export const SENT_BODY_RESULT: FetchMessageObject = {
  seq: 1,
  uid: 601,
  source: Buffer.from("Subject: RE: Dinner?\r\n\r\nFriday works.\r\n", "utf8"),
  envelope: SENT_MSG_1.envelope,
  bodyStructure: SENT_MSG_1.bodyStructure,
};

// ── A configurable fake imapflow client ─────────────────────────────────────────────────

/** One folder's per-run state for the fake. */
export interface FakeFolder {
  path: string;
  /** RFC-6154 SPECIAL-USE flag, e.g. "\\Inbox" | "\\Sent" | "\\Archive". */
  specialUse?: string;
  uidValidity: bigint;
  highestModseq: bigint;
  /** Messages the `fetch` call yields for this folder this run (filtered by the requested range). */
  messages?: FetchMessageObject[];
  /**
   * The UIDs this mailbox actually CONTAINS, for the by-id body drill. When set, fetchOne serves a
   * body only if the OPEN mailbox holds that uid — which is what makes a folder renamed OVER a
   * remembered path observable (the open succeeds, the message is not there). Unset ⇒ the historic
   * behaviour: fetchOne answers from bodyByUid regardless of which mailbox is open.
   */
  uids?: number[];
  /** UIDs reported as VANISHED (EARLIER) on an incremental open (when UIDVALIDITY matches). */
  vanished?: number[];
  /** UID SEARCH result for this folder this run; default = the uids of `messages`. */
  searchUids?: number[];
  /** search() resolves `false` (imapflow's failure shape) — a failed windowed-backfill search. */
  searchFails?: boolean;
  /** search() REJECTS with an error that EMBEDS the ASP (to prove masking on the search path). */
  searchThrows?: boolean;
}

/** One sync run's folder snapshot. The factory pops the next round per `makeClient` call. */
export interface FakeRound {
  folders: FakeFolder[];
}

export interface FakeImapConfig {
  rounds: FakeRound[];
  /** fetchOne(uid) → this message, or `false` (a UID miss → the connector returns null). */
  bodyByUid?: Record<number, FetchMessageObject | false>;
  /** When true, `connect()` rejects with an error that EMBEDS the ASP (to prove masking). */
  failConnect?: boolean;
}

export interface FakeImapHandle {
  factory: ImapClientFactory;
  /** The options each `new ImapFlow(...)` would have been built with (asserts logger:false etc.). */
  clientOptions: ImapFlowOptions[];
  connects: number;
  logouts: number;
  /** Every mailboxOpen, with whether QRESYNC params (changedSince+uidValidity) rode along. */
  opens: Array<{ path: string; qresync: boolean }>;
  /** Every fetch: the open folder path, the requested RANGE, + the changedSince (undefined ⇒ full). */
  fetches: Array<{ path: string | null; range: string; changedSince?: bigint }>;
  /** Every UID SEARCH: the open folder path + the query (tests assert the SINCE date and the pad). */
  searches: Array<{ path: string | null; query: SearchObject; uid?: boolean }>;
  listCalls: number;
  /**
   * Emit a socket-level 'error' on every live client, the way ImapFlow does after connect() resolves
   * (ECONNRESET / EPIPE / an idle reap). With no listener that event is an UNCAUGHT EXCEPTION that
   * kills the process, so the warm pool must have attached one.
   */
  emitSocketError(): void;
  /** How many times a client's hard close() ran — the process-exit destroyer's witness. */
  closes: number;
  /**
   * Make the NEXT fetchOne wait on `gate` before answering, so a test can hold a drill open and
   * land a revoke/teardown while the socket is authenticated and in flight.
   */
  blockNextFetchOne(gate: Promise<void>): void;
  /**
   * Flip ImapFlow's own `usable` flag to false on every live client WITHOUT breaking its commands —
   * the library gives up on a socket before the next command necessarily fails. A pool that ignores
   * the flag would happily reuse the client and this stays invisible, which is why the witness
   * asserts a fresh dial rather than an error.
   */
  markUnusable(): void;

  /**
   * Kill every client this factory has handed out: subsequent IMAP commands reject the way a
   * server-side idle disconnect does. The warm-session tests use it to prove a stale held session
   * degrades to a fresh dial instead of surfacing as an error. `logout()` still counts (and then
   * throws, like a real dead socket) so teardown tolerance is observable, not narrated.
   */
  killOpenConnections(): void;
  /**
   * Rename a folder IN PLACE, as a re-localized or user-renamed Sent folder does. The live clients
   * share the folder objects, so a warm session sees the rename immediately — which is exactly how
   * the memoized Sent path is falsified.
   */
  renameFolder(from: string, to: string): void;
}

/** Does `uid` fall inside an IMAP UID-set range string ("1:*", "101:103,107", "5")? */
function uidInRange(uid: number, range: string): boolean {
  for (const part of range.split(",")) {
    const sep = part.indexOf(":");
    if (sep < 0) {
      if (uid === Number(part)) return true;
    } else {
      const lo = Number(part.slice(0, sep));
      const hiRaw = part.slice(sep + 1);
      if (hiRaw === "*") {
        if (uid >= lo) return true;
      } else if (uid >= lo && uid <= Number(hiRaw)) {
        return true;
      }
    }
  }
  return false;
}

function fakeListResponse(f: FakeFolder): ListResponse {
  return {
    path: f.path,
    pathAsListed: f.path,
    name: f.path.split("/").pop() ?? f.path,
    delimiter: "/",
    parent: [],
    parentPath: "",
    flags: new Set<string>(f.specialUse ? [f.specialUse] : []),
    specialUse: f.specialUse,
    listed: true,
    subscribed: true,
  };
}

function fakeMailbox(f: FakeFolder): MailboxObject {
  return {
    path: f.path,
    delimiter: "/",
    flags: new Set<string>(),
    uidValidity: f.uidValidity,
    uidNext: (f.messages?.length ?? 0) + 1,
    exists: f.messages?.length ?? 0,
    highestModseq: f.highestModseq,
  };
}

/**
 * Build a fake `ImapClientFactory` + a `handle` that records every interaction. Each factory call
 * (one per sync run) returns a client bound to the next configured round; the handle counters
 * aggregate across all clients so a multi-round DB test can assert connect/logout/open totals.
 */
export function makeFakeImap(config: FakeImapConfig): FakeImapHandle {
  // One killer per handed-out client, so a test can drop every live connection at once.
  const killers: Array<() => void> = [];
  // One error-emitter per handed-out client, so a test can fire the crash-vector event.
  const errorEmitters: Array<() => void> = [];
  // A one-shot gate the next fetchOne awaits (teardown-mid-drill tests).
  let fetchOneGate: Promise<void> | null = null;
  // One per handed-out client, so a test can flip ImapFlow's `usable` flag on all of them.
  const unusables: Array<() => void> = [];
  const handle: FakeImapHandle = {
    factory: () => {
      throw new Error("factory not wired");
    },
    clientOptions: [],
    connects: 0,
    logouts: 0,
    opens: [],
    fetches: [],
    searches: [],
    listCalls: 0,
    closes: 0,
    blockNextFetchOne(gate: Promise<void>) {
      fetchOneGate = gate;
    },
    markUnusable() {
      for (const flag of unusables) flag();
    },
    emitSocketError() {
      for (const emit of errorEmitters) emit();
    },
    killOpenConnections() {
      for (const kill of killers) kill();
    },
    renameFolder(from: string, to: string) {
      // Mutate the folder object itself — every live client holds the same reference, so a warm
      // session observes the rename exactly as it would observe a server-side one.
      for (const round of config.rounds) {
        for (const f of round.folders) if (f.path === from) f.path = to;
      }
    },
  };
  let roundIndex = 0;

  handle.factory = (options: ImapFlowOptions): ImapClient => {
    handle.clientOptions.push(options);
    const round = config.rounds[Math.min(roundIndex, config.rounds.length - 1)];
    roundIndex++;
    const folders = round.folders;
    let expungeListener: ((e: ExpungeEvent) => void) | null = null;
    let current: FakeFolder | null = null;
    let dead = false;
    killers.push(() => {
      dead = true;
    });
    unusables.push(() => {
      client.usable = false;
    });
    /** A dropped connection: every command after the drop rejects, like a real closed socket. */
    const assertLive = (): void => {
      if (dead) throw new Error("FAKE-IMAP connection closed unexpectedly");
    };
    // Whatever subscribed to 'error'. ImapFlow is an EventEmitter and the pool attaches here; with
    // NOTHING attached, emitting would be an uncaught exception in the real library.
    const errorListeners: Array<(err: unknown) => void> = [];
    errorEmitters.push(() => {
      if (errorListeners.length === 0) {
        throw new Error(
          "FAKE-IMAP emitted 'error' with no listener — in the real ImapFlow this is an " +
            "UNCAUGHT EXCEPTION that kills the gateway process",
        );
      }
      for (const l of errorListeners) l(new Error("ECONNRESET"));
    });

    const client: ImapClient = {
      // ImapFlow exposes this; a real client flips it to false when its socket dies.
      usable: true,
      async connect() {
        if (config.failConnect) {
          // Deliberately leak the ASP so the test can prove the connector MASKS it.
          throw new Error(`FAKE-IMAP auth refused [pass=${options.auth?.pass ?? ""}]`);
        }
        handle.connects++;
      },
      close() {
        handle.closes++;
      },
      async logout() {
        handle.logouts++;
        // A real dead socket rejects its LOGOUT — teardown must swallow that, and the counter above
        // proves the attempt was made rather than skipped.
        assertLive();
      },
      async list() {
        assertLive();
        handle.listCalls++;
        return folders.map(fakeListResponse);
      },
      async mailboxOpen(path, openOpts) {
        assertLive();
        const f = folders.find((x) => x.path === path);
        if (!f) throw new Error("FAKE-IMAP no such mailbox");
        current = f;
        const qresync = openOpts?.changedSince != null && openOpts?.uidValidity != null;
        handle.opens.push({ path, qresync });
        // VANISHED (EARLIER) only flows when the passed UIDVALIDITY matches the live one (RFC 7162).
        if (qresync && openOpts?.uidValidity === f.uidValidity && expungeListener) {
          for (const uid of f.vanished ?? []) {
            expungeListener({ path: f.path, uid, vanished: true, earlier: true });
          }
        }
        return fakeMailbox(f);
      },
      async search(query: SearchObject, searchOpts?: { uid?: boolean }) {
        assertLive();
        const f = current;
        handle.searches.push({ path: f?.path ?? null, query, uid: searchOpts?.uid });
        if (f?.searchThrows) {
          // Deliberately leak the ASP so the test can prove the connector MASKS/swallows it.
          throw new Error(`FAKE-IMAP search failed [pass=${options.auth?.pass ?? ""}]`);
        }
        if (f?.searchFails) return false;
        if (f?.searchUids) return f.searchUids;
        // SINCE (RFC 3501) is honoured: a message whose INTERNALDATE falls on or after the given DATE (the
        // time of day is ignored; days are counted in UTC here). A message with no INTERNALDATE matches.
        const since = query.since instanceof Date ? query.since : typeof query.since === "string" ? new Date(query.since) : null;
        const day = since == null ? null : Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate());
        return (f?.messages ?? [])
          .filter((m) => day == null || m.internalDate == null || new Date(m.internalDate).getTime() >= day)
          .map((m) => m.uid);
      },
      fetch(range: string, _query, fetchOpts?: FetchOptions) {
        const f = current;
        handle.fetches.push({ path: f?.path ?? null, range, changedSince: fetchOpts?.changedSince });
        // Production-realistic: yield only the messages whose uid falls inside the requested range
        // ("1:*" matches everything), so exact-UID-set windowed fetches are meaningfully asserted.
        // CHANGEDSINCE (RFC 7162) is honoured for a message that carries a MODSEQ: only one changed after
        // the given value is returned. A message without one is returned as before, so fixtures written
        // before MODSEQ mattered keep their meaning (the round lists what changed).
        const since = fetchOpts?.changedSince;
        const msgs = (f?.messages ?? []).filter(
          (m) => uidInRange(m.uid, range) && (since == null || m.modseq == null || m.modseq > since),
        );
        return (async function* () {
          for (const m of msgs) yield m;
        })();
      },
      async fetchOne(seq) {
        assertLive();
        if (fetchOneGate) {
          const gate = fetchOneGate;
          fetchOneGate = null;
          await gate;
        }
        assertLive(); // the socket can die WHILE a FETCH is in flight — the command then rejects
        // Mailbox-aware when the open folder declares its contents: a folder renamed OVER a
        // remembered path opens fine and then simply does not hold the uid.
        if (current?.uids && !current.uids.includes(Number(seq))) return false;
        const body = config.bodyByUid?.[Number(seq)];
        return body ?? false;
      },
      on(event: string, listener: (arg: ExpungeEvent) => void) {
        // The pool subscribes to 'error' through ImapFlow's inherited EventEmitter surface; sync
        // subscribes to 'expunge'. Route by name so both are real here.
        if (event === "error") errorListeners.push(listener as unknown as (err: unknown) => void);
        else expungeListener = listener;
        return client;
      },
    };
    return client;
  };

  return handle;
}
