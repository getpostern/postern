// Mail and the record of changes (ADR 0042; design note docs/specs/know-what-changed.windows.design.md,
// section 11). Gated on DATABASE_URL (the ADR-0015 guard forces a *_test database). IMAP and Graph are
// faked; every write goes through the real runner, the real capture trigger and real Postgres, because
// the properties are about the record and about the rows `query` serves. All data is invented.
//
// The rule: a folder whose ids were reset is not a folder of new mail; loading older mail because the
// window grew is history; everything made or changed at the source while Postern watched is news.
// Each test names the mutation that turns it red.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FetchMessageObject } from "imapflow";
import type { AuthContext } from "../auth/index.js";
import { GmailConnector } from "./gmail.js";
import { GmailAccountConnector } from "./gmail-account.js";
import { IcloudMailConnector } from "./icloud-mail.js";
import { AppleConnector } from "./apple.js";
import { MicrosoftConnector } from "./microsoft.js";
import { makeFakeImap as makeGmailImap, type FakeRound as GmailRound } from "./gmail.fixtures.js";
import { makeFakeImap as makeIcloudImap, type FakeRound as IcloudRound } from "./icloud-mail.fixtures.js";
import type { ImapClientFactory } from "./gmail.js";
import { MSG_INBOX_1, MSG_INBOX_2, deltaPageWithDelta } from "./microsoft.fixtures.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-0000000007d1";
const AUTH: AuthContext = { userId: USER, agentId: "operator", grantedSectors: new Set(["mail"]) };
const DAY = 86_400_000;
const GRAPH = "https://graph.microsoft.com/v1.0";
// One clock for the file: a mail sent again later must carry the SAME instant, or the compare would
// (rightly) record a changed received_at.
const BASE = Date.now();

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/** An invented mail, identified by `key` (X-GM-MSGID and Message-ID derive from it). No UID yet. */
function mail(key: string, daysAgo: number, o: { messageId?: string | null; gmail?: boolean } = {}): FetchMessageObject {
  const d = new Date(BASE - daysAgo * DAY);
  const messageId = o.messageId === undefined ? `<${key}@example.com>` : o.messageId;
  return {
    seq: 1,
    uid: 1,
    ...(o.gmail === false ? {} : { emailId: `GM-${key}`, threadId: `TH-${key}`, labels: new Set<string>(["\\Inbox"]) }),
    flags: new Set<string>(),
    internalDate: d,
    envelope: {
      date: d,
      subject: `Invented ${key}`,
      ...(messageId == null ? {} : { messageId }),
      from: [{ name: "Invented Sender", address: "sender@example.com" }],
      sender: [{ name: "Invented Sender", address: "sender@example.com" }],
      to: [{ name: "Operator", address: "operator@example.com" }],
    },
    bodyStructure: { type: "text/plain" },
  };
}
/** The mail at a UID, with a MODSEQ; `read` sets \Seen. */
function at(m: FetchMessageObject, uid: number, modseq: bigint, read = false): FetchMessageObject {
  return { ...m, uid, seq: uid, modseq, flags: new Set<string>(read ? ["\\Seen"] : []) };
}
const gmailInbox = (uidValidity: bigint, highestModseq: bigint, messages: FetchMessageObject[]) => ({
  path: "INBOX",
  specialUse: "\\Inbox",
  uidValidity,
  highestModseq,
  messages,
});
const gmailSent = (uidValidity: bigint, highestModseq: bigint, messages: FetchMessageObject[]) => ({
  path: "[Gmail]/Sent Mail",
  specialUse: "\\Sent",
  uidValidity,
  highestModseq,
  messages,
});
const icloudInbox = gmailInbox;
const icloudSent = (uidValidity: bigint, highestModseq: bigint, messages: FetchMessageObject[]) => ({
  path: "Sent Messages",
  specialUse: "\\Sent",
  uidValidity,
  highestModseq,
  messages,
});

describe.skipIf(!HAS_DB)("mail: the record of changes holds only real news", () => {
  let pool: typeof import("../db.js").pool;
  const refs: string[] = [];
  const creds: string[] = [];

  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'mail-changes-test') on conflict (id) do nothing`, [USER]);
  });
  afterAll(async () => {
    for (const c of creds) await pool.query(`delete from provider_credentials where id = $1`, [c]);
    for (const r of refs) await pool.query(`delete from secrets where ref = $1`, [r]);
    await pool.query(`delete from users where id = $1`, [USER]);
    await pool.end();
  });

  /**
   * A mail connection. `loaded`: the first load is over, and watching began that many days ago (else the
   * runner runs the first load). `cursor`: a stored cursor (JSON).
   */
  async function conn(
    provider: "gmail" | "apple" | "microsoft",
    o: { windowDays?: number | null; createdDaysAgo?: number; loaded?: number; cursor?: unknown } = {},
  ): Promise<string> {
    const { seal } = await import("../secrets/index.js");
    const ref = await seal({ userId: USER, provider, purpose: "access" }, `dummy-${provider}-secret`);
    refs.push(ref);
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status, expires_at, external_item_id)
       values ($1, $2, $3, $4, 'operator@example.com', 'active', $5, $6) returning id`,
      [
        USER,
        provider,
        provider === "microsoft" ? "first_party" : "static_token",
        ref,
        provider === "microsoft" ? new Date(Date.now() + 3_600_000) : null,
        `mail-changes-${process.pid}-${creds.length}`,
      ],
    );
    creds.push(cred.rows[0].id as string);
    const c = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status, created_at, sync_window_days, cursor)
       values ($1, $2, 'mail', $3, 'active', now() - make_interval(days => $4), $5, $6) returning id`,
      [
        USER,
        cred.rows[0].id,
        provider,
        o.createdDaysAgo ?? 200,
        o.windowDays ?? null,
        o.cursor === undefined ? null : JSON.stringify(o.cursor),
      ],
    );
    const id = c.rows[0].id as string;
    if (o.loaded != null) {
      await pool.query(
        `insert into change_log_load (connection_id, loaded, watching_since) values ($1, true, now() - make_interval(days => $2))`,
        [id, o.loaded],
      );
    }
    return id;
  }

  async function sync(id: string): Promise<{ ok: boolean; error?: string }> {
    const { syncConnection } = await import("../sync/index.js");
    return syncConnection(id, { attempts: 1 });
  }
  async function run(id: string): Promise<void> {
    const r = await sync(id);
    expect(r.ok, r.error).toBe(true);
  }
  type Entry = { kind: string; soid: string; row: string; fields: Record<string, unknown> | null };
  async function log(id: string): Promise<Entry[]> {
    const r = await pool.query(
      `select kind, source_object_id as soid, row_id::text as row, fields from change_log where connection_id = $1 order by txid, seq`,
      [id],
    );
    return r.rows as Entry[];
  }
  /** Entries recorded by `fn`. */
  async function during(id: string, fn: () => Promise<unknown>): Promise<Entry[]> {
    const before = (await log(id)).length;
    await fn();
    return (await log(id)).slice(before);
  }
  const said = (es: Entry[]) => es.map((e) => `${e.kind} ${e.soid}`).sort();
  type Row = { id: string; soid: string; ident: string | null; mid: string | null; read: boolean | null };
  async function served(id: string): Promise<Row[]> {
    const r = await pool.query(
      `select id::text as id, source_object_id as soid, raw->>'emailId' as ident, message_id_header as mid, is_read as read
         from mail_messages where connection_id = $1 and deleted_at is null order by source_object_id`,
      [id],
    );
    return r.rows as Row[];
  }
  async function cursorOf(id: string): Promise<string | null> {
    return ((await pool.query(`select cursor from connectors where id = $1`, [id])).rows[0]?.cursor ?? null) as string | null;
  }
  async function useGmail(rounds: GmailRound[], wrap?: (f: ImapClientFactory) => ImapClientFactory): Promise<void> {
    const { registerConnector } = await import("../sync/index.js");
    const fake = makeGmailImap({ rounds });
    registerConnector(new GmailAccountConnector({ mail: new GmailConnector(wrap ? wrap(fake.factory) : fake.factory) }));
  }
  async function useIcloud(rounds: IcloudRound[]): Promise<void> {
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new AppleConnector({ mail: new IcloudMailConnector(makeIcloudImap({ rounds }).factory) }));
  }
  async function setWindow(id: string, days: number): Promise<void> {
    const { setSyncWindow } = await import("../core/lifecycle.js");
    await setSyncWindow(AUTH, id, days);
  }

  // ── A folder whose ids were reset ────────────────────────────────────────────────────────────────

  // Mutations: no re-key (2,000 appeared, then the new UIDs land on other mails' rows); no park step (the
  // re-key collides on a key the new generation reuses, and the run fails).
  it("Gmail: a reset of INBOX with 2,000 mails, numbered backwards, records nothing; every row keeps its mail", async () => {
    const N = 2000;
    const mails = Array.from({ length: N }, (_, i) => mail(`r${i}`, (i % 170) + 1));
    const gen1 = mails.map((m, i) => at(m, i + 1, 10n));
    const gen2 = mails.map((m, i) => at(m, N - i, 20n)); // old key inbox:1 now names another mail
    await useGmail([
      { folders: [gmailInbox(10_000n, 50n, gen1), gmailSent(20_000n, 50n, [at(mail("s1", 3), 1, 10n)])] },
      { folders: [gmailInbox(10_777n, 60n, gen2), gmailSent(20_000n, 50n, [])] },
    ]);
    const id = await conn("gmail");
    await run(id); // the first load: quiet
    const before = new Map((await served(id)).map((r) => [r.id, r.ident]));
    expect(before.size).toBe(N + 1);

    expect(await during(id, () => run(id))).toEqual([]);
    const after = await served(id);
    expect(after).toHaveLength(N + 1); // served once: the Sent census was not due, and still no duplicate
    for (const r of after) expect(r.ident, r.soid).toBe(before.get(r.id)); // the uuid still names its mail
    expect(new Set(after.map((r) => r.ident)).size).toBe(N + 1);
    const r0 = after.find((r) => r.ident === "GM-r0")!;
    expect(r0.soid).toBe(`inbox:${N}`);
  }, 60_000);

  // Mutation: no remove step in the re-key (the deleted mail stays served: the Sent census is not due).
  it("Gmail: a reset with a new mail, a mail read and a mail deleted in the same run records exactly those three", async () => {
    const [a, b, c, d] = ["ga", "gb", "gc", "gd"].map((k) => mail(k, 5));
    const e = mail("ge", 0);
    await useGmail([
      { folders: [gmailInbox(10_000n, 50n, [at(a, 1, 10n), at(b, 2, 10n), at(c, 3, 10n), at(d, 4, 10n)]), gmailSent(20_000n, 50n, [])] },
      {
        folders: [
          gmailInbox(10_001n, 70n, [at(a, 11, 65n, true), at(b, 12, 20n), at(c, 13, 20n), at(e, 14, 66n)]),
          gmailSent(20_000n, 50n, []),
        ],
      },
    ]);
    const id = await conn("gmail");
    await run(id);
    const dRow = (await served(id)).find((r) => r.ident === "GM-gd")!.id;
    const got = await during(id, () => run(id));
    expect(said(got)).toEqual(["appeared inbox:14", "changed inbox:11", "removed inbox:4@10000"]);
    expect(Object.keys(got.find((x) => x.kind === "changed")!.fields ?? {})).toEqual(["is_read"]);
    expect(got.find((x) => x.kind === "removed")!.row).toBe(dRow); // the agent's id for that mail
    expect((await served(id)).map((r) => r.ident).sort()).toEqual(["GM-ga", "GM-gb", "GM-gc", "GM-ge"]);
  });

  // Mutation: a re-key that is not one transaction, or one that a second run cannot redo (park only the
  // current namespace and match only what it parked now).
  it("Gmail: a run that fails after the re-key committed, then a good run: still nothing recorded", async () => {
    const mails = ["f1", "f2", "f3"].map((k) => mail(k, 4));
    let clients = 0;
    // The second client (the reset run) fails its second SEARCH: after the re-key, before the fetch.
    const failAfterRekey = (f: ImapClientFactory): ImapClientFactory => (opts) => {
      const client = f(opts);
      if (++clients !== 2) return client;
      const search = client.search.bind(client);
      let n = 0;
      client.search = async (q, o) => (++n === 2 ? false : search(q, o));
      return client;
    };
    await useGmail(
      [
        { folders: [gmailInbox(10_000n, 50n, mails.map((m, i) => at(m, i + 1, 10n))), gmailSent(20_000n, 50n, [])] },
        { folders: [gmailInbox(10_002n, 60n, mails.map((m, i) => at(m, 3 - i, 20n))), gmailSent(20_000n, 50n, [])] },
      ],
      failAfterRekey,
    );
    const id = await conn("gmail");
    await run(id);
    const got = await during(id, async () => {
      expect((await sync(id)).ok).toBe(false);
      // The re-key committed: every mail is served once, under its new key, though the run failed.
      expect((await served(id)).map((r) => `${r.soid} ${r.ident}`)).toEqual(["inbox:1 GM-f3", "inbox:2 GM-f2", "inbox:3 GM-f1"]);
      await run(id);
    });
    expect(got).toEqual([]);
    expect((await served(id)).map((r) => `${r.soid} ${r.ident}`)).toEqual(["inbox:1 GM-f3", "inbox:2 GM-f2", "inbox:3 GM-f1"]);
  });

  // Mutation: match every held row of one identity, not the newest live one (two rows take one key and
  // the run fails).
  it("Gmail: an install that a reset on main left with two rows of one mail serves it once after the next reset", async () => {
    const m = mail("lg1", 4);
    await useGmail([
      { folders: [gmailInbox(10_004n, 50n, [at(m, 1, 10n)]), gmailSent(20_000n, 50n, [])] },
      { folders: [gmailInbox(10_005n, 60n, [at(m, 9, 20n)]), gmailSent(20_000n, 50n, [])] },
    ]);
    const id = await conn("gmail");
    await run(id);
    const kept = (await served(id))[0].id;
    // What main's reset left: the old generation's row of the same mail, still live, written earlier.
    await pool.query(
      `insert into mail_messages (connection_id, user_id, source_object_id, thread_id, message_id_header, from_address,
                                  from_name, subject, sent_at, received_at, is_read, has_attachments, folder, raw, ingested_at)
       select connection_id, user_id, 'inbox:7001', thread_id, message_id_header, from_address, from_name, subject, sent_at,
              received_at, is_read, has_attachments, folder, raw, now() - interval '10 days'
         from mail_messages where connection_id = $1`,
      [id],
    );
    expect(await served(id)).toHaveLength(2);
    const got = await during(id, () => run(id));
    expect(said(got)).toEqual(["removed inbox:7001@10004"]);
    expect((await served(id)).map((r) => `${r.id} ${r.soid}`)).toEqual([`${kept} inbox:9`]);
  });

  // Mutation: keep the old iCloud behaviour (no re-key): the old generation stays live beside the new.
  it("iCloud: INBOX reset while Sent is incremental: nothing recorded, every mail served once, Sent untouched", async () => {
    const mails = ["i1", "i2", "i3", "i4", "i5"].map((k) => mail(k, 6, { gmail: false }));
    const s1 = at(mail("is1", 2, { gmail: false }), 1, 10n);
    await useIcloud([
      { folders: [icloudInbox(30_000n, 50n, mails.map((m, i) => at(m, i + 1, 10n))), icloudSent(40_000n, 50n, [s1])] },
      { folders: [icloudInbox(30_001n, 60n, mails.map((m, i) => at(m, 10 + 5 - i, 20n))), icloudSent(40_000n, 50n, [s1])] },
    ]);
    const id = await conn("apple");
    await run(id);
    const sentBefore = (await served(id)).filter((r) => r.soid.startsWith("sent:"));
    expect(await during(id, () => run(id))).toEqual([]);
    const after = await served(id);
    expect(after).toHaveLength(6);
    expect(new Set(after.map((r) => r.mid)).size).toBe(6);
    expect(after.filter((r) => r.soid.startsWith("sent:"))).toEqual(sentBefore);
  });

  // Mutations: match an identity two new mails share (one of them would take the other's row); match a
  // held row with no Message-ID. Both would silence a mail that the agent must see go and come.
  it("iCloud: in a reset, a mail without a Message-ID and two mails sharing one are removed and appear again; the rest is quiet", async () => {
    const a = mail("ia", 3, { gmail: false });
    const b = mail("ib", 3, { gmail: false, messageId: null });
    const c1 = mail("ic1", 3, { gmail: false, messageId: "<shared@example.com>" });
    const c2 = mail("ic2", 3, { gmail: false, messageId: "<shared@example.com>" });
    const d = mail("id", 3, { gmail: false });
    const all = [a, b, c1, c2, d];
    await useIcloud([
      { folders: [icloudInbox(30_000n, 50n, all.map((m, i) => at(m, i + 1, 10n))), icloudSent(40_000n, 50n, [])] },
      { folders: [icloudInbox(30_009n, 60n, all.map((m, i) => at(m, i + 21, 20n))), icloudSent(40_000n, 50n, [])] },
    ]);
    const id = await conn("apple");
    await run(id);
    const got = await during(id, () => run(id));
    expect(said(got)).toEqual([
      "appeared inbox:22",
      "appeared inbox:23",
      "appeared inbox:24",
      "removed inbox:2@30000",
      "removed inbox:3@30000",
      "removed inbox:4@30000",
    ]);
    expect(await served(id)).toHaveLength(5);
  });

  // ── A window that grows ──────────────────────────────────────────────────────────────────────────

  // Mutations: claim with no MODSEQ check (the moved mail and the new mail go quiet); take the watch line
  // from the last poll's HIGHESTMODSEQ instead of the first load's (the moved mail goes quiet); clear the
  // cursor on the window change as before (the history is recorded); set no watch line in the first load.
  it("Gmail: window 30 → 90 days: history from before the first load is quiet; a mail moved in since is recorded", async () => {
    const n1 = mail("wn1", 5);
    const n2 = mail("wn2", 20);
    const o1 = mail("wo1", 45);
    const o2 = mail("wo2", 80);
    const moved = mail("wmv", 60); // moved into INBOX after the first load: a new UID and MODSEQ
    const fresh = mail("wnw", 0);
    await useGmail([
      { folders: [gmailInbox(10_000n, 100n, [at(n1, 101, 40n), at(n2, 102, 40n)]), gmailSent(20_000n, 100n, [])] },
      // A poll: n1 read; the moved mail is outside the 30-day window, so this run skips it.
      { folders: [gmailInbox(10_000n, 145n, [at(n1, 101, 142n, true), at(n2, 102, 40n), at(moved, 103, 140n)]), gmailSent(20_000n, 100n, [])] },
      {
        folders: [
          gmailInbox(10_000n, 150n, [
            at(o1, 50, 30n),
            at(o2, 60, 30n),
            at(n1, 101, 142n, true),
            at(n2, 102, 40n),
            at(moved, 103, 140n),
            at(fresh, 104, 148n),
          ]),
          gmailSent(20_000n, 100n, []),
        ],
      },
    ]);
    const id = await conn("gmail", { windowDays: 30 });
    await run(id);
    expect(said(await during(id, () => run(id)))).toEqual(["changed inbox:101"]);
    await setWindow(id, 90);
    expect(await cursorOf(id)).not.toBeNull(); // kept: it holds the watch line
    expect(said(await during(id, () => run(id)))).toEqual(["appeared inbox:103", "appeared inbox:104"]);
    expect((await served(id)).map((r) => r.ident).sort()).toEqual(["GM-wmv", "GM-wn1", "GM-wn2", "GM-wnw", "GM-wo1", "GM-wo2"]);
  });

  // Mutation: setSyncWindow keeps every cursor (an old-shape cursor would then never read the wider window).
  it("Gmail: no watch line (a cursor from before this build): a poll records nothing, a wider window is cleared and recorded", async () => {
    const id = await conn("gmail", {
      windowDays: 30,
      loaded: 300,
      cursor: { inbox: { uidValidity: "10000", modseq: "100" }, _census: { at: new Date(BASE).toISOString() } },
    });
    const o1 = mail("nw1", 45);
    const o2 = mail("nw2", 80);
    await useGmail([
      { folders: [gmailInbox(10_000n, 100n, [at(o1, 50, 30n), at(o2, 60, 30n)])] },
      { folders: [gmailInbox(10_000n, 100n, [at(o1, 50, 30n), at(o2, 60, 30n)])] },
    ]);
    expect(await during(id, () => run(id))).toEqual([]);
    await setWindow(id, 90);
    expect(await cursorOf(id)).toBeNull();
    expect(said(await during(id, () => run(id)))).toEqual(["appeared inbox:50", "appeared inbox:60"]);
  });

  // Mutation: the incremental pass skips by the new, smaller window alone.
  it("Gmail: window shrunk, a poll with nothing, then a flag change on an older mail: still recorded", async () => {
    const old = mail("sk1", 60);
    const recent = mail("sk2", 3);
    await useGmail([
      { folders: [gmailInbox(10_000n, 100n, [at(old, 50, 30n), at(recent, 101, 40n)]), gmailSent(20_000n, 100n, [])] },
      { folders: [gmailInbox(10_000n, 100n, [at(old, 50, 30n), at(recent, 101, 40n)]), gmailSent(20_000n, 100n, [])] },
      { folders: [gmailInbox(10_000n, 130n, [at(old, 50, 125n, true), at(recent, 101, 40n)]), gmailSent(20_000n, 100n, [])] },
    ]);
    const id = await conn("gmail", { windowDays: 90 });
    await run(id);
    await setWindow(id, 30);
    expect(await during(id, () => run(id))).toEqual([]);
    const got = await during(id, () => run(id));
    expect(said(got)).toEqual(["changed inbox:50"]);
    expect(Object.keys(got[0].fields ?? {})).toEqual(["is_read"]);
  });

  // Mutation: put `historyTime: "received_at"` back on the REGISTRY mail entry.
  it("Gmail: a mail from a year before the connection, moved back into INBOX, is recorded (no 7-day rule)", async () => {
    const id = await conn("gmail", {
      windowDays: 36500,
      createdDaysAgo: 30,
      loaded: 30,
      cursor: { inbox: { uidValidity: "10000", modseq: "100" }, _window: 36500, _watch: { inbox: { uidValidity: "10000", modseq: "50" } } },
    });
    await useGmail([{ folders: [gmailInbox(10_000n, 120n, [at(mail("y1", 400), 300, 110n)])] }]);
    expect(said(await during(id, () => run(id)))).toEqual(["appeared inbox:300"]);
  });

  // ── After an erase ───────────────────────────────────────────────────────────────────────────────

  // Mutation: a run of the first load after an erase reads only changes (the cursor survives the erase).
  it("Gmail: after an erase, the next run reads the window again quietly; then a new mail is news; a later widening is quiet", async () => {
    const a = mail("ea", 2);
    const b = mail("eb", 10);
    const c = mail("ec", 0);
    const old = mail("eo", 100);
    const inbox0 = [at(a, 1, 30n), at(b, 2, 40n)];
    await useGmail([
      { folders: [gmailInbox(10_000n, 100n, inbox0), gmailSent(20_000n, 100n, [])] },
      { folders: [gmailInbox(10_000n, 100n, inbox0), gmailSent(20_000n, 100n, [])] },
      { folders: [gmailInbox(10_000n, 110n, [...inbox0, at(c, 3, 105n)]), gmailSent(20_000n, 100n, [])] },
      { folders: [gmailInbox(10_000n, 112n, [at(old, 50, 20n), ...inbox0, at(c, 3, 105n)]), gmailSent(20_000n, 100n, [])] },
    ]);
    const id = await conn("gmail", { windowDays: 90 });
    await run(id);
    const { eraseData } = await import("../core/erase.js");
    await eraseData(AUTH, { scope: "connection", connectionId: id });
    expect(await served(id)).toEqual([]);
    expect(await during(id, () => run(id))).toEqual([]);
    expect((await served(id)).map((r) => r.ident).sort()).toEqual(["GM-ea", "GM-eb"]); // the cache has its mail back
    expect(said(await during(id, () => run(id)))).toEqual(["appeared inbox:3"]);
    await setWindow(id, 180);
    expect(await during(id, () => run(id))).toEqual([]); // the 100-day-old mail is below the new watch line
    expect((await served(id)).map((r) => r.ident).sort()).toEqual(["GM-ea", "GM-eb", "GM-ec", "GM-eo"]);
  });

  // Mutation: Microsoft trusts a stored deltaLink during a first load (the erased mail never comes back,
  // and the next 410 brings it back as two `appeared`).
  it("Microsoft: after an erase, a fresh delta reloads quietly; a 410 then records nothing", async () => {
    const id = await conn("microsoft");
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new MicrosoftConnector());
    let phase = 0;
    const asked: string[] = [];
    const page = (url: string): Response => {
      asked.push(`${phase} ${url}`);
      const inbox = url.includes("/mailFolders/inbox/");
      const folder = inbox ? "inbox" : "sentitems";
      if (url.includes("$select=")) return Response.json(deltaPageWithDelta(folder, inbox ? [MSG_INBOX_1, MSG_INBOX_2] : [], `${folder}-D${phase}`));
      if (phase === 2 && inbox) return new Response("gone", { status: 410 });
      return Response.json(deltaPageWithDelta(folder, [], `${folder}-D${phase}x`));
    };
    globalThis.fetch = vi.fn(async (url: string) => page(String(url))) as unknown as typeof globalThis.fetch;
    await run(id);
    expect(await served(id)).toHaveLength(2);
    const { eraseData } = await import("../core/erase.js");
    await eraseData(AUTH, { scope: "connection", connectionId: id });
    phase = 1;
    expect(await during(id, () => run(id))).toEqual([]);
    expect(await served(id)).toHaveLength(2);
    phase = 2;
    expect(await during(id, () => run(id))).toEqual([]);
    expect(await served(id)).toHaveLength(2);
    // The reload after the erase was a fresh delta, and so was the 410's recovery.
    for (const p of [1, 2]) expect(asked.some((a) => a.startsWith(`${p} ${GRAPH}/me/mailFolders/inbox/messages/delta?$select=`))).toBe(true);
  });

  // Mutation: put `historyTime: "received_at"` back on the REGISTRY mail entry (Microsoft declares no claim,
  // so the 7-day rule would hide this mail; Gmail and iCloud declare one, which also switches it off).
  it("Microsoft: a mail received a year before the connection, moved back into the Inbox, is recorded", async () => {
    const id = await conn("microsoft", {
      createdDaysAgo: 30,
      loaded: 30,
      cursor: {
        inbox: `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=MB1`,
        sentitems: `${GRAPH}/me/mailFolders/sentitems/messages/delta?$deltatoken=MB2`,
      },
    });
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new MicrosoftConnector());
    const old = { ...MSG_INBOX_1, id: "AAMkInvented-moved-back", receivedDateTime: new Date(BASE - 400 * DAY).toISOString() };
    globalThis.fetch = vi.fn(async (url: string) =>
      Response.json(String(url).includes("$deltatoken=MB1") ? deltaPageWithDelta("inbox", [old], "MB3") : deltaPageWithDelta("sentitems", [], "MB4")),
    ) as unknown as typeof globalThis.fetch;
    expect(said(await during(id, () => run(id)))).toEqual(["appeared AAMkInvented-moved-back"]);
  });

  // Mutation: keepsCursorOnWindowChange always true (an old-shape or a Graph cursor survives, and the
  // wider window is never read).
  it("setSyncWindow keeps an IMAP cursor of this build, and clears an old-shape one and Microsoft's", async () => {
    await useGmail([{ folders: [] }]);
    await useIcloud([{ folders: [] }]);
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new MicrosoftConnector());
    const shaped = { inbox: { uidValidity: "1", modseq: "2" }, _window: 30, _watch: { inbox: { uidValidity: "1", modseq: "1" } } };
    const g = await conn("gmail", { windowDays: 30, cursor: shaped });
    const gOld = await conn("gmail", { windowDays: 30, cursor: { inbox: { uidValidity: "1", modseq: "2" } } });
    const a = await conn("apple", { windowDays: 30, cursor: shaped });
    const m = await conn("microsoft", { windowDays: 30, cursor: { inbox: `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=X` } });
    for (const id of [g, gOld, a, m]) await setWindow(id, 90);
    expect(await cursorOf(g)).toBe(JSON.stringify(shaped));
    expect(await cursorOf(a)).toBe(JSON.stringify(shaped));
    expect(await cursorOf(gOld)).toBeNull();
    expect(await cursorOf(m)).toBeNull();
  });
});
