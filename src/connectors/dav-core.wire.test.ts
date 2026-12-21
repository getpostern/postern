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
// Commit 2f650ea holds the record as main passed it, including what main did with a failed answer:
// an empty list, or "nothing changed" with a moved position. Pull request 1 changed those on purpose
// (sections "failed answers" and "a list of changes in parts"), and each change to a good-path
// expectation is named in its commit.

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
  CARD_HOME_SET,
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

/** Every record a run yielded before it ended, and what it threw, if it threw. */
async function runToEnd(it: AsyncIterable<RawRecord>): Promise<{ records: RawRecord[]; error: unknown }> {
  const records: RawRecord[] = [];
  try {
    for await (const r of it) records.push(r);
    return { records, error: null };
  } catch (error) {
    return { records, error };
  }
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

// ── Failed answers ──────────────────────────────────────────────────────────────────────
//
// Each case answers ONE request badly and lets the server answer the rest. On main (commit 2f650ea)
// a listing, a report, a multiget or a ctag read that failed came back as an empty list or as
// "nothing", and a failed report let the position move. Now each fails the call with the message
// the call throws when its request cannot be sent at all.

const isListing = (url: string) => (r: { method: string; url: string; depth: string | null }) =>
  r.method === "PROPFIND" && r.url === url && r.depth === "1";
const isReport = (url: string, root: string) => (r: { method: string; url: string; body: string }) =>
  r.method === "REPORT" && r.url === url && r.body.includes(root);
const isCtagRead =
  (url: string) => (r: { method: string; url: string; depth: string | null; body: string }) =>
    r.method === "PROPFIND" && r.url === url && r.depth === "0" && r.body.includes("getctag");

describe("record: failed answers", () => {
  it("listEtags: a server error is an error, not an empty book", async () => {
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.answer((r) => (isListing(CARD_BOOK)(r) ? httpError(503) : undefined));
    await expect(t.listEtags(CARD_BOOK)).rejects.toThrow("apple: etag listing failed");
  });

  it("listEtags: a web page with status 200 is an error, not an empty book", async () => {
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.answer((r) => (isListing(CARD_BOOK)(r) ? htmlPage() : undefined));
    await expect(t.listEtags(CARD_BOOK)).rejects.toThrow("apple: etag listing failed");
  });

  it("listEtags: a refusal of the listing is an error, not an empty book", async () => {
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.answer((r) => (isListing(CARD_BOOK)(r) ? unauthorized() : undefined));
    await expect(t.listEtags(CARD_BOOK)).rejects.toThrow("apple: etag listing failed");
  });

  it("syncCollection: a failed report is an error, and no position is read after it", async () => {
    const from = server.currentToken(CAL_HOME);
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? httpError(503) : undefined));
    server.clearLog();
    await expect(t.syncCollection(CAL_HOME, from)).rejects.toThrow("apple: sync-collection failed");
    expect(server.lines().filter((l) => l.includes("props=sync-token"))).toHaveLength(0);
  });

  it("syncCollection: a web page instead of the report is an error", async () => {
    const from = server.currentToken(CAL_HOME);
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? htmlPage() : undefined));
    await expect(t.syncCollection(CAL_HOME, from)).rejects.toThrow("apple: sync-collection failed");
  });

  it("syncCollection: a token the server no longer accepts reads the collection again from the start", async () => {
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.clearLog();
    const out = await t.syncCollection(CAL_HOME, "HwoQ-home-expired");
    expect(out.changed.map((o) => o.href)).toEqual([h1]);
    expect(out.deletions).toEqual([]);
    expect(out.nextToken).toBe(server.currentToken(CAL_HOME));
    expect(server.lines().filter((l) => l.includes("sync-collection"))).toEqual([
      expect.stringContaining("token=HwoQ-home-expired"),
      expect.stringContaining("token=(element absent)"),
    ]);
  });

  it("syncCollection: after a refused token, the refused token is never handed back", async () => {
    // The fallback decides the position only when nothing else gives one: the read from the start
    // answers with no entries and no token, and the position read after it fails. (The first form
    // of this test let the restarted report carry a token, so its fallback was never reached and
    // the mutation "keep the refused token" stayed green: review of pull request 1, finding 6.)
    server.answer((r) => {
      if (isReport(CAL_HOME, "sync-collection")(r)) {
        return r.body.includes("HwoQ-home-expired")
          ? invalidSyncToken()
          : new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<multistatus xmlns="DAV:"></multistatus>`, {
              status: 207,
              headers: { "content-type": "text/xml; charset=UTF-8" },
            });
      }
      if (r.method === "PROPFIND" && r.url === CAL_HOME && r.body.includes("sync-token")) return httpError(503);
      return undefined;
    });
    const out = await t.syncCollection(CAL_HOME, "HwoQ-home-expired");
    expect(out.changed).toEqual([]);
    expect(out.nextToken).toBe("");
  });

  it("syncCollection: a server error on a report from a token fails the call; it is not read again from the start", async () => {
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? httpError(503) : undefined));
    server.clearLog();
    await expect(t.syncCollection(CAL_HOME, server.currentToken(CAL_HOME))).rejects.toThrow(
      "apple: sync-collection failed",
    );
    expect(server.lines().filter((l) => l.includes("sync-collection"))).toHaveLength(1);
  });

  it("syncCollection: a refusal that does not name the sync-token precondition fails the call; no restart", async () => {
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) =>
      isReport(CAL_HOME, "sync-collection")(r)
        ? new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<error xmlns="DAV:"><need-privileges/></error>`, {
            status: 403,
            headers: { "content-type": "text/xml; charset=UTF-8" },
          })
        : undefined,
    );
    server.clearLog();
    await expect(t.syncCollection(CAL_HOME, server.currentToken(CAL_HOME))).rejects.toThrow(
      "apple: sync-collection failed",
    );
    expect(server.lines().filter((l) => l.includes("sync-collection"))).toHaveLength(1);
  });

  it("syncCollection: a refused token is read again from the start only once", async () => {
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? invalidSyncToken() : undefined));
    server.clearLog();
    await expect(t.syncCollection(CAL_HOME, "HwoQ-home-expired")).rejects.toThrow(
      "apple: sync-collection failed",
    );
    expect(server.lines().filter((l) => l.includes("sync-collection"))).toHaveLength(2);
  });

  it("syncCollection: a report cut into parts is read to its end, not just its first part", async () => {
    const from = server.currentToken(CAL_HOME);
    const hrefs = [1, 2, 3, 4, 5].map((i) =>
      server.put(CAL_HOME, `evt-${i}.ics`, singleEventIcs(`EVT-${i}`, SOON)),
    );
    server.cutReportsAt(CAL_HOME, 2);
    server.clearLog();
    const out = await t.syncCollection(CAL_HOME, from);
    // main read part one only and returned the newest position, past parts two and three.
    expect(out.changed.map((o) => o.href)).toEqual(hrefs);
    expect(out.deletions).toEqual([]);
    expect(out.nextToken).toBe(server.currentToken(CAL_HOME));
    expect(server.lines().filter((l) => l.includes("sync-collection"))).toHaveLength(3);
  });

  it("multiget: a server error is already an error", async () => {
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "calendar-multiget")(r) ? httpError(503) : undefined));
    await expect(t.multiget("caldav", CAL_HOME, [h1])).rejects.toThrow("apple: multiget failed");
  });

  it("multiget: a web page with status 200 is an error, not 'no bodies'", async () => {
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.answer((r) => (isReport(CAL_HOME, "calendar-multiget")(r) ? htmlPage() : undefined));
    await expect(t.multiget("caldav", CAL_HOME, [h1])).rejects.toThrow("apple: multiget failed");
  });

  it("fetchCtag: a server error is an error, not 'no ctag'", async () => {
    server.answer((r) => (isCtagRead(CAL_HOME)(r) ? httpError(503) : undefined));
    await expect(t.fetchCtag(CAL_HOME)).rejects.toThrow("apple: ctag probe failed");
  });

  it("discover: a server error on the home listing is an error, not 'no calendars'", async () => {
    server.answer((r) => (isListing(CAL_HOME_SET)(r) ? httpError(503) : undefined));
    await expect(t.discover("caldav")).rejects.toThrow("apple: DAV collection discovery failed");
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

// ── Every call checks its answer ────────────────────────────────────────────────────────
//
// Each call, against each kind of answer that is not a multistatus. A call that fails throws the
// message it throws for a request that could not be sent, so src/sync/retryability.ts classifies
// it exactly as before.

function xmlBody(status: number, body: string): Response {
  return new Response(body, { status, headers: { "content-type": "text/xml; charset=UTF-8" } });
}

const NOT_A_MULTISTATUS: Array<[string, () => Response]> = [
  ["a 500", () => httpError(500)],
  ["a 503", () => httpError(503)],
  ["a 401 refusal", () => unauthorized()],
  ["a 403", () => httpError(403)],
  ["a web page with status 200", () => htmlPage(200)],
  ["an empty body with status 200", () => xmlBody(200, "")],
  ["XML that is not a multistatus, status 200", () => xmlBody(200, '<error xmlns="DAV:"/>')],
];

const EMPTY_MULTISTATUS = () => xmlBody(207, '<?xml version="1.0"?><multistatus xmlns="DAV:"></multistatus>');

interface Call {
  name: string;
  match: (r: { method: string; url: string; depth: string | null; body: string }) => boolean;
  run: () => Promise<unknown>;
  failure: string;
}

function calls(): Call[] {
  const ev = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
  const card = server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
  const from = server.currentToken(CAL_HOME);
  server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON));
  return [
    {
      name: "discover(caldav)",
      match: isListing(CAL_HOME_SET),
      run: () => t.discover("caldav"),
      failure: "apple: DAV collection discovery failed",
    },
    {
      name: "discover(carddav)",
      match: isListing(CARD_HOME_SET),
      run: () => t.discover("carddav"),
      failure: "apple: DAV collection discovery failed",
    },
    {
      name: "fetchCtag",
      match: isCtagRead(CAL_HOME),
      run: () => t.fetchCtag(CAL_HOME),
      failure: "apple: ctag probe failed",
    },
    {
      name: "listEtags",
      match: isListing(CARD_BOOK),
      run: () => t.listEtags(CARD_BOOK),
      failure: "apple: etag listing failed",
    },
    {
      name: "multiget(caldav)",
      match: isReport(CAL_HOME, "calendar-multiget"),
      run: () => t.multiget("caldav", CAL_HOME, [ev]),
      failure: "apple: multiget failed",
    },
    {
      name: "multiget(carddav)",
      match: isReport(CARD_BOOK, "addressbook-multiget"),
      run: () => t.multiget("carddav", CARD_BOOK, [card]),
      failure: "apple: multiget failed",
    },
    {
      name: "syncCollection",
      match: isReport(CAL_HOME, "sync-collection"),
      run: () => t.syncCollection(CAL_HOME, from),
      failure: "apple: sync-collection failed",
    },
  ];
}

const CALL_NAMES = [
  "discover(caldav)",
  "discover(carddav)",
  "fetchCtag",
  "listEtags",
  "multiget(caldav)",
  "multiget(carddav)",
  "syncCollection",
];

describe("every call checks its answer", () => {
  for (const name of CALL_NAMES) {
    for (const [what, answer] of NOT_A_MULTISTATUS) {
      it(`${name}: ${what} is an error`, async () => {
        const call = calls().find((c) => c.name === name)!;
        server.answer((r) => (call.match(r) ? answer() : undefined));
        await expect(call.run()).rejects.toThrow(call.failure);
        expect(server.requests.some((r) => call.match(r))).toBe(true); // the bad answer was given
      });
    }

    it(`${name}: a multistatus with no entries is ${name === "syncCollection" ? "'nothing changed'" : "an error"}`, async () => {
      const call = calls().find((c) => c.name === name)!;
      server.answer((r) => (call.match(r) ? EMPTY_MULTISTATUS() : undefined));
      if (name === "syncCollection") {
        // A change report with nothing in it is a real answer; the position is read as on main.
        await expect(call.run()).resolves.toEqual({
          changed: [],
          deletions: [],
          nextToken: server.currentToken(CAL_HOME),
        });
      } else {
        await expect(call.run()).rejects.toThrow(call.failure);
      }
    });
  }
});

// ── The connectors over the wire: a failed answer writes nothing ────────────────────────
//
// On main (commit 2f650ea) the contacts run below removed every contact, and the calendar run wrote
// the work calendar's event with a cursor that moved home past EVT-2, which was then never read.

describe("record: a failed answer writes nothing", () => {
  it("contacts: a server error on the listing fails the run; no contact is removed", async () => {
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
    const second = await runToEnd(conn.sync(ctx("contacts", cursorOf(first))));
    expect(second.records).toEqual([]);
    expect((second.error as Error).message).toBe("apple: etag listing failed");

    // The next good run, from the cursor that was stored, reads the change and removes nothing.
    server.answer(null);
    const third = await drain(conn.sync(ctx("contacts", cursorOf(first))));
    expect(third.map((r) => [r.externalId, r.deleted ?? false])).toEqual([["CARD-1", false]]);
  });

  it("calendar: a failed report fails the run; the next run reads the events from the old position", async () => {
    const conn = new IcloudCalendarConnector(undefined, { now: () => NOW });
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON, "Dentist"));
    const first = await drain(conn.sync(ctx("calendar")));
    expect(first.length).toBeGreaterThan(0);
    const stored = cursorOf(first);

    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON, "Piano lesson"));
    server.put(CAL_WORK, "evt-3.ics", singleEventIcs("EVT-3", SOON, "Standup"));
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? httpError(503) : undefined));
    const second = await runToEnd(conn.sync(ctx("calendar", stored)));
    expect(second.records).toEqual([]);
    expect((second.error as Error).message).toBe("apple: sync-collection failed");

    server.answer(null);
    server.clearLog();
    const third = await drain(conn.sync(ctx("calendar", stored)));
    expect(third.map((r) => r.externalId)).toEqual([
      expect.stringContaining("EVT-2"),
      expect.stringContaining("EVT-3"),
    ]);
    const homeReports = server.lines().filter((l) => l.includes(`REPORT ${CAL_HOME} sync-collection`));
    expect(homeReports).toEqual([expect.stringContaining("token=HwoQ-home-2")]);
  });
});

// ── A list of changes in parts ──────────────────────────────────────────────────────────
//
// RFC 6578 §3.6: a server may cut a change report; each part but the last carries a 507 entry and a
// token to continue from. On main (commit 2f650ea) only the first part was read and the position
// jumped past the rest. Now every part is read before a position is returned.

/** A cut answer with no members: only the 507 mark and, when given, a token. */
function cutAnswer(token: string | null, mark = "/123456789/calendars/home/"): Response {
  const tokenXml = token == null ? "" : `<sync-token>${token}</sync-token>`;
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<multistatus xmlns="DAV:"><response><href>${mark}</href>` +
      `<status>HTTP/1.1 507 Insufficient Storage</status></response>${tokenXml}</multistatus>`,
    { status: 207, headers: { "content-type": "text/xml; charset=UTF-8" } },
  );
}

const reportLines = () => server.lines().filter((l) => l.includes("sync-collection"));

describe("syncCollection: a list of changes in parts", () => {
  it("reads every part, fetches each part's bodies, and returns the last part's position", async () => {
    const from = server.currentToken(CAL_HOME);
    const hrefs = [1, 2, 3, 4, 5].map((i) =>
      server.put(CAL_HOME, `evt-${i}.ics`, singleEventIcs(`EVT-${i}`, SOON)),
    );
    server.cutReportsAt(CAL_HOME, 2);
    server.clearLog();
    const out = await t.syncCollection(CAL_HOME, from);
    expect(out.changed.map((o) => o.href)).toEqual(hrefs);
    expect(out.changed.every((o) => o.body.includes("BEGIN:VEVENT") && o.etag.startsWith('"C='))).toBe(true);
    expect(out.deletions).toEqual([]);
    expect(out.nextToken).toBe(server.currentToken(CAL_HOME));
    expect(reportLines()).toEqual([
      expect.stringContaining(`token=${from}`),
      expect.stringContaining("token=HwoQ-home-3"),
      expect.stringContaining("token=HwoQ-home-5"),
    ]);
    expect(server.lines().filter((l) => l.includes("calendar-multiget"))).toHaveLength(3);
    expect(server.lines().some((l) => l.includes("props=sync-token"))).toBe(false);
  });

  it("a later part replaces what an earlier part said about an href", async () => {
    const h0 = server.put(CAL_HOME, "evt-0.ics", singleEventIcs("EVT-0", SOON));
    const from = server.currentToken(CAL_HOME);
    server.remove(CAL_HOME, "evt-0.ics");
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    const h2 = server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON));
    const h3 = server.put(CAL_HOME, "evt-3.ics", singleEventIcs("EVT-3", SOON));
    server.cutReportsAt(CAL_HOME, 2);
    let reports = 0;
    server.answer((r) => {
      // Part one says EVT-0 is removed and EVT-1 changed. Before part two, EVT-0 comes back, EVT-1
      // is removed and EVT-2 changes again.
      if (isReport(CAL_HOME, "sync-collection")(r) && ++reports === 2) {
        server.put(CAL_HOME, "evt-0.ics", singleEventIcs("EVT-0", SOON, "Back again"));
        server.remove(CAL_HOME, "evt-1.ics");
        server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON, "Piano lesson, moved"));
      }
      return undefined;
    });
    const out = await t.syncCollection(CAL_HOME, from);
    expect(reportLines()).toHaveLength(3);
    expect(out.deletions).toEqual([h1]);
    expect(out.changed.map((o) => o.href).sort()).toEqual([h0, h2, h3].sort());
    expect(out.changed.find((o) => o.href === h0)?.body).toContain("Back again");
    expect(out.changed.find((o) => o.href === h2)?.body).toContain("Piano lesson, moved");
    expect(out.nextToken).toBe(server.currentToken(CAL_HOME));
  });

  it("a later part replaces an earlier one when it names the href in another form", async () => {
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    const escaped = "/123456789/calendars/home/evt%2D1.ics";
    let reports = 0;
    server.answer((r) => {
      if (!isReport(CAL_HOME, "sync-collection")(r)) return undefined;
      reports++;
      const member =
        reports === 1
          ? `<response><href>${h1}</href><propstat><prop><getetag>"C=2@U=evt-1.ics"</getetag></prop>` +
            "<status>HTTP/1.1 200 OK</status></propstat></response>"
          : `<response><href>${escaped}</href><status>HTTP/1.1 404 Not Found</status></response>`;
      const mark =
        reports === 1
          ? "<response><href>/123456789/calendars/home/</href><status>HTTP/1.1 507 Insufficient Storage</status></response>"
          : "";
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>\n<multistatus xmlns="DAV:">${member}${mark}` +
          `<sync-token>HwoQ-home-part${reports}</sync-token></multistatus>`,
        { status: 207, headers: { "content-type": "text/xml; charset=UTF-8" } },
      );
    });
    const out = await t.syncCollection(CAL_HOME, "HwoQ-home-1");
    expect(out.changed).toEqual([]);
    expect(out.deletions).toEqual([escaped]);
    expect(out.nextToken).toBe("HwoQ-home-part2");
  });

  it("a failure in a later part fails the call, and no position is read", async () => {
    const from = server.currentToken(CAL_HOME);
    [1, 2, 3].forEach((i) => server.put(CAL_HOME, `evt-${i}.ics`, singleEventIcs(`EVT-${i}`, SOON)));
    server.cutReportsAt(CAL_HOME, 2);
    let reports = 0;
    server.answer((r) =>
      isReport(CAL_HOME, "sync-collection")(r) && ++reports === 2 ? httpError(503) : undefined,
    );
    server.clearLog();
    await expect(t.syncCollection(CAL_HOME, from)).rejects.toThrow("apple: sync-collection failed");
    expect(server.lines().some((l) => l.includes("props=sync-token"))).toBe(false);
  });

  it("a cut answer with no token to continue from fails the call", async () => {
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? cutAnswer(null) : undefined));
    await expect(t.syncCollection(CAL_HOME, server.currentToken(CAL_HOME))).rejects.toThrow(
      "apple: sync-collection failed",
    );
    expect(reportLines()).toHaveLength(1);
  });

  it("a cut answer whose token did not move fails the call", async () => {
    const from = server.currentToken(CAL_HOME);
    server.answer((r) => (isReport(CAL_HOME, "sync-collection")(r) ? cutAnswer(from) : undefined));
    await expect(t.syncCollection(CAL_HOME, from)).rejects.toThrow("apple: sync-collection failed");
    expect(reportLines()).toHaveLength(1);
  });

  it("a server that sends a token it sent before fails the call", async () => {
    let n = 0;
    server.answer((r) =>
      isReport(CAL_HOME, "sync-collection")(r)
        ? cutAnswer(++n % 2 === 1 ? "HwoQ-loop-a" : "HwoQ-loop-b")
        : undefined,
    );
    await expect(t.syncCollection(CAL_HOME, "HwoQ-home-1")).rejects.toThrow("apple: sync-collection failed");
    // a → b → a: the third answer names a token already asked from.
    expect(reportLines()).toHaveLength(3);
  });

  it("a server that never stops cutting fails the call at the bound", async () => {
    let n = 0;
    server.answer((r) =>
      isReport(CAL_HOME, "sync-collection")(r) ? cutAnswer(`HwoQ-loop-${++n}`) : undefined,
    );
    // The failure says what happened (pull request 2, review finding 4), and nothing is stored.
    await expect(t.syncCollection(CAL_HOME, "HwoQ-home-1")).rejects.toThrow(
      "apple: calendar list of changes too long — one calendar sent more than 200 parts",
    );
    expect(reportLines()).toHaveLength(200);
  });

  it("the 507 mark is the cut in whatever form it names the collection, and never a change", async () => {
    const from = server.currentToken(CAL_HOME);
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    let reports = 0;
    // Part one: only the mark, naming the collection with an escaped letter (not the same string).
    server.answer((r) =>
      isReport(CAL_HOME, "sync-collection")(r) && ++reports === 1
        ? cutAnswer(from.replace(/\d+$/, "0"), "/123456789/calendars/ho%6De/")
        : undefined,
    );
    const out = await t.syncCollection(CAL_HOME, from);
    expect(out.changed.map((o) => o.href)).toEqual([h1]);
    expect(server.lines().some((l) => l.includes("hrefs=/123456789/calendars/ho%6De/"))).toBe(false);
  });

  it("the position is the report's own: a change made while the bodies are fetched is not skipped", async () => {
    const from = server.currentToken(CAL_HOME);
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    const reportPosition = server.currentToken(CAL_HOME);
    server.answer((r) => {
      if (isReport(CAL_HOME, "calendar-multiget")(r) && !r.body.includes("evt-9")) {
        server.put(CAL_HOME, "evt-9.ics", singleEventIcs("EVT-9", SOON, "Booked meanwhile"));
      }
      return undefined;
    });
    const out = await t.syncCollection(CAL_HOME, from);
    expect(out.nextToken).toBe(reportPosition);
    server.answer(null);
    const next = await t.syncCollection(CAL_HOME, out.nextToken);
    expect(next.changed.map((o) => o.href)).toEqual(["/123456789/calendars/home/evt-9.ics"]);
  });
});

// ── Review of pull request 1: findings folded into pull request 2 ────────────────────────
//
// Each test below failed on the code pull request 1 merged, and turns red again under the mutation
// named in pull request 2.

/** Rewrite the fake server's answers for the rest of one test (the answer is made, then changed). */
function rewriteAnswers(fn: (url: string, init: RequestInit | undefined, text: string) => string | null): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    const resp = await server.fetch(input, init);
    const text = await resp.clone().text();
    const out = fn(url, init, text);
    if (out == null) return resp;
    const r = new Response(out, { status: resp.status, headers: resp.headers });
    Object.defineProperty(r, "url", { value: url });
    return r;
  }) as typeof fetch;
}

const trackedHrefs = (cursor: string | undefined, url: string): string[] =>
  Object.keys((JSON.parse(cursor ?? "{}") as { collections: Record<string, { hrefSoids: object }> }).collections[url].hrefSoids);

describe("review of pull request 1", () => {
  it("an event removed while the position was stale is removed: the read from the start is seen as one", async () => {
    const conn = new IcloudCalendarConnector(undefined, { now: () => NOW });
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON));
    const first = await drain(conn.sync(ctx("calendar")));
    const c1 = cursorOf(first);
    const stale = (JSON.parse(c1 as string) as { collections: Record<string, { syncToken: string }> }).collections[CAL_HOME]
      .syncToken;
    server.remove(CAL_HOME, "evt-2.ics");
    server.put(CAL_HOME, "evt-3.ics", singleEventIcs("EVT-3", SOON));
    // The server no longer accepts the stored position.
    server.answer((r) =>
      isReport(CAL_HOME, "sync-collection")(r) && r.body.includes(`>${stale}<`) ? invalidSyncToken() : undefined,
    );
    const second = await drain(conn.sync(ctx("calendar", c1)));
    expect(second.filter((r) => r.deleted).map((r) => String(r.externalId))).toEqual([
      expect.stringContaining("EVT-2"),
    ]);
    expect(second.some((r) => !r.deleted && String(r.externalId).includes("EVT-3"))).toBe(true);
    expect(trackedHrefs(cursorOf(second), CAL_HOME).sort()).toEqual(
      [h1, "/123456789/calendars/home/evt-3.ics"].sort(),
    );
  });

  it("dav-core marks a read from the start, and lists every member it named", async () => {
    const h1 = server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    const out = await t.syncCollection(CAL_HOME, "HwoQ-home-expired");
    expect(out.fullRead).toBe(true);
    expect(out.members).toEqual([h1]);
    const incremental = await t.syncCollection(CAL_HOME, out.nextToken);
    expect(incremental.fullRead).toBeUndefined();
  });

  it("a change made while the bodies are fetched is read on the next poll, not skipped by the tag gate", async () => {
    const conn = new IcloudCalendarConnector(undefined, { now: () => NOW });
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    const c1 = cursorOf(await drain(conn.sync(ctx("calendar"))));
    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON));
    let booked = false;
    server.answer((r) => {
      if (!booked && isReport(CAL_HOME, "calendar-multiget")(r) && r.body.includes("evt-2")) {
        booked = true;
        server.put(CAL_HOME, "evt-9.ics", singleEventIcs("EVT-9", SOON, "Booked meanwhile"));
      }
      return undefined;
    });
    const second = await drain(conn.sync(ctx("calendar", c1)));
    expect(second.some((r) => String(r.externalId).includes("EVT-9"))).toBe(false);
    server.answer(null);
    const third = await drain(conn.sync(ctx("calendar", cursorOf(second) ?? c1)));
    expect(third.map((r) => String(r.externalId))).toEqual([expect.stringContaining("EVT-9")]);
  });

  for (const line of ["HTTP/1.1 507", "HTTP/1.1 507 "]) {
    it(`a 507 status line with no reason phrase is a cut (${JSON.stringify(line)})`, async () => {
      const from = server.currentToken(CAL_HOME);
      const hrefs = [1, 2, 3, 4, 5].map((i) => server.put(CAL_HOME, `evt-${i}.ics`, singleEventIcs(`EVT-${i}`, SOON)));
      server.cutReportsAt(CAL_HOME, 2);
      rewriteAnswers((_u, init, text) =>
        String(init?.body ?? "").includes("sync-collection") ? text.replace("HTTP/1.1 507 Insufficient Storage", line) : null,
      );
      server.clearLog();
      const out = await t.syncCollection(CAL_HOME, from);
      expect(out.changed.map((o) => o.href)).toEqual(hrefs);
      expect(out.nextToken).toBe(server.currentToken(CAL_HOME));
      expect(reportLines()).toHaveLength(3);
    });
  }

  it("a 403 on one entry of a change report is not a removal: the event stays", async () => {
    const conn = new IcloudCalendarConnector(undefined, { now: () => NOW });
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON));
    server.put(CAL_HOME, "evt-2.ics", singleEventIcs("EVT-2", SOON));
    const c1 = cursorOf(await drain(conn.sync(ctx("calendar"))));
    server.put(CAL_HOME, "evt-1.ics", singleEventIcs("EVT-1", SOON, "moved"));
    rewriteAnswers((_u, init, text) =>
      String(init?.body ?? "").includes("sync-collection")
        ? text.replace(
            /<response><href>([^<]*evt-1\.ics)<\/href><propstat>.*?<\/propstat><\/response>/,
            "<response><href>$1</href><status>HTTP/1.1 403 Forbidden</status></response>",
          )
        : null,
    );
    const second = await runToEnd(conn.sync(ctx("calendar", c1)));
    expect(second.error).toBeNull();
    expect(second.records.filter((r) => r.deleted)).toEqual([]);
  });

  it("a 403 on one member of a contacts listing is not a removal: the contact stays", async () => {
    const conn = new IcloudContactsConnector();
    server.put(CARD_BOOK, "card-1.vcf", fullVcard("CARD-1"));
    server.put(CARD_BOOK, "card-2.vcf", fullVcard("CARD-2"));
    const first = await drain(conn.sync(ctx("contacts")));
    server.put(CARD_BOOK, "card-3.vcf", fullVcard("CARD-3"));
    rewriteAnswers((url, init, text) =>
      url === CARD_BOOK && init?.method === "PROPFIND" && new Headers(init?.headers).get("depth") === "1"
        ? text.replace(
            /(<response><href>[^<]*card-2\.vcf<\/href><propstat><prop>.*?<\/prop><status>)HTTP\/1\.1 200 OK/,
            "$1HTTP/1.1 403 Forbidden",
          )
        : null,
    );
    const second = await drain(conn.sync(ctx("contacts", cursorOf(first))));
    expect(second.filter((r) => r.deleted)).toEqual([]);
    expect(second.map((r) => String(r.externalId))).toEqual(["CARD-3"]);
    // The member is still tracked, so a later good listing does not read it as new.
    const book = (JSON.parse(cursorOf(second) as string) as { books: Record<string, { hrefEtags: object }> }).books[CARD_BOOK];
    expect(Object.keys(book.hrefEtags).some((h) => h.endsWith("card-2.vcf"))).toBe(true);
  });
});
