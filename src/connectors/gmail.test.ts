// Gmail connector unit tests — DB-free, imapflow mocked via the injectable client factory. Covers:
// declared shape (read-only, poll @ 10min, incremental); normalize (the 15 envelope scalars;
// from/sender split; INTERNALDATE → received_at; \Seen → is_read; attachments from BODYSTRUCTURE;
// folder enum; snippet/importance null); per-folder CONDSTORE sync (incremental changedSince yields
// envelopes + advances the {uidValidity,modseq} cursor map; the combined cursor JSON round-trips);
// UIDVALIDITY change forces a FULL folder resync; QRESYNC VANISHED → RawRecord{deleted:true,
// externalId:"<folder>:<uid>"}; envelope-only footprint (no body in raw); \Sent discovered via
// SPECIAL-USE (not hardcoded) + INBOX+Sent only; strongKeys; read-only execute(); secret-free
// errors + logger:false + one connection with logout(); and the fetchRecordLive body drill.
//
// RECENCY WINDOW (ADR 0017 fast-follow): the windowed backfill (UID SEARCH SINCE with the 1-day pad
// → exact-set range-compacted ≤1000-UID chunked fetches, never 1:*), the null-window back-compat
// pin (no search, 1:*, no sweep), the incremental in-window skip, and the DAILY census+sweep
// (reserved `_census` cursor key; window-scoped reconcileObjectSnapshot — mocked here, the runner
// module is DB-backed; partial/failed census never sweeps and never advances the clock).
//
// BLOCK fold (2026-07-11): the folder-vanish sweep guard (a stored-cursor folder absent from
// discovery withholds the sweep), resurrectPresent:true on the sweep call, the ONE masked census
// warn (folder enum only, zero error detail), and the > 200,000-UID census sanity cap.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { reconcileObjectSnapshot } from "../sync/runner.js";
import { heldInFolder, rekeyFolder } from "../sync/rekey.js";
import type { RawRecord, SyncContext } from "./types.js";
import { GmailConnector, MAIL_BACKFILL_CLAIM, type MailMessageRow } from "./gmail.js";
import {
  WarmImapPool,
  credentialFingerprint,
  type WarmImapPoolOptions,
  type WarmLiveness,
} from "./imap-warm.js";
import {
  INBOX_MSG_1,
  INBOX_MSG_2,
  SENT_MSG_1,
  MESSAGE_BODY_RESULT,
  SECOND_BODY_RESULT,
  SENT_BODY_RESULT,
  INBOX_PATH,
  SENT_PATH,
  SPAM_PATH,
  UIDVALIDITY_INBOX,
  UIDVALIDITY_SENT,
  makeFakeImap,
  msgAt,
  type FakeImapConfig,
  type FakeFolder,
} from "./gmail.fixtures.js";

// DB-free: replace the runner module (gmail.ts imports only reconcileObjectSnapshot from it).
vi.mock("../sync/runner.js", () => ({
  reconcileObjectSnapshot: vi.fn(async () => 0),
}));
const reconcileMock = vi.mocked(reconcileObjectSnapshot);
// DB-free: the re-key of a reset folder (src/sync/rekey.ts). By default Postern holds no row of the
// folder, so nothing is re-keyed; the re-key tests set what is held and read what was asked. Its effect
// on the record of changes is proven against real Postgres in the connector's changes db test.
vi.mock("../sync/rekey.js", () => ({
  heldInFolder: vi.fn(async () => ({ rows: 0, oldest: null })),
  rekeyFolder: vi.fn(async () => ({ parked: 0, matched: 0, removed: 0 })),
}));
const heldMock = vi.mocked(heldInFolder);
const rekeyMock = vi.mocked(rekeyFolder);

// The BLOCK-fold census warn (folder enum only, ZERO error detail) — spied so tests assert the
// masked shape and the suite's output stays clean.
const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

beforeEach(() => {
  reconcileMock.mockClear();
  reconcileMock.mockResolvedValue(0);
  warnSpy.mockClear();
});

const PASS = "app-pw-SECRET-abcd-efgh-ijkl"; // a Gmail app-password (never expected in logs/errors)
const USER = "operator@example.com";

async function collect(it: AsyncIterable<RawRecord>): Promise<RawRecord[]> {
  const out: RawRecord[] = [];
  for await (const r of it) out.push(r);
  return out;
}

function ctx(over: Partial<SyncContext> = {}): SyncContext {
  return {
    userId: "00000000-0000-0000-0000-000000000001",
    connectionId: "22222222-2222-2222-2222-222222222222",
    secretRef: "sec_x",
    secret: PASS,
    username: USER,
    sector: "mail",
    ...over,
  };
}

/**
 * A warm-session pool for ONE test. Never the process-wide `warmImap`: a held session is process
 * state, so a shared pool would let one test's session serve another test's drill (which is exactly
 * how this helper was born — the first run of these tests returned the PREVIOUS test's body). The
 * consent probe is null by default so a unit test never reaches the database; the revocation tests
 * pass their own.
 */
function warmPool(over: WarmImapPoolOptions = {}): WarmImapPool {
  return new WarmImapPool({ idleMs: 30_000, watchdogMs: 5_000, liveness: null, ...over });
}

/** A first-run (no cursor) two-folder fake: INBOX (2 msgs) + Sent (1 msg), plus a Spam decoy. */
function firstRun(over: Partial<FakeImapConfig> = {}): FakeImapConfig {
  return {
    rounds: [
      {
        folders: [
          {
            path: INBOX_PATH,
            specialUse: "\\Inbox",
            uidValidity: UIDVALIDITY_INBOX,
            highestModseq: 55n,
            messages: [INBOX_MSG_1, INBOX_MSG_2],
          },
          {
            path: SENT_PATH,
            specialUse: "\\Sent",
            uidValidity: UIDVALIDITY_SENT,
            highestModseq: 77n,
            messages: [SENT_MSG_1],
          },
          { path: SPAM_PATH, specialUse: "\\Junk", uidValidity: 0n, highestModseq: 0n },
        ],
      },
    ],
    ...over,
  };
}

/**
 * The same fake with every message dated a day ago. The fake's SEARCH honours SINCE, as a server does,
 * and the fixture messages carry fixed dates from June 2026 that a 180-day window has since passed. The
 * windowed tests are about the commands and the sweep, not the dates, so they read recent copies.
 */
function recentCopy(cfg: FakeImapConfig): FakeImapConfig {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return {
    ...cfg,
    rounds: cfg.rounds.map((r) => ({
      folders: r.folders.map((f) => ({
        ...f,
        messages: f.messages?.map((m) => ({ ...m, internalDate: d, envelope: { ...m.envelope, date: d } })),
      })),
    })),
  };
}

describe("GmailConnector — declared shape", () => {
  const c = new GmailConnector();
  it("is mail, read-only, poll @ 10min, incremental", () => {
    expect(c.provider).toBe("gmail");
    expect(c.sector).toBe("mail");
    expect(c.objectType).toBe("message");
    expect(c.actions).toEqual([]);
    expect(c.policy).toEqual({
      mode: "poll",
      defaultIntervalSec: 600,
      minIntervalSec: 300, // ADR 0025 — the cadence floor (IMAP connection/bandwidth caps)
      freshnessToleranceSec: 600,
      supportsIncremental: true,
      claims: { message: { appeared: MAIL_BACKFILL_CLAIM } },
    });
  });
  it("execute() throws (mail is read-only this wave)", async () => {
    await expect(c.execute()).rejects.toThrow(/read-only/);
  });
});

describe("GmailConnector.sync — folder discovery + first-run full fetch", () => {
  it("opens INBOX + the SPECIAL-USE Sent path only (no hardcoding, no Spam), full fetch on first run", async () => {
    const fake = makeFakeImap(firstRun());
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx()));

    // Three envelope records in stream order: inbox (2) then sent (1). No tombstones on a first run.
    expect(recs.map((r) => r.externalId)).toEqual(["inbox:101", "inbox:102", "sent:201"]);
    expect(recs.every((r) => r.deleted !== true)).toBe(true);

    // Exactly INBOX + the localized Sent path were opened — the Spam decoy was ignored.
    expect(fake.opens.map((o) => o.path)).toEqual([INBOX_PATH, SENT_PATH]);
    expect(fake.opens.some((o) => o.path === SPAM_PATH)).toBe(false);
    // First run ⇒ no stored cursor ⇒ no QRESYNC params ⇒ a FULL fetch (changedSince undefined).
    expect(fake.opens.every((o) => o.qresync === false)).toBe(true);
    expect(fake.fetches.every((f) => f.changedSince === undefined)).toBe(true);

    // One short-lived connection, logged out.
    expect(fake.clientOptions).toHaveLength(1);
    expect(fake.connects).toBe(1);
    expect(fake.logouts).toBe(1);
  });

  it("sets logger:false + qresync:true + TLS auth (the app-password never reaches a logger)", async () => {
    const fake = makeFakeImap(firstRun());
    await collect(new GmailConnector(fake.factory).sync(ctx()));
    const opts = fake.clientOptions[0];
    expect(opts.logger).toBe(false);
    expect(opts.qresync).toBe(true);
    expect(opts.host).toBe("imap.gmail.com");
    expect(opts.port).toBe(993);
    expect(opts.secure).toBe(true);
    expect(opts.auth).toEqual({ user: USER, pass: PASS });
  });

  it("the combined per-folder {uidValidity,modseq} cursor map rides the LAST record and round-trips", async () => {
    const fake = makeFakeImap(firstRun());
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx()));
    const last = recs[recs.length - 1];
    expect(last.cursor).toBeTypeOf("string");
    const map = JSON.parse(last.cursor!) as Record<string, { uidValidity: string; modseq: string }>;
    expect(map.inbox).toEqual({ uidValidity: "10000", modseq: "55" });
    expect(map.sent).toEqual({ uidValidity: "20000", modseq: "77" });
    // Only the last record carries a cursor.
    expect(recs.slice(0, -1).every((r) => r.cursor == null)).toBe(true);
  });

  it("yields ONLY the envelope — no body content in raw", async () => {
    const fake = makeFakeImap(firstRun());
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx()));
    for (const r of recs) {
      const raw = r.raw as Record<string, unknown>;
      expect(Object.hasOwn(raw, "body")).toBe(false);
      expect(Object.hasOwn(raw, "source")).toBe(false);
      expect(Object.hasOwn(raw, "__pci_folder")).toBe(true); // synthetic folder thread (not a column)
    }
  });

  it("throws a secret-free error when the app-password or username is missing", async () => {
    const fake = makeFakeImap(firstRun());
    await expect(collect(new GmailConnector(fake.factory).sync(ctx({ secret: null })))).rejects.toThrow(
      /missing app-password or username/,
    );
    await expect(
      collect(new GmailConnector(fake.factory).sync(ctx({ username: null }))),
    ).rejects.toThrow(/missing app-password or username/);
  });
});

describe("GmailConnector.sync — incremental CONDSTORE", () => {
  /** A stored cursor for INBOX (modseq 55, uidValidity 10000) → incremental open. */
  const storedCursor = JSON.stringify({ inbox: { uidValidity: "10000", modseq: "55" } });

  it("opens with QRESYNC params, fetches changedSince, and advances the folder modseq", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX, // unchanged ⇒ incremental, not reset
              highestModseq: 90n,
              messages: [INBOX_MSG_2], // one changed message
            },
          ],
        },
      ],
    });
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ cursor: storedCursor })));

    expect(recs.map((r) => r.externalId)).toEqual(["inbox:102"]);
    // QRESYNC params rode the open; the fetch carried changedSince = the stored modseq (55).
    expect(fake.opens[0].qresync).toBe(true);
    expect(fake.fetches[0].changedSince).toBe(55n);
    // The folder modseq advanced to the live highestModseq.
    const map = JSON.parse(recs[recs.length - 1].cursor!) as Record<
      string,
      { uidValidity: string; modseq: string }
    >;
    expect(map.inbox).toEqual({ uidValidity: "10000", modseq: "90" });
  });

  it("a UIDVALIDITY change forces a FULL folder resync (no changedSince) and resets the cursor", async () => {
    const staleCursor = JSON.stringify({ inbox: { uidValidity: "9999", modseq: "55" } });
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX, // 10000 ≠ stored 9999 ⇒ reset
              highestModseq: 120n,
              messages: [INBOX_MSG_1, INBOX_MSG_2],
            },
          ],
        },
      ],
    });
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ cursor: staleCursor })));

    expect(recs.map((r) => r.externalId)).toEqual(["inbox:101", "inbox:102"]);
    // Reset ⇒ a FULL fetch: changedSince must be absent even though a (stale) cursor existed.
    expect(fake.fetches[0].changedSince).toBeUndefined();
    const map = JSON.parse(recs[recs.length - 1].cursor!) as Record<
      string,
      { uidValidity: string; modseq: string }
    >;
    expect(map.inbox).toEqual({ uidValidity: "10000", modseq: "120" });
  });

  it("QRESYNC VANISHED UIDs become RawRecord{deleted:true, externalId:'<folder>:<uid>'}", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX, // matches stored ⇒ VANISHED flows
              highestModseq: 95n,
              messages: [], // no content changes this run
              vanished: [101, 102],
            },
          ],
        },
      ],
    });
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ cursor: storedCursor })));

    const deleted = recs.filter((r) => r.deleted === true);
    expect(deleted.map((r) => r.externalId)).toEqual(["inbox:101", "inbox:102"]);
    expect(deleted.every((r) => r.raw === null)).toBe(true);
    // The cursor still advances and rides the last (deletion) record.
    const map = JSON.parse(recs[recs.length - 1].cursor!) as Record<
      string,
      { uidValidity: string; modseq: string }
    >;
    expect(map.inbox).toEqual({ uidValidity: "10000", modseq: "95" });
  });

  it("a no-change run yields nothing (cursor unchanged is acceptable)", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX,
              highestModseq: 55n,
              messages: [],
            },
          ],
        },
      ],
    });
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ cursor: storedCursor })));
    expect(recs).toHaveLength(0);
    expect(fake.logouts).toBe(1); // still logged out
  });
});

describe("GmailConnector.normalize", () => {
  const c = new GmailConnector();

  async function firstRunRecords(): Promise<RawRecord[]> {
    const fake = makeFakeImap(firstRun());
    return collect(new GmailConnector(fake.factory).sync(ctx()));
  }

  it("maps an inbox message → the 14 scalars (from=sender, INTERNALDATE→received_at, \\Seen, attachments, folder)", async () => {
    const recs = await firstRunRecords();
    const row = c.normalize(recs.find((r) => r.externalId === "inbox:101")!) as MailMessageRow;
    expect(row).toEqual({
      source_object_id: "inbox:101",
      thread_id: "GM-THRID-2000001",
      message_id_header: "<CY4PR01MB-inbox-0001@contoso.example.com>",
      from_address: "alice@contoso.example.com",
      from_name: "Alice Sender",
      sender_address: null, // sender === from ⇒ null
      subject: "Q3 planning agenda",
      snippet: null, // V0: IMAP has no snippet
      sent_at: "2026-06-12T09:29:55.000Z",
      received_at: "2026-06-12T09:30:00.000Z", // INTERNALDATE
      is_read: false, // no \Seen
      has_attachments: true, // BODYSTRUCTURE has an attachment-disposition leaf
      folder: "inbox",
      importance: null, // Outlook-only
    });
  });

  it("keeps a delegate sender distinct from `from` and reads \\Seen as is_read", async () => {
    const recs = await firstRunRecords();
    const row = c.normalize(recs.find((r) => r.externalId === "inbox:102")!) as MailMessageRow;
    expect(row.from_address).toBe("carol@partner.example.org");
    expect(row.sender_address).toBe("assistant@partner.example.org");
    expect(row.is_read).toBe(true);
    expect(row.has_attachments).toBe(false); // text/plain only
  });

  it("maps a Sent message → folder=sent", async () => {
    const recs = await firstRunRecords();
    const row = c.normalize(recs.find((r) => r.externalId === "sent:201")!) as MailMessageRow;
    expect(row.folder).toBe("sent");
    expect(row.from_address).toBe("operator@example.com");
  });

  it("never emits a non-REGISTRY key (no id, no raw, no labels, no body); exactly 14 keys", async () => {
    const recs = await firstRunRecords();
    const row = c.normalize(recs.find((r) => r.externalId === "inbox:101")!) as MailMessageRow;
    const keys = Object.keys(row);
    expect(keys).not.toContain("id");
    expect(keys).not.toContain("raw");
    expect(keys).not.toContain("labels");
    expect(keys).not.toContain("body");
    expect(keys).toHaveLength(14); // the 15 REGISTRY mail scalars minus `id` (the runner injects id)
  });
});

describe("GmailConnector.strongKeys", () => {
  const c = new GmailConnector();
  it("returns { gmail_msgid: X-GM-MSGID, message_id: Message-ID header }", async () => {
    const fake = makeFakeImap(firstRun());
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx()));
    const rec = recs.find((r) => r.externalId === "inbox:101")!;
    expect(c.strongKeys(rec)).toEqual({
      gmail_msgid: "GM-MSGID-1000001",
      message_id: "<CY4PR01MB-inbox-0001@contoso.example.com>",
    });
  });
});

describe("GmailConnector — secret-free errors", () => {
  it("a connect failure throws a secret-free error (no app-password in the message)", async () => {
    const fake = makeFakeImap({ ...firstRun(), failConnect: true });
    try {
      await collect(new GmailConnector(fake.factory).sync(ctx()));
      throw new Error("should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toBe("gmail: sync failed");
      expect(msg).not.toContain(PASS);
    }
    // Even a failed run logs out (best-effort teardown).
    expect(fake.logouts).toBe(1);
  });
});

// ── #121: an IMAP auth refusal names itself; everything else keeps the generic path ─────────────
//
// The dead-end this pins: a wrong 16-character paste — the likeliest stranger failure on this card
// — collapsed into `gmail: sync failed`, indistinguishable from a network blip. The refusal now
// carries the G1-proven remedy (2SV first, then the DIRECT app-passwords URL), in OUR words only:
// imapflow's error carries the server's response text and it is never echoed.
describe("GmailConnector — an auth refusal names the app-password cause (#121)", () => {
  const REFUSED_MSG =
    "gmail: sign-in refused — Gmail did not accept the address or app password. Turn on " +
    "2-Step Verification first (the app-passwords page does not exist without it), then create a " +
    "fresh app password at myaccount.google.com/apppasswords and reconnect with it.";

  it("an imapflow auth refusal on sync → the exact named-cause message, never the server's text, never the password", async () => {
    const fake = makeFakeImap({ ...firstRun(), failConnectAuth: true });
    try {
      await collect(new GmailConnector(fake.factory).sync(ctx()));
      throw new Error("should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toBe(REFUSED_MSG);
      // The load-bearing facts: 2SV precondition + the direct URL (searching Security finds nothing).
      expect(msg).toContain("2-Step Verification");
      expect(msg).toContain("myaccount.google.com/apppasswords");
      // Never the password, never the server's own words (provider-controlled).
      expect(msg).not.toContain(PASS);
      expect(msg).not.toContain("Invalid credentials");
      // maskError truncates persisted errors at 500 chars — the remedy must survive intact.
      expect(msg.length).toBeLessThanOrEqual(500);
    }
    // Even a refused run logs out (best-effort teardown).
    expect(fake.logouts).toBe(1);
  });

  it("BOTH DIRECTIONS: a non-auth connect failure still takes the generic path", async () => {
    const fake = makeFakeImap({ ...firstRun(), failConnect: true });
    await expect(collect(new GmailConnector(fake.factory).sync(ctx()))).rejects.toThrow(
      /^gmail: sync failed$/,
    );
  });

  it("BOTH DIRECTIONS: a NON-CREDENTIAL AuthenticationFailure ('Login is disabled') takes the generic path — never the rotate message", async () => {
    // `authenticationFailed: true` is a CLASS FIELD on imapflow's AuthenticationFailure, thrown
    // for six auth-adjacent conditions that are NOT a rejected password (imap-flow.js:1441-1491).
    // The rotate message on a working app password would send the user to REVOKE it at Google.
    // The real rejection (login.js) carries serverResponseCode/response — the class field alone
    // must not fire.
    //
    // MUTATION: loosen isImapAuthRefusal back to `authenticationFailed === true` alone → red.
    const fake = makeFakeImap({ ...firstRun(), failConnectAuthClassOnly: true });
    await expect(collect(new GmailConnector(fake.factory).sync(ctx()))).rejects.toThrow(
      /^gmail: sync failed$/,
    );
  });

  it("BOTH DIRECTIONS: a failed backfill search still takes the generic path, not the auth message", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX,
              highestModseq: 55n,
              messages: [],
              searchThrows: true,
            },
          ],
        },
      ],
    });
    await expect(
      collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 }))),
    ).rejects.toThrow(/^gmail: sync failed$/);
  });

  it("the same refusal on the live body drill names itself too", async () => {
    const fake = makeFakeImap({
      rounds: [{ folders: [{ path: INBOX_PATH, uidValidity: UIDVALIDITY_INBOX, highestModseq: 1n }] }],
      failConnectAuth: true,
    });
    await expect(
      new GmailConnector(fake.factory, warmPool()).fetchRecordLive(ctx(), "inbox:101"),
    ).rejects.toThrow(/^gmail: sign-in refused/);
  });
});

describe("GmailConnector.fetchRecordLive — body on demand", () => {
  const c = new GmailConnector(undefined, warmPool());

  it("opens INBOX, FETCHes the UID source, and returns the RFC822 body (stores nothing)", async () => {
    const fake = makeFakeImap({
      rounds: [{ folders: [{ path: INBOX_PATH, uidValidity: UIDVALIDITY_INBOX, highestModseq: 1n }] }],
      bodyByUid: { 101: MESSAGE_BODY_RESULT },
    });
    const warm = warmPool();
    const out = (await new GmailConnector(fake.factory, warm).fetchRecordLive(ctx(), "inbox:101")) as {
      uid: number;
      source: string;
    };
    expect(out.uid).toBe(101);
    expect(out.source).toContain("agenda");
    expect(fake.opens.map((o) => o.path)).toEqual([INBOX_PATH]);
    // The session is HELD, not logged out — that is the whole change. It logs out on teardown.
    expect(fake.logouts).toBe(0);
    await warm.closeAll();
    expect(fake.logouts).toBe(1);
  });

  it("discovers the localized Sent path via SPECIAL-USE for a sent: drill", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            { path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 1n },
            { path: SENT_PATH, specialUse: "\\Sent", uidValidity: UIDVALIDITY_SENT, highestModseq: 1n },
          ],
        },
      ],
      bodyByUid: { 201: MESSAGE_BODY_RESULT },
    });
    await new GmailConnector(fake.factory, warmPool()).fetchRecordLive(ctx(), "sent:201");
    expect(fake.listCalls).toBe(1); // discovered, not hardcoded
    expect(fake.opens.map((o) => o.path)).toEqual([SENT_PATH]);
  });

  it("returns null on a UID miss (incl. UIDVALIDITY changed since the cache write)", async () => {
    const fake = makeFakeImap({
      rounds: [{ folders: [{ path: INBOX_PATH, uidValidity: UIDVALIDITY_INBOX, highestModseq: 1n }] }],
      bodyByUid: { 101: false }, // the UID no longer resolves
    });
    expect(
      await new GmailConnector(fake.factory, warmPool()).fetchRecordLive(ctx(), "inbox:101"),
    ).toBeNull();
  });

  it("throws a secret-free error when the app-password or username is missing", async () => {
    await expect(c.fetchRecordLive(ctx({ secret: null }), "inbox:101")).rejects.toThrow(
      /missing app-password or username/,
    );
    await expect(c.fetchRecordLive(ctx({ username: null }), "inbox:101")).rejects.toThrow(
      /missing app-password or username/,
    );
  });

  it("rejects a malformed record id", async () => {
    const fake = makeFakeImap({ rounds: [{ folders: [] }] });
    await expect(
      new GmailConnector(fake.factory, warmPool()).fetchRecordLive(ctx(), "not-an-id"),
    ).rejects.toThrow(/malformed record id/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────
// Warm IMAP session (perf `live-2`). Mail bodies are never cached, so every body read is a
// live drill; these pin that a burst of drills dials ONCE, that the localized Sent path is
// discovered ONCE, and — the part that is auth surface, not perf — that a held authenticated
// session never outlives the consent behind it.
// ─────────────────────────────────────────────────────────────────────────────────────

/** The two-folder mailbox the drill tests share: INBOX + a localized Sent, both with bodies. */
function drillFake(): ReturnType<typeof makeFakeImap> {
  return makeFakeImap({
    rounds: [
      {
        folders: [
          { path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 1n },
          { path: SENT_PATH, specialUse: "\\Sent", uidValidity: UIDVALIDITY_SENT, highestModseq: 1n },
        ],
      },
    ],
    bodyByUid: { 101: MESSAGE_BODY_RESULT, 102: SECOND_BODY_RESULT, 201: SENT_BODY_RESULT },
  });
}

describe("GmailConnector.fetchRecordLive — the warm session (perf live-2)", () => {
  it("two drills on different ids inside the idle window share ONE connection", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    const first = (await c.fetchRecordLive(ctx(), "inbox:101")) as { uid: number };
    const second = (await c.fetchRecordLive(ctx(), "inbox:102")) as { uid: number };

    expect(first.uid).toBe(101);
    expect(second.uid).toBe(102); // the SECOND body, not a stale replay of the first
    // MUTATION: make `use()` always take the cold path (skip the reuse branch) → connects becomes 2.
    expect(fake.connects).toBe(1);
    // The mailbox is still re-opened per drill — that is how UIDVALIDITY is re-checked.
    expect(fake.opens.map((o) => o.path)).toEqual([INBOX_PATH, INBOX_PATH]);
    expect(fake.logouts).toBe(0); // still held
    await warm.closeAll();
  });

  it("a drill after the idle window closes the old session and dials fresh", async () => {
    const fake = drillFake();
    const warm = warmPool({ idleMs: 5 }); // an idle window this run will certainly outlive
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    await new Promise((r) => setTimeout(r, 30));
    expect(warm.heldKeys()).toEqual([]); // the idle timer closed it
    expect(fake.logouts).toBe(1);

    const again = (await c.fetchRecordLive(ctx(), "inbox:102")) as { uid: number };
    expect(again.uid).toBe(102);
    expect(fake.connects).toBe(2); // a fresh dial, exactly like the pre-warm behaviour
    await warm.closeAll();
  });

  it("the localized Sent path is discovered ONCE — the second Sent drill issues no LIST", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "sent:201");
    expect(fake.listCalls).toBe(1);
    await c.fetchRecordLive(ctx(), "sent:201");
    // MUTATION: drop the memo lookup in openDrillMailbox → listCalls becomes 2.
    expect(fake.listCalls).toBe(1);
    expect(fake.opens.map((o) => o.path)).toEqual([SENT_PATH, SENT_PATH]);
    await warm.closeAll();
  });

  it("a memoized Sent path that no longer opens falls back to rediscovery and still serves the body", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "sent:201");
    expect(fake.listCalls).toBe(1);

    // The user renames Sent (or the server re-localizes it) under the open session.
    fake.renameFolder(SENT_PATH, "[Gmail]/Enviados");
    const out = (await c.fetchRecordLive(ctx(), "sent:201")) as { uid: number };

    expect(out.uid).toBe(201); // the drill SUCCEEDS — a stale memo is never a permanent break
    expect(fake.listCalls).toBe(2); // rediscovered
    // The memoized open FAILED (nothing to record), then the rediscovered path opened.
    expect(fake.opens.map((o) => o.path)).toEqual([SENT_PATH, "[Gmail]/Enviados"]);
    expect(fake.connects).toBe(1); // rediscovery, not a re-dial
    await warm.closeAll();
  });

  it("a dead held session degrades to a fresh dial — the agent still gets the body", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    fake.killOpenConnections(); // the server dropped the idle connection

    const out = (await c.fetchRecordLive(ctx(), "inbox:102")) as { uid: number };
    // MUTATION: delete the reuse-failure retry in WarmImapPool.use → this rejects instead.
    expect(out.uid).toBe(102);
    expect(fake.connects).toBe(2);
    await warm.closeAll();
  });

  it("a UID miss on a REUSED session still returns null, never an error", async () => {
    const fake = makeFakeImap({
      rounds: [{ folders: [{ path: INBOX_PATH, uidValidity: UIDVALIDITY_INBOX, highestModseq: 1n }] }],
      bodyByUid: { 101: MESSAGE_BODY_RESULT, 102: false },
    });
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    expect(await c.fetchRecordLive(ctx(), "inbox:102")).toBeNull();
    expect(fake.connects).toBe(1); // a truthful "gone" is not a session failure — no re-dial
    await warm.closeAll();
  });

  it("holds at most ONE session per connection, and never one authenticated with a stale password", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    expect(warm.heldKeys()).toHaveLength(1);

    // The operator re-pastes a fresh app password: the session authenticated with the OLD one is
    // closed, never reused. MUTATION: drop the fingerprint comparison in use() → connects stays 1.
    await c.fetchRecordLive(ctx({ secret: "app-pw-ROTATED-1111-2222-3333" }), "inbox:102");
    expect(fake.connects).toBe(2);
    expect(fake.logouts).toBe(1); // the stale-credential session was closed, not leaked
    expect(warm.heldKeys()).toHaveLength(1);
    await warm.closeAll();
  });

  it("two connections each hold their own session (the pool keys by connection, not by provider)", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    await c.fetchRecordLive(ctx({ connectionId: "33333333-3333-3333-3333-333333333333" }), "inbox:102");
    expect(warm.heldKeys()).toHaveLength(2);
    expect(fake.connects).toBe(2);
    await warm.closeAll();
    expect(fake.logouts).toBe(2);
  });

  it("REVOCATION: a session whose credential is no longer consented is closed by the watchdog", async () => {
    const fake = drillFake();
    let consented = true;
    const liveness: WarmLiveness = async () => consented;
    const warm = warmPool({ liveness });
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    expect(warm.heldKeys()).toHaveLength(1);

    // The operator revokes the credential. The next consent sweep must close the socket — a revoked
    // credential holding a live authenticated IMAP session is a security defect, not a perf trade.
    // MUTATION: make sweep() skip eviction (or return true unconditionally) → heldKeys stays 1.
    consented = false;
    await warm.checkLivenessNow();
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);
  });

  it("REVOCATION IS FAIL-CLOSED: a consent probe that throws closes the session too", async () => {
    const fake = drillFake();
    let broken = false;
    const liveness: WarmLiveness = async () => {
      if (broken) throw new Error("db unreachable");
      return true;
    };
    const warm = warmPool({ liveness });
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    await warm.checkLivenessNow();
    expect(warm.heldKeys()).toHaveLength(1); // consented — still held

    broken = true;
    await warm.checkLivenessNow();
    // MUTATION: catch the probe error and treat it as `true` → heldKeys stays 1.
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);
  });

  it("closeForConnection closes that connection's session and nothing else", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);
    const other = "44444444-4444-4444-4444-444444444444";

    await c.fetchRecordLive(ctx(), "inbox:101");
    await c.fetchRecordLive(ctx({ connectionId: other }), "inbox:102");
    expect(warm.heldKeys()).toHaveLength(2);

    await warm.closeForConnection("22222222-2222-2222-2222-222222222222");
    expect(warm.heldKeys()).toEqual([`gmail:${other}`]);
    expect(fake.logouts).toBe(1);
    await warm.closeAll();
  });

  it("a teardown whose LOGOUT rejects (dead socket) still drops the session", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    fake.killOpenConnections(); // logout() will now reject, as a real dead socket does
    await expect(warm.closeAll()).resolves.toBeUndefined();
    expect(warm.heldKeys()).toEqual([]);
  });

  it("the fingerprint separator is a character no username or password can contain", () => {
    // Two properties, and the second is the one with teeth. (a) The inputs are separated at all:
    // with an EMPTY joiner ("ab","c") and ("a","bc") digest alike. (b) The separator is not any
    // ORDINARY character either — for every printable joiner below there is a username/password
    // pair that reproduces the same collision, so only an unrepresentable byte (NUL) passes.
    expect(credentialFingerprint("ab", "c")).not.toBe(credentialFingerprint("a", "bc"));
    for (const joiner of [" ", ":", "|", "-", "/", "\t", "\n", "@", ".", ","]) {
      expect(credentialFingerprint(`a${joiner}b`, "c")).not.toBe(
        credentialFingerprint("a", `b${joiner}c`),
      );
    }
    expect(credentialFingerprint("u", "p")).toBe(credentialFingerprint("u", "p")); // and stable
  });

  it("a client ImapFlow has marked UNUSABLE is evicted on discovery, not quietly bypassed", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    // ImapFlow gives up on a socket before the next command necessarily fails, so the flag is the
    // only signal. The fake keeps answering commands — a pool that ignored `usable` would happily
    // reuse this client and nothing would look wrong.
    fake.markUnusable();
    expect(warm.heldKeys()).toHaveLength(1); // still parked — nothing has looked at it yet

    const out = (await c.fetchRecordLive(ctx(), "inbox:102")) as { uid: number };
    expect(out.uid).toBe(102);
    // MUTATION: drop `held.client?.usable === false` from the pre-reuse guard → the dead client is
    // reused, connects stays 1 and logouts stays 0.
    expect(fake.connects).toBe(2); // the flag was honoured — a fresh dial
    expect(fake.logouts).toBe(1); // …and the dead client was CLOSED, not left holding auth.pass
    expect(warm.heldKeys()).toHaveLength(1);
    await warm.closeAll();
  });

  it("CRASH GUARD: a socket 'error' on a parked session evicts it instead of killing the process", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await c.fetchRecordLive(ctx(), "inbox:101");
    expect(warm.heldKeys()).toHaveLength(1);

    // ImapFlow emits 'error' for every socket-level failure once connect() has resolved, and an
    // EventEmitter 'error' with NO listener is an uncaught exception that takes the gateway down.
    // The fake throws exactly that if nothing subscribed.
    // MUTATION: delete attachErrorGuard's `emitter.on("error", handler)` → this call throws.
    expect(() => fake.emitSocketError()).not.toThrow();
    await Promise.resolve(); // the guard's eviction is scheduled, not awaited by the emitter

    expect(warm.heldKeys()).toEqual([]); // dropped, so the next read dials fresh
    expect(errSpy).toHaveBeenCalledTimes(1);
    // The log line names the event and NOTHING else — an IMAP error can carry protocol text.
    const line = String(errSpy.mock.calls[0][0]);
    expect(line).toMatch(/warm IMAP session dropped/);
    expect(line).not.toContain(PASS);
    errSpy.mockRestore();

    const again = (await c.fetchRecordLive(ctx(), "inbox:102")) as { uid: number };
    expect(again.uid).toBe(102);
    expect(fake.connects).toBe(2);
    await warm.closeAll();
  });

  it("TEARDOWN MID-DRILL, drill SUCCEEDS: visible, not closed under the drill, never retained", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    // Hold the drill open inside fetchOne so a revoke can land while the socket is authenticated.
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    fake.blockNextFetchOne(held);

    const drill = c.fetchRecordLive(ctx(), "inbox:101");
    await Promise.resolve(); // let the drill reach the blocked fetch

    // (1) VISIBLE. Before this round the entry was only registered after run() resolved, so a
    // teardown here saw an empty pool and truthfully reported success while a live authenticated
    // socket existed. MUTATION: register in install() after run() instead → heldKeys is [].
    expect(warm.heldKeys()).toHaveLength(1);

    await warm.closeForConnection("22222222-2222-2222-2222-222222222222");

    // (2) NOT CLOSED UNDER THE DRILL. MUTATION: drop evict()'s `if (entry.busy)` guard → the socket
    // is logged out mid-FETCH and this becomes 1.
    expect(fake.logouts).toBe(0);
    // (3) MARKED. MUTATION: make the busy branch a bare `return` without setting doomed → empty.
    expect(warm.doomedKeys()).toHaveLength(1);

    release();
    const out = (await drill) as { uid: number };
    expect(out.uid).toBe(101); // the drill still completes on the credential it was authorized with

    // (4) NEVER RETAINED. MUTATION: skip finish()'s doomed check and arm the idle window → a fresh
    // 30s window for a credential the operator just withdrew.
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);
  });

  it("TEARDOWN MID-DRILL, reused socket then FAILS: refuses rather than re-dialling the withdrawn credential", async () => {
    // The one branch that lost the doom signal. A teardown dooms the busy session; the reused socket
    // then dies; the reuse-failure catch used to overwrite `doomed` before anything read it and fall
    // through to the COLD path — which re-dialled with the credential the operator had just
    // withdrawn and armed a full idle window for it. The failure is silent: the agent gets its body.
    const fake = drillFake();
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101"); // park a session to be REUSED
    expect(fake.connects).toBe(1);

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    fake.blockNextFetchOne(gate);
    const drill = c.fetchRecordLive(ctx(), "inbox:102"); // takes the REUSE branch, then blocks
    await Promise.resolve();

    await warm.closeForConnection("22222222-2222-2222-2222-222222222222");
    expect(warm.doomedKeys()).toHaveLength(1);

    fake.killOpenConnections(); // the reused socket dies while the FETCH is in flight
    release();

    // MUTATION: drop the captured-doom check (delete `const withdrawn = reusable.doomed` and the
    // throw) → the drill resolves with the body, connects becomes 2 and heldKeys is non-empty.
    await expect(drill).rejects.toThrow(/^gmail: live record fetch failed$/);
    expect(fake.connects).toBe(1); // NO fresh dial with a withdrawn credential
    expect(warm.heldKeys()).toEqual([]); // and no session survives the call
    expect(fake.logouts).toBe(1); // the doomed socket was closed
  });

  it("REVOCATION MID-DRILL: a consent sweep during a drill dooms the session (no window after)", async () => {
    const fake = drillFake();
    let consented = true;
    const warm = warmPool({ liveness: async () => consented });
    const c = new GmailConnector(fake.factory, warm);

    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    fake.blockNextFetchOne(held);
    const drill = c.fetchRecordLive(ctx(), "inbox:101");
    await Promise.resolve();

    consented = false;
    // MUTATION: restore sweep()'s `if (entry.busy) continue` → the in-flight session is skipped,
    // survives the revoke, and gets a fresh idle window below.
    await warm.checkLivenessNow();
    expect(warm.doomedKeys()).toHaveLength(1);

    release();
    await drill;
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);
  });

  it("PROCESS EXIT: the registered exit destroyer hard-closes every held socket", async () => {
    const fake = drillFake();
    const warm = warmPool({ installExitHook: true });
    const before = process.listeners("exit").length;
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:101");
    const listeners = process.listeners("exit");
    // MUTATION: make installExit() a no-op → no listener is registered and this fails.
    expect(listeners.length).toBe(before + 1);

    const destroyer = listeners[listeners.length - 1] as () => void;
    destroyer();
    // logout() is a round trip that cannot finish inside an 'exit' handler, so the socket is
    // DESTROYED. MUTATION: drop `client.close?.()` from the destroyer → closes stays 0.
    expect(fake.closes).toBe(1);
    expect(warm.heldKeys()).toEqual([]);

    process.off("exit", destroyer); // never leave a listener behind in the test process
    await warm.closeAll();
  });

  it("SENT RENAME-OVER: a memoized path that opens the WRONG mailbox never reports a live message gone", async () => {
    // The self-healing case is a memo that no longer OPENS. The dangerous one is a memo that still
    // opens because a DIFFERENT folder was renamed onto the remembered path: the open succeeds, the
    // uid is absent, and the drill says "gone" forever. The fake's folders declare their uids, so
    // opening the wrong mailbox is observable rather than assumed.
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            { path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 1n, uids: [101] },
            { path: SENT_PATH, specialUse: "\\Sent", uidValidity: UIDVALIDITY_SENT, highestModseq: 1n, uids: [201] },
            { path: SPAM_PATH, specialUse: "\\Junk", uidValidity: 1n, highestModseq: 1n, uids: [] },
          ],
        },
      ],
      bodyByUid: { 101: MESSAGE_BODY_RESULT, 201: SENT_BODY_RESULT },
    });
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    const first = (await c.fetchRecordLive(ctx(), "sent:201")) as { uid: number };
    expect(first.uid).toBe(201);
    expect(fake.listCalls).toBe(1);

    // Sent moves aside and Spam is renamed ONTO the remembered path.
    fake.renameFolder(SENT_PATH, "[Gmail]/Sent Mail (old)");
    fake.renameFolder(SPAM_PATH, SENT_PATH);

    // MUTATION: return null on the memoized miss instead of re-discovering → this is null, and the
    // message stays permanently unreadable.
    const second = (await c.fetchRecordLive(ctx(), "sent:201")) as { uid: number };
    expect(second.uid).toBe(201);
    expect(fake.listCalls).toBe(2); // the memo was dropped and Sent rediscovered
    expect(fake.connects).toBe(1); // still one session — this is a memo repair, not a re-dial
    await warm.closeAll();
  });

  it("a genuine Sent miss still returns null and costs exactly ONE extra LIST", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            { path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 1n },
            { path: SENT_PATH, specialUse: "\\Sent", uidValidity: UIDVALIDITY_SENT, highestModseq: 1n, uids: [201] },
          ],
        },
      ],
      bodyByUid: { 201: SENT_BODY_RESULT },
    });
    const warm = warmPool();
    const c = new GmailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "sent:201"); // memoize
    // uid 999 is in no folder: the rediscovery finds the SAME path, so the retry is skipped.
    expect(await c.fetchRecordLive(ctx(), "sent:999")).toBeNull();
    expect(fake.listCalls).toBe(2);
    await warm.closeAll();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────
// Recency window (ADR 0017 fast-follow): windowed backfill, in-window incremental skip,
// daily census + window-scoped sweep, `_census` cursor clock.
// ─────────────────────────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const TOL_MS = 30_000; // the connector derives the window from Date.now() per run

/** The SINCE date a recorded search query carried, as epoch ms. */
function sinceMs(q: unknown): number {
  const s = (q as { since: Date | string }).since;
  return s instanceof Date ? s.getTime() : Date.parse(s);
}

/** A single-folder INBOX fake round (no Sent in LIST — also the Sent-less mailbox shape). */
function inboxOnly(over: Partial<FakeFolder> = {}): FakeImapConfig {
  return {
    rounds: [
      {
        folders: [
          {
            path: INBOX_PATH,
            specialUse: "\\Inbox",
            uidValidity: UIDVALIDITY_INBOX,
            highestModseq: 90n,
            ...over,
          },
        ],
      },
    ],
  };
}

describe("GmailConnector.sync — windowed backfill (UID SEARCH SINCE)", () => {
  it("issues UID SEARCH SINCE with the 1-day pad per folder and fetches EXACTLY the returned set — never 1:*", async () => {
    const fake = makeFakeImap(recentCopy(firstRun()));
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 })));

    // Records flow exactly as the unwindowed first run (everything is in-window).
    expect(recs.map((r) => r.externalId)).toEqual(["inbox:101", "inbox:102", "sent:201"]);

    // One UID SEARCH per synced folder (the Spam decoy still ignored), uid:true.
    expect(fake.searches.map((s) => s.path)).toEqual([INBOX_PATH, SENT_PATH]);
    expect(fake.searches.every((s) => s.uid === true)).toBe(true);
    // SINCE = now − (windowDays + 1)d — the 1-day pad for Gmail's INTERNALDATE quirks.
    for (const s of fake.searches) {
      expect(Math.abs(sinceMs(s.query) - (Date.now() - 181 * DAY_MS))).toBeLessThan(TOL_MS);
    }

    // The fetch targets are EXACTLY the searched UID sets, range-compacted — never 1:*.
    expect(fake.fetches.map((f) => f.range)).toEqual(["101:102", "201"]);
    expect(fake.fetches.some((f) => f.range === "1:*")).toBe(false);
    // Still one short-lived connection, logged out.
    expect(fake.connects).toBe(1);
    expect(fake.logouts).toBe(1);
  });

  it("range-compacts a non-contiguous UID set", async () => {
    const fake = makeFakeImap(inboxOnly({ searchUids: [5, 6, 7, 9, 42], messages: [] }));
    await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 })));
    expect(fake.fetches.map((f) => f.range)).toEqual(["5:7,9,42"]);
  });

  it("chunks >1000 UIDs into sequential ≤1000-UID fetch commands", async () => {
    const uids = Array.from({ length: 1500 }, (_, i) => i + 1);
    const fake = makeFakeImap(inboxOnly({ searchUids: uids, messages: [] }));
    await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 })));
    expect(fake.fetches.map((f) => f.range)).toEqual(["1:1000", "1001:1500"]);
  });

  it("an empty SEARCH result fetches nothing and is a COMPLETE census (the sweep still runs)", async () => {
    const fake = makeFakeImap(inboxOnly({ searchUids: [], messages: [] }));
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 })));
    expect(recs).toHaveLength(0);
    expect(fake.fetches).toHaveLength(0);
    expect(reconcileMock).toHaveBeenCalledTimes(1);
    expect((reconcileMock.mock.calls[0][3] as Set<string>).size).toBe(0);
  });

  it("windowDays null/undefined/0/negative issues NO search, fetches 1:*, and never sweeps (back-compat pin)", async () => {
    for (const w of [null, undefined, 0, -5]) {
      const fake = makeFakeImap(firstRun());
      const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: w })));
      expect(recs.map((r) => r.externalId)).toEqual(["inbox:101", "inbox:102", "sent:201"]);
      expect(fake.searches).toHaveLength(0);
      expect(fake.fetches.every((f) => f.range === "1:*")).toBe(true);
      // The cursor carries the folder map only — no `_census` key without a window.
      const cur = JSON.parse(recs[recs.length - 1].cursor!) as Record<string, unknown>;
      expect(Object.keys(cur).sort()).toEqual(["inbox", "sent"]);
    }
    expect(reconcileMock).not.toHaveBeenCalled();
  });
});

describe("GmailConnector.sync — incremental in-window skip", () => {
  /** A stored INBOX cursor with a FRESH census clock (<24h) so no census search muddies the run. */
  function freshCensusCursor(): string {
    return JSON.stringify({
      inbox: { uidValidity: "10000", modseq: "55" },
      _census: { at: new Date(Date.now() - 60 * 60 * 1000).toISOString() },
    });
  }

  it("skips a CHANGEDSINCE result older than windowStart − 1d; an in-window one flows; single command", async () => {
    const inWin = msgAt(301, 10);
    const outWin = msgAt(302, 200); // 200d ago < windowStart − 1d for a 180d window
    const fake = makeFakeImap(inboxOnly({ messages: [inWin, outWin] }));
    const recs = await collect(
      new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor: freshCensusCursor() })),
    );

    expect(recs.map((r) => r.externalId)).toEqual(["inbox:301"]);
    // The single-command shape is preserved: ONE 1:* CHANGEDSINCE fetch, no second round-trip.
    expect(fake.fetches).toHaveLength(1);
    expect(fake.fetches[0].range).toBe("1:*");
    expect(fake.fetches[0].changedSince).toBe(55n);
    expect(fake.searches).toHaveLength(0); // census <24h fresh → no search either
  });

  it("a message inside the 1-day pad (windowStart − 12h) still flows", async () => {
    const padMsg = msgAt(303, 180.5);
    const fake = makeFakeImap(inboxOnly({ messages: [padMsg] }));
    const recs = await collect(
      new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor: freshCensusCursor() })),
    );
    expect(recs.map((r) => r.externalId)).toEqual(["inbox:303"]);
  });

  it("a message with a missing INTERNALDATE flows (fail-open — never silently drop data)", async () => {
    const noDate = { ...msgAt(304, 10), internalDate: undefined } as unknown as typeof INBOX_MSG_1;
    const fake = makeFakeImap(inboxOnly({ messages: [noDate] }));
    const recs = await collect(
      new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor: freshCensusCursor() })),
    );
    expect(recs.map((r) => r.externalId)).toEqual(["inbox:304"]);
  });
});

describe("GmailConnector.sync — daily census + window-scoped sweep", () => {
  const CONN = "22222222-2222-2222-2222-222222222222";
  /** A stored INBOX cursor with the census clock `agoMs` in the past (omit for no `_census`). */
  function inboxCursor(censusAgoMs?: number): string {
    const map: Record<string, unknown> = { inbox: { uidValidity: "10000", modseq: "55" } };
    if (censusAgoMs != null) map._census = { at: new Date(Date.now() - censusAgoMs).toISOString() };
    return JSON.stringify(map);
  }

  it("a windowed full resync sweeps window-scoped to received_at ∈ [windowStart+1d, runStart] and stamps _census.at", async () => {
    const fake = makeFakeImap(recentCopy(firstRun()));
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 })));

    expect(reconcileMock).toHaveBeenCalledTimes(1);
    const [connId, sector, object, soids, startedAt, window] = reconcileMock.mock.calls[0];
    expect(connId).toBe(CONN);
    expect(sector).toBe("mail");
    expect(object).toBe("message");
    expect([...(soids as Set<string>)].sort()).toEqual(["inbox:101", "inbox:102", "sent:201"]);
    expect(startedAt).toBeInstanceOf(Date);
    // from = windowStart + 1d (one day INSIDE the padded search bound); to ≈ runStartedAt.
    expect(window!.column).toBe("received_at");
    expect(Math.abs(window!.from.getTime() - (Date.now() - 179 * DAY_MS))).toBeLessThan(TOL_MS);
    expect(Math.abs(window!.to.getTime() - Date.now())).toBeLessThan(TOL_MS);
    // The fence is its own clock (src/sync/fence.ts), taken just after the window's: never before its end.
    expect((startedAt as Date).getTime()).toBeGreaterThanOrEqual(window!.to.getTime());
    // BLOCK fold #2: the sweep is self-healing — a census sighting resurrects a stale tombstone.
    expect(window!.resurrectPresent).toBe(true);

    // The stamped clock rides the LAST record's cursor (and only the last record).
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as { _census?: { at: string } };
    expect(Math.abs(Date.parse(cur._census!.at) - Date.now())).toBeLessThan(TOL_MS);
    expect(recs.slice(0, -1).every((r) => r.cursor == null)).toBe(true);
  });

  it("a Sent-less mailbox sweeps on the inbox census alone (discovered set IS complete)", async () => {
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(310, 5)] }));
    await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 })));
    expect(reconcileMock).toHaveBeenCalledTimes(1);
    expect([...(reconcileMock.mock.calls[0][3] as Set<string>)]).toEqual(["inbox:310"]);
  });

  it("incremental <24h after _census.at: NO census search, NO sweep, _census round-trips undisturbed", async () => {
    const cursor = inboxCursor(60 * 60 * 1000); // 1h ago
    const before = (JSON.parse(cursor) as { _census: { at: string } })._census.at;
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(311, 5)] }));
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor })));

    expect(fake.searches).toHaveLength(0);
    expect(reconcileMock).not.toHaveBeenCalled();
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as {
      inbox: { uidValidity: string; modseq: string };
      _census: { at: string };
    };
    expect(cur._census.at).toBe(before); // the clock rode through unchanged
    expect(cur.inbox).toEqual({ uidValidity: "10000", modseq: "90" }); // folder entry undisturbed
  });

  it("incremental ≥24h after _census.at: census search + sweep, the clock advances", async () => {
    const cursor = inboxCursor(25 * 60 * 60 * 1000); // 25h ago
    const before = (JSON.parse(cursor) as { _census: { at: string } })._census.at;
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(312, 5)], searchUids: [312, 313] }));
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor })));

    expect(fake.searches.map((s) => s.path)).toEqual([INBOX_PATH]);
    expect(Math.abs(sinceMs(fake.searches[0].query) - (Date.now() - 181 * DAY_MS))).toBeLessThan(TOL_MS);
    expect(reconcileMock).toHaveBeenCalledTimes(1);
    expect([...(reconcileMock.mock.calls[0][3] as Set<string>)].sort()).toEqual(["inbox:312", "inbox:313"]);
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as { _census: { at: string } };
    expect(Date.parse(cur._census.at)).toBeGreaterThan(Date.parse(before));
  });

  it("a pre-existing cursor WITHOUT _census censuses on its next run", async () => {
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(314, 5)] }));
    const recs = await collect(
      new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor: inboxCursor() })),
    );
    expect(fake.searches).toHaveLength(1);
    expect(reconcileMock).toHaveBeenCalledTimes(1);
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as { _census?: { at: string } };
    expect(cur._census).toBeDefined();
  });

  it("garbage _census is tolerated (census due) and the reserved key is never a folder", async () => {
    // A folder-cursor-SHAPED _census must neither be opened as a mailbox nor survive as a folder entry.
    const cursor = JSON.stringify({
      inbox: { uidValidity: "10000", modseq: "55" },
      _census: { uidValidity: "1", modseq: "2" },
    });
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(315, 5)] }));
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor })));

    expect(fake.opens.map((o) => o.path)).toEqual([INBOX_PATH]); // never "_census"
    expect(fake.searches).toHaveLength(1); // garbage clock ⇒ census due
    expect(reconcileMock).toHaveBeenCalledTimes(1);
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as Record<string, unknown>;
    expect(Object.keys(cur).sort()).toEqual(["_census", "_window", "inbox"]);
    expect((cur._census as { at?: string }).at).toBeTypeOf("string"); // re-stamped as a real clock
  });

  it("a folder census returning false → provably NO sweep and the clock does NOT advance", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX,
              highestModseq: 90n,
              messages: [msgAt(316, 5)],
            },
            {
              path: SENT_PATH,
              specialUse: "\\Sent",
              uidValidity: UIDVALIDITY_SENT,
              highestModseq: 91n,
              messages: [],
              searchFails: true, // Sent's census fails → partial census
            },
          ],
        },
      ],
    });
    const cursor = JSON.stringify({
      inbox: { uidValidity: "10000", modseq: "55" },
      sent: { uidValidity: "20000", modseq: "77" },
    }); // no _census → census due
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor })));

    expect(fake.searches).toHaveLength(2); // both censuses attempted
    expect(reconcileMock).not.toHaveBeenCalled(); // partial census must never sweep
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as Record<string, unknown>;
    expect(Object.hasOwn(cur, "_census")).toBe(false); // the clock did not advance (was absent)
    // BLOCK fold #3: ONE masked warn for the failed folder — the enum only, zero error detail.
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "gmail: census failed for folder 'sent' — sweep withheld this run",
    );
  });

  it("a THROWN census search is swallowed: the run completes, the sweep is withheld", async () => {
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(317, 5)], searchThrows: true }));
    const recs = await collect(
      new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor: inboxCursor() })),
    );
    expect(recs.map((r) => r.externalId)).toEqual(["inbox:317"]); // new-mail sync still landed
    expect(reconcileMock).not.toHaveBeenCalled();
    expect(fake.logouts).toBe(1);
    // BLOCK fold #3: the swallowed failure is grep-able — ONE masked warn, and the thrown error's
    // embedded password provably never reaches it (folder enum only, zero error detail).
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "gmail: census failed for folder 'inbox' — sweep withheld this run",
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(PASS);
  });

  it("the full-resync branch censuses+sweeps regardless of a fresh clock (UIDVALIDITY reset)", async () => {
    const cursor = JSON.stringify({
      inbox: { uidValidity: "9999", modseq: "5" }, // stale generation ⇒ reset
      _census: { at: new Date().toISOString() }, // clock is FRESH — must not suppress the census
    });
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(318, 3)] }));
    await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor })));
    expect(fake.searches).toHaveLength(1); // the backfill search IS the census
    expect(reconcileMock).toHaveBeenCalledTimes(1);
  });

  it("VANISHED still flows on a windowed incremental run", async () => {
    const fake = makeFakeImap(inboxOnly({ messages: [], vanished: [101] }));
    const recs = await collect(
      new GmailConnector(fake.factory).sync(
        ctx({ windowDays: 180, cursor: inboxCursor(60 * 60 * 1000) }),
      ),
    );
    expect(recs).toHaveLength(1);
    expect(recs[0].deleted).toBe(true);
    expect(recs[0].externalId).toBe("inbox:101");
    // The cursor (folder map + the round-tripped clock + the window) rides the deletion record.
    const cur = JSON.parse(recs[0].cursor!) as Record<string, unknown>;
    expect(Object.keys(cur).sort()).toEqual(["_census", "_window", "inbox"]);
  });

  it("a zero-record census run sweeps but cannot stamp (cursor unchanged — re-census next run accepted)", async () => {
    // BLOCK-fold #5 accepted residual (recorded, not fixed): on an all-quiet mailbox the stamp
    // cannot persist (the cursor rides yielded records only), so the daily throttle degrades to
    // census-per-run until any record yields. Cost: one UID SEARCH + a no-op sweep per run — now
    // guarded by the folder-vanish rule (#1) and self-healing via resurrectPresent (#2). The
    // "~2×/day" blast-radius line reads as "~2×/day on ACTIVE mailboxes" accordingly.
    const fake = makeFakeImap(inboxOnly({ messages: [], searchUids: [401] }));
    const recs = await collect(
      new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor: inboxCursor() })),
    );
    expect(recs).toHaveLength(0); // no record to carry a cursor — existing no-record behavior
    expect(reconcileMock).toHaveBeenCalledTimes(1); // the sweep itself still landed
  });

  it("a folder present in the STORED cursor but absent from discovery provably withholds the sweep (folder-vanish guard)", async () => {
    // Gmail's per-label "Show in IMAP" toggle (or a LIST missing the SPECIAL-USE attribute) makes
    // a previously-synced folder vanish from discovery — a census SKIP laundered through discovery.
    const cursor = JSON.stringify({
      inbox: { uidValidity: "10000", modseq: "55" },
      sent: { uidValidity: "20000", modseq: "77" },
    }); // no _census → census due
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(320, 5)] })); // LIST has ONLY inbox
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor })));

    expect(recs.map((r) => r.externalId)).toEqual(["inbox:320"]); // the inbox sync still landed
    expect(reconcileMock).not.toHaveBeenCalled(); // the vanished 'sent' folder withholds the sweep
    expect(warnSpy).toHaveBeenCalledWith(
      "gmail: folder 'sent' vanished from discovery — sweep withheld this run",
    ); // the withheld sweep is observable (masked, folder enum only — security re-review LOW)
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as Record<string, unknown>;
    expect(Object.hasOwn(cur, "_census")).toBe(false); // and the clock does NOT advance
    expect(Object.hasOwn(cur, "sent")).toBe(true); // the vanished folder's cursor entry rides along
  });

  it("a census SEARCH returning > 200,000 UIDs is refused: masked warn, NO sweep, NO stamp (sanity cap)", async () => {
    const oversized = Array.from({ length: 200_001 }, (_, i) => i + 1);
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(321, 5)], searchUids: oversized }));
    const recs = await collect(
      new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor: inboxCursor() })),
    );

    expect(recs.map((r) => r.externalId)).toEqual(["inbox:321"]); // the run still succeeds
    expect(reconcileMock).not.toHaveBeenCalled(); // the oversized census never drives a sweep
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "gmail: census oversized for folder 'inbox' — sweep withheld this run",
    );
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as Record<string, unknown>;
    expect(Object.hasOwn(cur, "_census")).toBe(false); // no stamp
  });

  it("an oversized SEARCH on the full-resync branch still backfills but refuses the census (no sweep)", async () => {
    const oversized = Array.from({ length: 200_001 }, (_, i) => i + 1);
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(322, 5)], searchUids: oversized }));
    const recs = await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 }))); // no cursor ⇒ reset

    // The backfill fetched the searched set (201 sequential ≤1000-UID chunks) — data never dropped.
    expect(fake.fetches).toHaveLength(201);
    expect(recs.map((r) => r.externalId)).toEqual(["inbox:322"]);
    expect(reconcileMock).not.toHaveBeenCalled(); // but the census was refused → no sweep
    expect(warnSpy).toHaveBeenCalledWith(
      "gmail: census oversized for folder 'inbox' — sweep withheld this run",
    );
    const cur = JSON.parse(recs[recs.length - 1].cursor!) as Record<string, unknown>;
    expect(Object.hasOwn(cur, "_census")).toBe(false); // no stamp
  });

  it("a sweep failure fails the run MASKED (secret-free) and never advances the clock", async () => {
    reconcileMock.mockRejectedValueOnce(new Error(`db exploded [pass=${PASS}]`));
    const fake = makeFakeImap(firstRun());
    try {
      await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 })));
      throw new Error("should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toBe("gmail: sync failed");
      expect(msg).not.toContain(PASS);
    }
    expect(fake.logouts).toBe(1);
  });

  it("a search failure on the full-resync branch fails the run MASKED (secret-free)", async () => {
    const fake = makeFakeImap(inboxOnly({ messages: [], searchThrows: true })); // no cursor ⇒ reset branch
    try {
      await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 })));
      throw new Error("should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toBe("gmail: sync failed");
      expect(msg).not.toContain(PASS);
    }
    expect(fake.logouts).toBe(1);
  });

  it("a `false` search on the full-resync branch fails the run MASKED (cannot backfill without the set)", async () => {
    const fake = makeFakeImap(inboxOnly({ messages: [], searchFails: true }));
    await expect(
      collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180 }))),
    ).rejects.toThrow(/^gmail: sync failed$/);
    expect(reconcileMock).not.toHaveBeenCalled();
  });
});

describe("GmailConnector — a reset folder is re-keyed before its new generation is written", () => {
  beforeEach(() => {
    heldMock.mockClear();
    rekeyMock.mockClear();
  });

  // Mutations: identify by the UID (or by the Message-ID) instead of X-GM-MSGID; keep an identity that
  // two mails of the new generation share; re-key after the new generation's records.
  it("matches by X-GM-MSGID over the dates held, drops a shared one, and runs before the folder's records", async () => {
    heldMock.mockResolvedValueOnce({ rows: 3, oldest: new Date(Date.now() - 400 * 24 * 60 * 60 * 1000) });
    const twin = { ...msgAt(503, 2), emailId: "GM-MSGID-502" };
    const fake = makeFakeImap(inboxOnly({ uidValidity: 99_999n, messages: [msgAt(501, 2), msgAt(502, 3), twin] }));
    const order: string[] = [];
    rekeyMock.mockImplementationOnce(async () => {
      order.push("rekey");
      return { parked: 3, matched: 1, removed: 0 };
    });
    const c = new GmailConnector(fake.factory);
    const cursor = JSON.stringify({ inbox: { uidValidity: UIDVALIDITY_INBOX.toString(), modseq: "55" } });
    for await (const r of c.sync(ctx({ windowDays: 180, cursor }))) order.push(r.externalId);

    expect(heldMock).toHaveBeenCalledWith(expect.objectContaining({ prefix: "inbox:" }));
    const arg = rekeyMock.mock.calls[0][0];
    expect(arg.generation).toBe(UIDVALIDITY_INBOX.toString());
    expect(arg.identity).toEqual({ rawKey: "emailId" });
    expect([...arg.found]).toEqual([["GM-MSGID-501", "inbox:501"]]);
    // Every identity the scan saw, the shared one too: a held row whose identity is among them may still
    // be in the folder, and is never removed for absence.
    expect([...(arg.present ?? [])].sort()).toEqual(["GM-MSGID-501", "GM-MSGID-502"]);
    // The re-key removes only inside the span the run reads again: the window's own search date.
    expect(arg.removeFrom.getTime()).toBe((fake.searches[1].query.since as Date).getTime());
    // The identity scan reached back to the oldest held row (400 days), past the 180-day window.
    expect((fake.searches[0].query.since as Date).getTime()).toBeLessThan(Date.now() - 400 * 24 * 60 * 60 * 1000);
    expect(order[0]).toBe("rekey");
  });

  it("a folder whose UIDVALIDITY did not move is not re-keyed; nothing is asked of the database", async () => {
    const fake = makeFakeImap(inboxOnly({ messages: [msgAt(501, 2)] }));
    const cursor = JSON.stringify({ inbox: { uidValidity: UIDVALIDITY_INBOX.toString(), modseq: "55" } });
    await collect(new GmailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor })));
    expect(heldMock).not.toHaveBeenCalled();
    expect(rekeyMock).not.toHaveBeenCalled();
  });

  // Mutation: drop the parked-key answer (the drill would ask IMAP for a UID of a dead generation).
  it("fetch_live on a parked key says it cannot be read by this id, without asking IMAP", async () => {
    const fake = makeFakeImap({ rounds: [{ folders: [] }], bodyByUid: { 5: MESSAGE_BODY_RESULT } });
    const c = new GmailConnector(fake.factory, warmPool());
    await expect(c.fetchRecordLive(ctx(), "inbox:5@10000.731")).rejects.toThrow(/renumbered.*no longer be read by this id/);
    expect(fake.connects).toBe(0);
  });
});

