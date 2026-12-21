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
import { MSG_INBOX_1, MSG_INBOX_2, deltaPageWithDelta, deltaPageWithNext } from "./microsoft.fixtures.js";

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
  // A parked key ends in `@<old UIDVALIDITY>.<transaction id>` (src/sync/rekey.ts); the id is dropped here.
  const unpark = (soid: string) => soid.replace(/@([0-9]+)\.[0-9]+$/, "@$1");
  const said = (es: Entry[]) => es.map((e) => `${e.kind} ${unpark(e.soid)}`).sort();
  type Row = { id: string; soid: string; ident: string | null; mid: string | null; read: boolean | null };
  async function served(id: string): Promise<Row[]> {
    const r = await pool.query(
      `select id::text as id, source_object_id as soid, raw->>'emailId' as ident, message_id_header as mid, is_read as read
         from mail_messages where connection_id = $1 and deleted_at is null order by source_object_id`,
      [id],
    );
    return (r.rows as Row[]).map((x) => ({ ...x, soid: unpark(x.soid) }));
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

  // Mutation: match a held identity that two rows share (two rows take one key and the run fails, or one
  // row takes a mail that may be another's). Unique on both sides, or no match: in doubt, record.
  it("Gmail: an install that a reset on main left with two rows of one mail: both go, the mail appears once", async () => {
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
    expect(said(got)).toEqual(["appeared inbox:9", "removed inbox:1@10004", "removed inbox:7001@10004"]);
    const now = await served(id);
    expect(now.map((r) => r.soid)).toEqual(["inbox:9"]); // served once
    expect(now[0].id).not.toBe(kept); // a new row: neither old row was paired with it
  });

  // Mutation: count removed rows too when asking whether one parked row has the identity (an install whose
  // earlier reset removed the old generation would then report every mail removed and new at the next one).
  it("Gmail: a removed earlier copy of a mail does not stop its live row from keeping its mail through a reset", async () => {
    const m = mail("rm1", 4);
    await useGmail([
      { folders: [gmailInbox(10_004n, 50n, [at(m, 1, 10n)]), gmailSent(20_000n, 50n, [])] },
      { folders: [gmailInbox(10_005n, 60n, [at(m, 9, 20n)]), gmailSent(20_000n, 50n, [])] },
    ]);
    const id = await conn("gmail");
    await run(id);
    const kept = (await served(id))[0].id;
    // What a complete census left after an earlier reset: the old generation's row, removed.
    await pool.query(
      `insert into mail_messages (connection_id, user_id, source_object_id, message_id_header, subject, received_at, folder, raw,
                                  ingested_at, deleted_at)
       select connection_id, user_id, 'inbox:7002', message_id_header, subject, received_at, folder, raw,
              now() - interval '10 days', now() - interval '9 days'
         from mail_messages where connection_id = $1`,
      [id],
    );
    expect(await during(id, () => run(id))).toEqual([]);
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

  // ── A reset can never leave a connection that cannot sync (review B1) ──────────────────────────────

  /** The second client (the reset run) fails its second SEARCH: after the re-key, before the fetch. */
  function failSecondRunAfterRekey(): (f: ImapClientFactory) => ImapClientFactory {
    let clients = 0;
    return (f) => (opts) => {
      const client = f(opts);
      if (++clients !== 2) return client;
      const search = client.search.bind(client);
      let n = 0;
      client.search = async (q, o) => (++n === 2 ? false : search(q, o));
      return client;
    };
  }

  // Mutation: park under `@<old UIDVALIDITY>` alone, with no transaction id (the retry parks the new key
  // onto the key the gone mail's row already holds: error 23505 on this and every later run).
  it("Gmail: a reset run fails after the re-key, and a gone mail's old UID is another mail's new one: every retry succeeds", async () => {
    const [a, b, c] = ["p1a", "p1b", "p1c"].map((k) => mail(k, 4));
    await useGmail(
      [
        { folders: [gmailInbox(10_000n, 50n, [at(a, 1, 10n), at(b, 2, 10n), at(c, 3, 10n)]), gmailSent(20_000n, 50n, [])] },
        // a was deleted; c now has a's old UID.
        { folders: [gmailInbox(10_001n, 60n, [at(c, 1, 20n), at(b, 2, 20n)]), gmailSent(20_000n, 50n, [])] },
      ],
      failSecondRunAfterRekey(),
    );
    const id = await conn("gmail");
    await run(id);
    const got = await during(id, async () => {
      expect((await sync(id)).ok).toBe(false);
      await run(id); // the retry re-keys again: no collision
      await run(id); // and the folder is now at its new UIDVALIDITY
    });
    expect(said(got)).toEqual(["removed inbox:1@10000"]);
    expect((await served(id)).map((r) => `${r.soid} ${r.ident}`)).toEqual(["inbox:1 GM-p1c", "inbox:2 GM-p1b"]);
    expect((JSON.parse((await cursorOf(id))!) as { inbox: { uidValidity: string } }).inbox.uidValidity).toBe("10001");
  });

  // Mutations: a run with no record stores no cursor (every later poll is a reset again, and the second one
  // collides); remove a parked row only inside the re-read span (the gone 200-day-old mail stays served).
  it("Gmail: a reset run that yields no record stores the new UIDVALIDITY; later polls neither fail nor reset again", async () => {
    const o1 = mail("p6a", 200);
    const o2 = mail("p6b", 210);
    await useGmail([
      { folders: [gmailInbox(10_000n, 50n, [at(o1, 1, 10n), at(o2, 2, 10n)])] },
      { folders: [gmailInbox(10_000n, 50n, [at(o1, 1, 10n), at(o2, 2, 10n)])] },
      // o1 was deleted, o2 now has o1's old UID; both are older than the 30-day window, so the run reads none.
      { folders: [gmailInbox(10_001n, 60n, [at(o2, 1, 20n)])] },
    ]);
    const id = await conn("gmail", { windowDays: 365 });
    await run(id);
    await setWindow(id, 30);
    const got = await during(id, async () => {
      for (let i = 0; i < 4; i++) await run(id);
    });
    // o1's mail is provably gone (its X-GM-MSGID is nowhere in the folder): removed, though older than the window.
    expect(said(got)).toEqual(["removed inbox:1@10000"]);
    expect((JSON.parse((await cursorOf(id))!) as { inbox: { uidValidity: string } }).inbox.uidValidity).toBe("10001");
    expect((await served(id)).map((r) => `${r.soid} ${r.ident}`)).toEqual(["inbox:1 GM-p6b"]);
  });

  // Mutation: remove for absence after a scan that came back short (a mail the server left out of its
  // answer, though the SEARCH listed it, would be reported gone while it is still in the folder).
  it("Gmail: an identity scan that comes back short removes nothing for being absent", async () => {
    const old = mail("sh1", 200); // older than the window: only the identity scan reads it
    const recent = mail("sh2", 3);
    let clients = 0;
    // The reset run's identity fetch (it asks for no envelope) leaves the old mail out of its answer.
    const shortScan = (f: ImapClientFactory): ImapClientFactory => (opts) => {
      const client = f(opts);
      if (++clients !== 3) return client;
      const fetch = client.fetch.bind(client);
      client.fetch = (range, q, o) =>
        (async function* () {
          for await (const m of fetch(range, q, o)) if (q.envelope || m.emailId !== "GM-sh1") yield m;
        })();
      return client;
    };
    await useGmail(
      [
        { folders: [gmailInbox(10_000n, 50n, [at(old, 1, 10n), at(recent, 2, 10n)])] },
        { folders: [gmailInbox(10_000n, 50n, [at(old, 1, 10n), at(recent, 2, 10n)])] },
        { folders: [gmailInbox(10_001n, 60n, [at(old, 5, 20n), at(recent, 6, 20n)])] },
      ],
      shortScan,
    );
    const id = await conn("gmail", { windowDays: 365 });
    await run(id);
    await setWindow(id, 30);
    await run(id);
    expect(await during(id, () => run(id))).toEqual([]);
    // The old mail's row stays live, parked: Postern does not know its new UID, and nothing says it is gone.
    expect((await served(id)).map((r) => `${r.soid} ${r.ident}`)).toEqual(["inbox:1@10000 GM-sh1", "inbox:6 GM-sh2"]);
  });

  // Mutation: park under `@<old UIDVALIDITY>` alone (the fourth reset parks onto a key the second left).
  it("Gmail: a UIDVALIDITY that comes back to an earlier value (A, B, A, B) never collides", async () => {
    const [x, y, w] = [mail("rx", 3), mail("ry", 3), mail("rw", 2)];
    await useGmail([
      { folders: [gmailInbox(10_000n, 50n, [at(x, 1, 10n), at(y, 2, 10n)]), gmailSent(20_000n, 50n, [])] },
      { folders: [gmailInbox(10_001n, 60n, [at(y, 1, 20n)]), gmailSent(20_000n, 50n, [])] },
      { folders: [gmailInbox(10_000n, 70n, [at(y, 1, 30n), at(w, 2, 31n)]), gmailSent(20_000n, 50n, [])] },
      { folders: [gmailInbox(10_001n, 80n, [at(y, 5, 40n), at(w, 6, 40n)]), gmailSent(20_000n, 50n, [])] },
    ]);
    const id = await conn("gmail");
    await run(id);
    const got = await during(id, async () => {
      for (let i = 0; i < 3; i++) await run(id);
    });
    expect(said(got)).toEqual(["appeared inbox:2", "removed inbox:1@10000"]);
    expect((await served(id)).map((r) => `${r.soid} ${r.ident}`)).toEqual(["inbox:5 GM-ry", "inbox:6 GM-rw"]);
  });

  // Mutation: the re-key's three steps outside one transaction (a failure in the last leaves rows parked
  // or swapped, and the next run would write the mails as new).
  it("the re-key is all or nothing: a failure in its last step leaves every row and key as it was", async () => {
    const [a, b] = [mail("k5a", 2), mail("k5b", 2)];
    await useGmail([{ folders: [gmailInbox(10_000n, 50n, [at(a, 1, 10n), at(b, 2, 10n)]), gmailSent(20_000n, 50n, [])] }]);
    const id = await conn("gmail");
    await run(id);
    const before = await served(id);
    const { rekeyFolder } = await import("../sync/rekey.js");
    const got = await during(id, () =>
      expect(
        rekeyFolder({
          connectionId: id,
          sector: "mail",
          object: "message",
          prefix: "inbox:",
          generation: "10000",
          identity: { rawKey: "emailId" },
          found: new Map([
            ["GM-k5a", "inbox:2"],
            ["GM-k5b", "inbox:1"],
          ]),
          present: new Set(["GM-k5a", "GM-k5b"]),
          removeFrom: new Date(Number.NaN), // the remove step cannot bind it: it fails after park and match
          dateColumn: "received_at",
        }),
      ).rejects.toThrow(),
    );
    expect(got).toEqual([]);
    expect(await served(id)).toEqual(before);
  });

  // ── One mail's row never takes another mail's content (review B2) ─────────────────────────────────

  // Mutation: let the first of two held rows that share a Message-ID win (the direct mail's row takes the
  // list copy: `changed subject`, and the list copy's own row is `removed`).
  it("iCloud: a mail and its list copy share a Message-ID, one is deleted in a reset: both rows go, the survivor appears", async () => {
    const direct = mail("p2d", 3, { gmail: false, messageId: "<p2-shared@example.com>" });
    const list = mail("p2l", 3, { gmail: false, messageId: "<p2-shared@example.com>" });
    const other = mail("p2o", 3, { gmail: false });
    await useIcloud([
      { folders: [icloudInbox(30_000n, 50n, [at(direct, 1, 10n), at(list, 2, 10n), at(other, 3, 10n)]), icloudSent(40_000n, 50n, [])] },
      { folders: [icloudInbox(30_001n, 60n, [at(list, 11, 20n), at(other, 12, 20n)]), icloudSent(40_000n, 50n, [])] },
    ]);
    const id = await conn("apple");
    await run(id);
    const got = await during(id, () => run(id));
    expect(said(got)).toEqual(["appeared inbox:11", "removed inbox:1@30000", "removed inbox:2@30000"]);
    expect(got.some((e) => e.kind === "changed")).toBe(false);
    expect((await served(id)).map((r) => r.soid)).toEqual(["inbox:11", "inbox:12"]);
  });

  // Mutations: match a mail without an X-GM-MSGID, or one that two new mails share.
  it("Gmail: a held mail without an X-GM-MSGID, and an X-GM-MSGID two new mails share: removed and appeared, never paired", async () => {
    const bare = { ...mail("gn1", 3), emailId: undefined } as FetchMessageObject;
    const twin = mail("gn2", 3);
    const twinCopy = { ...mail("gn3", 3), emailId: "GM-gn2" } as FetchMessageObject;
    await useGmail([
      { folders: [gmailInbox(10_000n, 50n, [at(bare, 1, 10n), at(twin, 2, 10n)]), gmailSent(20_000n, 50n, [])] },
      { folders: [gmailInbox(10_001n, 60n, [at(bare, 11, 20n), at(twin, 12, 20n), at(twinCopy, 13, 20n)]), gmailSent(20_000n, 50n, [])] },
    ]);
    const id = await conn("gmail");
    await run(id);
    const got = await during(id, () => run(id));
    expect(said(got)).toEqual([
      "appeared inbox:11",
      "appeared inbox:12",
      "appeared inbox:13",
      "removed inbox:1@10000",
      "removed inbox:2@10000",
    ]);
  });

  // ── The watch line belongs to one UIDVALIDITY (review K7, K12) ───────────────────────────────────

  // Mutation: keep the watch line when the folder's UIDVALIDITY moves (its MODSEQs belong to the old
  // generation, and a low MODSEQ of the new one would be silenced).
  for (const provider of ["gmail", "apple"] as const) {
    it(`${provider === "gmail" ? "Gmail" : "iCloud"}: after a reset, a wider window claims nothing for that folder`, async () => {
      const g = provider === "gmail";
      const n1 = mail("kn1", 5, { gmail: g });
      const o1 = mail("ko1", 60, { gmail: g });
      const inbox = g ? gmailInbox : icloudInbox;
      const rounds = [
        { folders: [inbox(10_000n, 100n, [at(n1, 101, 40n)])] },
        { folders: [inbox(10_001n, 50n, [at(n1, 7, 20n)])] }, // reset: n1 is re-keyed, the line is dropped
        { folders: [inbox(10_001n, 55n, [at(n1, 7, 20n), at(o1, 3, 10n)])] }, // 10 is below the OLD line (100)
      ];
      if (g) await useGmail(rounds);
      else await useIcloud(rounds);
      const id = await conn(provider, { windowDays: 30 });
      await run(id);
      expect(await during(id, () => run(id))).toEqual([]);
      await setWindow(id, 90);
      expect(said(await during(id, () => run(id)))).toEqual(["appeared inbox:3"]);
    });
  }

  // Mutation: iCloud claims with no MODSEQ check (the moved mail and the new mail go quiet).
  it("iCloud: window 30 → 90 days: history from before the first load is quiet; a mail moved in since is recorded", async () => {
    const n1 = mail("iwn1", 5, { gmail: false });
    const o1 = mail("iwo1", 45, { gmail: false });
    const moved = mail("iwmv", 60, { gmail: false });
    const fresh = mail("iwnw", 0, { gmail: false });
    await useIcloud([
      { folders: [icloudInbox(30_000n, 100n, [at(n1, 101, 40n)]), icloudSent(40_000n, 100n, [])] },
      {
        folders: [
          icloudInbox(30_000n, 150n, [at(o1, 50, 30n), at(n1, 101, 40n), at(moved, 103, 140n), at(fresh, 104, 148n)]),
          icloudSent(40_000n, 100n, []),
        ],
      },
    ]);
    const id = await conn("apple", { windowDays: 30 });
    await run(id);
    await setWindow(id, 90);
    expect(await cursorOf(id)).not.toBeNull();
    expect(said(await during(id, () => run(id)))).toEqual(["appeared inbox:103", "appeared inbox:104"]);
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

  // Mutation: claim with no watch line (a cursor from before this build has none).
  it("Gmail: no watch line (a cursor from before this build): a poll records nothing, a wider window records what it brings in", async () => {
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
    // That poll stored the cursor in this build's shape (the window it keeps), with no watch line.
    const kept = JSON.parse((await cursorOf(id))!) as { _window?: number; _watch?: unknown };
    expect(kept._window).toBe(30);
    expect(kept._watch).toBeUndefined();
    await setWindow(id, 90);
    expect(said(await during(id, () => run(id)))).toEqual(["appeared inbox:50", "appeared inbox:60"]);
  });

  // Mutation: the incremental pass skips by the new, smaller window alone (the flag change made before the
  // cursor says 30 days is missed, and the backfill later finds nothing to tell).
  it("Gmail: a window shrunk and grown back misses no change to an older mail", async () => {
    const old = mail("sk1", 60);
    const recent = mail("sk2", 3);
    await useGmail([
      { folders: [gmailInbox(10_000n, 100n, [at(old, 50, 30n), at(recent, 101, 40n)]), gmailSent(20_000n, 100n, [])] },
      // Right after the shrink, before any cursor says 30 days: the old mail is read.
      { folders: [gmailInbox(10_000n, 130n, [at(old, 50, 125n, true), at(recent, 101, 40n)]), gmailSent(20_000n, 100n, [])] },
      // Now the cursor says 30 days: a change to the old mail is outside the window and not read...
      { folders: [gmailInbox(10_000n, 140n, [at(old, 50, 135n, false), at(recent, 101, 40n)]), gmailSent(20_000n, 100n, [])] },
      // ...until the window grows back: the backfill reads it and the compare records it.
      { folders: [gmailInbox(10_000n, 140n, [at(old, 50, 135n, false), at(recent, 101, 40n)]), gmailSent(20_000n, 100n, [])] },
    ]);
    const id = await conn("gmail", { windowDays: 90 });
    await run(id);
    await setWindow(id, 30);
    const first = await during(id, () => run(id));
    expect(said(first)).toEqual(["changed inbox:50"]);
    expect(first[0].fields).toEqual({ is_read: [false, true] });
    expect(await during(id, () => run(id))).toEqual([]);
    await setWindow(id, 90);
    const back = await during(id, () => run(id));
    expect(said(back)).toEqual(["changed inbox:50"]);
    expect(back[0].fields).toEqual({ is_read: [true, false] });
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

  // Mutation: the erase keeps the cursor (resetFirstLoad does not clear it): the next run reads only changes.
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
    expect(await cursorOf(id)).toBeNull(); // the erase clears it with the rows (src/changes/first-load.ts)
    expect(await during(id, () => run(id))).toEqual([]);
    expect((await served(id)).map((r) => r.ident).sort()).toEqual(["GM-ea", "GM-eb"]); // the cache has its mail back
    expect(said(await during(id, () => run(id)))).toEqual(["appeared inbox:3"]);
    await setWindow(id, 180);
    expect(await during(id, () => run(id))).toEqual([]); // the 100-day-old mail is below the new watch line
    expect((await served(id)).map((r) => r.ident).sort()).toEqual(["GM-ea", "GM-eb", "GM-ec", "GM-eo"]);
  });

  // Mutation: the runner writes its cursor at the end of a run whatever the erase epoch (the run that began
  // before the erase writes its cursor back over the one the erase cleared, and the next run reads only
  // changes: the erased mail never comes back).
  it("Gmail: an erase lands while a run reads: that run's cursor is not written back; the next run reads everything", async () => {
    const [a, b, c] = [mail("er1", 2), mail("er2", 3), mail("er3", 0)];
    const all = [at(a, 1, 30n), at(b, 2, 40n), at(c, 3, 105n)];
    let clients = 0;
    let erase: () => Promise<unknown> = async () => {};
    const eraseDuringSecondRun = (f: ImapClientFactory): ImapClientFactory => (opts) => {
      const client = f(opts);
      if (++clients !== 2) return client;
      const fetch = client.fetch.bind(client);
      client.fetch = (range, q, o) =>
        (async function* () {
          await erase();
          yield* fetch(range, q, o);
        })();
      return client;
    };
    await useGmail(
      [
        { folders: [gmailInbox(10_000n, 100n, all.slice(0, 2))] },
        { folders: [gmailInbox(10_000n, 110n, all)] },
        { folders: [gmailInbox(10_000n, 110n, all)] },
      ],
      eraseDuringSecondRun,
    );
    const id = await conn("gmail");
    await run(id);
    const { eraseData } = await import("../core/erase.js");
    erase = () => eraseData(AUTH, { scope: "connection", connectionId: id });
    expect(await during(id, () => run(id))).toEqual([]); // c was written after the erase: the first load again
    expect(await cursorOf(id)).toBeNull();
    expect(await during(id, () => run(id))).toEqual([]);
    expect((await served(id)).map((r) => r.ident)).toEqual(["GM-er1", "GM-er2", "GM-er3"]);
  });

  // Mutation: the per-page checkpoint of a committed-through connector is written whatever the erase epoch
  // (a run whose chain began before the erase stores a nextLink, and the next run resumes it: the pages
  // before it are never read again).
  it("Microsoft: an erase lands mid-chain: no page of that chain is checkpointed after it; the next run is a fresh delta", async () => {
    const id = await conn("microsoft");
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new MicrosoftConnector());
    const { eraseData } = await import("../core/erase.js");
    let phase = 0;
    const page = async (url: string): Promise<Response> => {
      if (!url.includes("/mailFolders/inbox/")) return Response.json(deltaPageWithDelta("sentitems", [], `S${phase}`));
      if (url.includes("$select=")) return Response.json(deltaPageWithNext("inbox", [MSG_INBOX_1], `P1-${phase}`));
      if (url.includes(`$skiptoken=P1-${phase}`)) {
        if (phase === 1) await eraseData(AUTH, { scope: "connection", connectionId: id });
        return Response.json(deltaPageWithNext("inbox", [MSG_INBOX_2], `P2-${phase}`));
      }
      if (url.includes(`$skiptoken=P2-${phase}`)) {
        if (phase === 1) return new Response("invented refusal", { status: 400 });
        return Response.json(deltaPageWithDelta("inbox", [], `D${phase}`));
      }
      return Response.json(deltaPageWithDelta("inbox", [], `E${phase}`));
    };
    globalThis.fetch = vi.fn(async (url: string) => page(String(url))) as unknown as typeof globalThis.fetch;
    phase = 1;
    expect((await sync(id)).ok).toBe(false);
    expect(await cursorOf(id)).toBeNull(); // the page after the erase did not checkpoint its nextLink
    phase = 2;
    expect(await during(id, () => run(id))).toEqual([]);
    expect(await served(id)).toHaveLength(2);
  });

  // Mutation: the erase keeps the cursor (the erased mail never comes back, and the next 410 brings it
  // back as two `appeared`).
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

  // Mutation: the erase keeps the cursor. A nextLink stored before the erase is resumed: one of the two
  // mails comes back, and a later 410 brings the other back as `appeared` (review B3).
  it("Microsoft: a run stops mid-chain, then an erase: the next run is a fresh delta; a later 410 records nothing", async () => {
    const id = await conn("microsoft");
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new MicrosoftConnector());
    let phase = 0;
    const page = (url: string): Response => {
      if (!url.includes("/mailFolders/inbox/")) return Response.json(deltaPageWithDelta("sentitems", [], `S${phase}`));
      if (url.includes("$deltatoken=") && (phase === 1 || phase === 3)) return new Response("gone", { status: 410 });
      if (url.includes("$select=")) return Response.json(deltaPageWithNext("inbox", [MSG_INBOX_1], `SK${phase}`));
      if (url.includes("$skiptoken=")) {
        if (phase === 1) return new Response("invented refusal", { status: 400 }); // the 410's fresh chain stops on page 2
        return Response.json(deltaPageWithDelta("inbox", [MSG_INBOX_2], `D${phase}`));
      }
      return Response.json(deltaPageWithDelta("inbox", [], `E${phase}`));
    };
    globalThis.fetch = vi.fn(async (url: string) => page(String(url))) as unknown as typeof globalThis.fetch;
    await run(id);
    expect(await served(id)).toHaveLength(2);
    phase = 1;
    expect((await sync(id)).ok).toBe(false);
    expect(await cursorOf(id)).toContain("$skiptoken=SK1"); // a nextLink is stored
    const { eraseData } = await import("../core/erase.js");
    await eraseData(AUTH, { scope: "connection", connectionId: id });
    expect(await cursorOf(id)).toBeNull();
    phase = 2;
    expect(await during(id, () => run(id))).toEqual([]);
    expect(await served(id)).toHaveLength(2);
    phase = 3;
    expect(await during(id, () => run(id))).toEqual([]);
    expect(await served(id)).toHaveLength(2);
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

  // Mutation: keepsCursorOnWindowChange always true, Gmail or iCloud (an old-shape cursor survives, and
  // the wider window is never read).
  it("setSyncWindow keeps an IMAP cursor of this build, and clears an old-shape one and Microsoft's", async () => {
    await useGmail([{ folders: [] }]);
    await useIcloud([{ folders: [] }]);
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new MicrosoftConnector());
    const shaped = { inbox: { uidValidity: "1", modseq: "2" }, _window: 30, _watch: { inbox: { uidValidity: "1", modseq: "1" } } };
    const g = await conn("gmail", { windowDays: 30, cursor: shaped });
    const gOld = await conn("gmail", { windowDays: 30, cursor: { inbox: { uidValidity: "1", modseq: "2" } } });
    const a = await conn("apple", { windowDays: 30, cursor: shaped });
    const aOld = await conn("apple", { windowDays: 30, cursor: { inbox: { uidValidity: "1", modseq: "2" } } });
    const m = await conn("microsoft", { windowDays: 30, cursor: { inbox: `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=X` } });
    for (const id of [g, gOld, a, aOld, m]) await setWindow(id, 90);
    expect(await cursorOf(g)).toBe(JSON.stringify(shaped));
    expect(await cursorOf(a)).toBe(JSON.stringify(shaped));
    expect(await cursorOf(gOld)).toBeNull();
    expect(await cursorOf(aOld)).toBeNull();
    expect(await cursorOf(m)).toBeNull();
  });
});
