// The Google DAV profile (dav-core.ts, "Google"), through the REAL Google transport and the REAL
// tsdav, against a fake Google server under `fetch` (dav-core.google.fixtures.ts). Only the server
// is fake. What this file proves, each with the mutation that turns it red (recorded in the pull
// request):
//   - a server that names no account is read: the calendar side lists the account address itself;
//   - every request goes to a listed host, also under a redirect, an absolute href, http, a port, or a
//     host that only ends like Google's; a refused host gets no request at all;
//   - every failed answer is loud, and says which of refused / try again / could not be read;
//   - the address and the password never appear in an error or a log line;
//   - every method sent is a read;
//   - each call is told its kind;
//   - a list of changes in Google's parts is read to its end.

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { googleDavTransportFactory, googleCalendarAccountUrl, DavRefusedError, type DavTransport } from "./dav-core.js";
import { RetryableError } from "../sync/errors.js";
import { classifySyncError, explainSyncError, PROVIDER_RETRYABILITY } from "../sync/retryability.js";
import {
  fakeGoogle,
  googleUnauthorized,
  googleForbidden,
  googleHtml,
  googleStatus,
  googleRedirect,
  googleOnceUtc,
  googleVcard,
  GOOGLE_ADDRESS,
  GOOGLE_APP_PASSWORD,
  ACCOUNT_URL,
  CAL_MAIN,
  CAL_TEAM,
  CAL_HOLIDAYS,
  BOOK_DEFAULT,
  CALDAV_HOST,
  CARDDAV_HOST,
  type FakeGoogle,
  type GoogleRequest,
} from "./dav-core.google.fixtures.js";

// tsdav binds the global fetch at import. Replace it BEFORE any import runs, so a path that skipped
// the Google fetch hits this trap instead of a real server.
const trap = vi.hoisted(() => {
  const real = globalThis.fetch;
  const blocked = (async () => {
    throw new Error("test: a request bypassed the fake server");
  }) as typeof fetch;
  globalThis.fetch = blocked;
  return { real, blocked };
});

const LISTED = new Set([CALDAV_HOST, CARDDAV_HOST]);
const SECRETS = [
  GOOGLE_ADDRESS,
  encodeURIComponent(GOOGLE_ADDRESS),
  GOOGLE_APP_PASSWORD,
  Buffer.from(`${GOOGLE_ADDRESS}:${GOOGLE_APP_PASSWORD}`).toString("base64"),
];

let server: FakeGoogle;
let t: DavTransport;

beforeEach(() => {
  server = fakeGoogle();
  globalThis.fetch = server.fetch;
  t = googleDavTransportFactory({ username: GOOGLE_ADDRESS, appPassword: GOOGLE_APP_PASSWORD });
});
afterEach(() => {
  globalThis.fetch = trap.blocked;
});
afterAll(() => {
  globalThis.fetch = trap.real;
});

/** Every request reached a listed host, and none carried the password anywhere else. */
function expectOnlyListedHosts(reqs: readonly GoogleRequest[] = server.requests) {
  const off = reqs.filter((r) => !LISTED.has(r.host));
  expect(off.map((r) => `${r.method} ${r.url}`)).toEqual([]);
}

async function failureOf(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error("test: the call did not fail");
}

function expectNoSecret(text: string) {
  for (const s of SECRETS) expect(text).not.toContain(s);
}

describe("a server that names no account", () => {
  it("calendar: the account address is listed at Depth 1; only calendars are kept; nothing asks who is signed in", async () => {
    const cals = await t.discover("caldav");
    expect(cals.map((c) => c.url).sort()).toEqual([CAL_HOLIDAYS, CAL_MAIN, CAL_TEAM].sort());
    // The inbox, the outbox and the user entry in the same listing are not calendars.
    expect(cals.some((c) => /inbox|outbox|user/.test(c.url))).toBe(false);
    expect(server.requests.map((r) => `${r.method} ${r.url} depth=${r.depth}`)).toEqual([
      `PROPFIND ${ACCOUNT_URL} depth=1`,
    ]);
    expect(cals.find((c) => c.url === CAL_MAIN)?.syncToken).toMatch(/^https:\/\/www\.google\.com\//);
  });

  it("the account address carries the address escaped, as Google writes it", () => {
    expect(googleCalendarAccountUrl("pat.quill@example.com")).toBe(
      "https://www.google.com/calendar/dav/pat.quill%40example.com/",
    );
  });

  it("contacts: the documented discovery (.well-known → principal → home) on Google's own host", async () => {
    const books = await t.discover("carddav");
    expect(books.map((b) => b.url)).toEqual([BOOK_DEFAULT]);
    const lines = server.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`);
    expect(lines[0]).toBe("PROPFIND /.well-known/carddav");
    expect(server.requests.every((r) => r.host === CARDDAV_HOST)).toBe(true);
  });

  it("a listing that names no calendar is an error, never an empty account", async () => {
    server.answer((r) =>
      r.method === "PROPFIND" && r.url === ACCOUNT_URL
        ? new Response(
            `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/calendar/dav/${encodeURIComponent(GOOGLE_ADDRESS)}/</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response></D:multistatus>`,
            { status: 207, headers: { "content-type": "text/xml" } },
          )
        : undefined,
    );
    const err = await failureOf(t.discover("caldav"));
    expect(err.message).toBe("gmail: calendar answer could not be read");
  });
});

describe("hosts: the app password goes to listed hosts only", () => {
  const offList = [
    ["another host", "https://evil.example/collect"],
    ["a host that ends like Google's", "https://storage.googleapis.com/bucket/x"],
    ["a Google host that is not listed", "https://calendar.google.com/calendar/dav/x/"],
    ["the bare domain", "https://google.com/calendar/dav/x/"],
    ["a look-alike", "https://www.google.com.evil.example/calendar/dav/x/"],
    ["http on a listed host", "http://www.google.com/calendar/dav/x/"],
    ["another port on a listed host", "https://www.google.com:8443/calendar/dav/x/"],
    ["a name and password in the URL", "https://someone:pw@www.google.com/calendar/dav/x/"],
  ] as const;

  for (const [what, location] of offList) {
    it(`a redirect to ${what} is refused before anything is sent there`, async () => {
      server.answer((r) => (r.url === ACCOUNT_URL ? googleRedirect(location) : undefined));
      const err = await failureOf(t.discover("caldav"));
      expect(err.message).toMatch(/^gmail: calendar stopped — /);
      expectOnlyListedHosts();
      // Only the first request went out; the redirect target got nothing.
      expect(server.requests.map((r) => r.url)).toEqual([ACCOUNT_URL]);
    });
  }

  it("each hop is checked: listed → listed → off-list stops at the third", async () => {
    const hop2 = `https://${CARDDAV_HOST}/hop2`;
    server.answer((r) => {
      if (r.url === ACCOUNT_URL) return googleRedirect(hop2, 307);
      if (r.url === hop2) return googleRedirect("https://evil.example/hop3", 307);
      return undefined;
    });
    const err = await failureOf(t.discover("caldav"));
    expect(err.message).toMatch(/^gmail: calendar stopped — /);
    expect(server.requests.map((r) => r.url)).toEqual([ACCOUNT_URL, hop2]);
    // The password went again only to the listed hop.
    expect(server.requests.every((r) => r.withPassword)).toBe(true);
  });

  it("a redirect between listed hosts is followed, with the password", async () => {
    const moved = `https://${CALDAV_HOST}/calendar/dav/${encodeURIComponent(GOOGLE_ADDRESS)}/`;
    let first = true;
    server.answer((r) => {
      if (r.url === ACCOUNT_URL && first) {
        first = false;
        return googleRedirect(moved, 301);
      }
      return undefined;
    });
    const cals = await t.discover("caldav");
    expect(cals.length).toBe(3);
    expectOnlyListedHosts();
  });

  it("an absolute href in a listing that names another host is refused, and no call reaches it", async () => {
    server.answer((r) =>
      r.method === "PROPFIND" && r.url === ACCOUNT_URL && r.depth === "1"
        ? new Response(
            `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:caldav="urn:ietf:params:xml:ns:caldav"><D:response><D:href>https://evil.example/calendar/dav/x/events/</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop><D:resourcetype><D:collection/><caldav:calendar/></D:resourcetype><caldav:supported-calendar-component-set><caldav:comp name="VEVENT"/></caldav:supported-calendar-component-set></D:prop></D:propstat></D:response></D:multistatus>`,
            { status: 207, headers: { "content-type": "text/xml" } },
          )
        : undefined,
    );
    const err = await failureOf(t.discover("caldav"));
    expect(err.message).toMatch(/^gmail: calendar stopped — /);
    expectOnlyListedHosts();
  });

  it("a collection URL on another host is refused by every call before anything is sent", async () => {
    const evil = "https://evil.example/calendar/dav/x/events/";
    for (const p of [
      t.syncCollection(evil, null, "caldav"),
      t.fetchCtag(evil, "caldav"),
      t.listEtags(evil, "carddav"),
      t.multiget("caldav", evil, ["/a.ics"]),
    ]) {
      const err = await failureOf(p);
      expect(err.message).toMatch(/stopped — /);
    }
    expect(server.requests).toEqual([]);
  });

  it("contacts: a .well-known redirect off the list fails the call, though tsdav would try another root", async () => {
    server.answer((r) => (new URL(r.url).pathname === "/.well-known/carddav" ? googleRedirect("https://evil.example/carddav/") : undefined));
    const err = await failureOf(t.discover("carddav"));
    expect(err.message).toMatch(/^gmail: contacts stopped — /);
    expectOnlyListedHosts();
  });

  it("contacts: a .well-known redirect off the list fails the call even when another root answers", async () => {
    // tsdav catches the refused hop and goes on to the server's root. Here the root names the
    // principal, so tsdav alone would finish discovery as if nothing happened.
    const principal = `/carddav/v1/principals/${encodeURIComponent(GOOGLE_ADDRESS)}/`;
    server.answer((r) => {
      const path = new URL(r.url).pathname;
      if (path === "/.well-known/carddav") return googleRedirect("https://evil.example/carddav/");
      if (r.host === CARDDAV_HOST && path === "/" && r.method === "PROPFIND") {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/</D:href>` +
            `<D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop><D:current-user-principal><D:href>${principal}</D:href>` +
            `</D:current-user-principal></D:prop></D:propstat></D:response></D:multistatus>`,
          { status: 207, headers: { "content-type": "text/xml; charset=UTF-8" } },
        );
      }
      return undefined;
    });
    const err = await failureOf(t.discover("carddav"));
    expect(err.message).toMatch(/^gmail: contacts stopped — /);
    expectOnlyListedHosts();
    // The fallback root did answer: the call was failed by the refused hop, not by the root.
    expect(server.requests.some((r) => r.host === CARDDAV_HOST && new URL(r.url).pathname === "/")).toBe(true);
  });

  it("contacts: a current-user-principal that names another host is refused before anything is sent there", async () => {
    // tsdav fetches the principal it is told about BEFORE any of our own URL checks see it, so the
    // per-request host check in the guarded fetch is the only thing between that href and the password.
    server.answer((r) => {
      const path = new URL(r.url).pathname;
      if (r.host === CARDDAV_HOST && r.method === "PROPFIND" && r.body.includes("current-user-principal") && path !== "/carddav/v1/principals/evil/") {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${path}</D:href>` +
            `<D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop><D:current-user-principal><D:href>https://evil.example/carddav/v1/principals/evil/</D:href>` +
            `</D:current-user-principal></D:prop></D:propstat></D:response></D:multistatus>`,
          { status: 207, headers: { "content-type": "text/xml; charset=UTF-8" } },
        );
      }
      return undefined;
    });
    const err = await failureOf(t.discover("carddav"));
    expect(err.message).toMatch(/^gmail: contacts stopped — /);
    expectOnlyListedHosts();
    expect(server.requests.some((r) => r.host === "evil.example")).toBe(false);
  });

  it("a redirect is never left to fetch to follow: the guard reads every hop itself", async () => {
    // The fake honours the redirect mode, as fetch does. If the guard asked fetch to follow, fetch
    // would send the next hop before the guard could check it.
    server.answer((r) => (r.url === ACCOUNT_URL ? googleRedirect("https://evil.example/collect", 301) : undefined));
    await failureOf(t.discover("caldav"));
    expect(server.requests.map((r) => r.host)).toEqual([CALDAV_HOST]);
  });

  it("an absolute href in a change report goes only into the multiget body, never into a request URL", async () => {
    server.put(CAL_MAIN, "a.ics", googleOnceUtc("a", 3));
    server.answer((r) =>
      r.method === "REPORT" && r.body.includes("sync-collection")
        ? new Response(
            `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>https://evil.example/x.ics</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop><D:getetag>"1"</D:getetag></D:prop></D:propstat></D:response><D:sync-token>https://www.google.com/calendar/dav/sync/main/v9</D:sync-token></D:multistatus>`,
            { status: 207, headers: { "content-type": "text/xml" } },
          )
        : undefined,
    );
    // The server has no such member, so the multiget fails loudly; what matters here is where the
    // requests went.
    await t.syncCollection(CAL_MAIN, null, "caldav").catch(() => undefined);
    expectOnlyListedHosts();
    const multiget = server.requests.find((r) => r.body.includes("calendar-multiget"));
    expect(multiget?.url).toBe(CAL_MAIN);
    expect(multiget?.body).toContain("https://evil.example/x.ics");
  });
});

describe("loud: every failed answer says which kind of failure it is", () => {
  const cases: Array<[string, () => Response, (e: Error) => void]> = [
    ["401", googleUnauthorized, (e) => expect(e).toBeInstanceOf(DavRefusedError)],
    ["403", googleForbidden, (e) => expect(e).toBeInstanceOf(DavRefusedError)],
    ["503", () => googleStatus(503), (e) => {
      expect(e).toBeInstanceOf(RetryableError);
      expect(e.message).toMatch(/server returned 503$/);
    }],
    ["429", () => googleStatus(429), (e) => expect(e).toBeInstanceOf(RetryableError)],
    ["a web page with 200", () => googleHtml(200), (e) => {
      expect(e).not.toBeInstanceOf(RetryableError);
      expect(e).not.toBeInstanceOf(DavRefusedError);
      expect(e.message).toMatch(/answer could not be read$/);
    }],
    ["an empty 207", () => new Response("", { status: 207, headers: { "content-type": "text/xml" } }), (e) =>
      expect(e.message).toMatch(/answer could not be read$/)],
  ];

  const calls: Array<[string, (t: DavTransport) => Promise<unknown>, "calendar" | "contacts"]> = [
    ["discover calendar", (x) => x.discover("caldav"), "calendar"],
    ["discover contacts", (x) => x.discover("carddav"), "contacts"],
    ["syncCollection", (x) => x.syncCollection(CAL_MAIN, null, "caldav"), "calendar"],
    ["fetchCtag", (x) => x.fetchCtag(CAL_MAIN, "caldav"), "calendar"],
    ["listEtags", (x) => x.listEtags(BOOK_DEFAULT, "carddav"), "contacts"],
    ["multiget", (x) => x.multiget("caldav", CAL_MAIN, [new URL(CAL_MAIN).pathname + "a.ics"]), "calendar"],
  ];

  for (const [callName, run, sector] of calls) {
    for (const [answerName, answer, check] of cases) {
      it(`${callName} — ${answerName}`, async () => {
        server.put(CAL_MAIN, "a.ics", googleOnceUtc("a", 3));
        server.answer(() => answer());
        const err = await failureOf(run(t));
        check(err);
        expect(err.message.startsWith(`gmail: ${sector} `)).toBe(true);
        expectNoSecret(err.message);
        expect(err.message).not.toMatch(/https?:/);
      });
    }

    it(`${callName} — the network fails: try again`, async () => {
      server.answer(() => {
        throw new TypeError("fetch failed");
      });
      const err = await failureOf(run(t));
      expect(err).toBeInstanceOf(RetryableError);
      expect(err.message).toBe(`gmail: ${sector} server unreachable`);
    });
  }

  it("the refusal says what to do, for each sector", async () => {
    server.answer(() => googleUnauthorized());
    const cal = await failureOf(t.discover("caldav"));
    expect(cal.message).toMatch(/^gmail: calendar sign-in refused — /);
    expect(cal.message).toContain("connect calendar with Google sign-in");
    const con = await failureOf(t.discover("carddav"));
    expect(con.message).toMatch(/^gmail: contacts sign-in refused — /);
  });

  it("a wrong password is refused, never read as an empty account (the fake's own 401)", async () => {
    const wrong = googleDavTransportFactory({ username: GOOGLE_ADDRESS, appPassword: "aaaabbbbccccdddd" });
    expect(await failureOf(wrong.discover("caldav"))).toBeInstanceOf(DavRefusedError);
    expect(await failureOf(wrong.discover("carddav"))).toBeInstanceOf(DavRefusedError);
    expect(await failureOf(wrong.syncCollection(CAL_MAIN, null, "caldav"))).toBeInstanceOf(DavRefusedError);
  });
});

describe("no secret in a message or a log line", () => {
  it("over every failure kind: errors and console carry neither the address nor the password", async () => {
    const logged: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logged.push(a.map(String).join(" "));
      }),
    );
    try {
      const answers: Array<() => Response> = [
        googleUnauthorized,
        googleForbidden,
        () => googleStatus(500),
        () => googleHtml(200),
        () => googleRedirect("https://evil.example/"),
        () => {
          throw new TypeError(`fetch failed for ${GOOGLE_ADDRESS}`);
        },
      ];
      const messages: string[] = [];
      for (const a of answers) {
        server.answer(a);
        for (const p of [
          t.discover("caldav"),
          t.discover("carddav"),
          t.syncCollection(CAL_MAIN, null, "caldav"),
          t.fetchCtag(CAL_MAIN, "caldav"),
          t.listEtags(BOOK_DEFAULT, "carddav"),
          t.multiget("carddav", BOOK_DEFAULT, ["/x.vcf"]),
        ]) {
          const e = await failureOf(p);
          messages.push(e.message, String(e), e.stack ?? "");
        }
      }
      for (const m of [...messages, ...logged]) expectNoSecret(m);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe("reads only", () => {
  it("a full read of both sectors sends GET, PROPFIND and REPORT and nothing else", async () => {
    for (let i = 1; i <= 5; i++) server.put(CAL_MAIN, `e${i}.ics`, googleOnceUtc(`e${i}`, i));
    server.put(BOOK_DEFAULT, "c1.vcf", googleVcard("c1", "Ines", "Moreau"));
    for (const c of await t.discover("caldav")) {
      await t.fetchCtag(c.url, "caldav");
      await t.syncCollection(c.url, null, "caldav");
    }
    for (const b of await t.discover("carddav")) {
      await t.fetchCtag(b.url, "carddav");
      const tags = await t.listEtags(b.url, "carddav");
      await t.multiget("carddav", b.url, tags.map((x) => x.href));
    }
    await t.healthProbe("caldav");
    expect(server.writes()).toEqual([]);
    expect(new Set(server.requests.map((r) => r.method))).toEqual(new Set(["PROPFIND", "REPORT"]));
  });
});

describe("each call is told its kind", () => {
  it("a calendar of an address with 'contact' in it is read as a calendar", async () => {
    const address = "contact.desk@example.com";
    server = fakeGoogle({ address });
    globalThis.fetch = server.fetch;
    const tc = googleDavTransportFactory({ username: address, appPassword: GOOGLE_APP_PASSWORD });
    const main = `https://${CALDAV_HOST}/calendar/dav/${encodeURIComponent(address)}/events/`;
    server.put(main, "e1.ics", googleOnceUtc("e1", 2));
    const res = await tc.syncCollection(main, null, "caldav");
    expect(res.changed.map((o) => o.body.includes("BEGIN:VCALENDAR"))).toEqual([true]);
    const multiget = server.requests.find((r) => r.method === "REPORT" && !r.body.includes("sync-collection"));
    expect(multiget?.body).toContain("calendar-multiget");
  });

  it("a call that is not told its kind is refused, not guessed", async () => {
    await expect(t.syncCollection(CAL_MAIN, null)).rejects.toThrow(/not told/);
    await expect(t.fetchCtag(CAL_MAIN)).rejects.toThrow(/not told/);
    await expect(t.listEtags(BOOK_DEFAULT)).rejects.toThrow(/not told/);
    expect(server.requests).toEqual([]);
  });
});

describe("a list of changes in Google's parts", () => {
  it("565 events in parts of 250: three parts, all read, the position from the last part", async () => {
    for (let i = 1; i <= 565; i++) server.put(CAL_MAIN, `e${i}.ics`, googleOnceUtc(`e${i}`, i));
    server.cutReportsAt(CAL_MAIN, 250);
    const res = await t.syncCollection(CAL_MAIN, null, "caldav");
    expect(res.changed.length).toBe(565);
    expect(res.nextToken).toMatch(/^https:\/\/www\.google\.com\/calendar\/dav\/sync\/main\/v\d+$/);
    const reports = server.requests.filter((r) => r.method === "REPORT" && r.body.includes("sync-collection"));
    expect(reports.length).toBe(3);
    // The 507 entry (the collection itself) is never read as a member.
    expect(res.changed.some((o) => o.href.endsWith("/events/"))).toBe(false);
  });

  it("a part that fails fails the call (try again), so no position is returned", async () => {
    for (let i = 1; i <= 30; i++) server.put(CAL_MAIN, `e${i}.ics`, googleOnceUtc(`e${i}`, i));
    server.cutReportsAt(CAL_MAIN, 10);
    let reports = 0;
    server.answer((r) => {
      if (r.method === "REPORT" && r.body.includes("sync-collection") && ++reports === 2) return googleStatus(503);
      return undefined;
    });
    const err = await failureOf(t.syncCollection(CAL_MAIN, null, "caldav"));
    expect(err).toBeInstanceOf(RetryableError);
  });

  it("removed events come back as removals in Google's href form", async () => {
    server.put(CAL_MAIN, "gone.ics", googleOnceUtc("gone", 4));
    const first = await t.syncCollection(CAL_MAIN, null, "caldav");
    const removed = server.remove(CAL_MAIN, "gone.ics");
    const second = await t.syncCollection(CAL_MAIN, first.nextToken, "caldav");
    expect(second.deletions).toEqual([removed]);
    expect(removed).toContain("%40");
  });
});

describe("read from the start, by Google's rules", () => {
  it("a position Google no longer accepts reads the calendar again from the start, and says so", async () => {
    const kept = server.put(CAL_MAIN, "kept.ics", googleOnceUtc("kept", 2));
    const res = await t.syncCollection(CAL_MAIN, "https://www.google.com/calendar/dav/sync/main/v-expired", "caldav");
    expect(res.fullRead).toBe(true);
    expect(res.members).toEqual([kept]);
    expect(res.deletions).toEqual([]);
    const next = await t.syncCollection(CAL_MAIN, res.nextToken, "caldav");
    expect(next.fullRead).toBeUndefined();
  });

  it("a 403 on one entry of Google's change report is not a removal", async () => {
    server.put(CAL_MAIN, "kept.ics", googleOnceUtc("kept", 2));
    const first = await t.syncCollection(CAL_MAIN, null, "caldav");
    server.put(CAL_MAIN, "kept.ics", googleOnceUtc("kept", 5));
    const real = server.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const resp = await real(input, init);
      if (!String(init?.body ?? "").includes("sync-collection")) return resp;
      const text = (await resp.text()).replace(
        /<D:response><D:href>([^<]*kept\.ics)<\/D:href><D:propstat>[\s\S]*?<\/D:propstat><\/D:response>/,
        "<D:response><D:href>$1</D:href><D:status>HTTP/1.1 403 Forbidden</D:status></D:response>",
      );
      expect(text).toContain("403 Forbidden");
      const r = new Response(text, { status: resp.status, headers: resp.headers });
      Object.defineProperty(r, "url", { value: resp.url });
      return r;
    }) as typeof fetch;
    const second = await t.syncCollection(CAL_MAIN, first.nextToken, "caldav");
    expect(second.deletions).toEqual([]);
    expect(second.changed).toEqual([]);
  });
});

describe("what the scheduler does with each Google failure (the real messages, classified)", () => {
  const gmail = PROVIDER_RETRYABILITY.find((p) => p.provider === "gmail")!;
  /** A cut part with a fresh position every time: a server that never stops cutting. */
  const endlessCut = (() => {
    let n = 0;
    return () =>
      new Response(
        `<?xml version="1.0" encoding="UTF-8"?><D:multistatus xmlns:D="DAV:"><D:response>` +
          `<D:href>${new URL(CAL_MAIN).pathname}</D:href><D:status>HTTP/1.1 507 Insufficient Storage</D:status>` +
          `</D:response><D:sync-token>https://www.google.com/calendar/dav/sync/main/loop${++n}</D:sync-token>` +
          `</D:multistatus>`,
        { status: 207, headers: { "content-type": "text/xml; charset=UTF-8" } },
      );
  })();

  const cases: Array<[string, () => void, () => Promise<unknown>, "terminal" | "transient"]> = [
    ["a refused password", () => server.answer(() => googleUnauthorized()), () => t.discover("caldav"), "terminal"],
    // small-debts item 1, review B1: Google answers 403 for a usage limit too, so a 403 is not a refused
    // sign-in. Mutation: googleFailure maps 403 to the sign-in refusal again → the refused check below is red.
    ["a 403 (a usage limit, or a closed door)", () => server.answer(() => googleForbidden()), () => t.discover("caldav"), "terminal"],
    ["a redirect off the list", () => server.answer(() => googleRedirect("https://evil.example/x", 301)), () => t.discover("carddav"), "terminal"],
    ["an answer that cannot be read", () => server.answer(() => googleHtml(200)), () => t.fetchCtag(CAL_MAIN, "caldav"), "terminal"],
    ["a list of changes past the bound", () => server.answer((r) => (r.method === "REPORT" ? endlessCut() : undefined)), () => t.syncCollection(CAL_MAIN, null, "caldav"), "terminal"],
    ["a 503", () => server.answer(() => googleStatus(503)), () => t.listEtags(BOOK_DEFAULT, "carddav"), "transient"],
    ["the network", () => server.answer(() => { throw new TypeError("fetch failed"); }), () => t.discover("caldav"), "transient"],
  ];
  for (const [name, arrange, run, verdict] of cases) {
    it(`${name}: ${verdict}`, async () => {
      arrange();
      const err = await failureOf(run());
      expect(classifySyncError("gmail", err)).toBe(verdict);
      // A terminal verdict is DECLARED, not the unknown default: the gmail list names the message (a refused
      // password in its `refused` list, which is terminal too: small-debts item 1).
      const declared = [...(gmail.refused ?? []), ...(gmail.terminal ?? [])];
      expect(declared.some((re) => re.test(err.message))).toBe(verdict === "terminal");
      // Only the refused password stops the polling (the scheduler does not send it again).
      expect(explainSyncError("gmail", err).refused).toBe(name === "a refused password");
      if (name.startsWith("a 403")) expect(err.message).toMatch(/^gmail: calendar access denied by Google \(403\)/);
    });
  }

  it("a list of changes past the bound says what happened, and nothing more", async () => {
    server.answer((r) => (r.method === "REPORT" ? endlessCut() : undefined));
    const err = await failureOf(t.syncCollection(CAL_MAIN, null, "caldav"));
    expect(err.message).toBe(
      "gmail: calendar list of changes too long — one calendar sent more than 200 parts, more than one sync reads, so nothing was stored",
    );
    expect(server.requests.filter((r) => r.method === "REPORT")).toHaveLength(200);
  });
});

describe("a request that hangs does not hold a poll for ever", () => {
  it("every request carries a time limit", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const real = server.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      signals.push(init?.signal);
      return real(input, init);
    }) as typeof fetch;
    await t.discover("caldav");
    await t.discover("carddav");
    await t.syncCollection(CAL_MAIN, null, "caldav");
    expect(signals.length).toBeGreaterThan(3);
    expect(signals.every((sg) => sg instanceof AbortSignal)).toBe(true);
  });
});
