// The composite Google connector (provider "gmail"): one app password serves mail, calendar and
// contacts. Calendar and contacts run here over the fake Google DAV server (dav-core.google.fixtures)
// with the REAL Google transport, so what is tested is the code that runs in production; mail is a
// fake part, so no IMAP connection is ever opened. Every name, address and event is invented.

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import {
  GmailAccountConnector,
  GOOGLE_NAMES,
  GOOGLE_APP_PASSWORD_SECTORS,
  type GmailMailPart,
} from "./gmail-account.js";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { IcloudContactsConnector } from "./icloud-contacts.js";
import { googleDavTransportFactory } from "./dav-core.js";
import { GmailConnector } from "./gmail.js";
import { makeFakeImap } from "./gmail.fixtures.js";
import { classifySyncError } from "../sync/retryability.js";
import {
  fakeGoogle,
  googleUnauthorized,
  googleStatus,
  googleWeeklyBerlin,
  googleYearlyAllDay,
  googleOnceTokyo,
  googleVcard,
  GOOGLE_ADDRESS,
  GOOGLE_APP_PASSWORD,
  CAL_MAIN,
  CAL_TEAM,
  BOOK_DEFAULT,
  type FakeGoogle,
} from "./dav-core.google.fixtures.js";
import type { RawRecord, SyncContext } from "./types.js";

// tsdav binds the global fetch at import: trap it first, so a path that skipped the fake fails.
const trap = vi.hoisted(() => {
  const real = globalThis.fetch;
  const blocked = (async () => {
    throw new Error("test: a request bypassed the fake server");
  }) as typeof fetch;
  globalThis.fetch = blocked;
  return { real, blocked };
});

const NOW = Date.UTC(2026, 4, 25, 12, 0, 0); // 25 May 2026

let server: FakeGoogle;
beforeEach(() => {
  server = fakeGoogle();
  globalThis.fetch = server.fetch;
});
afterEach(() => {
  globalThis.fetch = trap.blocked;
});
afterAll(() => {
  globalThis.fetch = trap.real;
});

/** A mail part that never touches a network: it records what it was asked. */
function fakeMail(signIn: "ok" | "refused" | "failed" = "ok") {
  const calls: string[] = [];
  const part: GmailMailPart = {
    provider: "gmail",
    sector: "mail",
    objectType: "message",
    policy: { mode: "poll", defaultIntervalSec: 300, minIntervalSec: 60 } as GmailMailPart["policy"],
    actions: [],
    async *sync(ctx: SyncContext) {
      calls.push(`sync:${ctx.sector}`);
      yield { object: "message", externalId: "INBOX:1", raw: { subject: "Hello" }, cursor: "m1" };
    },
    normalize: (rec: RawRecord) => {
      calls.push(`normalize:${rec.object}`);
      return { mail: true };
    },
    strongKeys: () => ({}),
    async execute() {
      throw new Error("test: no actions");
    },
    async fetchRecordLive(_ctx: SyncContext, id: string) {
      calls.push(`live:${id}`);
      return { id };
    },
    async checkSignIn(address: string, password: string) {
      calls.push(`checkSignIn:${address === GOOGLE_ADDRESS && password === GOOGLE_APP_PASSWORD}`);
      return signIn;
    },
  };
  return { part, calls };
}

function composite(signIn: "ok" | "refused" | "failed" = "ok") {
  const mail = fakeMail(signIn);
  const conn = new GmailAccountConnector({
    mail: mail.part,
    calendar: new IcloudCalendarConnector(googleDavTransportFactory, { names: GOOGLE_NAMES, now: () => NOW }),
    contacts: new IcloudContactsConnector(googleDavTransportFactory, { names: GOOGLE_NAMES }),
  });
  return { conn, mail };
}

function ctx(sector: string, cursor?: string): SyncContext {
  return {
    userId: "u1",
    connectionId: `c-${sector}`,
    secretRef: "ref",
    secret: GOOGLE_APP_PASSWORD,
    username: GOOGLE_ADDRESS,
    sector,
    cursor,
  };
}

async function drain(it: AsyncIterable<RawRecord>): Promise<RawRecord[]> {
  const out: RawRecord[] = [];
  for await (const r of it) out.push(r);
  return out;
}

async function runToEnd(it: AsyncIterable<RawRecord>): Promise<{ records: RawRecord[]; error: Error | null }> {
  const records: RawRecord[] = [];
  try {
    for await (const r of it) records.push(r);
    return { records, error: null };
  } catch (err) {
    return { records, error: err as Error };
  }
}

const cursorOf = (rs: RawRecord[], prev?: string) => (rs.length > 0 ? (rs[rs.length - 1].cursor ?? prev) : prev);
const davRequests = () => server.requests.length;

describe("one connector, three sectors", () => {
  it("is registered as gmail, read-only, with mail's policy and the claims its parts declare", () => {
    const { conn, mail } = composite();
    expect(conn.provider).toBe("gmail");
    expect(conn.actions).toEqual([]);
    const { claims, ...cadence } = conn.policy;
    expect(cadence).toEqual(mail.part.policy);
    // The runner checks a claim against the registered connector: the calendar part's must be here.
    expect(claims?.calendar_event).toEqual(new IcloudCalendarConnector().policy.claims?.calendar_event);
    expect(Object.keys(claims ?? {})).toEqual(["calendar_event"]);
    expect([...GOOGLE_APP_PASSWORD_SECTORS]).toEqual(["mail", "calendar", "contacts"]);
  });

  it("a mail sync runs the mail part only, and sends no DAV request", async () => {
    const { conn, mail } = composite();
    const out = await drain(conn.sync(ctx("mail")));
    expect(out.map((r) => r.object)).toEqual(["message"]);
    expect(mail.calls).toEqual(["sync:mail"]);
    expect(davRequests()).toBe(0);
  });

  it("a connection with no sector is mail, as gmail always was", async () => {
    const { conn, mail } = composite();
    await drain(conn.sync({ ...ctx("mail"), sector: undefined }));
    expect(mail.calls).toEqual(["sync:undefined"]);
    expect(davRequests()).toBe(0);
  });

  it("normalize and strongKeys route on the record's object", () => {
    const { conn, mail } = composite();
    expect(conn.normalize({ object: "message", externalId: "x", raw: {} })).toEqual({ mail: true });
    expect(mail.calls).toEqual(["normalize:message"]);
    const contact = conn.normalize({
      object: "contact",
      externalId: "k",
      raw: { source_object_id: "k", display_name: "Robin Ash" },
    }) as { display_name: string };
    expect(contact.display_name).toBe("Robin Ash");
    expect(mail.calls).toEqual(["normalize:message"]);
  });

  it("the live drill is mail's; calendar and contacts have none", async () => {
    const { conn, mail } = composite();
    expect(await conn.fetchRecordLive(ctx("mail"), "INBOX:1")).toEqual({ id: "INBOX:1" });
    expect(mail.calls).toEqual(["live:INBOX:1"]);
    await expect(conn.fetchRecordLive(ctx("calendar"), "x")).rejects.toThrow(
      'gmail: live record fetch not supported for sector "calendar"',
    );
  });

  it("has no actions to run", async () => {
    const { conn } = composite();
    await expect(conn.execute()).rejects.toThrow("read-only");
  });
});

describe("calendar over Google's CalDAV", () => {
  it("reads every calendar of the account, with the right times and the owner's reply", async () => {
    server.put(CAL_MAIN, "weekly.ics", googleWeeklyBerlin("weekly-1"));
    server.put(CAL_MAIN, "party.ics", googleYearlyAllDay("party-1"));
    server.put(CAL_TEAM, "dinner.ics", googleOnceTokyo("dinner-1"));
    const { conn, mail } = composite();
    const out = await drain(conn.sync(ctx("calendar")));
    expect(mail.calls).toEqual([]);
    const rows = out
      .filter((r) => !r.deleted)
      .map((r) => conn.normalize(r) as Record<string, unknown>);

    const weekly = rows.filter((r) => r.recurrence_master_id === "weekly-1").map((r) => r.starts_at);
    // 09:30 in Berlin in June is 07:30 UTC (summer time), four weeks running.
    expect(weekly).toEqual([
      "2026-06-01T07:30:00.000Z",
      "2026-06-08T07:30:00.000Z",
      "2026-06-15T07:30:00.000Z",
      "2026-06-22T07:30:00.000Z",
    ]);
    const weeklyRow = rows.find((r) => r.recurrence_master_id === "weekly-1")!;
    expect(weeklyRow.owner_response).toBe("tentative");
    expect(weeklyRow.start_tz).toBe("Europe/Berlin");
    expect(weeklyRow.organizer_email).toBe("robin.ash@example.org");

    const party = rows.find((r) => r.recurrence_master_id === "party-1")!;
    expect(party.all_day).toBe(true);
    expect(String(party.starts_at)).toMatch(/^2026-07-0[34]/);

    const dinner = rows.find((r) => r.source_object_id === "dinner-1")!;
    // 18:00 in Tokyo (UTC+9) is 09:00 UTC.
    expect(dinner.starts_at).toBe("2026-06-20T09:00:00.000Z");
    expect(dinner.owner_response).toBeNull();
  });

  it("a second sync with no change writes nothing; a removed event is marked removed", async () => {
    server.put(CAL_MAIN, "dinner.ics", googleOnceTokyo("dinner-1"));
    server.put(CAL_MAIN, "lunch.ics", googleOnceTokyo("lunch-1", "Lunch"));
    const { conn } = composite();
    const first = await drain(conn.sync(ctx("calendar")));
    const c1 = cursorOf(first);
    const again = await drain(conn.sync(ctx("calendar", c1)));
    expect(again.filter((r) => r.raw != null || r.deleted)).toEqual([]);

    server.remove(CAL_MAIN, "lunch.ics");
    const third = await drain(conn.sync(ctx("calendar", cursorOf(again, c1))));
    expect(third.filter((r) => r.deleted).map((r) => r.externalId)).toEqual(["lunch-1"]);
    expect(third.some((r) => !r.deleted)).toBe(false);
  });

  it("a refused password at sync fails with the words that say so, and the scheduler stops", async () => {
    const { conn } = composite();
    server.answer(() => googleUnauthorized());
    const run = await runToEnd(conn.sync(ctx("calendar")));
    expect(run.records).toEqual([]);
    expect(run.error?.message).toMatch(/^gmail: calendar sign-in refused — /);
    expect(classifySyncError("gmail", run.error)).toBe("terminal");
  });

  it("a server error at sync is one to try again", async () => {
    const { conn } = composite();
    server.answer(() => googleStatus(503));
    const run = await runToEnd(conn.sync(ctx("calendar")));
    expect(classifySyncError("gmail", run.error)).toBe("transient");
  });

  it("with no stored password it fails with Google's words, before any request", async () => {
    const { conn } = composite();
    const run = await runToEnd(conn.sync({ ...ctx("calendar"), secret: null }));
    expect(run.error?.message).toBe("gmail: missing app password or Google address");
    expect(davRequests()).toBe(0);
  });
});

describe("contacts over Google's CardDAV", () => {
  it("reads the address book, and marks a removed contact removed", async () => {
    server.put(BOOK_DEFAULT, "robin.vcf", googleVcard("robin-1", "Robin", "Ash"));
    server.put(BOOK_DEFAULT, "sam.vcf", googleVcard("sam-1", "Sam", "Birch"));
    const { conn, mail } = composite();
    const first = await drain(conn.sync(ctx("contacts")));
    expect(mail.calls).toEqual([]);
    const names = first
      .filter((r) => !r.deleted)
      .map((r) => (conn.normalize(r) as { display_name: string }).display_name)
      .sort();
    expect(names).toEqual(["Robin Ash", "Sam Birch"]);

    server.remove(BOOK_DEFAULT, "sam.vcf");
    const second = await drain(conn.sync(ctx("contacts", cursorOf(first))));
    expect(second.filter((r) => r.deleted).map((r) => r.externalId)).toEqual(["sam-1"]);
  });

  it("a refused password at sync fails with the words that say so", async () => {
    const { conn } = composite();
    server.answer(() => googleUnauthorized());
    const run = await runToEnd(conn.sync(ctx("contacts")));
    expect(run.error?.message).toMatch(/^gmail: contacts sign-in refused — /);
    expect(classifySyncError("gmail", run.error)).toBe("terminal");
  });
});

describe("the connect-time check of one sector", () => {
  const cred = { username: GOOGLE_ADDRESS, appPassword: GOOGLE_APP_PASSWORD };

  it("mail asks the mail part to sign in with the exact address and password, and nothing else", async () => {
    const { conn, mail } = composite("ok");
    expect(await conn.checkSector("mail", cred)).toEqual({ outcome: "ok" });
    expect(mail.calls).toEqual(["checkSignIn:true"]);
    expect(davRequests()).toBe(0);
  });

  it("a mail refusal is a refusal; a mail failure is one to try again", async () => {
    expect(await composite("refused").conn.checkSector("mail", cred)).toEqual({ outcome: "refused" });
    expect(await composite("failed").conn.checkSector("mail", cred)).toEqual({
      outcome: "failed",
      tryAgain: true,
      message: "gmail: mail server unreachable",
    });
  });

  it("calendar and contacts list the collections, and read nothing more", async () => {
    server.put(CAL_MAIN, "dinner.ics", googleOnceTokyo("dinner-1"));
    const conn = new GmailAccountConnector({ mail: fakeMail().part });
    expect(await conn.checkSector("calendar", cred)).toEqual({ outcome: "ok" });
    expect(await conn.checkSector("contacts", cred)).toEqual({ outcome: "ok" });
    expect(server.requests.every((r) => r.method === "PROPFIND")).toBe(true);
    expect(server.requests.some((r) => r.body.includes("calendar-data"))).toBe(false);
    expect(server.writes()).toEqual([]);
  });

  it("a 401 on calendar is a refusal of that sector", async () => {
    const conn = new GmailAccountConnector({ mail: fakeMail().part });
    server.answer((r) => (r.host === "www.google.com" ? googleUnauthorized() : undefined));
    expect(await conn.checkSector("calendar", cred)).toEqual({ outcome: "refused" });
    expect(await conn.checkSector("contacts", cred)).toEqual({ outcome: "ok" });
  });

  it("a 503 is one to try again; its message names the sector and no secret", async () => {
    const conn = new GmailAccountConnector({ mail: fakeMail().part });
    server.answer(() => googleStatus(503));
    const r = await conn.checkSector("contacts", cred);
    expect(r).toEqual({ outcome: "failed", tryAgain: true, message: "gmail: contacts server returned 503" });
  });

  it("a wrong password is refused by the fake's own check", async () => {
    const conn = new GmailAccountConnector({ mail: fakeMail().part });
    const wrong = { username: GOOGLE_ADDRESS, appPassword: "aaaabbbbccccdddd" };
    expect(await conn.checkSector("calendar", wrong)).toEqual({ outcome: "refused" });
    expect(await conn.checkSector("contacts", wrong)).toEqual({ outcome: "refused" });
  });
});

describe("GmailConnector.checkSignIn (the real mail code over a fake IMAP server)", () => {
  it("signs in and out, reads nothing, and bounds the wait", async () => {
    const imap = makeFakeImap({ rounds: [{ folders: [] }] });
    expect(await new GmailConnector(imap.factory).checkSignIn(GOOGLE_ADDRESS, GOOGLE_APP_PASSWORD)).toBe("ok");
    expect(imap.connects).toBe(1);
    expect(imap.logouts).toBe(1);
    expect(imap.opens).toEqual([]);
    expect(imap.clientOptions[0]).toMatchObject({
      auth: { user: GOOGLE_ADDRESS, pass: GOOGLE_APP_PASSWORD },
      logger: false,
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
    });
  });

  it("Google's refusal of the password is a refusal", async () => {
    const imap = makeFakeImap({ rounds: [{ folders: [] }], failConnectAuth: true });
    expect(await new GmailConnector(imap.factory).checkSignIn(GOOGLE_ADDRESS, GOOGLE_APP_PASSWORD)).toBe("refused");
  });

  it("the WHOLE check is bounded: a server that stalls at LOGIN, or at LOGOUT, holds it no longer than the deadline", async () => {
    const { SIGN_IN_CHECK_TIMEOUT_MS } = await import("./gmail.js");
    // A hand-made client: the stall is in connect() (where imapflow sends LOGIN) or in logout().
    function stalling(where: "login" | "logout") {
      const seen = { closes: 0 };
      const never = new Promise<void>(() => {});
      const client = {
        connect: () => (where === "login" ? never : Promise.resolve()),
        logout: () => (where === "logout" ? never : Promise.resolve()),
        close: () => {
          seen.closes++;
        },
      } as unknown as import("./gmail.js").ImapClient;
      return { seen, factory: () => client };
    }
    vi.useFakeTimers();
    try {
      for (const [where, want] of [
        ["login", "failed"],
        ["logout", "ok"],
      ] as const) {
        const s = stalling(where);
        let settled: string | null = null;
        const p = new GmailConnector(s.factory).checkSignIn(GOOGLE_ADDRESS, GOOGLE_APP_PASSWORD).then((v) => {
          settled = v;
          return v;
        });
        await vi.advanceTimersByTimeAsync(SIGN_IN_CHECK_TIMEOUT_MS - 1);
        expect(settled, where).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        expect(await p, where).toBe(want);
        expect(s.seen.closes, where).toBe(1); // the socket is cut, not left open
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("anything else is a failure, never a refusal (a login that is turned off, a network error)", async () => {
    const off = makeFakeImap({ rounds: [{ folders: [] }], failConnectAuthClassOnly: true });
    expect(await new GmailConnector(off.factory).checkSignIn(GOOGLE_ADDRESS, GOOGLE_APP_PASSWORD)).toBe("failed");
    const down = makeFakeImap({ rounds: [{ folders: [] }], failConnect: true });
    expect(await new GmailConnector(down.factory).checkSignIn(GOOGLE_ADDRESS, GOOGLE_APP_PASSWORD)).toBe("failed");
  });
});
