// A composite connector declares what its parts declare (composite-claims.ts): the mail part's claim and
// the calendar part's claims, side by side, on the one registered connector. Shown through the REAL runner
// and capture trigger for the Gmail composite (gmail-account.ts) and the Apple composite (apple.ts), each
// with its REAL mail part over a fake IMAP server and its REAL calendar part over the fake Google DAV
// server (dav-core.google.fixtures.ts; the Apple composite is given the Google DAV transport: what is
// proven is the composite's declaration, not iCloud's wire). An undeclared claim fails the run, so a part
// whose claim the composite dropped turns these red. `npm run test:db` only. Everything is invented.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FetchMessageObject } from "imapflow";
import type { AuthContext } from "../auth/index.js";
import type { Connector } from "./types.js";
import { GmailAccountConnector, GOOGLE_NAMES } from "./gmail-account.js";
import { AppleConnector } from "./apple.js";
import { GmailConnector } from "./gmail.js";
import { IcloudMailConnector } from "./icloud-mail.js";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { IcloudContactsConnector } from "./icloud-contacts.js";
import { googleDavTransportFactory } from "./dav-core.js";
import { fakeGoogle, GOOGLE_ADDRESS, GOOGLE_APP_PASSWORD, CAL_MAIN, type FakeGoogle } from "./dav-core.google.fixtures.js";
import { makeFakeImap as gmailImap } from "./gmail.fixtures.js";
import { makeFakeImap as icloudImap } from "./icloud-mail.fixtures.js";

// tsdav binds the global fetch at import: trap it before any import runs.
const trap = vi.hoisted(() => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("test: a request bypassed the fake server");
  }) as typeof fetch;
  return { real };
});

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-0000000c0c01";
const AUTH: AuthContext = { userId: TEST_USER, agentId: "operator", grantedSectors: new Set(["mail", "calendar"]) } as AuthContext;
const DAY = 86_400_000;
const TODAY = Date.parse("2026-12-19T12:00:00Z");
const BASE = Date.now();

/** An invented mail at a UID with a MODSEQ (Gmail adds X-GM-MSGID). */
function mail(key: string, daysAgo: number, uid: number, modseq: bigint, gmail: boolean): FetchMessageObject {
  const d = new Date(BASE - daysAgo * DAY);
  return {
    seq: uid,
    uid,
    modseq,
    ...(gmail ? { emailId: `GM-${key}` } : {}),
    flags: new Set<string>(),
    internalDate: d,
    envelope: { date: d, subject: `Invented ${key}`, messageId: `<${key}@example.com>`, from: [{ name: "Invented", address: "sender@example.com" }] },
    bodyStructure: { type: "text/plain" },
  };
}
const folder = (uidValidity: bigint, highestModseq: bigint, messages: FetchMessageObject[]) => ({
  path: "INBOX",
  specialUse: "\\Inbox",
  uidValidity,
  highestModseq,
  messages,
});
/** A weekly series, last changed in November 2026: its next dates are claimed when a re-read brings them in. */
const weekly = [
  "BEGIN:VCALENDAR",
  "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "DTSTART:20260105T090000Z",
  "DTEND:20260105T093000Z",
  "RRULE:FREQ=WEEKLY",
  "SUMMARY:Invented sync",
  "LAST-MODIFIED:20261101T000000Z",
  "DTSTAMP:20261219T120000Z",
  "UID:WEEKLY",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n") + "\r\n";

describe.skipIf(!HAS_DB)("a composite makes its mail part's claim and its calendar part's claims, side by side", () => {
  let pool: typeof import("../db.js").pool;
  const creds: string[] = [];
  const refs: string[] = [];
  let clock = TODAY;
  let server: FakeGoogle;

  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    await pool.query(`insert into users (id, label) values ($1, 'composite-claims-mail') on conflict (id) do nothing`, [TEST_USER]);
  });
  afterAll(async () => {
    globalThis.fetch = trap.real;
    if (!HAS_DB) return;
    for (const c of creds) await pool.query(`delete from provider_credentials where id = $1`, [c]);
    for (const r of refs) await pool.query(`delete from secrets where ref = $1`, [r]);
    await pool.query(`delete from users where id = $1`, [TEST_USER]);
    await pool.end();
  });

  async function credential(provider: "gmail" | "apple"): Promise<string> {
    const { seal } = await import("../secrets/index.js");
    const ref = await seal({ userId: TEST_USER, provider, purpose: "access" }, GOOGLE_APP_PASSWORD);
    refs.push(ref);
    const id = (
      await pool.query(
        `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
         values ($1, $2, 'static_token', $3, $4, 'active') returning id`,
        [TEST_USER, provider, ref, GOOGLE_ADDRESS],
      )
    ).rows[0].id as string;
    creds.push(id);
    return id;
  }
  async function connector(credentialId: string, provider: string, sector: string, windowDays: number | null): Promise<string> {
    return (
      await pool.query(
        `insert into connectors (user_id, credential_id, sector, provider, status, created_at, sync_window_days)
         values ($1, $2, $3, $4, 'active', $5, $6) returning id`,
        [TEST_USER, credentialId, sector, provider, new Date(TODAY - 400 * DAY), windowDays],
      )
    ).rows[0].id as string;
  }
  const log = async (id: string) =>
    (await pool.query(`select kind, source_object_id as soid from change_log where connection_id = $1 order by txid, seq`, [id])).rows.map(
      (r) => `${r.kind} ${r.soid}`,
    );
  async function run(id: string): Promise<void> {
    const { syncConnection } = await import("../sync/index.js");
    const r = await syncConnection(id, { attempts: 1 });
    expect(r.ok, r.error).toBe(true);
  }

  // Mutations: the composite declares claims of its own instead of its parts' (withPartClaims dropped: the
  // calendar's re-read claim fails the run); the mail part's claim moved onto the composite (dropped by
  // withPartClaims: the backfill's claim fails the run).
  for (const provider of ["gmail", "apple"] as const) {
    it(`${provider === "gmail" ? "Gmail" : "Apple"} composite: the mail window backfill and the calendar re-read both claim`, async () => {
      const g = provider === "gmail";
      const n1 = mail(`${provider}-n1`, 5, 101, 40n, g);
      const o1 = mail(`${provider}-o1`, 45, 50, 30n, g); // in the folder before the first load: history
      const moved = mail(`${provider}-mv`, 60, 103, 140n, g); // moved in after the first load: news
      const rounds = [
        { folders: [folder(10_000n, 100n, [n1])] },
        { folders: [folder(10_000n, 150n, [o1, n1, moved])] },
      ];
      const dav = { names: GOOGLE_NAMES, now: () => clock };
      const parts = {
        calendar: new IcloudCalendarConnector(googleDavTransportFactory, dav),
        contacts: new IcloudContactsConnector(googleDavTransportFactory, dav),
      };
      const composite: Connector = g
        ? new GmailAccountConnector({ mail: new GmailConnector(gmailImap({ rounds }).factory), ...parts })
        : new AppleConnector({ mail: new IcloudMailConnector(icloudImap({ rounds }).factory), ...parts });
      expect(Object.keys(composite.policy.claims ?? {}).sort()).toEqual(["calendar_event", "message"]);
      const { registerConnector } = await import("../sync/index.js");
      registerConnector(composite);
      server = fakeGoogle();
      globalThis.fetch = server.fetch;
      clock = TODAY;

      const cred = await credential(provider);
      const mailId = await connector(cred, provider, "mail", 30);
      const calId = await connector(cred, provider, "calendar", null);

      // Mail: the first load, then a wider window. The backfill claims o1 (below the watch line).
      await run(mailId);
      const { setSyncWindow } = await import("../core/lifecycle.js");
      await setSyncWindow(AUTH, mailId, 90);
      await run(mailId);
      expect(await log(mailId)).toEqual(["appeared inbox:103"]);

      // Calendar: the first load, then the weekly re-read brings in next dates of a known series: claimed.
      server.put(CAL_MAIN, "weekly.ics", weekly);
      await run(calId);
      await pool.query(`update change_log_load set watching_since = '2026-06-01T00:00:00Z' where connection_id = $1`, [calId]);
      const rows = async () =>
        Number((await pool.query(`select count(*)::int as n from calendar_events where connection_id = $1 and deleted_at is null`, [calId])).rows[0].n);
      const before = await rows();
      const cursor = JSON.parse((await pool.query(`select cursor from connectors where id = $1`, [calId])).rows[0].cursor as string);
      const due = Object.values(cursor.collections as Record<string, { rereadAt: Record<string, number> }>).flatMap((c) =>
        Object.values(c.rereadAt),
      );
      expect(due.length).toBe(1);
      clock = due[0] + DAY;
      await run(calId);
      expect(await rows()).toBeGreaterThan(before);
      expect(await log(calId)).toEqual([]);
    });
  }
});
