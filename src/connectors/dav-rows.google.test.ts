// The rows a Google account's calendars and contacts give an agent, through the REAL calendar and
// contacts connectors, the REAL Google transport and the REAL tsdav, against the fake Google server
// (dav-core.google.fixtures.ts). Only the server is fake. Every test asserts what an agent would read
// (the Store below), never only what was sent. What this file proves:
//   - ONE ID, MANY COPIES: an event that any calendar of the account still serves is not removed; the
//     row shows one copy and keeps it while that copy exists; when that copy goes, the row takes the
//     other copy's values as a change (never a removal and an appearance); after a restart too; with
//     repeating events and the window re-read; from a cursor that records no copy;
//   - HREF FORMS: one key per href ("%40" or "@", relative or absolute, any trailing slash) in every
//     store and every lookup, a cursor that stored other forms included;
//   - AN ENTRY NOT READ (dav-unread.ts): a changed body that was asked for and did not come back is
//     read later, never skipped, and counted until then (ctx.unreadable); the run is a success;
//   - one entry's status in a multiget is that entry's alone; numbers are read as text; a refused
//     position is not stored back; an empty full read removes only what a second request agrees on;
//     a removal whose run was not saved is written again.

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { IcloudContactsConnector } from "./icloud-contacts.js";
import { googleDavTransportFactory } from "./dav-core.js";
import { GOOGLE_NAMES } from "./gmail-account.js";
import {
  fakeGoogle,
  googleOnceTokyo,
  googleWeeklyBerlin,
  googleVcard,
  GOOGLE_ADDRESS,
  GOOGLE_APP_PASSWORD,
  CAL_MAIN,
  CAL_TEAM,
  BOOK_DEFAULT,
  type FakeGoogle,
} from "./dav-core.google.fixtures.js";
import type { RawRecord, SyncContext } from "./types.js";

// tsdav binds the global fetch at import. Replace it BEFORE any import runs, so a path that skipped
// the fake server hits this trap instead of a real one.
const trap = vi.hoisted(() => {
  const real = globalThis.fetch;
  const blocked = (async () => {
    throw new Error("test: a request bypassed the fake server");
  }) as typeof fetch;
  globalThis.fetch = blocked;
  return { real, blocked };
});

const NOW = Date.UTC(2026, 4, 25, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const ENC = encodeURIComponent(GOOGLE_ADDRESS);
let server: FakeGoogle;

beforeEach(() => {
  server = fakeGoogle();
  globalThis.fetch = server.fetch;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  globalThis.fetch = trap.blocked;
  vi.restoreAllMocks();
});
afterAll(() => {
  globalThis.fetch = trap.real;
});

let clock = NOW;
const calendar = () => new IcloudCalendarConnector(googleDavTransportFactory, { names: GOOGLE_NAMES, now: () => clock });
const contacts = () => new IcloudContactsConnector(googleDavTransportFactory, { names: GOOGLE_NAMES, now: () => clock });
const ctxFor = (sector: string, cursor?: string): SyncContext => ({
  userId: "u1",
  connectionId: `c-${sector}`,
  secretRef: "ref",
  secret: GOOGLE_APP_PASSWORD,
  username: GOOGLE_ADDRESS,
  sector,
  cursor,
});
beforeEach(() => {
  clock = NOW;
});

/** What an agent reads: id → "summary|owner_response@start" (or a contact's name), and the cursor the runner saved. */
class Store {
  rows = new Map<string, string>();
  cursor: string | undefined;
  /** The last run's records, what it said it could not finish, and how many entries it could not read. */
  last: RawRecord[] = [];
  unfinished: string | undefined;
  unreadable: number | undefined;
  constructor(
    private readonly sector: "calendar" | "contacts",
    public conn: IcloudCalendarConnector | IcloudContactsConnector,
  ) {}
  async poll(): Promise<RawRecord[]> {
    const ctx = ctxFor(this.sector, this.cursor);
    const out: RawRecord[] = [];
    for await (const r of this.conn.sync(ctx)) out.push(r);
    this.land(out);
    this.unfinished = ctx.unfinished;
    this.unreadable = ctx.unreadable;
    return out;
  }
  /** A run whose records reached the runner, which then failed: nothing lands, the cursor stays. */
  async pollThatFails(): Promise<RawRecord[]> {
    const out: RawRecord[] = [];
    for await (const r of this.conn.sync(ctxFor(this.sector, this.cursor))) out.push(r);
    return out;
  }
  land(rs: RawRecord[]) {
    this.last = rs;
    for (const r of rs) {
      if (r.deleted) this.rows.delete(r.externalId);
      else {
        const raw = r.raw as { summary?: string; owner_response?: string; starts_at?: string; display_name?: string };
        this.rows.set(
          r.externalId,
          raw.display_name ?? `${raw.summary}|${raw.owner_response ?? ""}@${raw.starts_at ?? ""}`,
        );
      }
    }
    if (rs.length > 0) this.cursor = rs[rs.length - 1].cursor ?? this.cursor;
  }
  ids(prefix = "") {
    return [...this.rows.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  tracked(url = CAL_MAIN): Record<string, string[]> {
    return JSON.parse(this.cursor as string).collections[url].hrefSoids;
  }
}
const cal = () => new Store("calendar", calendar());
const book = () => new Store("contacts", contacts());
const written = (rs: RawRecord[], prefix: string) =>
  rs.filter((r) => r.externalId.startsWith(prefix)).map((r) => `${r.deleted ? "-" : "+"}${r.externalId}`);

/** Rewrite the text of answers whose request matches `pick` (server-side forms the fake does not write). */
function rewrite(pick: (body: string, url: string, init?: RequestInit) => boolean, fn: (text: string) => string) {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    const resp = await inner(input, init);
    if (!pick(String(init?.body ?? ""), url, init)) return resp;
    const text = fn(await resp.text());
    const r = new Response(text, { status: resp.status, headers: resp.headers });
    Object.defineProperty(r, "url", { value: url });
    return r;
  }) as typeof fetch;
}
const restore = () => {
  globalThis.fetch = server.fetch;
};
const isReport = (b: string) => b.includes("sync-collection");
const isMultiget = (b: string) => b.includes("calendar-multiget") || b.includes("addressbook-multiget");
const refusal = () =>
  new Response(`<?xml version="1.0"?><D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>`, {
    status: 403,
    headers: { "content-type": "text/xml" },
  });
/** One entry of an answer, by the file name its href ends with. */
const entryOf = (name: string) =>
  new RegExp(`<D:response><D:href>([^<]*${name.replace(".", "\\.")})</D:href>[\\s\\S]*?</D:response>`);
const statusEntry = (status: string) => `<D:response><D:href>$1</D:href><D:status>HTTP/1.1 ${status}</D:status></D:response>`;

// ── ONE ID, MANY COPIES ───────────────────────────────────────────────────────────────────

describe("one event in two calendars of the account (one UID)", () => {
  // The calendar whose address sorts first shows its copy: MAIN (".../pat.quill%40...") before TEAM.
  const twoCopies = () => {
    server.put(CAL_MAIN, "standup.ics", googleOnceTokyo("shared-1", "Standup"));
    server.put(CAL_TEAM, "standup.ics", googleOnceTokyo("shared-1", "Standup (team copy)"));
  };

  it("is one row, written once, showing the copy of the calendar that sorts first", async () => {
    twoCopies();
    const s = cal();
    const r1 = await s.poll();
    expect(written(r1, "shared-1")).toEqual(["+shared-1"]);
    expect(s.rows.get("shared-1")).toMatch(/^Standup\|/);
  });

  it("removed from the calendar whose copy is shown: the row stays and takes the other copy's values as a change", async () => {
    twoCopies();
    const s = cal();
    await s.poll();
    server.remove(CAL_MAIN, "standup.ics");
    const r2 = await s.poll();
    // A change, not a removal and an appearance (the record of changes would report both).
    expect(written(r2, "shared-1")).toEqual(["+shared-1"]);
    expect(s.rows.get("shared-1")).toMatch(/^Standup \(team copy\)\|/);
    for (let i = 0; i < 3; i++) expect(written(await s.poll(), "shared-1")).toEqual([]);
    expect(s.rows.get("shared-1")).toMatch(/^Standup \(team copy\)\|/);
    // Then removed from the other calendar as well: now it is gone.
    server.remove(CAL_TEAM, "standup.ics");
    expect(written(await s.poll(), "shared-1")).toEqual(["-shared-1"]);
    expect(s.rows.has("shared-1")).toBe(false);
  });

  it("removed from the calendar whose copy is not shown: nothing is written", async () => {
    twoCopies();
    const s = cal();
    await s.poll();
    server.remove(CAL_TEAM, "standup.ics");
    expect(written(await s.poll(), "shared-1")).toEqual([]);
    expect(s.rows.get("shared-1")).toMatch(/^Standup\|/);
  });

  it("never flaps: a change to the copy not shown is not written, a change to the shown one is, across polls and a restart", async () => {
    // The two copies differ in the person's own answer to the invitation.
    const main = googleWeeklyBerlin("weekly-1");
    const team = main.replace("PARTSTAT=TENTATIVE:mailto", "PARTSTAT=ACCEPTED:mailto");
    server.put(CAL_MAIN, "w.ics", main);
    server.put(CAL_TEAM, "w.ics", team);
    const s = cal();
    await s.poll();
    const shown = new Map(s.rows);
    expect(shown.size).toBe(4);
    expect([...shown.values()].every((v) => v.includes("|tentative@"))).toBe(true);

    server.put(CAL_TEAM, "w.ics", team.replace("PARTSTAT=ACCEPTED:mailto", "PARTSTAT=DECLINED:mailto"));
    expect(written(await s.poll(), "weekly-1")).toEqual([]);
    for (let i = 0; i < 2; i++) expect(written(await s.poll(), "weekly-1")).toEqual([]);
    // A restart: a new process with only the saved cursor decides the same.
    s.conn = calendar();
    expect(written(await s.poll(), "weekly-1")).toEqual([]);
    expect(s.rows).toEqual(shown);
    // The shown copy changes: that is written, as changes.
    server.put(CAL_MAIN, "w.ics", main.replace("SUMMARY:Planning", "SUMMARY:Planning (new room)"));
    const changed = await s.poll();
    expect(written(changed, "weekly-1").sort()).toEqual([...shown.keys()].map((id) => `+${id}`).sort());
    expect([...s.rows.values()].every((v) => v.startsWith("Planning (new room)|tentative@"))).toBe(true);
  });

  it("a repeating event, through the window re-read: removed from the shown calendar, every occurrence stays and takes the other copy's values", async () => {
    // Open-ended, so the window re-read (ADR 0041) reads both copies again as weeks pass.
    const main = googleWeeklyBerlin("weekly-1").replace(";COUNT=4", "");
    server.put(CAL_MAIN, "w.ics", main);
    server.put(CAL_TEAM, "w.ics", main.replace("PARTSTAT=TENTATIVE:mailto", "PARTSTAT=ACCEPTED:mailto"));
    const s = cal();
    await s.poll();
    const first = s.ids("weekly-1::");
    expect(first.length).toBeGreaterThan(50);
    // Two weeks later both copies are due: the occurrences that entered the window are
    // written once, from the copy shown, and nothing else is written.
    clock = NOW + 15 * DAY;
    const reread = await s.poll();
    expect(reread.filter((r) => r.deleted)).toEqual([]);
    const entered = written(reread, "weekly-1");
    expect(entered.length).toBeGreaterThan(0);
    expect(new Set(entered).size).toBe(entered.length);
    expect(s.ids("weekly-1::").every((id) => s.rows.get(id)?.includes("|tentative@"))).toBe(true);
    const ids = s.ids("weekly-1::");

    server.remove(CAL_MAIN, "w.ics");
    const moved = await s.poll();
    expect(moved.filter((r) => r.deleted)).toEqual([]);
    expect(s.ids("weekly-1::")).toEqual(ids);
    expect(ids.every((id) => s.rows.get(id)?.includes("|accepted@"))).toBe(true);
    // And the re-read goes on from the copy that is left.
    clock = NOW + 30 * DAY;
    const later = await s.poll();
    expect(later.filter((r) => r.deleted)).toEqual([]);
    expect(written(later, "weekly-1").length).toBeGreaterThan(0);
    expect(s.ids("weekly-1::").every((id) => s.rows.get(id)?.includes("|accepted@"))).toBe(true);
  });

  it("an occurrence the shown copy keeps as history is not removed when the other copy goes", async () => {
    const main = googleWeeklyBerlin("weekly-1").replace(";COUNT=4", "");
    server.put(CAL_MAIN, "w.ics", main);
    server.put(CAL_TEAM, "w.ics", main.replace("PARTSTAT=TENTATIVE:mailto", "PARTSTAT=ACCEPTED:mailto"));
    const s = cal();
    await s.poll();
    const firstWeek = "weekly-1::20260601T093000";
    expect(s.rows.has(firstWeek)).toBe(true);
    // Months later the shown copy changes and is read again: its first week is behind the window, so
    // that row stays as history and MAIN no longer tracks it. TEAM's copy cannot be read just then,
    // so TEAM still tracks that week.
    clock = NOW + 100 * DAY;
    server.put(CAL_MAIN, "w.ics", main.replace("SUMMARY:Planning", "SUMMARY:Planning (new room)"));
    server.answer((r) => (r.method === "REPORT" && r.url.startsWith(CAL_TEAM) ? new Response("", { status: 503 }) : undefined));
    await s.poll();
    server.answer(null);
    expect(s.tracked(CAL_MAIN)[`/calendar/dav/${ENC}/events/w.ics`]).not.toContain(firstWeek);
    expect(Object.values(s.tracked(CAL_TEAM))[0]).toContain(firstWeek);
    // TEAM's copy goes: the first week is still MAIN's history, so its row stays.
    server.remove(CAL_TEAM, "w.ics");
    const r = await s.poll();
    expect(r.filter((x) => x.deleted)).toEqual([]);
    expect(s.rows.has(firstWeek)).toBe(true);
  });

  it("a copy added later does not replace the one shown, even from a calendar that sorts first; the decision holds in a run that writes nothing and after a restart", async () => {
    server.put(CAL_TEAM, "standup.ics", googleOnceTokyo("shared-1", "Standup (team copy)"));
    const s = cal();
    await s.poll();
    expect(s.rows.get("shared-1")).toMatch(/^Standup \(team copy\)\|/);
    server.put(CAL_MAIN, "standup.ics", googleOnceTokyo("shared-1", "Standup"));
    expect(written(await s.poll(), "shared-1")).toEqual([]); // writes nothing: the cursor is not saved
    expect(written(await s.poll(), "shared-1")).toEqual([]); // the same process remembers
    s.conn = calendar();
    expect(written(await s.poll(), "shared-1")).toEqual([]); // a restart reads it again and decides the same
    expect(s.rows.get("shared-1")).toMatch(/^Standup \(team copy\)\|/);
    // The shown copy goes: the row takes MAIN's values, as a change.
    server.remove(CAL_TEAM, "standup.ics");
    expect(written(await s.poll(), "shared-1")).toEqual(["+shared-1"]);
    expect(s.rows.get("shared-1")).toMatch(/^Standup\|/);
  });

  it("in the same process, a change to the copy not shown, after a run that wrote nothing, is not written", async () => {
    server.put(CAL_TEAM, "standup.ics", googleOnceTokyo("shared-1", "Standup (team copy)"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "standup.ics", googleOnceTokyo("shared-1", "Standup"));
    expect(written(await s.poll(), "shared-1")).toEqual([]); // nothing written: the cursor stays, the process remembers
    server.put(CAL_MAIN, "standup.ics", googleOnceTokyo("shared-1", "Standup (moved)"));
    expect(written(await s.poll(), "shared-1")).toEqual([]);
    expect(s.rows.get("shared-1")).toMatch(/^Standup \(team copy\)\|/);
  });

  it("a cursor that records no copy (as the build on main writes) still keeps the row when one copy goes", async () => {
    twoCopies();
    const s = cal();
    await s.poll();
    const c = JSON.parse(s.cursor as string);
    delete c.owners;
    s.cursor = JSON.stringify(c);
    s.conn = calendar();
    server.remove(CAL_TEAM, "standup.ics");
    const r = await s.poll();
    expect(written(r, "shared-1")).not.toContain("-shared-1");
    expect(s.rows.has("shared-1")).toBe(true);
    server.remove(CAL_MAIN, "standup.ics");
    expect(written(await s.poll(), "shared-1")).toEqual(["-shared-1"]);
  });
});

// ── HREF FORMS ────────────────────────────────────────────────────────────────────────────

describe("one key per href, whatever form the server writes", () => {
  for (const [name, to] of [
    ["@ for %40", (t: string) => t.replace(new RegExp(ENC, "g"), GOOGLE_ADDRESS)],
    ["an absolute URL", (t: string) => t.replace(/<D:href>\/calendar/g, "<D:href>https://www.google.com/calendar")],
    ["a trailing slash", (t: string) => t.replace(/a\.ics<\/D:href>/g, "a.ics/</D:href>")],
  ] as const) {
    it(`a removal written with ${name} removes the row`, async () => {
      server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
      const s = cal();
      await s.poll();
      server.remove(CAL_MAIN, "a.ics");
      rewrite((b) => isReport(b), to);
      expect(written(await s.poll(), "a-1")).toEqual(["-a-1"]);
      restore();
      expect(s.rows.has("a-1")).toBe(false);
      expect(s.tracked()).toEqual({});
    });
  }

  it("a multiget that answers absolute once and relative later tracks the event once, and a rule that shrinks removes the rows it lost", async () => {
    server.put(CAL_MAIN, "w.ics", googleWeeklyBerlin("weekly-1"));
    const s = cal();
    rewrite((b) => isMultiget(b), (t) => t.replace(/<D:href>\/calendar/g, "<D:href>https://www.google.com/calendar"));
    await s.poll();
    restore();
    expect(s.ids("weekly-1::")).toHaveLength(4);
    server.put(CAL_MAIN, "w.ics", googleWeeklyBerlin("weekly-1").replace("COUNT=4", "COUNT=2"));
    await s.poll();
    expect(s.ids("weekly-1::")).toHaveLength(2);
    expect(Object.keys(s.tracked())).toHaveLength(1);
  });

  it("a full read after a refused position, in the @ form and with a 403 entry, removes nothing the server lists and tracks each event once", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "w.ics", googleWeeklyBerlin("weekly-1"));
    server.put(CAL_MAIN, "f.ics", googleOnceTokyo("f-1", "Refused later"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "n.ics", googleOnceTokyo("n-1", "New"));
    const stored = JSON.parse(s.cursor as string).collections[CAL_MAIN].syncToken as string;
    server.answer((r) => (r.method === "REPORT" && isReport(r.body) && r.body.includes(stored) ? refusal() : undefined));
    rewrite(
      (b) => (isReport(b) && !b.includes(stored)) || isMultiget(b),
      (t) => {
        const at = t.replace(new RegExp(ENC, "g"), GOOGLE_ADDRESS);
        return at.includes("sync-token") ? at.replace(entryOf("f.ics"), statusEntry("403 Forbidden")) : at;
      },
    );
    const r2 = await s.poll();
    restore();
    server.answer(null);
    expect(r2.filter((r) => r.deleted)).toEqual([]);
    expect(s.ids()).toEqual(["a-1", "f-1", "n-1", ...s.ids("weekly-1::")].sort());
    expect(Object.keys(s.tracked())).toHaveLength(4);
    // The refused entry is owed a read and counted; the run is a success for the rest.
    expect(s.unreadable).toBe(1);
    expect(s.unfinished).toBeUndefined();
  });

  it("the collection's own entry in a report, written with @, is not read as an event", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    rewrite(
      (b, url) => isReport(b) && url === CAL_MAIN,
      (t) =>
        t.replace(
          "<D:sync-token>",
          `<D:response><D:href>/calendar/dav/${GOOGLE_ADDRESS}/events/</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop><D:getetag>"9"</D:getetag></D:prop></D:propstat></D:response><D:sync-token>`,
        ),
    );
    const s = cal();
    await s.poll();
    expect(s.ids()).toEqual(["a-1"]);
    expect(Object.keys(s.tracked())).toHaveLength(1);
    // Never asked for as if it were an event, in any form.
    expect(server.requests.filter((r) => isMultiget(r.body) && /\/events\/?<\/[a-z]+:href>/i.test(r.body))).toEqual([]);
    expect(s.unfinished).toBeUndefined();
  });

  it("the address book's own entry in a listing, written with @ and an etag, is not read as a contact", async () => {
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));
    rewrite(
      (_b, url, init) => init?.method === "PROPFIND" && new Headers(init?.headers).get("depth") === "1" && url === BOOK_DEFAULT,
      (t) =>
        t.replace(
          /<D:response><D:href>(\/carddav\/v1\/principals\/)[^<]*?(\/lists\/default\/)<\/D:href>[\s\S]*?<\/D:response>/,
          `<D:response><D:href>$1${GOOGLE_ADDRESS}$2</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop><D:getetag>"77"</D:getetag></D:prop></D:propstat></D:response>`,
        ),
    );
    const s = book();
    await s.poll();
    expect(s.ids()).toEqual(["robin-1"]);
    // Never asked for as if it were a card, in any form.
    expect(server.requests.filter((r) => isMultiget(r.body) && /\/lists\/default\/?<\/[a-z]+:href>/i.test(r.body))).toEqual([]);
    expect(s.unfinished).toBeUndefined();
  });

  it("contacts: a multiget that names the card in another form is matched to what was asked", async () => {
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));
    rewrite((b) => isMultiget(b), (t) => t.replace(new RegExp(ENC, "g"), GOOGLE_ADDRESS));
    const s = book();
    await s.poll();
    restore();
    expect(s.ids()).toEqual(["robin-1"]);
    expect(s.unfinished).toBeUndefined();
  });

  it("contacts: a listing that names the cards in another form than the cursor changes nothing", async () => {
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));
    const s = book();
    await s.poll();
    const c = JSON.parse(s.cursor!);
    for (const b of Object.values(c.books)) (b as { ctag: string | null }).ctag = null;
    s.cursor = JSON.stringify(c);
    rewrite(
      (_b, url, init) => init?.method === "PROPFIND" && new Headers(init?.headers).get("depth") === "1" && url === BOOK_DEFAULT,
      (t) => t.replace(new RegExp(ENC, "g"), GOOGLE_ADDRESS),
    );
    expect(await s.poll()).toEqual([]);
    restore();
  });

  it("a calendar cursor that stored hrefs in another form is read as it is: nothing re-read, removed or re-named", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "w.ics", googleWeeklyBerlin("weekly-1"));
    const s = cal();
    await s.poll();
    // The cursor a build that keyed by the raw href would have written from "@" answers.
    s.cursor = s.cursor!.replace(new RegExp(ENC, "g"), GOOGLE_ADDRESS);
    expect(s.cursor).toContain(`/calendar/dav/${GOOGLE_ADDRESS}/events/a.ics`);
    s.conn = calendar();
    const before = server.requests.length;
    expect(await s.poll()).toEqual([]);
    expect(server.requests.slice(before).filter((r) => isMultiget(r.body))).toEqual([]);
    // A later removal in the server's own form finds the row.
    server.remove(CAL_MAIN, "a.ics");
    expect(written(await s.poll(), "a-1")).toEqual(["-a-1"]);
    expect(Object.keys(s.tracked()).sort()).toEqual([`/calendar/dav/${ENC}/events/w.ics`]);
  });

  it("a contacts cursor that stored hrefs in another form is read as it is: nothing re-read or removed", async () => {
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));
    const s = book();
    await s.poll();
    // The "@" form everywhere, and no ctag, so that the book is listed and compared.
    const c = JSON.parse(s.cursor!.replace(new RegExp(ENC, "g"), GOOGLE_ADDRESS));
    for (const b of Object.values(c.books)) (b as { ctag: string | null }).ctag = null;
    s.cursor = JSON.stringify(c);
    expect(s.cursor).toContain(GOOGLE_ADDRESS);
    const before = server.requests.length;
    expect(await s.poll()).toEqual([]);
    expect(server.requests.slice(before).filter((r) => isMultiget(r.body))).toEqual([]);
    server.remove(BOOK_DEFAULT, "r.vcf");
    expect(written(await s.poll(), "robin-1")).toEqual(["-robin-1"]);
  });
});

// ── A CHANGE NOT READ ─────────────────────────────────────────────────────────────────────

describe("a changed body that was asked for and did not come back", () => {
  for (const [name, fn] of [
    ["left out of the multiget answer", (t: string) => t.replace(entryOf("b.ics"), "")],
    ["a 500 on its own entry", (t: string) => t.replace(entryOf("b.ics"), statusEntry("500 Internal Server Error"))],
  ] as const) {
    it(`${name}: is read on the next poll, and the run that missed it counts it`, async () => {
      server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
      const s = cal();
      await s.poll();
      server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "New booking"));
      server.put(CAL_MAIN, "c.ics", googleOnceTokyo("c-1", "Other"));
      rewrite((b) => isMultiget(b), fn);
      await s.poll();
      restore();
      expect(s.ids()).toEqual(["a-1", "c-1"]);
      expect(s.unreadable).toBe(1);
      expect(s.unfinished).toBeUndefined();
      await s.poll();
      expect(s.ids()).toEqual(["a-1", "b-1", "c-1"]);
      expect(s.unreadable).toBe(0);
      expect(s.unfinished).toBeUndefined();
    });
  }

  it("an event on the owed list is asked for on the next poll, even from a cursor that carries no due date for it", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "New booking"));
    server.put(CAL_MAIN, "c.ics", googleOnceTokyo("c-1", "Other"));
    rewrite((b) => isMultiget(b), (t) => t.replace(entryOf("b.ics"), ""));
    await s.poll();
    restore();
    const c = JSON.parse(s.cursor as string);
    const col = c.collections[CAL_MAIN];
    const key = `/calendar/dav/${ENC}/events/b.ics`;
    expect(col.owed).toEqual([key]);
    delete col.rereadAt[key];
    s.cursor = JSON.stringify(c);
    s.conn = calendar();
    await s.poll();
    expect(s.ids()).toEqual(["a-1", "b-1", "c-1"]);
    expect(s.unfinished).toBeUndefined();
  });

  it("a change to a known event that fails again and again keeps its old row, is asked for on the next polls, then once a day, and is counted; other changes keep coming", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner MOVED"));
    rewrite((b) => isMultiget(b), (t) => t.replace(entryOf("a.ics"), statusEntry("503 Service Unavailable")));
    const asked = () => server.requests.filter((r) => isMultiget(r.body) && r.body.includes("a.ics")).length;
    await s.poll(); // the report's read: not back
    await s.poll(); // the next polls ask again: not back…
    await s.poll(); // …then once a day
    const n = asked();
    for (let i = 0; i < 3; i++) {
      await s.poll();
      expect(s.unreadable).toBe(1);
      expect(s.unfinished).toBeUndefined();
    }
    expect(asked()).toBe(n);
    expect(s.rows.get("a-1")).toMatch(/^Dinner\|/);
    server.put(CAL_MAIN, "z.ics", googleOnceTokyo("z-1", "Another booking"));
    await s.poll();
    expect(s.rows.has("z-1")).toBe(true);
    clock = NOW + DAY + 1;
    restore();
    await s.poll();
    expect(asked()).toBe(n + 1);
    expect(s.rows.get("a-1")).toMatch(/^Dinner MOVED\|/);
    expect(s.unreadable).toBe(0);
  });

  it("a 403 on one entry of the report: the event is read on the next poll, and is counted until then", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner MOVED"));
    rewrite((b) => isReport(b), (t) => t.replace(entryOf("a.ics"), statusEntry("403 Forbidden")));
    await s.poll();
    restore();
    expect(s.unreadable).toBe(1);
    expect(s.unfinished).toBeUndefined();
    await s.poll();
    expect(s.rows.get("a-1")).toMatch(/^Dinner MOVED\|/);
    expect(s.unreadable).toBe(0);
  });

  it("contacts: a card left out of the multiget is asked for on the next poll, and is counted until then", async () => {
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));
    const s = book();
    await s.poll();
    server.put(BOOK_DEFAULT, "k.vcf", googleVcard("kim-1", "Kim", "Lee"));
    server.put(BOOK_DEFAULT, "j.vcf", googleVcard("jo-1", "Jo", "Park"));
    rewrite((b) => isMultiget(b), (t) => t.replace(entryOf("k.vcf"), ""));
    await s.poll();
    restore();
    expect(s.ids()).toEqual(["jo-1", "robin-1"]);
    expect(s.unreadable).toBe(1);
    expect(s.unfinished).toBeUndefined();
    await s.poll();
    expect(s.ids()).toEqual(["jo-1", "kim-1", "robin-1"]);
    expect(s.unreadable).toBe(0);
  });
});

// ── The rule for an entry not read (dav-unread.ts): the bound, the line, a new version ──────────

describe("an entry that is never read: given up after a week, a broken run still fails", () => {
  const fiveHundred = (names: string[]) => (t: string) =>
    names.reduce((acc, n) => acc.replace(entryOf(n), statusEntry("500 Internal Server Error")), t);

  // MUTATION: count entries that were already failing towards the line, or drop the line → red.
  it("a change report whose bodies come back short by five or more, and a quarter or more, fails the run; four do not", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    const names = ["b", "c", "d", "e", "f", "g", "h"].map((x) => `${x}.ics`);
    for (const n of names) server.put(CAL_MAIN, n, googleOnceTokyo(`${n[0]}-1`, "Booking"));
    rewrite((b) => isMultiget(b), fiveHundred(names.slice(0, 5)));
    await expect(s.poll()).rejects.toThrow(/did not return 5 of the 7 events/);
    restore();
    // Nothing was written and the position did not move: the next poll reads all seven.
    expect(s.ids()).toEqual(["a-1"]);
    await s.poll();
    expect(s.ids()).toEqual(["a-1", "b-1", "c-1", "d-1", "e-1", "f-1", "g-1", "h-1"]);

    // Four bad entries out of many are a few bad entries: the run is a success, and counts them.
    const more = ["i", "j", "k", "l", "m"].map((x) => `${x}.ics`);
    for (const n of more) server.put(CAL_MAIN, n, googleOnceTokyo(`${n[0]}-1`, "Booking"));
    rewrite((b) => isMultiget(b), fiveHundred(more.slice(0, 4)));
    await s.poll();
    restore();
    expect(s.unreadable).toBe(4);
    expect(s.ids()).toContain("m-1");
  });

  it("contacts: the same line", async () => {
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));
    const s = book();
    await s.poll();
    const names = ["k", "l", "m", "n", "o"].map((x) => `${x}.vcf`);
    for (const n of names) server.put(BOOK_DEFAULT, n, googleVcard(`${n[0]}-1`, n[0].toUpperCase(), "Moss"));
    rewrite((b) => isMultiget(b), fiveHundred(names));
    await expect(s.poll()).rejects.toThrow(/did not return 5 of the 5 cards/);
    restore();
    await s.poll();
    expect(s.ids()).toEqual(["k-1", "l-1", "m-1", "n-1", "o-1", "robin-1"]);
  });

  // Contacts keeps what a run that wrote nothing decided, until a saved cursor carries it: without
  // that, a card failing in quiet runs starts its tries afresh every poll and is never given up.
  // MUTATION: drop the contacts memory → red.
  it("contacts: a card that fails in runs that write nothing is still given up a week after its first failure", async () => {
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));
    const s = book();
    await s.poll();
    server.put(BOOK_DEFAULT, "k.vcf", googleVcard("kim-1", "Kim", "Lee"));
    rewrite((b) => isMultiget(b), fiveHundred(["k.vcf"]));
    const asked = () => server.requests.filter((q) => isMultiget(q.body) && q.body.includes("k.vcf")).length;
    expect(await s.poll()).toEqual([]); // nothing written: the runner saves no cursor
    expect(s.unreadable).toBe(1);
    for (const at of [1, 2, 3, 4, 5, 6, 7]) {
      clock = NOW + at * DAY + 60_000;
      await s.poll();
      expect(s.unreadable).toBe(1);
    }
    const n = asked();
    clock = NOW + 8 * DAY + 60_000;
    await s.poll();
    expect(asked()).toBe(n); // given up
    expect(s.unreadable).toBe(1);
  });

  // MUTATION: keep a given-up record when the server reports a new version (calendar: drop
  // `newVersion`; contacts: keep the record when the etag moved) → red.
  it("a given-up event that the server changes again is read again", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner MOVED"));
    rewrite((b) => isMultiget(b), fiveHundred(["a.ics"]));
    await s.poll();
    for (const at of [1, 3, 5, 8]) {
      clock = NOW + at * DAY;
      await s.poll();
    }
    expect(s.rows.get("a-1")).toMatch(/^Dinner\|/);
    // A new version, whose first read also fails: it gets its own tries, so the next poll reads it.
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner MOVED AGAIN"));
    clock = NOW + 9 * DAY;
    await s.poll();
    restore();
    clock = NOW + 9 * DAY + 20 * 60_000;
    await s.poll();
    expect(s.rows.get("a-1")).toMatch(/^Dinner MOVED AGAIN\|/);
    expect(s.unreadable).toBe(0);
  });

  it("contacts: a given-up card whose etag moves is read again", async () => {
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));
    const s = book();
    await s.poll();
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ashe"));
    rewrite((b) => isMultiget(b), fiveHundred(["r.vcf"]));
    await s.poll();
    for (const at of [1, 3, 5, 8]) {
      clock = NOW + at * DAY;
      await s.poll();
    }
    restore();
    clock = NOW + 8 * DAY + 60_000;
    await s.poll();
    expect(s.rows.get("robin-1")).toBe("Robin Ash"); // given up: not asked, though it would read now
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Asher"));
    clock = NOW + 9 * DAY;
    await s.poll();
    expect(s.rows.get("robin-1")).toBe("Robin Asher");
    expect(s.unreadable).toBe(0);
  });

  // The owed list is read by key, like every other href in the cursor. MUTATION: keep the stored form
  // (X11 of the second review) → red: the read no longer writes the changed row.
  it("an owed change stored in another href form is still read in full", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner MOVED"));
    server.put(CAL_MAIN, "z.ics", googleOnceTokyo("z-1", "Other"));
    rewrite((b) => isMultiget(b), (t) => t.replace(entryOf("a.ics"), ""));
    await s.poll();
    restore();
    const c = JSON.parse(s.cursor as string);
    const col = c.collections[CAL_MAIN];
    const key = `/calendar/dav/${ENC}/events/a.ics`;
    expect(col.owed).toEqual([key]);
    col.owed = [key.replace(ENC, GOOGLE_ADDRESS)];
    s.cursor = JSON.stringify(c);
    s.conn = calendar();
    await s.poll();
    expect(s.rows.get("a-1")).toMatch(/^Dinner MOVED\|/);
  });
});

// ── One entry, numbers, positions, empty answers, unsaved removals ────────────────────────

describe("what each answer means, and what is stored", () => {
  // RFC 4918 §14.24: one <response> may name several hrefs with one status. MUTATION: read only the
  // first href of an entry (drop perHref in dav-core) → red (both rows stay live).
  it("two hrefs in one 404 entry of a change report remove both events", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    server.put(CAL_MAIN, "c.ics", googleOnceTokyo("c-1", "Other"));
    const s = cal();
    await s.poll();
    server.remove(CAL_MAIN, "a.ics");
    server.remove(CAL_MAIN, "b.ics");
    const gone = (n: string) =>
      new RegExp(`<D:response><D:href>([^<]*${n.replace(".", "\\.")})</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`);
    rewrite(
      (b) => isReport(b),
      (t) => {
        const a = gone("a.ics").exec(t);
        const b = gone("b.ics").exec(t);
        if (a == null || b == null) return t;
        return t
          .replace(a[0], `<D:response><D:href>${a[1]}</D:href><D:href>${b[1]}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`)
          .replace(b[0], "");
      },
    );
    const r = await s.poll();
    restore();
    expect([...written(r, "a-1"), ...written(r, "b-1")]).toEqual(["-a-1", "-b-1"]);
    expect(s.ids()).toEqual(["c-1"]);
  });

  it("two hrefs in one 404 entry of the multiget the report starts remove both events", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner MOVED"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch MOVED"));
    // Both are deleted between the report and the multiget, and the server says so in one entry.
    rewrite(
      (b) => isMultiget(b),
      (t) => {
        const a = entryOf("a.ics").exec(t);
        const b = entryOf("b.ics").exec(t);
        if (a == null || b == null) return t;
        return t
          .replace(a[0], `<D:response><D:href>${a[1]}</D:href><D:href>${b[1]}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`)
          .replace(b[0], "");
      },
    );
    const r = await s.poll();
    restore();
    expect([...written(r, "a-1"), ...written(r, "b-1")]).toEqual(["-a-1", "-b-1"]);
    expect(s.ids()).toEqual([]);
    expect(s.unreadable).toBe(0);
  });

  it("one 404 entry in a multiget is the removal of that entry, and the rest of the sync goes on", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner MOVED"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    // a.ics is deleted between the report and the multiget.
    rewrite((b) => isMultiget(b), (t) => t.replace(entryOf("a.ics"), statusEntry("404 Not Found")));
    const r = await s.poll();
    restore();
    expect(written(r, "a-1")).toEqual(["-a-1"]);
    expect(s.ids()).toEqual(["b-1"]);
    expect(s.unfinished).toBeUndefined();
  });

  it("a 5xx on one multiget entry is not a removal and does not fail the other entries", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner MOVED"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    rewrite((b) => isMultiget(b), (t) => t.replace(entryOf("a.ics"), statusEntry("502 Bad Gateway")));
    await s.poll();
    restore();
    expect(s.rows.get("a-1")).toMatch(/^Dinner\|/);
    expect(s.rows.has("b-1")).toBe(true);
  });

  it("a ctag or sync-token that is all digits is read as text: an idle poll costs one probe per calendar and writes nothing", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    rewrite(
      () => true,
      (t) =>
        t
          .replace(/<cs:getctag>"?(\d+)"?<\/cs:getctag>/g, "<cs:getctag>$1</cs:getctag>")
          .replace(/<D:sync-token>https:\/\/www\.google\.com\/calendar\/dav\/sync\/\w+\/v(\d+)<\/D:sync-token>/g, "<D:sync-token>$1</D:sync-token>"),
    );
    const s = cal();
    await s.poll();
    expect(Object.values(JSON.parse(s.cursor as string).collections).every((c) => typeof (c as { ctag: unknown }).ctag === "string")).toBe(true);
    const before = server.requests.length;
    expect(await s.poll()).toEqual([]);
    // The ctag probe matched the stored tag: no change report is asked for.
    expect(server.requests.slice(before).filter((r) => isReport(r.body))).toEqual([]);
  });

  it("a position the server refused is never stored back", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    const s = cal();
    await s.poll();
    const stored = JSON.parse(s.cursor as string).collections[CAL_MAIN].syncToken as string;
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    server.answer((r) => {
      if (r.method === "REPORT" && isReport(r.body) && r.body.includes(stored)) return refusal();
      if (r.method === "PROPFIND" && r.body.includes("sync-token") && r.url === CAL_MAIN) return new Response("", { status: 503 });
      return undefined;
    });
    rewrite((b) => isReport(b), (t) => t.replace(/<D:sync-token>[^<]*<\/D:sync-token>/g, ""));
    await s.poll();
    restore();
    server.answer(null);
    expect(JSON.parse(s.cursor as string).collections[CAL_MAIN].syncToken).not.toBe(stored);
  });

  it("a full read with no events while the calendar lists events removes nothing; the other calendars go on; an empty calendar the listing confirms is emptied", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    const s = cal();
    await s.poll();
    server.put(CAL_MAIN, "c.ics", googleOnceTokyo("c-1", "Coffee"));
    server.put(CAL_TEAM, "t.ics", googleOnceTokyo("t-1", "Team"));
    const empty = () =>
      new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<D:multistatus xmlns:D="DAV:"></D:multistatus>`, {
        status: 207,
        headers: { "content-type": "text/xml" },
      });
    server.answer((r) => {
      if (r.method === "REPORT" && isReport(r.body) && r.url === CAL_MAIN) {
        return /<d:sync-token>[^<]+<\/d:sync-token>/.test(r.body) ? refusal() : empty();
      }
      return undefined;
    });
    const r2 = await s.poll();
    expect(r2.filter((r) => r.deleted)).toEqual([]);
    expect(s.rows.has("a-1") && s.rows.has("b-1")).toBe(true);
    expect(s.rows.has("t-1")).toBe(true);
    expect(s.unfinished).toMatch(/full read with no events/);
    server.answer(null);
    await s.poll();
    expect(s.ids()).toEqual(["a-1", "b-1", "c-1", "t-1"]);
    // Now the calendar really is empty, and the listing agrees.
    for (const n of ["a.ics", "b.ics", "c.ics"]) server.remove(CAL_MAIN, n);
    server.answer((r) => (r.method === "REPORT" && isReport(r.body) && r.url === CAL_MAIN ? (/<d:sync-token>[^<]+<\/d:sync-token>/.test(r.body) ? refusal() : empty()) : undefined));
    await s.poll();
    server.answer(null);
    expect(s.ids()).toEqual(["t-1"]);
  });

  it("a removal whose run was not saved is written again by the next run (a 404 in the report)", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    const s = cal();
    await s.poll();
    server.remove(CAL_MAIN, "b.ics");
    expect(written(await s.pollThatFails(), "b-1")).toEqual(["-b-1"]);
    expect(written(await s.poll(), "b-1")).toEqual(["-b-1"]);
    expect(s.rows.has("b-1")).toBe(false);
  });

  it("a removal whose run was not saved is written again by the next run (an event a full read does not list)", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    const s = cal();
    await s.poll();
    const stored = JSON.parse(s.cursor as string).collections[CAL_MAIN].syncToken as string;
    server.remove(CAL_MAIN, "b.ics");
    server.answer((r) => (r.method === "REPORT" && isReport(r.body) && r.body.includes(stored) ? refusal() : undefined));
    expect(written(await s.pollThatFails(), "b-1")).toEqual(["-b-1"]);
    expect(written(await s.poll(), "b-1")).toEqual(["-b-1"]);
    server.answer(null);
    expect(s.rows.has("b-1")).toBe(false);
  });
});
