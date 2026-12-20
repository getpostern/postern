// THE RECORD: what the iCloud CalDAV and CardDAV path sends, and what dav-core makes of each answer,
// through the REAL default transport and the REAL tsdav, against a fake server under `fetch`
// (dav-core.wire.fixtures.ts). Nothing above `fetch` is faked here, unlike dav-core.test.ts, which
// fakes the tsdav client.
//
// iCloud cannot be tested live from this repository, so this file is the proof that a change to
// dav-core leaves iCloud as it was. It was written against `main` before pull request 1 changed
// dav-core, and passed there. A later change that moves an expectation here changes what iCloud is
// sent or what Postern makes of iCloud's answer: its commit must name the expectation and the reason.
//
// The section "failed answers, as main reads them" records the defects pull request 1 fixes. Those
// expectations are the ones that change, on purpose.

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { getDavTransportFactory, setDavTransportFactory, type DavTransport } from "./dav-core.js";
import {
  fakeIcloud,
  httpError,
  htmlPage,
  unauthorized,
  invalidSyncToken,
  ICLOUD_USER,
  ICLOUD_PASSWORD,
  CAL_HOME,
  CAL_HOME_SET,
  CAL_WORK,
  CARD_BOOK,
  type FakeIcloud,
} from "./dav-core.wire.fixtures.js";
import { IcloudContactsConnector } from "./icloud-contacts.js";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { fullVcard } from "./icloud-contacts.fixtures.js";
import { singleEventIcs } from "./icloud-calendar.fixtures.js";
import type { RawRecord, SyncContext } from "./types.js";

// tsdav binds the global `fetch` when it is first imported, and uses that binding wherever a caller
// passes no `fetch` of its own. Replace it BEFORE any import runs, so a path that skipped the
// guarded fetch would hit this trap and fail the test instead of reaching a real server.
const trap = vi.hoisted(() => {
  const real = globalThis.fetch;
  const blocked = (async () => {
    throw new Error("test: a request bypassed the fake server");
  }) as typeof fetch;
  globalThis.fetch = blocked;
  return { real, blocked };
});

let server: FakeIcloud;
let t: DavTransport;

beforeEach(() => {
  server = fakeIcloud();
  globalThis.fetch = server.fetch;
  setDavTransportFactory(null); // the real default transport is the code under test
  t = getDavTransportFactory()({ username: ICLOUD_USER, appPassword: ICLOUD_PASSWORD });
});

afterEach(() => {
  globalThis.fetch = trap.blocked;
});

afterAll(() => {
  globalThis.fetch = trap.real;
});

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const SOON = new Date(NOW + 2 * 24 * 60 * 60 * 1000);

function ctx(sector: string, cursor?: string): SyncContext {
  return {
    userId: "u1",
    connectionId: "c-wire",
    secretRef: "ref",
    secret: ICLOUD_PASSWORD,
    username: ICLOUD_USER,
    sector,
    cursor,
  };
}

async function drain(it: AsyncIterable<RawRecord>): Promise<RawRecord[]> {
  const out: RawRecord[] = [];
  for await (const r of it) out.push(r);
  return out;
}

/** What a run would store: the cursor on the last record (the runner writes nothing without one). */
function cursorOf(records: RawRecord[]): string | undefined {
  return records.length > 0 ? records[records.length - 1].cursor : undefined;
}

// ── A good path ─────────────────────────────────────────────────────────────────────────

describe("record: iCloud, a good path", () => {
  it("discover(caldav): the requests, and only the event calendars come back", async () => {
    const out = await t.discover("caldav");
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://p07-caldav.icloud.com/123456789/calendars/ depth=1 props=calendar-description,calendar-timezone,displayname,calendar-color,getctag,resourcetype,supported-calendar-component-set,sync-token",
        "PROPFIND https://caldav.icloud.com/123456789/calendars/home/ depth=0 props=supported-report-set",
        "PROPFIND https://caldav.icloud.com/123456789/calendars/work/ depth=0 props=supported-report-set",
        "PROPFIND https://caldav.icloud.com/123456789/calendars/tasks/ depth=0 props=supported-report-set",
      ]
    `);
    expect(out).toMatchInlineSnapshot(`
      [
        {
          "ctag": "FT=-@RU=home@S=1",
          "displayName": "Home",
          "syncToken": "HwoQ-home-1",
          "url": "https://caldav.icloud.com/123456789/calendars/home/",
        },
        {
          "ctag": "FT=-@RU=work@S=1",
          "displayName": "Work",
          "syncToken": "HwoQ-work-1",
          "url": "https://caldav.icloud.com/123456789/calendars/work/",
        },
      ]
    `);
  });

  it("discover(carddav): the requests, and the one address book", async () => {
    const out = await t.discover("carddav");
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://contacts.icloud.com/.well-known/carddav props=resourcetype",
        "PROPFIND https://contacts.icloud.com/ props=resourcetype",
        "GET https://contacts.icloud.com/.well-known/carddav",
        "PROPFIND https://contacts.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://contacts.icloud.com/123456789/principal/ depth=0 props=addressbook-home-set",
        "PROPFIND https://contacts.icloud.com/.well-known/carddav props=resourcetype",
        "PROPFIND https://contacts.icloud.com/ props=resourcetype",
        "GET https://contacts.icloud.com/.well-known/carddav",
        "PROPFIND https://contacts.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://contacts.icloud.com/123456789/principal/ depth=0 props=addressbook-home-set",
        "PROPFIND https://p07-contacts.icloud.com/123456789/carddavhome/ depth=1 props=displayname,getctag,resourcetype,sync-token",
        "PROPFIND https://contacts.icloud.com/123456789/carddavhome/card/ depth=0 props=supported-report-set",
      ]
    `);
    expect(out).toMatchInlineSnapshot(`
      [
        {
          "ctag": "FT=-@RU=card@S=1",
          "displayName": "Contacts",
          "syncToken": "HwoQ-card-1",
          "url": "https://contacts.icloud.com/123456789/carddavhome/card/",
        },
      ]
    `);
  });

  it("syncCollection: a first read with no token", async () => {
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON, "Dentist"));
    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON, "Piano lesson"));
    server.clearLog();
    const out = await t.syncCollection(CAL_HOME, null);
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "REPORT https://caldav.icloud.com/123456789/calendars/home/ sync-collection token=(element absent) props=getetag",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "REPORT https://caldav.icloud.com/123456789/calendars/home/ depth=1 calendar-multiget props=getetag,calendar-data hrefs=/123456789/calendars/home/evt-1.ics,/123456789/calendars/home/evt-2.ics",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/123456789/calendars/home/ depth=0 props=sync-token",
      ]
    `);
    expect(out.changed.map((o) => [o.href, o.etag, o.body.includes("UID:")])).toMatchInlineSnapshot(`
      [
        [
          "/123456789/calendars/home/evt-1.ics",
          ""C=2@U=evt-1.ics"",
          true,
        ],
        [
          "/123456789/calendars/home/evt-2.ics",
          ""C=3@U=evt-2.ics"",
          true,
        ],
      ]
    `);
    expect(out.deletions).toEqual([]);
    expect(out.nextToken).toBe(server.currentToken(CAL_HOME));
  });

  it("syncCollection: from a token, one changed and one removed", async () => {
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON, "Dentist"));
    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON, "Piano lesson"));
    const from = server.currentToken(CAL_HOME);
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON, "Dentist, moved"));
    server.remove(CAL_HOME, "evt-2.ics");
    server.clearLog();
    const out = await t.syncCollection(CAL_HOME, from);
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "REPORT https://caldav.icloud.com/123456789/calendars/home/ sync-collection token=HwoQ-home-3 props=getetag",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "REPORT https://caldav.icloud.com/123456789/calendars/home/ depth=1 calendar-multiget props=getetag,calendar-data hrefs=/123456789/calendars/home/evt-1.ics",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/123456789/calendars/home/ depth=0 props=sync-token",
      ]
    `);
    expect(out.changed.map((o) => [o.href, o.etag, o.body.includes("Dentist, moved")]))
      .toMatchInlineSnapshot(`
      [
        [
          "/123456789/calendars/home/evt-1.ics",
          ""C=4@U=evt-1.ics"",
          true,
        ],
      ]
    `);
    expect(out.deletions).toMatchInlineSnapshot(`
      [
        "/123456789/calendars/home/evt-2.ics",
      ]
    `);
    expect(out.nextToken).toBe(server.currentToken(CAL_HOME));
  });

  it("syncCollection: nothing changed since the token", async () => {
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    const from = server.currentToken(CAL_HOME);
    server.clearLog();
    const out = await t.syncCollection(CAL_HOME, from);
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "REPORT https://caldav.icloud.com/123456789/calendars/home/ sync-collection token=HwoQ-home-2 props=getetag",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/123456789/calendars/home/ depth=0 props=sync-token",
      ]
    `);
    expect(out).toEqual({ changed: [], deletions: [], nextToken: from });
  });

  it("fetchCtag", async () => {
    const out = await t.fetchCtag(CAL_HOME);
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/123456789/calendars/home/ depth=0 props=getctag",
      ]
    `);
    expect(out).toBe(server.ctag(CAL_HOME));
  });

  it("listEtags: members only, never the book itself", async () => {
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.put(CARD_BOOK, "card-2.vcf", fullVcard("CARD-2"));
    server.clearLog();
    const out = await t.listEtags(CARD_BOOK);
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://contacts.icloud.com/.well-known/carddav props=resourcetype",
        "PROPFIND https://contacts.icloud.com/ props=resourcetype",
        "GET https://contacts.icloud.com/.well-known/carddav",
        "PROPFIND https://contacts.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://contacts.icloud.com/123456789/principal/ depth=0 props=addressbook-home-set",
        "PROPFIND https://contacts.icloud.com/.well-known/carddav props=resourcetype",
        "PROPFIND https://contacts.icloud.com/ props=resourcetype",
        "GET https://contacts.icloud.com/.well-known/carddav",
        "PROPFIND https://contacts.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://contacts.icloud.com/123456789/principal/ depth=0 props=addressbook-home-set",
        "PROPFIND https://contacts.icloud.com/123456789/carddavhome/card/ depth=1 props=getetag",
      ]
    `);
    expect(out).toMatchInlineSnapshot(`
      [
        {
          "etag": ""C=2@U=card-1.vcf"",
          "href": "/123456789/carddavhome/card/card-1.vcf",
        },
        {
          "etag": ""C=3@U=card-2.vcf"",
          "href": "/123456789/carddavhome/card/card-2.vcf",
        },
      ]
    `);
  });

  it("multiget (carddav): bodies by href", async () => {
    const h1 = server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.clearLog();
    const out = await t.multiget("carddav", CARD_BOOK, [h1]);
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://contacts.icloud.com/.well-known/carddav props=resourcetype",
        "PROPFIND https://contacts.icloud.com/ props=resourcetype",
        "GET https://contacts.icloud.com/.well-known/carddav",
        "PROPFIND https://contacts.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://contacts.icloud.com/123456789/principal/ depth=0 props=addressbook-home-set",
        "PROPFIND https://contacts.icloud.com/.well-known/carddav props=resourcetype",
        "PROPFIND https://contacts.icloud.com/ props=resourcetype",
        "GET https://contacts.icloud.com/.well-known/carddav",
        "PROPFIND https://contacts.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://contacts.icloud.com/123456789/principal/ depth=0 props=addressbook-home-set",
        "REPORT https://contacts.icloud.com/123456789/carddavhome/card/ depth=1 addressbook-multiget props=getetag,address-data hrefs=/123456789/carddavhome/card/card-1.vcf",
      ]
    `);
    expect(out).toEqual([{ href: h1, etag: expect.stringMatching(/^"C=/), body: fullVcard("CARD-1") }]);
  });

  it("multiget (caldav): bodies by href", async () => {
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.clearLog();
    const out = await t.multiget("caldav", CAL_HOME, [h1]);
    expect(server.lines()).toMatchInlineSnapshot(`
      [
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "PROPFIND https://caldav.icloud.com/.well-known/caldav props=resourcetype",
        "PROPFIND https://caldav.icloud.com/ props=resourcetype",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/ depth=0 props=current-user-principal",
        "PROPFIND https://caldav.icloud.com/123456789/principal/ depth=0 props=calendar-home-set",
        "REPORT https://caldav.icloud.com/123456789/calendars/home/ depth=1 calendar-multiget props=getetag,calendar-data hrefs=/123456789/calendars/home/evt-1.ics",
      ]
    `);
    expect(out).toEqual([
      { href: h1, etag: expect.stringMatching(/^"C=/), body: singleEventIcs("EVT-1", SOON) },
    ]);
  });
});

// ── Failed answers, as main reads them ──────────────────────────────────────────────────
//
// Each case answers ONE request badly and lets the server answer the rest. The comment on each
// expectation says what main does with it. Pull request 1 changes these on purpose.

const isListing = (url: string) => (r: { method: string; url: string; depth: string | null }) =>
  r.method === "PROPFIND" && r.url === url && r.depth === "1";
const isReport = (url: string, root: string) => (r: { method: string; url: string; body: string }) =>
  r.method === "REPORT" && r.url === url && r.body.includes(root);

describe("record: failed answers, as main reads them", () => {
  it("listEtags: a server error reads as an EMPTY book", async () => {
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.answer((r) => (isListing(CARD_BOOK)(r) ? httpError(503) : undefined));
    expect(await t.listEtags(CARD_BOOK)).toEqual([]);
  });

  it("listEtags: a web page with status 200 reads as an EMPTY book", async () => {
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.answer((r) => (isListing(CARD_BOOK)(r) ? htmlPage() : undefined));
    expect(await t.listEtags(CARD_BOOK)).toEqual([]);
  });

  it("listEtags: a refusal of the listing reads as an EMPTY book", async () => {
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.answer((r) => (isListing(CARD_BOOK)(r) ? unauthorized() : undefined));
    expect(await t.listEtags(CARD_BOOK)).toEqual([]);
  });

  it("syncCollection: a failed report, then a good token read, MOVES the position past unread changes", async () => {
    const from = server.currentToken(CAL_HOME);
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? httpError(503) : undefined));
    server.clearLog();
    const out = await t.syncCollection(CAL_HOME, from);
    // Nothing read, and the position is the collection's newest: the two events are skipped.
    expect(out).toEqual({ changed: [], deletions: [], nextToken: server.currentToken(CAL_HOME) });
    expect(out.nextToken).not.toBe(from);
    expect(server.lines().filter((l) => l.includes("props=sync-token"))).toHaveLength(1);
  });

  it("syncCollection: a web page instead of the report also moves the position", async () => {
    const from = server.currentToken(CAL_HOME);
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? htmlPage() : undefined));
    const out = await t.syncCollection(CAL_HOME, from);
    expect(out).toEqual({ changed: [], deletions: [], nextToken: server.currentToken(CAL_HOME) });
  });

  it("syncCollection: a token the server no longer accepts jumps to the newest position", async () => {
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? invalidSyncToken() : undefined));
    const out = await t.syncCollection(CAL_HOME, "HwoQ-home-expired");
    expect(out).toEqual({ changed: [], deletions: [], nextToken: server.currentToken(CAL_HOME) });
  });

  it("syncCollection: a report cut into parts returns the first part and the NEWEST position", async () => {
    const from = server.currentToken(CAL_HOME);
    const hrefs = [1, 2, 3, 4, 5].map((i) =>
      server.put(CAL_HOME, `evt-${i}.ics`, singleEventIcs(`EVT-${i}`, SOON)),
    );
    server.cutReportsAt(CAL_HOME, 2);
    server.clearLog();
    const out = await t.syncCollection(CAL_HOME, from);
    // Parts two and three are never asked for, and the position is past them.
    expect(out.changed.map((o) => o.href)).toEqual(hrefs.slice(0, 2));
    expect(out.deletions).toEqual([]);
    expect(out.nextToken).toBe(server.currentToken(CAL_HOME));
    expect(server.lines().filter((l) => l.includes("sync-collection"))).toHaveLength(1);
  });

  it("multiget: a server error is already an error", async () => {
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "calendar-multiget")(r) ? httpError(503) : undefined));
    await expect(t.multiget("caldav", CAL_HOME, [h1])).rejects.toThrow("apple: multiget failed");
  });

  it("multiget: a web page with status 200 reads as NO bodies", async () => {
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "calendar-multiget")(r) ? htmlPage() : undefined));
    expect(await t.multiget("caldav", CAL_HOME, [h1])).toEqual([]);
  });

  it("fetchCtag: a server error reads as 'no ctag'", async () => {
    server.answer((r) => (r.method === "PROPFIND" && r.url === CAL_HOME ? httpError(503) : undefined));
    expect(await t.fetchCtag(CAL_HOME)).toBeNull();
  });

  it("discover: a server error on the home listing reads as NO calendars", async () => {
    server.answer((r) => (isListing(CAL_HOME_SET)(r) ? httpError(503) : undefined));
    expect(await t.discover("caldav")).toEqual([]);
  });

  it("discover: a refused password fails at connect, after sending the password this many times", async () => {
    server.answer(() => unauthorized());
    await expect(t.discover("caldav")).rejects.toThrow("apple: DAV connect failed");
    expect(server.requests.filter((r) => r.withPassword).map((r) => `${r.method} ${r.url}`))
      .toMatchInlineSnapshot(`
      [
        "PROPFIND https://caldav.icloud.com/.well-known/caldav",
        "GET https://caldav.icloud.com/.well-known/caldav",
        "PROPFIND https://caldav.icloud.com/",
      ]
    `);
  });
});

// ── The connectors over the wire: what main WRITES from a failed answer ─────────────────

describe("record: what main writes from a failed answer", () => {
  it("contacts: a server error on the listing removes EVERY contact", async () => {
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.put(CARD_BOOK, "card-2.vcf", fullVcard("CARD-2"));
    const conn = new IcloudContactsConnector();
    const first = await drain(conn.sync(ctx("contacts")));
    expect(first.map((r) => [r.externalId, r.deleted ?? false])).toEqual([
      ["CARD-1", false],
      ["CARD-2", false],
    ]);

    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1")); // the book changed, so the ctag moved
    server.answer((r) => (isListing(CARD_BOOK)(r) ? httpError(503) : undefined));
    const second = await drain(conn.sync(ctx("contacts", cursorOf(first))));
    // Both contacts are tombstoned, and the cursor that forgets them rides the last tombstone.
    expect(second.map((r) => [r.externalId, r.deleted ?? false])).toEqual([
      ["CARD-1", true],
      ["CARD-2", true],
    ]);
    expect(cursorOf(second)).toBeDefined();
  });

  it("calendar: a failed report moves the position, and the next run never reads the skipped events", async () => {
    const conn = new IcloudCalendarConnector(undefined, { now: () => NOW });
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON, "Dentist"));
    const first = await drain(conn.sync(ctx("calendar")));
    expect(first.length).toBeGreaterThan(0);
    const stored = cursorOf(first);

    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON, "Piano lesson"));
    server.put(CAL_WORK, "evt-3.ics", singleEventIcs("EVT-3", SOON, "Standup"));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? httpError(503) : undefined));
    const second = await drain(conn.sync(ctx("calendar", stored)));
    // The work calendar's event is written, and the cursor on it holds home's moved position.
    expect(second.map((r) => r.externalId)).toEqual([expect.stringContaining("EVT-3")]);
    const home = (
      JSON.parse(cursorOf(second) ?? "{}") as { collections: Record<string, { syncToken: string }> }
    ).collections[CAL_HOME];
    expect(home.syncToken).toBe(server.currentToken(CAL_HOME));

    server.answer(null);
    server.clearLog();
    const third = await drain(conn.sync(ctx("calendar", cursorOf(second))));
    // Nothing is read for home again: EVT-2 never arrives.
    expect(third).toEqual([]);
    expect(
      server.lines().some((l) => l.includes(`REPORT ${CAL_HOME}`) && l.includes("sync-collection")),
    ).toBe(false);
  });
});
