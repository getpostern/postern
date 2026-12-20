// A fake Google CalDAV + CardDAV server that sits UNDER tsdav, as dav-core.wire.fixtures.ts does for
// iCloud: a test stubs `globalThis.fetch` with `server.fetch`, so every request the Google transport
// sends goes through tsdav's XML building, the shipped Google host guard and tsdav's XML parsing.
//
// The answers follow the shapes the December 2026 trial reported for Google, NOT iCloud's:
//   - XML prefixes `D:` (DAV), `cs:` (calendarserver), `caldav:` and `carddav:`, no default namespace;
//   - the account address with "@" written as "%40", in hrefs and in the paths Google names;
//   - a sync-token that looks like a URL;
//   - a change report cut into parts, with a 507 on the LAST entry of every part but the last;
//   - bodies as escaped text, never CDATA;
//   - the CalDAV account address lists an inbox, an outbox and a user entry besides the calendars,
//     and Google's CalDAV server does NOT answer current-user-principal;
//   - CardDAV discovery through a redirect from /.well-known/carddav that stays on its host;
//   - a wrong password answers 401 with `WWW-Authenticate: Basic`.
// Nothing here was captured from a real server. Every account, address, event and person is
// invented. A request to any host the fake does not serve is still RECORDED (and answered as a
// hostile server would), so a test can prove no such request was ever sent.

export const GOOGLE_ADDRESS = "pat.quill@example.com";
export const GOOGLE_APP_PASSWORD = "zxqvbnmlkjhgfdsa";
const ENC = encodeURIComponent(GOOGLE_ADDRESS); // pat.quill%40example.com

export const CALDAV_HOST = "www.google.com";
export const CARDDAV_HOST = "www.googleapis.com";
const SERVED = new Set([CALDAV_HOST, CARDDAV_HOST]);

export const ACCOUNT_URL = `https://${CALDAV_HOST}/calendar/dav/${ENC}/`;
export const CAL_MAIN = `https://${CALDAV_HOST}/calendar/dav/${ENC}/events/`;
export const CAL_TEAM = `https://${CALDAV_HOST}/calendar/dav/team.offsite%40group.calendar.google.com/events/`;
export const CAL_HOLIDAYS = `https://${CALDAV_HOST}/calendar/dav/en.usa%23holiday%40group.v.calendar.google.com/events/`;
export const BOOK_DEFAULT = `https://${CARDDAV_HOST}/carddav/v1/principals/${ENC}/lists/default/`;

const NS = 'xmlns:D="DAV:" xmlns:cs="http://calendarserver.org/ns/" xmlns:caldav="urn:ietf:params:xml:ns:caldav" xmlns:carddav="urn:ietf:params:xml:ns:carddav"';

export interface GoogleRequest {
  readonly method: string;
  readonly url: string;
  readonly host: string;
  readonly depth: string | null;
  /** The Authorization header as sent, or null. */
  readonly authorization: string | null;
  readonly withPassword: boolean;
  readonly body: string;
}

export type GoogleOverride = (req: GoogleRequest) => Response | undefined;

interface Member {
  etag: string;
  body: string;
  version: number;
  deleted: boolean;
}

interface Collection {
  readonly url: string;
  readonly name: string;
  readonly kind: "calendar" | "addressbook";
  readonly displayName: string;
  readonly members: Map<string, Member>;
  version: number;
  pageSize: number | null;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function decodeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/** The local names inside the request's `<d:prop>`. */
function requestedProps(body: string): string[] {
  const m = /<d:prop>([\s\S]*?)<\/d:prop>/.exec(body);
  if (!m) return [];
  return [...m[1].matchAll(/<([\w-]+:)?([\w-]+)\s*\/?>/g)].map((el) => el[2]);
}
function rootElement(body: string): string {
  const m = /<(?:[\w-]+:)?([\w-]+)[\s>]/.exec(body.replace(/<\?xml[^>]*\?>/, ""));
  return m ? m[1] : "";
}
function requestedHrefs(body: string): string[] {
  return [...body.matchAll(/<d:href>([\s\S]*?)<\/d:href>/g)].map((m) => decodeXml(m[1]));
}
function requestedSyncToken(body: string): string | null {
  const m = /<d:sync-token>([\s\S]*?)<\/d:sync-token>/.exec(body);
  return m ? decodeXml(m[1]) : null;
}

/** The same path in any escape form (Google writes "%40"; a client may send "@"). */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => decodeURIComponent(p).replace(/\/+$/, "");
  return norm(a) === norm(b);
}

function xmlAnswer(inner: string, status = 207): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<D:multistatus ${NS}>${inner}</D:multistatus>`, {
    status,
    headers: { "content-type": "text/xml; charset=UTF-8" },
  });
}

/** One `<D:response>`: a 200 propstat for the props it has, a 404 propstat for the rest. */
function propResponse(href: string, asked: string[], have: Record<string, string>): string {
  const found = asked.filter((n) => n in have);
  const missing = asked.filter((n) => !(n in have));
  let out = `<D:response><D:href>${escapeXml(href)}</D:href>`;
  if (found.length > 0) {
    out += `<D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop>${found.map((n) => have[n]).join("")}</D:prop></D:propstat>`;
  }
  if (missing.length > 0) {
    out += `<D:propstat><D:status>HTTP/1.1 404 Not Found</D:status><D:prop>${missing.map((n) => `<D:${n}/>`).join("")}</D:prop></D:propstat>`;
  }
  return out + "</D:response>";
}

function statusResponse(href: string, status: string): string {
  return `<D:response><D:href>${escapeXml(href)}</D:href><D:status>HTTP/1.1 ${status}</D:status></D:response>`;
}

export function googleUnauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="Google"', "content-type": "text/plain" },
  });
}

export function googleForbidden(): Response {
  return new Response("Forbidden", { status: 403, headers: { "content-type": "text/plain" } });
}

export function googleHtml(status = 200): Response {
  return new Response("<!doctype html><html><body>Sign in to continue</body></html>", {
    status,
    headers: { "content-type": "text/html; charset=UTF-8" },
  });
}

export function googleStatus(status: number): Response {
  return new Response("", { status, headers: { "content-type": "text/plain" } });
}

export function googleRedirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

export interface FakeGoogle {
  readonly fetch: typeof fetch;
  /** Every request that reached the network, on ANY host, in order. */
  readonly requests: GoogleRequest[];
  answer(override: GoogleOverride | null): void;
  /** Add or change a member; returns its href as Google names it. */
  put(collectionUrl: string, name: string, body: string): string;
  remove(collectionUrl: string, name: string): string;
  cutReportsAt(collectionUrl: string, n: number | null): void;
  /** Requests that wrote: anything but GET, PROPFIND and REPORT. */
  writes(): GoogleRequest[];
}

export function fakeGoogle(opts: { address?: string; password?: string } = {}): FakeGoogle {
  const address = opts.address ?? GOOGLE_ADDRESS;
  const password = opts.password ?? GOOGLE_APP_PASSWORD;
  const expected = "Basic " + Buffer.from(`${address}:${password}`).toString("base64");
  const enc = encodeURIComponent(address);

  const collections: Collection[] = [];
  const add = (url: string, name: string, kind: Collection["kind"], displayName: string) =>
    collections.push({ url, name, kind, displayName, members: new Map(), version: 1, pageSize: null });
  const mainUrl = `https://${CALDAV_HOST}/calendar/dav/${enc}/events/`;
  add(mainUrl, "main", "calendar", address);
  add(CAL_TEAM, "team", "calendar", "Team offsite");
  add(CAL_HOLIDAYS, "holidays", "calendar", "Holidays");
  const bookUrl = `https://${CARDDAV_HOST}/carddav/v1/principals/${enc}/lists/default/`;
  add(bookUrl, "default", "addressbook", "My Contacts");

  const requests: GoogleRequest[] = [];
  let override: GoogleOverride | null = null;

  const find = (url: string): Collection | undefined => {
    const u = new URL(url);
    return collections.find((c) => new URL(c.url).hostname === u.hostname && samePath(new URL(c.url).pathname, u.pathname));
  };
  const col = (url: string): Collection => {
    const c = find(url);
    if (!c) throw new Error(`fake Google: no collection ${url}`);
    return c;
  };
  const tokenFor = (c: Collection, v: number) => `https://www.google.com/calendar/dav/sync/${c.name}/v${v}`;
  const ctagFor = (c: Collection) => `"63912${c.name.length}${String(c.version).padStart(6, "0")}"`;
  const versionOfToken = (c: Collection, t: string): number | null => {
    const m = new RegExp(`^https://www\\.google\\.com/calendar/dav/sync/${c.name}/v(\\d+)$`).exec(t);
    return m ? Number(m[1]) : null;
  };
  const memberHref = (c: Collection, name: string) => new URL(c.url).pathname + name;

  function collectionProps(c: Collection): Record<string, string> {
    const p: Record<string, string> = {
      displayname: `<D:displayname>${escapeXml(c.displayName)}</D:displayname>`,
      getctag: `<cs:getctag>${escapeXml(ctagFor(c))}</cs:getctag>`,
      "sync-token": `<D:sync-token>${escapeXml(tokenFor(c, c.version))}</D:sync-token>`,
    };
    if (c.kind === "calendar") {
      p.resourcetype = "<D:resourcetype><D:collection/><caldav:calendar/></D:resourcetype>";
      p["supported-calendar-component-set"] =
        '<caldav:supported-calendar-component-set><caldav:comp name="VEVENT"/></caldav:supported-calendar-component-set>';
    } else {
      p.resourcetype = "<D:resourcetype><D:collection/><carddav:addressbook/></D:resourcetype>";
    }
    return p;
  }

  function serve(req: GoogleRequest): Response {
    const u = new URL(req.url);
    const path = u.pathname;
    if (!SERVED.has(req.host)) return googleHtml(200); // a hostile host: a page that wants a login
    if (!req.withPassword) return googleUnauthorized();
    const asked = requestedProps(req.body);

    if (req.host === CALDAV_HOST) {
      // Google's CalDAV server does not say which account is signed in.
      if (path === "/" || path.startsWith("/.well-known/")) return googleStatus(404);
      if (samePath(path, `/calendar/dav/${enc}/`) && req.method === "PROPFIND") {
        const self = propResponse(`/calendar/dav/${enc}/`, asked, {
          resourcetype: "<D:resourcetype><D:collection/></D:resourcetype>",
          displayname: `<D:displayname>${escapeXml(address)}</D:displayname>`,
        });
        if (req.depth !== "1") return xmlAnswer(self);
        const rows = [
          self,
          propResponse(`/calendar/dav/${enc}/user/`, asked, {
            resourcetype: "<D:resourcetype><D:principal/></D:resourcetype>",
          }),
          propResponse(`/calendar/dav/${enc}/inbox/`, asked, {
            resourcetype: "<D:resourcetype><D:collection/><caldav:schedule-inbox/></D:resourcetype>",
          }),
          propResponse(`/calendar/dav/${enc}/outbox/`, asked, {
            resourcetype: "<D:resourcetype><D:collection/><caldav:schedule-outbox/></D:resourcetype>",
          }),
          ...collections
            .filter((c) => c.kind === "calendar")
            .map((c) => propResponse(new URL(c.url).pathname, asked, collectionProps(c))),
        ];
        return xmlAnswer(rows.join(""));
      }
    }

    if (req.host === CARDDAV_HOST) {
      if (path === "/.well-known/carddav") return googleRedirect(`/carddav/v1/principals/${enc}/lists/default/`, 301);
      if (samePath(path, `/carddav/v1/principals/${enc}/lists/default/`) && req.method === "PROPFIND" && asked.includes("current-user-principal")) {
        return xmlAnswer(
          propResponse(`/carddav/v1/principals/${enc}/lists/default/`, asked, {
            "current-user-principal": `<D:current-user-principal><D:href>/carddav/v1/principals/${enc}/</D:href></D:current-user-principal>`,
          }),
        );
      }
      if (samePath(path, `/carddav/v1/principals/${enc}/`) && req.method === "PROPFIND") {
        return xmlAnswer(
          propResponse(`/carddav/v1/principals/${enc}/`, asked, {
            "current-user-principal": `<D:current-user-principal><D:href>/carddav/v1/principals/${enc}/</D:href></D:current-user-principal>`,
            "addressbook-home-set": `<carddav:addressbook-home-set><D:href>/carddav/v1/principals/${enc}/lists/</D:href></carddav:addressbook-home-set>`,
          }),
        );
      }
      if (samePath(path, `/carddav/v1/principals/${enc}/lists/`) && req.method === "PROPFIND") {
        const rows = [
          propResponse(`/carddav/v1/principals/${enc}/lists/`, asked, {
            resourcetype: "<D:resourcetype><D:collection/></D:resourcetype>",
          }),
          ...collections
            .filter((c) => c.kind === "addressbook")
            .map((c) => propResponse(new URL(c.url).pathname, asked, collectionProps(c))),
        ];
        return xmlAnswer(rows.join(""));
      }
    }

    const c = find(req.url);
    if (!c) return googleStatus(404);

    if (req.method === "PROPFIND") {
      const rows = [propResponse(new URL(c.url).pathname, asked, collectionProps(c))];
      if (req.depth === "1") {
        for (const [name, m] of c.members) {
          if (m.deleted) continue;
          rows.push(propResponse(memberHref(c, name), asked, { getetag: `<D:getetag>${escapeXml(m.etag)}</D:getetag>` }));
        }
      }
      return xmlAnswer(rows.join(""));
    }

    if (req.method === "REPORT") {
      const root = rootElement(req.body);
      if (root === "sync-collection") return syncReport(c, req.body);
      if (root === "calendar-multiget" || root === "addressbook-multiget") {
        const dataEl = root === "calendar-multiget" ? "caldav:calendar-data" : "carddav:address-data";
        const rows = requestedHrefs(req.body).map((href) => {
          const name = decodeURIComponent(href).slice(decodeURIComponent(new URL(c.url).pathname).length);
          const m = c.members.get(name);
          if (!m || m.deleted) return statusResponse(href, "404 Not Found");
          return (
            `<D:response><D:href>${escapeXml(memberHref(c, name))}</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop>` +
            `<D:getetag>${escapeXml(m.etag)}</D:getetag><${dataEl}>${escapeXml(m.body)}</${dataEl}>` +
            "</D:prop></D:propstat></D:response>"
          );
        });
        return xmlAnswer(rows.join(""));
      }
    }
    return googleStatus(400);
  }

  function syncReport(c: Collection, body: string): Response {
    const sent = requestedSyncToken(body);
    let since = 0;
    if (sent != null && sent !== "") {
      const v = versionOfToken(c, sent);
      if (v == null || v > c.version) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>\n<D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>`,
          { status: 403, headers: { "content-type": "text/xml; charset=UTF-8" } },
        );
      }
      since = v;
    }
    const changed = [...c.members.entries()]
      .filter(([, m]) => m.version > since && !(since === 0 && m.deleted))
      .sort((a, b) => a[1].version - b[1].version);
    const cut = c.pageSize != null && changed.length > c.pageSize;
    const part = cut ? changed.slice(0, c.pageSize ?? 0) : changed;
    const rows = part.map(([name, m]) =>
      m.deleted
        ? statusResponse(memberHref(c, name), "404 Not Found")
        : `<D:response><D:href>${escapeXml(memberHref(c, name))}</D:href><D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop><D:getetag>${escapeXml(m.etag)}</D:getetag></D:prop></D:propstat></D:response>`,
    );
    // Google's mark of a part that is not the last: a 507 on its LAST entry, naming the collection.
    if (cut) rows.push(statusResponse(new URL(c.url).pathname, "507 Insufficient Storage"));
    const upTo = cut ? part[part.length - 1][1].version : c.version;
    return xmlAnswer(rows.join("") + `<D:sync-token>${escapeXml(tokenFor(c, upTo))}</D:sync-token>`);
  }

  /** One request on the wire: recorded, then answered. */
  const send = (url: string, method: string, headers: Headers, body: string): Response => {
    const authorization = headers.get("authorization");
    const req: GoogleRequest = {
      method,
      url,
      host: new URL(url).hostname,
      depth: headers.get("depth"),
      authorization,
      withPassword: authorization === expected,
      body,
    };
    requests.push(req);
    const resp = override?.(req) ?? serve(req);
    Object.defineProperty(resp, "url", { value: url });
    return resp;
  };

  // Honours the redirect mode as fetch does: "manual" hands the 3xx back; anything else ("follow",
  // the default) follows it here, sending each hop to the network (and so into `requests`), up to 20.
  // Like undici, a hop to another origin drops the Authorization header, and a 303 becomes a GET.
  const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    let method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    let body = typeof init?.body === "string" ? init.body : "";
    for (let hop = 0; ; hop++) {
      const resp = send(url, method, headers, body);
      const location = resp.headers.get("location");
      if (init?.redirect === "manual" || resp.status < 300 || resp.status >= 400 || location == null) return resp;
      if (init?.redirect === "error") throw new TypeError("fetch failed: redirect");
      if (hop >= 20) throw new TypeError("fetch failed: redirect count exceeded");
      const next = new URL(location, url);
      if (next.origin !== new URL(url).origin) headers.delete("authorization");
      if (resp.status === 303 && method !== "HEAD") {
        method = "GET";
        body = "";
      }
      url = next.href;
    }
  };

  return {
    fetch: fetchImpl as typeof fetch,
    requests,
    answer: (o) => {
      override = o;
    },
    put(url, name, body) {
      const c = col(url);
      c.version += 1;
      c.members.set(name, { etag: `"63912${String(c.version).padStart(8, "0")}"`, body, version: c.version, deleted: false });
      return memberHref(c, name);
    },
    remove(url, name) {
      const c = col(url);
      const m = c.members.get(name);
      if (!m) throw new Error(`fake Google: no member ${name}`);
      c.version += 1;
      c.members.set(name, { ...m, version: c.version, deleted: true });
      return memberHref(c, name);
    },
    cutReportsAt(url, n) {
      col(url).pageSize = n;
    },
    writes: () => requests.filter((r) => !["GET", "PROPFIND", "REPORT"].includes(r.method)),
  };
}

// ── Google-shaped events (invented). Google writes its own PRODID and a VTIMEZONE in each body. ──

const VTZ_BERLIN = [
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Berlin",
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:+0100",
  "TZOFFSETTO:+0200",
  "TZNAME:CEST",
  "DTSTART:19700329T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0100",
  "TZNAME:CET",
  "DTSTART:19701025T030000",
  "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
  "END:STANDARD",
  "END:VTIMEZONE",
];

const VTZ_TOKYO = [
  "BEGIN:VTIMEZONE",
  "TZID:Asia/Tokyo",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:+0900",
  "TZOFFSETTO:+0900",
  "TZNAME:JST",
  "DTSTART:19700101T000000",
  "END:STANDARD",
  "END:VTIMEZONE",
];

function ical(lines: string[]): string {
  return lines.join("\r\n") + "\r\n";
}

/** A weekly meeting in Berlin time, from 2026-06-01 (a Monday) at 09:30, 4 times. */
export function googleWeeklyBerlin(uid: string): string {
  return ical([
    "BEGIN:VCALENDAR",
    "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
    "VERSION:2.0",
    ...VTZ_BERLIN,
    "BEGIN:VEVENT",
    "DTSTART;TZID=Europe/Berlin:20260601T093000",
    "DTEND;TZID=Europe/Berlin:20260601T100000",
    "RRULE:FREQ=WEEKLY;COUNT=4",
    "DTSTAMP:20260501T000000Z",
    `UID:${uid}`,
    "SUMMARY:Planning",
    "ORGANIZER;CN=Robin Ash:mailto:robin.ash@example.org",
    `ATTENDEE;CN=Pat Quill;PARTSTAT=TENTATIVE:mailto:${GOOGLE_ADDRESS}`,
    "ATTENDEE;CN=Robin Ash;PARTSTAT=ACCEPTED:mailto:robin.ash@example.org",
    "LAST-MODIFIED:20260501T000000Z",
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR",
  ]);
}

/** An all-day event that repeats every year, from 2026-07-04. */
export function googleYearlyAllDay(uid: string): string {
  return ical([
    "BEGIN:VCALENDAR",
    "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "DTSTART;VALUE=DATE:20260704",
    "DTEND;VALUE=DATE:20260705",
    "RRULE:FREQ=YEARLY",
    "DTSTAMP:20260501T000000Z",
    `UID:${uid}`,
    "SUMMARY:Garden party",
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR",
  ]);
}

/** A one-time event in Tokyo time on 2026-06-20 at 18:00. */
export function googleOnceTokyo(uid: string, summary = "Dinner"): string {
  return ical([
    "BEGIN:VCALENDAR",
    "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
    "VERSION:2.0",
    ...VTZ_TOKYO,
    "BEGIN:VEVENT",
    "DTSTART;TZID=Asia/Tokyo:20260620T180000",
    "DTEND;TZID=Asia/Tokyo:20260620T200000",
    "DTSTAMP:20260501T000000Z",
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR",
  ]);
}

/** A one-time UTC event on 2026-06-{day} at 12:00 (for bulk calendars). */
export function googleOnceUtc(uid: string, day: number): string {
  const dd = String(((day - 1) % 28) + 1).padStart(2, "0");
  return ical([
    "BEGIN:VCALENDAR",
    "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    `DTSTART:202606${dd}T120000Z`,
    `DTEND:202606${dd}T130000Z`,
    "DTSTAMP:20260501T000000Z",
    `UID:${uid}`,
    `SUMMARY:Item ${uid}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ]);
}

/** A Google contact (vCard 3.0, as Google's CardDAV serves). */
export function googleVcard(uid: string, given: string, family: string): string {
  return [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `UID:${uid}`,
    `N:${family};${given};;;`,
    `FN:${given} ${family}`,
    `EMAIL;TYPE=INTERNET:${given.toLowerCase()}.${family.toLowerCase()}@example.net`,
    "TEL;TYPE=CELL:+1 555 0100",
    "END:VCARD",
  ].join("\r\n") + "\r\n";
}
