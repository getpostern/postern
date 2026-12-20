// A fake iCloud DAV server that sits UNDER tsdav. A test stubs `globalThis.fetch` with
// `server.fetch`, so every request the real default transport sends goes through tsdav's XML
// building, the shipped host guard (`makeGuardedFetch`) and tsdav's XML parsing before it reaches
// this file. Only the server is fake. That is what lets a test record what the iCloud path sends
// and what dav-core makes of each answer, including failed answers.
//
// The answers follow iCloud's shape as far as the shipped code documents it: the partition host
// `p##-{caldav,contacts}.icloud.com` named in the home set (with `:443`), path-only hrefs, the DAV
// namespace as the default namespace, bodies in CDATA. The front hosts (`caldav.icloud.com`,
// `contacts.icloud.com`) answer the account's paths as the partition host does: tsdav resolves a
// collection's path-only href against the service root, not against the home set, so the shipped
// code addresses collections on the front host. No answer here was captured from a real server:
// every account, address, event and person in this file is invented.

export const ICLOUD_USER = "me@icloud.com";
export const ICLOUD_PASSWORD = "abcd-efgh-ijkl-mnop";
const EXPECTED_AUTH = "Basic " + Buffer.from(`${ICLOUD_USER}:${ICLOUD_PASSWORD}`).toString("base64");

const DSID = "123456789";
const CALDAV_HOST = "caldav.icloud.com";
const CARDDAV_HOST = "contacts.icloud.com";
const CAL_PARTITION = "p07-caldav.icloud.com";
const CARD_PARTITION = "p07-contacts.icloud.com";
const KNOWN_HOSTS = new Set([CALDAV_HOST, CARDDAV_HOST, CAL_PARTITION, CARD_PARTITION]);

/** The home sets, as the principal names them (on the partition host). */
export const CAL_HOME_SET = `https://${CAL_PARTITION}/${DSID}/calendars/`;
export const CARD_HOME_SET = `https://${CARD_PARTITION}/${DSID}/carddavhome/`;
/** The collections, as the shipped code addresses them after discovery (on the front host). */
export const CAL_HOME = `https://${CALDAV_HOST}/${DSID}/calendars/home/`;
export const CAL_WORK = `https://${CALDAV_HOST}/${DSID}/calendars/work/`;
export const CAL_TASKS = `https://${CALDAV_HOST}/${DSID}/calendars/tasks/`;
export const CARD_BOOK = `https://${CARDDAV_HOST}/${DSID}/carddavhome/card/`;

const NS_CAL = "urn:ietf:params:xml:ns:caldav";
const NS_CARD = "urn:ietf:params:xml:ns:carddav";
const NS_CS = "http://calendarserver.org/ns/";

// ── What a request looked like ───────────────────────────────────────────────────────────

export interface WireRequest {
  readonly method: string;
  readonly url: string;
  readonly depth: string | null;
  /** True when the request carried the account's own Basic credential. */
  readonly withPassword: boolean;
  readonly body: string;
}

/** The local names of the elements inside the request's `<prop>` (tsdav writes them prefixed). */
function requestedProps(body: string): string[] {
  const m = /<d:prop>([\s\S]*?)<\/d:prop>/.exec(body);
  if (!m) return [];
  const names: string[] = [];
  for (const el of m[1].matchAll(/<([\w-]+:)?([\w-]+)\s*\/?>/g)) names.push(el[2]);
  return names;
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
  if (m) return decodeXml(m[1]);
  return null;
}

/**
 * One line per request, the shape the record compares: method, URL, depth, and what was asked.
 * A request without the account's credential says so; one with it says nothing extra.
 */
export function describeRequest(r: WireRequest): string {
  const parts = [r.method, r.url];
  if (r.depth != null) parts.push(`depth=${r.depth}`);
  if (r.method === "PROPFIND" && r.body) parts.push(`props=${requestedProps(r.body).join(",")}`);
  if (r.method === "REPORT") {
    const root = rootElement(r.body);
    parts.push(root);
    if (root === "sync-collection") {
      const token = requestedSyncToken(r.body);
      parts.push(`token=${token === null ? "(element absent)" : token === "" ? "(empty)" : token}`);
    }
    parts.push(`props=${requestedProps(r.body).join(",")}`);
    const hrefs = requestedHrefs(r.body);
    if (hrefs.length > 0) parts.push(`hrefs=${hrefs.join(",")}`);
  }
  if (!r.withPassword) parts.push("NO-PASSWORD");
  return parts.join(" ");
}

// ── The account the server holds ─────────────────────────────────────────────────────────

interface Member {
  etag: string;
  body: string;
  version: number;
  deleted: boolean;
}

interface Collection {
  readonly url: string;
  readonly name: string;
  readonly kind: "calendar" | "addressbook" | "inbox" | "outbox" | "notification";
  readonly displayName: string;
  readonly components: readonly string[];
  readonly members: Map<string, Member>;
  version: number;
  /** When set, a change report returns at most this many members and marks the answer cut (507). */
  pageSize: number | null;
}

function tokenFor(c: Collection, version: number): string {
  return `HwoQ-${c.name}-${version}`;
}
function ctagFor(c: Collection): string {
  return `FT=-@RU=${c.name}@S=${c.version}`;
}
function versionOfToken(c: Collection, token: string): number | null {
  const m = new RegExp(`^HwoQ-${c.name}-(\\d+)$`).exec(token);
  return m ? Number(m[1]) : null;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function pathOf(url: string): string {
  return new URL(url).pathname;
}

// ── Answers ──────────────────────────────────────────────────────────────────────────────

function xmlAnswer(body: string, status = 207): Response {
  return new Response(body, { status, headers: { "content-type": "text/xml; charset=UTF-8" } });
}

function multistatus(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<multistatus xmlns="DAV:">${inner}</multistatus>`;
}

/** One `<response>` with a 200 propstat for the props it has and a 404 propstat for the rest. */
function propResponse(href: string, asked: string[], have: Record<string, string>): string {
  const found = asked.filter((n) => n in have);
  const missing = asked.filter((n) => !(n in have));
  let out = `<response><href>${escapeXml(href)}</href>`;
  if (found.length > 0) {
    out += `<propstat><prop>${found.map((n) => have[n]).join("")}</prop><status>HTTP/1.1 200 OK</status></propstat>`;
  }
  if (missing.length > 0) {
    const empty = missing.map((n) => `<${n}/>`).join("");
    out += `<propstat><prop>${empty}</prop><status>HTTP/1.1 404 Not Found</status></propstat>`;
  }
  return out + "</response>";
}

function statusResponse(href: string, status: string): string {
  return `<response><href>${escapeXml(href)}</href><status>HTTP/1.1 ${status}</status></response>`;
}

/** An HTTP error answer, the way a DAV server or a proxy in front of one sends it. */
export function httpError(status: number, body = ""): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=UTF-8" } });
}

/** A web page with a success status, such as a captive portal or a maintenance page. */
export function htmlPage(status = 200): Response {
  return new Response("<!doctype html><html><body><h1>Service unavailable</h1></body></html>", {
    status,
    headers: { "content-type": "text/html; charset=UTF-8" },
  });
}

/** A refusal of the credential. */
export function unauthorized(): Response {
  return new Response("", {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="Apple"', "content-type": "text/plain" },
  });
}

/** The answer RFC 6578 gives to a sync-token the server no longer accepts. */
export function invalidSyncToken(): Response {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<error xmlns="DAV:"><valid-sync-token/></error>`,
    { status: 403, headers: { "content-type": "text/xml; charset=UTF-8" } },
  );
}

// ── The server ───────────────────────────────────────────────────────────────────────────

export type Override = (req: WireRequest) => Response | undefined;

export interface FakeIcloud {
  readonly fetch: typeof fetch;
  readonly requests: WireRequest[];
  /** The record lines for every request since the last `clearLog()`. */
  lines(): string[];
  clearLog(): void;
  /** Answer matching requests yourself (return undefined to let the server answer). */
  answer(override: Override | null): void;
  /** Add or change a member; returns its href (path form, as iCloud names it). */
  put(collectionUrl: string, name: string, body: string): string;
  remove(collectionUrl: string, name: string): string;
  /** The token a client would hold after reading the collection as it is now. */
  currentToken(collectionUrl: string): string;
  ctag(collectionUrl: string): string;
  /** Cut change reports for this collection into parts of at most `n` members. */
  cutReportsAt(collectionUrl: string, n: number | null): void;
}

export function fakeIcloud(): FakeIcloud {
  /** Collections by service and path: the front host and the partition host serve the same account. */
  const collections = new Map<string, Collection>();
  const keyOf = (url: string): string => {
    const u = new URL(url);
    const service = u.hostname === CALDAV_HOST || u.hostname === CAL_PARTITION ? "cal" : "card";
    return `${service}:${u.pathname}`;
  };
  const add = (
    url: string,
    name: string,
    kind: Collection["kind"],
    displayName: string,
    components: string[] = [],
  ) =>
    collections.set(keyOf(url), {
      url,
      name,
      kind,
      displayName,
      components,
      members: new Map(),
      version: 1,
      pageSize: null,
    });
  add(CAL_HOME, "home", "calendar", "Home", ["VEVENT"]);
  add(CAL_WORK, "work", "calendar", "Work", ["VEVENT"]);
  add(CAL_TASKS, "tasks", "calendar", "Reminders", ["VTODO"]);
  add(`https://${CALDAV_HOST}/${DSID}/calendars/inbox/`, "inbox", "inbox", "");
  add(`https://${CALDAV_HOST}/${DSID}/calendars/outbox/`, "outbox", "outbox", "");
  add(`https://${CALDAV_HOST}/${DSID}/calendars/notification/`, "notification", "notification", "");
  add(CARD_BOOK, "card", "addressbook", "Contacts");

  const requests: WireRequest[] = [];
  let logStart = 0;
  let override: Override | null = null;

  const col = (url: string): Collection => {
    const c = collections.get(keyOf(url));
    if (!c) throw new Error(`fake iCloud: no collection ${url}`);
    return c;
  };

  function resourcetypeXml(c: Collection): string {
    const inner =
      c.kind === "calendar"
        ? `<collection/><calendar xmlns="${NS_CAL}"/>`
        : c.kind === "addressbook"
          ? `<collection/><addressbook xmlns="${NS_CARD}"/>`
          : c.kind === "inbox"
            ? `<collection/><schedule-inbox xmlns="${NS_CAL}"/>`
            : c.kind === "outbox"
              ? `<collection/><schedule-outbox xmlns="${NS_CAL}"/>`
              : `<collection/><notification xmlns="${NS_CS}"/>`;
    return `<resourcetype>${inner}</resourcetype>`;
  }

  function collectionProps(c: Collection): Record<string, string> {
    const p: Record<string, string> = { resourcetype: resourcetypeXml(c) };
    if (c.kind === "calendar" || c.kind === "addressbook") {
      p.displayname = `<displayname>${escapeXml(c.displayName)}</displayname>`;
      p.getctag = `<getctag xmlns="${NS_CS}">${escapeXml(ctagFor(c))}</getctag>`;
      p["sync-token"] = `<sync-token>${escapeXml(tokenFor(c, c.version))}</sync-token>`;
      p["supported-report-set"] =
        "<supported-report-set>" +
        ["sync-collection", c.kind === "calendar" ? "calendar-multiget" : "addressbook-multiget"]
          .map((r) => `<supported-report><report><${r}/></report></supported-report>`)
          .join("") +
        "</supported-report-set>";
    }
    if (c.kind === "calendar") {
      p["supported-calendar-component-set"] =
        `<supported-calendar-component-set xmlns="${NS_CAL}">` +
        c.components.map((n) => `<comp name="${n}"/>`).join("") +
        "</supported-calendar-component-set>";
    }
    return p;
  }

  function memberHref(c: Collection, name: string): string {
    return pathOf(c.url) + name;
  }

  function serve(req: WireRequest): Response {
    const u = new URL(req.url);
    const path = u.pathname;
    if (!req.withPassword) return unauthorized();

    if (req.method === "GET") return httpError(405);

    // Discovery: .well-known points at the service root, the root names the principal, the
    // principal names the home set on the partition host.
    if (path === "/.well-known/caldav" || path === "/.well-known/carddav") {
      return new Response(null, { status: 301, headers: { location: "/" } });
    }
    if (path === "/" && (u.hostname === CALDAV_HOST || u.hostname === CARDDAV_HOST)) {
      const asked = requestedProps(req.body);
      return xmlAnswer(
        multistatus(
          propResponse("/", asked, {
            "current-user-principal": `<current-user-principal><href>/${DSID}/principal/</href></current-user-principal>`,
            resourcetype: "<resourcetype><collection/></resourcetype>",
          }),
        ),
      );
    }
    if (path === `/${DSID}/principal/`) {
      const asked = requestedProps(req.body);
      return xmlAnswer(
        multistatus(
          propResponse(path, asked, {
            "calendar-home-set": `<calendar-home-set xmlns="${NS_CAL}"><href xmlns="DAV:">https://${CAL_PARTITION}:443/${DSID}/calendars/</href></calendar-home-set>`,
            "addressbook-home-set": `<addressbook-home-set xmlns="${NS_CARD}"><href xmlns="DAV:">https://${CARD_PARTITION}:443/${DSID}/carddavhome/</href></addressbook-home-set>`,
          }),
        ),
      );
    }

    // A home set: itself plus its collections.
    const homeSet = keyOf(req.url).startsWith("cal:") ? CAL_HOME_SET : CARD_HOME_SET;
    if (path === pathOf(homeSet) && req.method === "PROPFIND") {
      const asked = requestedProps(req.body);
      const rows = [
        propResponse(pathOf(homeSet), asked, { resourcetype: "<resourcetype><collection/></resourcetype>" }),
      ];
      for (const c of collections.values()) {
        if (keyOf(c.url).startsWith(keyOf(homeSet)))
          rows.push(propResponse(pathOf(c.url), asked, collectionProps(c)));
      }
      return xmlAnswer(multistatus(rows.join("")));
    }

    const c = collections.get(keyOf(req.url));
    if (!c) return httpError(404);

    if (req.method === "PROPFIND") {
      const asked = requestedProps(req.body);
      const rows = [propResponse(pathOf(c.url), asked, collectionProps(c))];
      if (req.depth === "1") {
        for (const [name, m] of c.members) {
          if (m.deleted) continue;
          rows.push(
            propResponse(memberHref(c, name), asked, { getetag: `<getetag>${escapeXml(m.etag)}</getetag>` }),
          );
        }
      }
      return xmlAnswer(multistatus(rows.join("")));
    }

    if (req.method === "REPORT") {
      const root = rootElement(req.body);
      if (root === "sync-collection") return syncReport(c, req.body);
      if (root === "calendar-multiget" || root === "addressbook-multiget") {
        const dataEl = root === "calendar-multiget" ? "calendar-data" : "address-data";
        const ns = root === "calendar-multiget" ? NS_CAL : NS_CARD;
        const rows = requestedHrefs(req.body).map((href) => {
          const name = href.slice(pathOf(c.url).length);
          const m = c.members.get(name);
          if (!href.startsWith(pathOf(c.url)) || !m || m.deleted)
            return statusResponse(href, "404 Not Found");
          return propResponse(href, ["getetag", dataEl], {
            getetag: `<getetag>${escapeXml(m.etag)}</getetag>`,
            [dataEl]: `<${dataEl} xmlns="${ns}"><![CDATA[${m.body}]]></${dataEl}>`,
          });
        });
        return xmlAnswer(multistatus(rows.join("")));
      }
    }
    return httpError(400);
  }

  function syncReport(c: Collection, body: string): Response {
    const sent = requestedSyncToken(body);
    let since = 0;
    if (sent != null && sent !== "") {
      const v = versionOfToken(c, sent);
      if (v == null || v > c.version) return invalidSyncToken();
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
        : propResponse(memberHref(c, name), ["getetag"], {
            getetag: `<getetag>${escapeXml(m.etag)}</getetag>`,
          }),
    );
    if (cut) rows.push(statusResponse(pathOf(c.url), "507 Insufficient Storage"));
    const upTo = cut ? part[part.length - 1][1].version : c.version;
    return xmlAnswer(multistatus(rows.join("") + `<sync-token>${escapeXml(tokenFor(c, upTo))}</sync-token>`));
  }

  const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    const headers = new Headers(init?.headers);
    const req: WireRequest = {
      method: (init?.method ?? "GET").toUpperCase(),
      url,
      depth: headers.get("depth"),
      withPassword: headers.get("authorization") === EXPECTED_AUTH,
      body: typeof init?.body === "string" ? init.body : "",
    };
    if (!KNOWN_HOSTS.has(new URL(url).hostname)) throw new TypeError("fetch failed");
    requests.push(req);
    const resp = override?.(req) ?? serve(req);
    // A real fetch names the URL it answered; tsdav uses it as the href of a failed answer.
    Object.defineProperty(resp, "url", { value: url });
    return resp;
  };

  return {
    fetch: fetchImpl as typeof fetch,
    requests,
    lines: () => requests.slice(logStart).map(describeRequest),
    clearLog: () => {
      logStart = requests.length;
    },
    answer: (o) => {
      override = o;
    },
    put(url, name, body) {
      const c = col(url);
      c.version += 1;
      c.members.set(name, { etag: `"C=${c.version}@U=${name}"`, body, version: c.version, deleted: false });
      return memberHref(c, name);
    },
    remove(url, name) {
      const c = col(url);
      const m = c.members.get(name);
      if (!m) throw new Error(`fake iCloud: no member ${name}`);
      c.version += 1;
      c.members.set(name, { ...m, version: c.version, deleted: true });
      return memberHref(c, name);
    },
    currentToken: (url) => {
      const c = col(url);
      return tokenFor(c, c.version);
    },
    ctag: (url) => ctagFor(col(url)),
    cutReportsAt(url, n) {
      col(url).pageSize = n;
    },
  };
}
