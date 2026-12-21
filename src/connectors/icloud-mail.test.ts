// iCloud Mail connector unit tests — DB-free, imapflow mocked via the injectable client factory.
// Covers: declared shape (provider "apple", read-only, poll @ 10min floor 5min, incremental);
// normalize (the mail scalars; from/sender split; INTERNALDATE → received_at; \Seen → is_read;
// attachments from BODYSTRUCTURE; folder enum; thread_id/snippet/importance null); per-folder
// CONDSTORE/QRESYNC sync (windowed backfill SEARCH SINCE + 1-day pad → exact-set fetch; incremental
// changedSince advances the {uidValidity,modseq} cursor map; the cursor JSON round-trips); UIDVALIDITY
// change forces a FULL folder resync; QRESYNC VANISHED → RawRecord{deleted:true,externalId:
// "<folder>:<uid>"}; envelope-only footprint (no body in raw); \Sent discovered via SPECIAL-USE (not
// hardcoded) + INBOX+Sent only; strongKeys; read-only execute(); secret-free errors (connect + search
// leaks masked) + logger:false + one connection with logout(); the fetchRecordLive body drill; the
// UIDVALIDITY-reset stale-generation sweep (window-scoped reconcileObjectSnapshot — mocked here, the
// runner module is DB-backed — fires ONLY on a fully-enumerated run); the illegal-seq-(-1) guard; and
// the incremental out-of-window skip.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { reconcileObjectSnapshot } from "../sync/runner.js";
import { heldInFolder, rekeyFolder } from "../sync/rekey.js";
import type { RawRecord, SyncContext } from "./types.js";
import { IcloudMailConnector, type MailMessageRow } from "./icloud-mail.js";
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
  ARCHIVE_PATH,
  UIDVALIDITY_INBOX,
  UIDVALIDITY_SENT,
  makeFakeImap,
  msgAt,
  type FakeImapConfig,
} from "./icloud-mail.fixtures.js";

// DB-free: replace the runner module (icloud-mail.ts imports only reconcileObjectSnapshot from it).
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

beforeEach(() => {
  reconcileMock.mockClear();
  reconcileMock.mockResolvedValue(0);
});

const PASS = "asp-SECRET-abcd-efgh-ijkl-mnop"; // an app-specific password (never expected in logs/errors)
const USER = "operator@icloud.com";
const DAY_MS = 24 * 60 * 60 * 1000;

async function collect(iter: AsyncIterable<RawRecord>): Promise<RawRecord[]> {
  const out: RawRecord[] = [];
  for await (const r of iter) out.push(r);
  return out;
}

function ctx(over: Partial<SyncContext> = {}): SyncContext {
  return {
    userId: "00000000-0000-0000-0000-000000000001",
    connectionId: "33333333-3333-3333-3333-333333333333",
    secretRef: "sec_x",
    secret: PASS,
    username: USER,
    sector: "mail",
    ...over,
  };
}

/**
 * A warm-session pool for ONE test. Never the process-wide `warmImap`: a held session is process
 * state, so a shared pool would let one test's session serve another test's drill. The consent probe
 * is null by default so a unit test never reaches the database; the revocation tests pass their own.
 */
function warmPool(over: WarmImapPoolOptions = {}): WarmImapPool {
  return new WarmImapPool({ idleMs: 30_000, watchdogMs: 5_000, liveness: null, ...over });
}

/** A first-run (no cursor) two-folder fake: INBOX (2 msgs) + Sent (1 msg), plus an Archive decoy. */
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
          { path: ARCHIVE_PATH, specialUse: "\\Archive", uidValidity: 99_000n, highestModseq: 5n, messages: [] },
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

// ── Declared shape ────────────────────────────────────────────────────────────────────
describe("IcloudMailConnector — declared shape", () => {
  const c = new IcloudMailConnector();
  it("is the apple mail connector, read-only, poll @ 10min (floor 5min), incremental", () => {
    expect(c.provider).toBe("apple");
    expect(c.sector).toBe("mail");
    expect(c.objectType).toBe("message");
    expect(c.actions).toEqual([]);
    expect(c.policy).toMatchObject({
      mode: "poll",
      defaultIntervalSec: 600,
      minIntervalSec: 300,
      supportsIncremental: true,
    });
  });

  it("execute() throws (read-only)", async () => {
    await expect(c.execute()).rejects.toThrow(/no actions/i);
  });
});

// ── normalize ───────────────────────────────────────────────────────────────────────
describe("IcloudMailConnector — normalize", () => {
  const c = new IcloudMailConnector();

  function rawFor(msg: typeof INBOX_MSG_1, folderEnum: string): RawRecord {
    return {
      object: "message",
      externalId: `${folderEnum}:${msg.uid}`,
      raw: {
        uid: msg.uid,
        envelope: msg.envelope ?? {},
        flags: msg.flags ? Array.from(msg.flags) : [],
        internalDate: msg.internalDate ? new Date(msg.internalDate).toISOString() : null,
        bodyStructure: msg.bodyStructure,
        __pci_folder: folderEnum,
      },
    };
  }

  it("maps an unread inbox message with an attachment; thread_id/snippet/importance null", () => {
    const row: MailMessageRow = c.normalize(rawFor(INBOX_MSG_1, "inbox"));
    expect(row.source_object_id).toBe("inbox:501");
    expect(row.from_address).toBe("alice@icloud.example.com");
    expect(row.from_name).toBe("Alice Sender");
    expect(row.sender_address).toBeNull(); // sender === from ⇒ null
    expect(row.subject).toBe("Family trip itinerary");
    expect(row.message_id_header).toBe("<icloud-inbox-0001@mail.me.com>");
    expect(row.is_read).toBe(false);
    expect(row.has_attachments).toBe(true);
    expect(row.folder).toBe("inbox");
    expect(row.received_at).toBe("2026-06-12T09:30:00.000Z");
    expect(row.thread_id).toBeNull();
    expect(row.snippet).toBeNull();
    expect(row.importance).toBeNull();
  });

  it("keeps a delegate sender (≠ from) and maps \\Seen → is_read, folder=sent", () => {
    const inbox2 = c.normalize(rawFor(INBOX_MSG_2, "inbox"));
    expect(inbox2.sender_address).toBe("assistant@partner.example.org");
    expect(inbox2.is_read).toBe(true);
    expect(inbox2.has_attachments).toBe(false);

    const sent = c.normalize(rawFor(SENT_MSG_1, "sent"));
    expect(sent.folder).toBe("sent");
    expect(sent.source_object_id).toBe("sent:601");
  });

  it("a stray folder enum resolves to null (whitelist), never a SQL surprise", () => {
    const row = c.normalize(rawFor(INBOX_MSG_1, "junk"));
    expect(row.folder).toBeNull();
  });

  it("strongKeys yields the RFC 5322 Message-ID", () => {
    const keys = c.strongKeys(rawFor(INBOX_MSG_1, "inbox"));
    expect(keys).toEqual({ message_id: "<icloud-inbox-0001@mail.me.com>" });
  });
});

// ── sync: windowed first-run backfill ───────────────────────────────────────────────
describe("IcloudMailConnector — sync (windowed first-run backfill)", () => {
  it("issues UID SEARCH SINCE (window − 1d pad), fetches the exact set, lands envelope rows only", async () => {
    const fake = makeFakeImap(recentCopy(firstRun()));
    const c = new IcloudMailConnector(fake.factory);
    const recs = await collect(c.sync(ctx({ windowDays: 180 })));

    // Two folders synced (INBOX + Sent); Archive decoy skipped (not \Inbox/\Sent).
    const live = recs.filter((r) => !r.deleted);
    expect(live.map((r) => r.externalId).sort()).toEqual(["inbox:501", "inbox:502", "sent:601"]);

    // Envelope-only footprint: raw carries NO body/source.
    for (const r of live) {
      const raw = r.raw as Record<string, unknown>;
      expect(raw).not.toHaveProperty("source");
      expect(raw).not.toHaveProperty("body");
      expect(raw).toHaveProperty("__pci_folder");
    }

    // A UID SEARCH SINCE was issued per synced folder, with the 1-day pad.
    const inboxSearch = fake.searches.find((s) => s.path === INBOX_PATH);
    expect(inboxSearch).toBeDefined();
    const since = (inboxSearch!.query as { since?: Date }).since;
    expect(since).toBeInstanceOf(Date);
    const expectedPadMs = Date.now() - 180 * DAY_MS - DAY_MS;
    expect(Math.abs((since as Date).getTime() - expectedPadMs)).toBeLessThan(60_000);

    // Fetch ranges are the exact compacted UID set, NEVER "1:*".
    const inboxFetch = fake.fetches.find((f) => f.path === INBOX_PATH);
    expect(inboxFetch?.range).not.toBe("1:*");

    // Cursor map persisted on the last record.
    const last = recs[recs.length - 1];
    const map = JSON.parse(last.cursor!) as Record<string, { uidValidity: string; modseq: string }>;
    expect(map.inbox).toEqual({ uidValidity: UIDVALIDITY_INBOX.toString(), modseq: "55" });
    expect(map.sent).toEqual({ uidValidity: UIDVALIDITY_SENT.toString(), modseq: "77" });
    expect(map).not.toHaveProperty("_census"); // iCloud has no census clock

    // Exactly one connection, logged out; logger:false + host/port + qresync on the client options.
    expect(fake.connects).toBe(1);
    expect(fake.logouts).toBe(1);
    expect(fake.clientOptions[0]).toMatchObject({
      host: "imap.mail.me.com",
      port: 993,
      secure: true,
      logger: false,
      qresync: true,
    });

    // A fully-enumerated first run (both folders windowed-full-resync) fires the reset sweep.
    expect(reconcileMock).toHaveBeenCalledTimes(1);
  });

  it("unwindowed (windowDays null) → 1:* fetch, NO search, NO sweep (back-compat)", async () => {
    const fake = makeFakeImap(firstRun());
    const c = new IcloudMailConnector(fake.factory);
    await collect(c.sync(ctx({ windowDays: null })));
    expect(fake.searches.length).toBe(0);
    expect(fake.fetches.every((f) => f.range === "1:*")).toBe(true);
    expect(reconcileMock).not.toHaveBeenCalled();
  });
});

// ── sync: incremental + QRESYNC VANISHED deletion ───────────────────────────────────
describe("IcloudMailConnector — incremental + QRESYNC VANISHED", () => {
  const CURSOR = JSON.stringify({
    inbox: { uidValidity: UIDVALIDITY_INBOX.toString(), modseq: "55" },
    sent: { uidValidity: UIDVALIDITY_SENT.toString(), modseq: "77" },
  });

  it("opens with QRESYNC params, issues CHANGEDSINCE, and tombstones a VANISHED uid", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX,
              highestModseq: 60n,
              messages: [],
              vanished: [501],
            },
            { path: SENT_PATH, specialUse: "\\Sent", uidValidity: UIDVALIDITY_SENT, highestModseq: 77n, messages: [] },
          ],
        },
      ],
    });
    const c = new IcloudMailConnector(fake.factory);
    const recs = await collect(c.sync(ctx({ windowDays: 180, cursor: CURSOR })));

    // The inbox open carried QRESYNC params (changedSince + uidValidity).
    const inboxOpen = fake.opens.find((o) => o.path === INBOX_PATH);
    expect(inboxOpen?.qresync).toBe(true);

    // A CHANGEDSINCE fetch was issued (incremental branch), NOT a windowed SEARCH.
    const inboxFetch = fake.fetches.find((f) => f.path === INBOX_PATH);
    expect(inboxFetch?.changedSince).toBe(55n); // stored modseq
    expect(fake.searches.length).toBe(0); // no full-resync search on a stable UIDVALIDITY

    // VANISHED 501 → a deletion record with the matching "<folder>:<uid>" id.
    const del = recs.find((r) => r.deleted);
    expect(del).toMatchObject({ object: "message", deleted: true, externalId: "inbox:501", raw: null });

    // An incremental (partial-enumeration) run NEVER sweeps.
    expect(reconcileMock).not.toHaveBeenCalled();

    // Cursor advanced (inbox modseq 55 → 60).
    const map = JSON.parse(recs[recs.length - 1].cursor!) as Record<string, { modseq: string }>;
    expect(map.inbox.modseq).toBe("60");
  });

  it("skips an out-of-window incremental message (flag flip on ancient mail)", async () => {
    const ancient = msgAt(701, 400); // 400 days old, well outside a 180-day window
    const fresh = msgAt(702, 5);
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX,
              highestModseq: 90n,
              messages: [ancient, fresh],
            },
          ],
        },
      ],
    });
    const c = new IcloudMailConnector(fake.factory);
    const cursor = JSON.stringify({ inbox: { uidValidity: UIDVALIDITY_INBOX.toString(), modseq: "55" } });
    const recs = await collect(c.sync(ctx({ windowDays: 180, cursor })));
    const ids = recs.filter((r) => !r.deleted).map((r) => r.externalId);
    expect(ids).toContain("inbox:702");
    expect(ids).not.toContain("inbox:701"); // ancient skipped
  });
});

// ── sync: UIDVALIDITY reset ─────────────────────────────────────────────────────────
describe("IcloudMailConnector — UIDVALIDITY reset", () => {
  it("a changed UIDVALIDITY forces a windowed FULL resync (SEARCH, exact-set fetch)", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: 88_888n, // changed from the stored 30000
              highestModseq: 120n,
              messages: [INBOX_MSG_1],
            },
          ],
        },
      ],
    });
    const c = new IcloudMailConnector(fake.factory);
    const cursor = JSON.stringify({ inbox: { uidValidity: UIDVALIDITY_INBOX.toString(), modseq: "55" } });
    const recs = await collect(c.sync(ctx({ windowDays: 3650, cursor }))); // the fixture is dated June 2026

    // A SEARCH was issued (full-resync branch) and the fetch was the exact set, not 1:*.
    expect(fake.searches.some((s) => s.path === INBOX_PATH)).toBe(true);
    expect(fake.fetches.find((f) => f.path === INBOX_PATH)?.range).not.toBe("1:*");

    // The single discovered folder was fully enumerated → the stale-generation sweep fires.
    expect(reconcileMock).toHaveBeenCalledTimes(1);

    const map = JSON.parse(recs[recs.length - 1].cursor!) as Record<string, { uidValidity: string }>;
    expect(map.inbox.uidValidity).toBe("88888");
  });

  it("a MIXED run (one folder reset, the other incremental) does NOT sweep", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: 88_888n, // reset → windowed full resync
              highestModseq: 120n,
              messages: [INBOX_MSG_1],
            },
            {
              path: SENT_PATH,
              specialUse: "\\Sent",
              uidValidity: UIDVALIDITY_SENT, // unchanged → incremental
              highestModseq: 77n,
              messages: [],
            },
          ],
        },
      ],
    });
    const c = new IcloudMailConnector(fake.factory);
    const cursor = JSON.stringify({
      inbox: { uidValidity: UIDVALIDITY_INBOX.toString(), modseq: "55" },
      sent: { uidValidity: UIDVALIDITY_SENT.toString(), modseq: "77" },
    });
    await collect(c.sync(ctx({ windowDays: 180, cursor })));
    // Sent took the incremental branch ⇒ not a complete enumeration ⇒ no sweep.
    expect(reconcileMock).not.toHaveBeenCalled();
  });
});

// ── Defensive: illegal seq/uid ──────────────────────────────────────────────────────
describe("IcloudMailConnector — defensive parsing", () => {
  it("skips a malformed FETCH carrying an illegal uid (-1)", async () => {
    const bogus = { ...msgAt(-1, 5), uid: -1 } as typeof INBOX_MSG_1;
    const good = msgAt(801, 5);
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX,
              highestModseq: 55n,
              messages: [bogus, good],
              searchUids: [801], // the search only knows the good uid
            },
          ],
        },
      ],
    });
    const c = new IcloudMailConnector(fake.factory);
    const recs = await collect(c.sync(ctx({ windowDays: 180 })));
    const ids = recs.filter((r) => !r.deleted).map((r) => r.externalId);
    expect(ids).toContain("inbox:801");
    expect(ids).not.toContain("inbox:-1");
  });
});

// ── fetchRecordLive ─────────────────────────────────────────────────────────────────
describe("IcloudMailConnector — fetchRecordLive", () => {
  it("returns the RFC822 body for a live uid (stores nothing — pure return)", async () => {
    const fake = makeFakeImap({
      rounds: [{ folders: [{ path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 55n }] }],
      bodyByUid: { 501: MESSAGE_BODY_RESULT },
    });
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);
    const body = (await c.fetchRecordLive(ctx(), "inbox:501")) as { source: string; uid: number };
    expect(body.uid).toBe(501);
    expect(body.source).toContain("Subject: Family trip itinerary");
    // The session is HELD, not logged out — that is the warm-drill change. Teardown logs it out.
    expect(fake.logouts).toBe(0);
    await warm.closeAll();
    expect(fake.logouts).toBe(1);
  });

  it("a UID miss returns null (truthful gone)", async () => {
    const fake = makeFakeImap({
      rounds: [{ folders: [{ path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 55n }] }],
      bodyByUid: { 501: false },
    });
    const c = new IcloudMailConnector(fake.factory, warmPool());
    expect(await c.fetchRecordLive(ctx(), "inbox:501")).toBeNull();
  });

  it("rejects a malformed id and an unknown folder", async () => {
    const c = new IcloudMailConnector(
      makeFakeImap({ rounds: [{ folders: [] }] }).factory,
      warmPool(),
    );
    await expect(c.fetchRecordLive(ctx(), "inbox:notanum")).rejects.toThrow(/malformed record id/);
    await expect(c.fetchRecordLive(ctx(), "junk:1")).rejects.toThrow(/unknown folder/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────
// Warm IMAP session (perf `live-2`) — the same properties the Gmail connector pins, over the
// iCloud connector's own fake: one dial per burst, the localized Sent path discovered once, a
// stale session degraded to a fresh dial, and a held session that never outlives its consent.
// ─────────────────────────────────────────────────────────────────────────────────────

/** The two-folder mailbox the warm drills share: INBOX + the localized Sent, both with bodies. */
function drillFake(): ReturnType<typeof makeFakeImap> {
  return makeFakeImap({
    rounds: [
      {
        folders: [
          { path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 55n },
          { path: SENT_PATH, specialUse: "\\Sent", uidValidity: UIDVALIDITY_SENT, highestModseq: 77n },
        ],
      },
    ],
    bodyByUid: { 501: MESSAGE_BODY_RESULT, 502: SECOND_BODY_RESULT, 601: SENT_BODY_RESULT },
  });
}

describe("IcloudMailConnector — the warm session (perf live-2)", () => {
  it("two drills on different ids inside the idle window share ONE connection", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    const first = (await c.fetchRecordLive(ctx(), "inbox:501")) as { uid: number };
    const second = (await c.fetchRecordLive(ctx(), "inbox:502")) as { uid: number };

    expect(first.uid).toBe(501);
    expect(second.uid).toBe(502); // the SECOND body, not a stale replay of the first
    // MUTATION: make `use()` always take the cold path (skip the reuse branch) → connects becomes 2.
    expect(fake.connects).toBe(1);
    expect(fake.opens.map((o) => o.path)).toEqual([INBOX_PATH, INBOX_PATH]); // re-opened per drill
    await warm.closeAll();
  });

  it("a drill after the idle window closes the old session and dials fresh", async () => {
    const fake = drillFake();
    const warm = warmPool({ idleMs: 5 });
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    await new Promise((r) => setTimeout(r, 30));
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);

    const again = (await c.fetchRecordLive(ctx(), "inbox:502")) as { uid: number };
    expect(again.uid).toBe(502);
    expect(fake.connects).toBe(2);
    await warm.closeAll();
  });

  it("the localized Sent path is discovered ONCE — the second Sent drill issues no LIST", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "sent:601");
    expect(fake.listCalls).toBe(1);
    await c.fetchRecordLive(ctx(), "sent:601");
    // MUTATION: drop the memo lookup in openDrillMailbox → listCalls becomes 2.
    expect(fake.listCalls).toBe(1);
    expect(fake.opens.map((o) => o.path)).toEqual([SENT_PATH, SENT_PATH]);
    await warm.closeAll();
  });

  it("a memoized Sent path that no longer opens falls back to rediscovery and still serves the body", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "sent:601");
    fake.renameFolder(SENT_PATH, "Enviados");
    const out = (await c.fetchRecordLive(ctx(), "sent:601")) as { uid: number };

    expect(out.uid).toBe(601); // a stale memo is never a permanent break
    expect(fake.listCalls).toBe(2);
    expect(fake.opens.map((o) => o.path)).toEqual([SENT_PATH, "Enviados"]);
    expect(fake.connects).toBe(1); // rediscovery, not a re-dial
    await warm.closeAll();
  });

  it("a dead held session degrades to a fresh dial — the agent still gets the body", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    fake.killOpenConnections();

    const out = (await c.fetchRecordLive(ctx(), "inbox:502")) as { uid: number };
    // MUTATION: delete the reuse-failure retry in WarmImapPool.use → this rejects instead.
    expect(out.uid).toBe(502);
    expect(fake.connects).toBe(2);
    await warm.closeAll();
  });

  it("REVOCATION: a session whose credential is no longer consented is closed by the watchdog", async () => {
    const fake = drillFake();
    let consented = true;
    const liveness: WarmLiveness = async () => consented;
    const warm = warmPool({ liveness });
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    expect(warm.heldKeys()).toEqual(["apple-mail:33333333-3333-3333-3333-333333333333"]);

    // MUTATION: make sweep() skip eviction (or return true unconditionally) → heldKeys stays 1.
    consented = false;
    await warm.checkLivenessNow();
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);
  });

  it("never reuses a session authenticated with a superseded app-specific password", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    // MUTATION: drop the fingerprint comparison in use() → connects stays 1.
    await c.fetchRecordLive(ctx({ secret: "asp-ROTATED-1111-2222-3333-4444" }), "inbox:502");
    expect(fake.connects).toBe(2);
    expect(fake.logouts).toBe(1); // the superseded session was closed, not leaked
    await warm.closeAll();
  });

  it("REVOCATION IS FAIL-CLOSED: a consent probe that throws closes the session too", async () => {
    const fake = drillFake();
    let broken = false;
    const liveness: WarmLiveness = async () => {
      if (broken) throw new Error("db unreachable");
      return true;
    };
    const warm = warmPool({ liveness });
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    await warm.checkLivenessNow();
    expect(warm.heldKeys()).toHaveLength(1);

    broken = true;
    await warm.checkLivenessNow();
    // MUTATION: catch the probe error and treat it as `true` → heldKeys stays 1.
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);
  });

  it("a UID miss on a REUSED session still returns null, never an error", async () => {
    const fake = makeFakeImap({
      rounds: [{ folders: [{ path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 55n }] }],
      bodyByUid: { 501: MESSAGE_BODY_RESULT, 502: false },
    });
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    expect(await c.fetchRecordLive(ctx(), "inbox:502")).toBeNull();
    expect(fake.connects).toBe(1); // a truthful "gone" is not a session failure — no re-dial
    await warm.closeAll();
  });

  it("closeForConnection closes that connection's session and nothing else", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);
    const other = "55555555-5555-5555-5555-555555555555";

    await c.fetchRecordLive(ctx(), "inbox:501");
    await c.fetchRecordLive(ctx({ connectionId: other }), "inbox:502");
    expect(warm.heldKeys()).toHaveLength(2); // one session per CONNECTION, not per provider

    await warm.closeForConnection("33333333-3333-3333-3333-333333333333");
    expect(warm.heldKeys()).toEqual([`apple-mail:${other}`]);
    expect(fake.logouts).toBe(1);
    await warm.closeAll();
    expect(fake.logouts).toBe(2);
  });

  it("a teardown whose LOGOUT rejects (dead socket) still drops the session", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    fake.killOpenConnections(); // logout() will now reject, as a real dead socket does
    await expect(warm.closeAll()).resolves.toBeUndefined();
    expect(warm.heldKeys()).toEqual([]);
  });

  it("CRASH GUARD: a socket 'error' on a parked session evicts it instead of killing the process", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await c.fetchRecordLive(ctx(), "inbox:501");
    // MUTATION: delete attachErrorGuard's `emitter.on("error", handler)` → the fake throws here,
    // which is what the real ImapFlow does to the whole process.
    expect(() => fake.emitSocketError()).not.toThrow();
    await Promise.resolve();

    expect(warm.heldKeys()).toEqual([]);
    expect(String(errSpy.mock.calls[0][0])).not.toContain(PASS);
    errSpy.mockRestore();
    await warm.closeAll();
  });

  it("TEARDOWN MID-DRILL: the in-flight session is visible and is never retained afterwards", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    fake.blockNextFetchOne(held);
    const drill = c.fetchRecordLive(ctx(), "inbox:501");
    await Promise.resolve();

    expect(warm.heldKeys()).toHaveLength(1); // an authenticated socket is never invisible
    await warm.closeForConnection("33333333-3333-3333-3333-333333333333");
    expect(fake.logouts).toBe(0); // not yanked out from under the drill
    expect(warm.doomedKeys()).toHaveLength(1);

    release();
    const out = (await drill) as { uid: number };
    expect(out.uid).toBe(501);
    expect(warm.heldKeys()).toEqual([]); // no idle window for a withdrawn credential
    expect(fake.logouts).toBe(1);
  });

  it("REVOCATION MID-DRILL: a consent sweep during a drill dooms the session (no window after)", async () => {
    const fake = drillFake();
    let consented = true;
    const warm = warmPool({ liveness: async () => consented });
    const c = new IcloudMailConnector(fake.factory, warm);

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    fake.blockNextFetchOne(gate);
    const drill = c.fetchRecordLive(ctx(), "inbox:501");
    await Promise.resolve();

    consented = false;
    // MUTATION: restore sweep()'s `if (entry.busy) continue` → the in-flight session survives the
    // revoke and gets a fresh idle window below.
    await warm.checkLivenessNow();
    expect(warm.doomedKeys()).toHaveLength(1);

    release();
    await drill;
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);
  });

  it("TEARDOWN MID-DRILL, reused socket then FAILS: refuses rather than re-dialling the withdrawn credential", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    fake.blockNextFetchOne(gate);
    const drill = c.fetchRecordLive(ctx(), "inbox:502");
    await Promise.resolve();

    await warm.closeForConnection("33333333-3333-3333-3333-333333333333");
    fake.killOpenConnections();
    release();

    // MUTATION: drop the captured-doom check in the reuse-failure catch → this resolves with the
    // body and a fresh session is dialled on the credential the operator just withdrew.
    await expect(drill).rejects.toThrow(/^icloud-mail: live record fetch failed$/);
    expect(fake.connects).toBe(1);
    expect(warm.heldKeys()).toEqual([]);
    expect(fake.logouts).toBe(1);
  });

  it("PROCESS EXIT: the registered exit destroyer hard-closes every held socket", async () => {
    const fake = drillFake();
    const warm = warmPool({ installExitHook: true });
    const before = process.listeners("exit").length;
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    const listeners = process.listeners("exit");
    // MUTATION: make installExit() a no-op → no listener is registered.
    expect(listeners.length).toBe(before + 1);

    const destroyer = listeners[listeners.length - 1] as () => void;
    destroyer();
    // MUTATION: drop `client.close?.()` from the destroyer → closes stays 0.
    expect(fake.closes).toBe(1);
    expect(warm.heldKeys()).toEqual([]);

    process.off("exit", destroyer);
    await warm.closeAll();
  });

  it("a client ImapFlow has marked UNUSABLE is evicted on discovery, not quietly bypassed", async () => {
    const fake = drillFake();
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "inbox:501");
    fake.markUnusable();
    const out = (await c.fetchRecordLive(ctx(), "inbox:502")) as { uid: number };

    expect(out.uid).toBe(502);
    // MUTATION: drop `held.client?.usable === false` from the pre-reuse guard → connects stays 1.
    expect(fake.connects).toBe(2);
    expect(fake.logouts).toBe(1); // the dead client was CLOSED, not left holding the ASP
    await warm.closeAll();
  });

  it("the fingerprint separator is a character no Apple ID or app-specific password can contain", () => {
    expect(credentialFingerprint("ab", "c")).not.toBe(credentialFingerprint("a", "bc"));
    for (const joiner of [" ", ":", "|", "-", "/", "@", "."]) {
      expect(credentialFingerprint(`a${joiner}b`, "c")).not.toBe(
        credentialFingerprint("a", `b${joiner}c`),
      );
    }
  });

  it("a genuine Sent miss still returns null and costs exactly ONE extra LIST", async () => {
    // fetchBodyByUid is duplicated verbatim in this connector, so its cost accounting is pinned
    // here too — an unpinned copy is how the two drift.
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            { path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 55n },
            { path: SENT_PATH, specialUse: "\\Sent", uidValidity: UIDVALIDITY_SENT, highestModseq: 77n, uids: [601] },
          ],
        },
      ],
      bodyByUid: { 601: SENT_BODY_RESULT },
    });
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    await c.fetchRecordLive(ctx(), "sent:601"); // memoize
    // uid 999 is in no folder: rediscovery finds the SAME path, so the retry fetch is skipped.
    expect(await c.fetchRecordLive(ctx(), "sent:999")).toBeNull();
    expect(fake.listCalls).toBe(2);
    await warm.closeAll();
  });

  it("SENT RENAME-OVER: a memoized path that opens the WRONG mailbox never reports a live message gone", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            { path: INBOX_PATH, specialUse: "\\Inbox", uidValidity: UIDVALIDITY_INBOX, highestModseq: 55n, uids: [501] },
            { path: SENT_PATH, specialUse: "\\Sent", uidValidity: UIDVALIDITY_SENT, highestModseq: 77n, uids: [601] },
            { path: ARCHIVE_PATH, uidValidity: 1n, highestModseq: 1n, uids: [] },
          ],
        },
      ],
      bodyByUid: { 501: MESSAGE_BODY_RESULT, 601: SENT_BODY_RESULT },
    });
    const warm = warmPool();
    const c = new IcloudMailConnector(fake.factory, warm);

    expect(((await c.fetchRecordLive(ctx(), "sent:601")) as { uid: number }).uid).toBe(601);
    expect(fake.listCalls).toBe(1);

    fake.renameFolder(SENT_PATH, "Sent Messages (old)");
    fake.renameFolder(ARCHIVE_PATH, SENT_PATH);

    // MUTATION: return null on the memoized miss instead of re-discovering → this is null.
    const second = (await c.fetchRecordLive(ctx(), "sent:601")) as { uid: number };
    expect(second.uid).toBe(601);
    expect(fake.listCalls).toBe(2);
    expect(fake.connects).toBe(1);
    await warm.closeAll();
  });
});

// ── Secret hygiene (S1) ─────────────────────────────────────────────────────────────
describe("IcloudMailConnector — secret hygiene", () => {
  it("a connect failure that embeds the ASP is masked (secret-free error)", async () => {
    const fake = makeFakeImap({ ...firstRun(), failConnect: true });
    const c = new IcloudMailConnector(fake.factory);
    await expect(collect(c.sync(ctx({ windowDays: 180 })))).rejects.toThrow(/icloud-mail: sync failed/);
    // The thrown message must not contain the ASP.
    try {
      await collect(c.sync(ctx({ windowDays: 180 })));
    } catch (err) {
      expect((err as Error).message).not.toContain(PASS);
    }
  });

  it("a search failure that embeds the ASP is masked", async () => {
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: UIDVALIDITY_INBOX,
              highestModseq: 55n,
              messages: [INBOX_MSG_1],
              searchThrows: true,
            },
          ],
        },
      ],
    });
    const c = new IcloudMailConnector(fake.factory);
    try {
      await collect(c.sync(ctx({ windowDays: 180 })));
      throw new Error("expected a throw");
    } catch (err) {
      expect((err as Error).message).not.toContain(PASS);
      expect((err as Error).message).toMatch(/icloud-mail:/);
    }
  });

  it("throws secret-free when username/secret are missing", async () => {
    const c = new IcloudMailConnector(makeFakeImap({ rounds: [{ folders: [] }] }).factory);
    await expect(collect(c.sync(ctx({ secret: null })))).rejects.toThrow(/icloud-mail: missing/);
  });
});

describe("IcloudMailConnector — a reset folder is re-keyed before its new generation is written", () => {
  beforeEach(() => {
    heldMock.mockClear();
    rekeyMock.mockClear();
  });

  // Mutations: identify by the UID; keep a Message-ID two new mails share; take a mail with none.
  it("matches by a Message-ID that only one new mail has, and a mail without one matches nothing", async () => {
    heldMock.mockResolvedValueOnce({ rows: 4, oldest: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) });
    const shared = (uid: number) => ({ ...msgAt(uid, 2), envelope: { ...msgAt(uid, 2).envelope, messageId: "<shared@icloud.example.com>" } });
    const none = { ...msgAt(704, 2), envelope: { ...msgAt(704, 2).envelope, messageId: undefined } };
    const fake = makeFakeImap({
      rounds: [
        {
          folders: [
            {
              path: INBOX_PATH,
              specialUse: "\\Inbox",
              uidValidity: 77_777n,
              highestModseq: 120n,
              messages: [msgAt(701, 2), shared(702), shared(703), none],
            },
          ],
        },
      ],
    });
    const cursor = JSON.stringify({ inbox: { uidValidity: UIDVALIDITY_INBOX.toString(), modseq: "55" } });
    await collect(new IcloudMailConnector(fake.factory).sync(ctx({ windowDays: 180, cursor })));
    const arg = rekeyMock.mock.calls[0][0];
    expect(arg.identity).toEqual({ column: "message_id_header" });
    expect(arg.generation).toBe(UIDVALIDITY_INBOX.toString());
    expect([...arg.found]).toEqual([["<synthetic-701@icloud.example.com>", "inbox:701"]]);
  });

  // Mutation: drop the parked-key answer (the drill would ask IMAP for a UID of a dead generation).
  it("fetch_live on a parked key says it cannot be read by this id, without asking IMAP", async () => {
    const fake = makeFakeImap({ rounds: [{ folders: [] }] });
    const c = new IcloudMailConnector(fake.factory, warmPool());
    await expect(c.fetchRecordLive(ctx(), "sent:9@40000.731")).rejects.toThrow(/renumbered.*no longer be read by this id/);
    expect(fake.connects).toBe(0);
  });
});

