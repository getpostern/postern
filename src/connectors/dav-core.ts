// dav-core — the provider-agnostic DAV layer shared by the iCloud CalDAV (calendar) and CardDAV
// (contacts) connectors (spec docs/specs/icloud-connector.md, ADR 0030).
//
// tsdav is the TRANSPORT ONLY (discovery + PROPFIND/REPORT/multiget). We NEVER trust its object
// mappers as a data boundary: the connectors parse the returned iCalendar / vCard bodies themselves
// (ical.js / vcard4). This module exposes the frozen dav-core surface (discoverCollections,
// syncCollection, ctagEtagDiff, multiget, davHealthProbe) plus an INJECTABLE transport seam — a
// DavTransport interface + a settable factory, mirroring gmail.ts's ImapClientFactory — so the
// connectors and tests fake the network (no real iCloud in tests).
//
// SECURITY (S1): cred.appPassword is the app-specific password (ASP). It is a CREDENTIAL — it MUST
// never be logged. tsdav's `debug` is off unless DEBUG is set; we set nothing. Every error thrown
// here is a clean, secret-free `apple: …` message (no ASP, username, or upstream body echoed).
//
// PARTITION HOST: iCloud shards accounts across p##-{caldav,contacts}.icloud.com hosts. The default
// transport RE-DISCOVERS the partition host on every call (createDAVClient → createAccount runs the
// .well-known + principal + home-set walk) and NEVER persists a p##- host (recon risk #1).
//
// ANSWERS: every answer the default transport reads is checked to be a multistatus before any entry
// in it is believed (see "Is this answer a multistatus?" below). A refusal, a server error or a web
// page fails the call as the network failing would; it is never read as an empty list. The record
// of what this path sends and returns is dav-core.wire.test.ts.

import { createDAVClient, DAVNamespaceShort } from "tsdav";
import type { DAVResponse } from "tsdav";

// ── Frozen public types (spec §Public signatures) ──────────────────────────────────

export type DavKind = "caldav" | "carddav";

export interface DavCredential {
  readonly username: string;
  readonly appPassword: string;
}

export interface DavCollection {
  readonly url: string;
  readonly displayName: string;
  readonly ctag: string | null;
  readonly syncToken: string | null;
}

/** A DAV resource body: the raw iCalendar / vCard text (parsed by the CONNECTOR, never by tsdav). */
export interface DavObject {
  readonly href: string;
  readonly etag: string;
  readonly body: string;
}

/** One href+etag from a Depth:1 getetag listing (the CardDAV / CalDAV-fallback diff primitive). */
export interface DavEtag {
  readonly href: string;
  readonly etag: string;
}

export interface SyncCollectionResult {
  changed: DavObject[];
  deletions: string[];
  nextToken: string;
}

export interface CtagEtagDiffResult {
  changed: string[];
  removedHrefs: string[];
  ctag: string;
}

// ── The injectable transport seam ───────────────────────────────────────────────────
// Every network operation dav-core needs, expressed tsdav-agnostically so a test can fake it with a
// plain object. The factory is credential-bound (mirrors gmail's ImapClientFactory taking options).

export interface DavTransport {
  /** .well-known + principal + home-set discovery → the account's collections (partition host resolved live). */
  discover(kind: DavKind): Promise<DavCollection[]>;
  /** RFC 6578 sync-collection REPORT. 404-in-report hrefs → deletions; returns the next sync-token. */
  syncCollection(collectionUrl: string, syncToken: string | null): Promise<SyncCollectionResult>;
  /** Cheap Depth:0 getctag probe (the change gate). null when the collection advertises none. */
  fetchCtag(collectionUrl: string): Promise<string | null>;
  /** Depth:1 getetag listing (member resources only — the collection self-href is excluded). */
  listEtags(collectionUrl: string): Promise<DavEtag[]>;
  /** calendar/address-book multiget of specific hrefs → their raw bodies. */
  multiget(kind: DavKind, collectionUrl: string, hrefs: string[]): Promise<DavObject[]>;
  /** PROPFIND Depth:0 auth probe. 401 ⇒ ASP revoked/wrong (ADR 0020 re-link). */
  healthProbe(kind: DavKind): Promise<{ ok: boolean; status: number }>;
}

export type DavTransportFactory = (cred: DavCredential) => DavTransport;

// ── The credential-bound default factory (settable for tests + connector injection) ─

let currentFactory: DavTransportFactory = defaultDavTransportFactory;

/** Override the process-wide default transport factory (tests). Pass null to restore the real one. */
export function setDavTransportFactory(factory: DavTransportFactory | null): void {
  currentFactory = factory ?? defaultDavTransportFactory;
}

/** The default factory the frozen free-functions (and un-injected connectors) use. */
export function getDavTransportFactory(): DavTransportFactory {
  return currentFactory;
}

// ── Pure diff helper (shared by the frozen ctagEtagDiff + the contacts connector) ───

/**
 * CardDAV (and CalDAV-fallback) change detection WITHOUT a sync-token (unreliable on iCloud): a
 * Depth:1 getetag listing diffed against the prior etag map. `changed` = hrefs new or whose etag
 * moved; `removedHrefs` = hrefs in `priorEtags` that VANISHED from the listing (deletions). Pass a
 * pre-fetched `knownCtag` to skip the redundant Depth:0 probe (the connector already gated on it).
 */
export async function runCtagEtagDiff(
  transport: DavTransport,
  collectionUrl: string,
  priorEtags: Record<string, string>,
  knownCtag?: string,
): Promise<CtagEtagDiffResult> {
  const ctag = knownCtag ?? (await transport.fetchCtag(collectionUrl)) ?? "";
  const listing = await transport.listEtags(collectionUrl);
  const seen = new Set<string>();
  const changed: string[] = [];
  for (const { href, etag } of listing) {
    seen.add(href);
    if (priorEtags[href] !== etag) changed.push(href);
  }
  const removedHrefs = Object.keys(priorEtags).filter((h) => !seen.has(h));
  return { changed, removedHrefs, ctag };
}

// ── The FROZEN dav-core surface (spec §Public signatures) ────────────────────────────

/** Re-discovers the per-account partition host every call — never persist p##- hosts (recon risk #1). */
export function discoverCollections(kind: DavKind, cred: DavCredential): Promise<DavCollection[]> {
  return getDavTransportFactory()(cred).discover(kind);
}

/** CalDAV: RFC 6578 sync-collection. Changed objects + next sync-token; removed = 404-in-report → deletions[]. */
export function syncCollection(
  collectionUrl: string,
  syncToken: string | null,
  cred: DavCredential,
): Promise<SyncCollectionResult> {
  return getDavTransportFactory()(cred).syncCollection(collectionUrl, syncToken);
}

/** CardDAV (+ CalDAV fallback): ctag-gated Depth:1 getetag listing diffed vs a prior etag map. */
export function ctagEtagDiff(
  collectionUrl: string,
  priorEtags: Record<string, string>,
  cred: DavCredential,
): Promise<CtagEtagDiffResult> {
  return runCtagEtagDiff(getDavTransportFactory()(cred), collectionUrl, priorEtags);
}

/** Fetch the collection's current getctag (the cheap change gate). */
export function fetchCtag(collectionUrl: string, cred: DavCredential): Promise<string | null> {
  return getDavTransportFactory()(cred).fetchCtag(collectionUrl);
}

export function multiget(
  kind: DavKind,
  collectionUrl: string,
  hrefs: string[],
  cred: DavCredential,
): Promise<DavObject[]> {
  return getDavTransportFactory()(cred).multiget(kind, collectionUrl, hrefs);
}

/** Cheap auth probe (PROPFIND Depth:0) — 401 ⇒ ASP revoked/wrong (ADR 0020 re-link health). */
export function davHealthProbe(
  kind: DavKind,
  cred: DavCredential,
): Promise<{ ok: boolean; status: number }> {
  return getDavTransportFactory()(cred).healthProbe(kind);
}

// ── SSRF / credential-exfil guard (security review block) ─────────────────────────────
//
// The ASP is sent as HTTP Basic (Authorization header, set by tsdav) on every DAV request. tsdav's
// discovery walk (.well-known → principal → home-set → partition host p##-{caldav,contacts}.icloud.com)
// and every collection URL it returns are SERVER-INFLUENCED, and fetch follows 30x redirects by
// default — so without a host allow-list the ASP could be redirected/discovered onto an attacker host.
// Two layers close it: (1) `assertIcloudHost` gates every collection URL a consumer touches + every URL
// discovery returns, and (2) `makeGuardedFetch` (injected into tsdav) host-checks EVERY request URL —
// including tsdav's internal discovery hops we never see — and follows redirects MANUALLY, refusing any
// 30x whose target leaves *.icloud.com with the credential never re-sent. No TLS bypass: https is
// REQUIRED (a downgrade to http:// would leak the ASP in cleartext) and rejectUnauthorized is untouched.

const ICLOUD_HOST_RE = /(^|\.)icloud\.com$/i;
const MAX_REDIRECTS = 5;

/**
 * Throw a secret-free error unless `url` is an https URL whose hostname is `icloud.com` or a subdomain
 * of it. Called before the ASP is attached to any request (and on every redirect Location). The error
 * never echoes the URL, the ASP, or the Apple ID.
 */
export function assertIcloudHost(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("apple: refusing to send credential to a malformed url");
  }
  if (parsed.protocol !== "https:" || !ICLOUD_HOST_RE.test(parsed.hostname)) {
    throw new Error("apple: refusing to send credential to a non-icloud host");
  }
}

/**
 * Wrap a base fetch so the ASP is NEVER sent to a non-*.icloud.com host. Each request URL is
 * host-checked (assertIcloudHost) BEFORE the network call; redirects are followed MANUALLY
 * (redirect:"manual") and each hop's Location is host-checked before the credential is re-sent, so a
 * 30x to a non-icloud host is refused with the ASP never leaving. Injected into tsdav via its `fetch`
 * override, so it covers tsdav's own discovery/partition-host hops. `base` defaults to the runtime
 * global fetch (read at call time so a late polyfill still applies).
 */
export function makeGuardedFetch(base?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const realFetch = base ?? globalThis.fetch;
    let currentUrl =
      input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    // Force manual redirect so WE decide each hop; preserve tsdav's init (headers/body/method) otherwise.
    const guardedInit: RequestInit = { ...(init ?? {}), redirect: "manual" };
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      assertIcloudHost(currentUrl); // throws (secret-free) BEFORE the credential is sent
      const resp = await realFetch(currentUrl, guardedInit);
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get("location");
        if (loc == null || loc === "") return resp; // a 30x without a Location — hand back as-is
        const nextUrl = new URL(loc, currentUrl).href;
        assertIcloudHost(nextUrl); // an off-icloud redirect target → throw; the ASP is NOT re-sent
        currentUrl = nextUrl;
        continue;
      }
      return resp;
    }
    throw new Error("apple: too many redirects");
  };
}

// ── The real tsdav-backed transport (the LIVE path; faked in every unit/db test) ─────
//
// Exercised only by the operator-assisted live smoke (spec acceptance) — NOT by CI, which injects a
// fake DavTransport. Kept defensive: tolerant prop extraction, secret-free errors, no logging.

const ICLOUD_CALDAV_URL = "https://caldav.icloud.com/";
const ICLOUD_CARDDAV_URL = "https://contacts.icloud.com/";

// The host-guarded fetch handed to EVERY tsdav client (connect + healthProbe): it host-checks each
// request URL (incl. tsdav's internal discovery/partition-host hops) and follows redirects manually,
// so the ASP can never be redirected/discovered onto a non-*.icloud.com host.
const guardedIcloudFetch = makeGuardedFetch();

const S = DAVNamespaceShort;
const CAL_PROPS = { [`${S.DAV}:getetag`]: {}, [`${S.CALDAV}:calendar-data`]: {} };
const CARD_PROPS = { [`${S.DAV}:getetag`]: {}, [`${S.CARDDAV}:address-data`]: {} };
// The sync-collection REPORT requests ONLY getetag: iCloud returns hrefs+etags there (never inline
// bodies), so the changed hrefs are multiget'd afterward to fetch the real bodies (see syncCollection).
const ETAG_ONLY_PROPS = { [`${S.DAV}:getetag`]: {} };

// tsdav (xml-js) CAMELCASES every response element name after stripping the namespace prefix
// (calendar-data → calendarData, address-data → addressData, sync-token → syncToken; getetag/getctag
// are unchanged) and wraps CDATA bodies as { _cdata }. So we read the CAMELCASE keys off r.props —
// NOT the on-the-wire kebab element names — and propStr unwraps the { _cdata } (was the #26 body-parse bug).
const DATA_KEY: Record<DavKind, string> = { caldav: "calendarData", carddav: "addressData" };

function serverUrlFor(kind: DavKind): string {
  return kind === "caldav" ? ICLOUD_CALDAV_URL : ICLOUD_CARDDAV_URL;
}

/**
 * Read a tsdav prop as a string. A value is either a plain string (getetag: `"\"etag\""`) or an
 * xml-js text node — calendar-data / address-data bodies arrive CDATA-wrapped as `{ _cdata: "<iCal>" }`
 * (also `{ _text }` / `{ value }` for non-CDATA text). Unwrap those to the inner string; anything else → null.
 */
function propStr(props: Record<string, unknown> | undefined, name: string): string | null {
  if (props == null) return null;
  const v = props[name];
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const key of ["_cdata", "_text", "value"]) {
      if (typeof o[key] === "string") return o[key] as string;
    }
  }
  return null;
}

/** Normalize an href for comparison (trailing content only; used to drop the collection self-href). */
function isSelfHref(href: string | undefined, collectionUrl: string): boolean {
  if (!href) return true;
  try {
    const a = new URL(href, collectionUrl).pathname.replace(/\/+$/, "");
    const b = new URL(collectionUrl, collectionUrl).pathname.replace(/\/+$/, "");
    return a === b;
  } catch {
    return href.replace(/\/+$/, "") === collectionUrl.replace(/\/+$/, "");
  }
}

function displayNameStr(v: unknown): string {
  if (typeof v === "string") return v;
  if (v != null && typeof v === "object") {
    const s = propStr(v as Record<string, unknown>, "value");
    if (s != null) return s;
  }
  return "";
}

// ── Is this answer a multistatus? ─────────────────────────────────────────────────────────
//
// tsdav hands back any answer it could not read as a multistatus (an HTTP error, a refusal, a body
// that is not XML such as a web page, an empty body, XML with another root) as ONE entry with no
// `props`, whose `href` is the URL that answered (tsdav davRequest). A multistatus with no
// <response> in it comes back as one entry with no `props`, no `raw` and no `href`. Every entry
// mapped from a <response> has `props`, and tsdav maps entries only from a 2xx XML multistatus.
//
// dav-core used to skip the first kind as if it were the collection's own entry, so a failed answer
// read as an empty list: a contacts listing that failed removed every contact, and a change report
// that failed let the position move past changes nobody read. Now a failed answer fails the call
// with the message the call already throws when the request cannot be sent, so it is classified as
// that failure is (src/sync/retryability.ts) and nothing is written from it.

/** The entries of a multistatus answer ([] for one with no entries), or null for a failed answer. */
function multistatusEntries(responses: DAVResponse[]): DAVResponse[] | null {
  if (responses.length === 1 && responses[0].props === undefined) {
    const only = responses[0];
    const noEntries = only.ok === true && only.raw === undefined && only.href === undefined;
    return noEntries ? [] : null;
  }
  if (responses.length === 0 || responses.some((r) => r.props === undefined)) return null;
  return responses;
}

/**
 * The entries of a multistatus answer, or throw `failure`. `allowNone` is for an answer where "no
 * entries" is a real result (a change report with nothing new). A listing or a Depth:0 read always
 * names at least the resource asked about, so an answer with no entries there is a failed answer.
 */
function entriesOrThrow(responses: DAVResponse[], failure: string, allowNone: boolean): DAVResponse[] {
  const entries = multistatusEntries(responses);
  if (entries == null || (entries.length === 0 && !allowNone)) throw new Error(failure);
  return entries;
}

/**
 * Did the server refuse the sync-token itself (RFC 6578 §3.2, the DAV:valid-sync-token
 * precondition)? That is a failed answer whose body names the precondition. tsdav keeps the body of
 * a failed answer as `raw` (the text, cut at 4 KiB). Only the precondition name is matched, never
 * other words of the server's.
 */
function refusesSyncToken(responses: DAVResponse[]): boolean {
  if (multistatusEntries(responses) != null) return false;
  const only = responses[0];
  return (
    only != null &&
    only.status >= 400 &&
    only.status < 500 &&
    typeof only.raw === "string" &&
    /valid-sync-token/.test(only.raw)
  );
}

/**
 * The token a change report gave (the multistatus's own DAV:sync-token), or null when the answer
 * carries none that tsdav kept. tsdav keeps the parsed answer as `raw` on each entry it mapped (an
 * answer with no entries has none), and camelCases the element, as tsdav itself reads it there.
 */
function reportToken(entries: DAVResponse[]): string | null {
  const multistatus: unknown = entries.find((r) => r.raw != null)?.raw?.multistatus;
  if (multistatus == null || typeof multistatus !== "object") return null;
  const token = propStr(multistatus as Record<string, unknown>, "syncToken");
  return token != null && token !== "" ? token : null;
}

/**
 * At most this many parts of one change report are read in one call. The bound only stops a server
 * that keeps cutting its answer with a new token each time; reaching it fails the call, so nothing is
 * stored. 200 parts of a few hundred changes each is tens of thousands of changes, more than a first
 * read of a large calendar, and it caps a looping server at 200 requests a poll.
 */
const MAX_REPORT_PARTS = 200;

/**
 * The form-independent key of an href: its path with percent-escapes decoded and no trailing slash
 * (the same rule as the calendar connector's re-read key). Two parts of one report, or a report and
 * the multiget after it, may name one resource in different forms; this key is how a later part's
 * word about an href replaces an earlier one. The hrefs returned are the ones the server wrote.
 */
function hrefKey(href: string, base: string): string {
  let path = href;
  try {
    path = new URL(href, base).pathname;
  } catch {
    // keep the raw form
  }
  return path
    .split("/")
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join("/")
    .replace(/\/+$/, "");
}

// The collection listing at the home set. These are the props, in the order, that tsdav's
// fetchCalendars / fetchAddressBooks ask for, so the request is the one iCloud has always been sent.
const CALENDAR_LIST_PROPS = {
  [`${S.CALDAV}:calendar-description`]: {},
  [`${S.CALDAV}:calendar-timezone`]: {},
  [`${S.DAV}:displayname`]: {},
  [`${S.CALDAV_APPLE}:calendar-color`]: {},
  [`${S.CALENDAR_SERVER}:getctag`]: {},
  [`${S.DAV}:resourcetype`]: {},
  [`${S.CALDAV}:supported-calendar-component-set`]: {},
  [`${S.DAV}:sync-token`]: {},
};
const BOOK_LIST_PROPS = {
  [`${S.DAV}:displayname`]: {},
  [`${S.CALENDAR_SERVER}:getctag`]: {},
  [`${S.DAV}:resourcetype`]: {},
  [`${S.DAV}:sync-token`]: {},
};

function resourceTypes(r: DAVResponse): string[] {
  const rt = r.props?.resourcetype;
  return rt != null && typeof rt === "object" ? Object.keys(rt) : [];
}

/** The component names a calendar advertises (`<comp name="VEVENT"/>`, one or many). */
function componentNames(compSet: unknown): string[] {
  const comps = Array.isArray(compSet) ? compSet : compSet != null && typeof compSet === "object" ? [compSet] : [];
  return comps
    .map((c) => (c as { _attributes?: { name?: unknown } } | null)?._attributes?.name)
    .filter((n): n is string => typeof n === "string" && n.length > 0);
}

/**
 * The event calendars in a home-set listing, mapped as tsdav's fetchCalendars mapped them: an href
 * is resolved against the account's root URL (not the home set), and a calendar is kept only when it
 * advertises VEVENT. (The old comment said a calendar with no component set was kept; the code it
 * described dropped it, and this keeps that behaviour.)
 */
function calendarsFrom(entries: DAVResponse[], rootUrl: string): DavCollection[] {
  return entries
    .filter((r) => resourceTypes(r).includes("calendar"))
    .filter((r) => componentNames(r.props?.supportedCalendarComponentSet?.comp).includes("VEVENT"))
    .map((r) => ({
      url: new URL(r.href ?? "", rootUrl).href,
      displayName: displayNameStr(r.props?.displayname?._cdata ?? r.props?.displayname),
      ctag: r.props?.getctag ?? null,
      syncToken: r.props?.syncToken ?? null,
    }));
}

/** The address books in a home-set listing, mapped as tsdav's fetchAddressBooks mapped them. */
function addressBooksFrom(entries: DAVResponse[], rootUrl: string): DavCollection[] {
  return entries
    .filter((r) => resourceTypes(r).includes("addressbook"))
    .map((r) => {
      const name: unknown = r.props?.displayname?._cdata ?? r.props?.displayname;
      return {
        url: new URL(r.href ?? "", rootUrl).href,
        displayName: typeof name === "string" ? name : "",
        ctag: r.props?.getctag ?? null,
        syncToken: r.props?.syncToken ?? null,
      };
    });
}

type TsdavClient = Awaited<ReturnType<typeof createDAVClient>>;

/** Build a tsdav client + a discovered account for the kind (partition host resolved here, never persisted). */
async function connect(
  kind: DavKind,
  cred: DavCredential,
): Promise<{ client: TsdavClient; account: Awaited<ReturnType<TsdavClient["createAccount"]>> }> {
  const serverUrl = serverUrlFor(kind);
  assertIcloudHost(serverUrl); // explicit entry check (serverUrl is ours; the guard documents intent)
  let client: TsdavClient;
  try {
    client = await createDAVClient({
      serverUrl,
      credentials: { username: cred.username, password: cred.appPassword },
      authMethod: "Basic",
      defaultAccountType: kind,
      // Host-guarded fetch: the ASP never leaves *.icloud.com, redirects followed manually (SSRF guard).
      fetch: guardedIcloudFetch,
    });
  } catch {
    throw new Error("apple: DAV connect failed");
  }
  try {
    const account = await client.createAccount({
      account: { serverUrl, accountType: kind },
      loadCollections: false,
      loadObjects: false,
    });
    return { client, account };
  } catch {
    throw new Error("apple: DAV account discovery failed");
  }
}

function defaultDavTransportFactory(cred: DavCredential): DavTransport {
  return {
    async discover(kind) {
      const { client, account } = await connect(kind, cred);
      const failure = "apple: DAV collection discovery failed";
      // The home-set listing is read here rather than through tsdav's fetchCalendars /
      // fetchAddressBooks, which return [] for a failed answer (no calendars, no error) and send one
      // supported-report-set PROPFIND per collection whose answer dav-core never read.
      let raw: DavCollection[];
      try {
        if (!account.homeUrl) throw new Error(failure);
        const res = await client.propfind({
          url: account.homeUrl,
          props: kind === "caldav" ? CALENDAR_LIST_PROPS : BOOK_LIST_PROPS,
          depth: "1",
        });
        const entries = entriesOrThrow(res, failure, false);
        const rootUrl = account.rootUrl ?? "";
        // Skip VTODO-only collections (spec): a calendar is kept only when it advertises VEVENT.
        raw = kind === "caldav" ? calendarsFrom(entries, rootUrl) : addressBooksFrom(entries, rootUrl);
      } catch {
        throw new Error(failure);
      }
      // Validate the partition host of EVERY discovered collection URL BEFORE any consumer attaches
      // the ASP to it (outside the try so the refusal surfaces its own message, not the generic mask).
      for (const c of raw) assertIcloudHost(c.url);
      return raw;
    },

    async syncCollection(collectionUrl, syncToken) {
      assertIcloudHost(collectionUrl); // never attach the ASP to a non-icloud collection URL
      const kind = kindOfUrl(collectionUrl);
      const { client } = await connect(kind, cred);
      const failure = "apple: sync-collection failed";
      const report = async (token: string | null): Promise<DAVResponse[]> => {
        try {
          return await client.syncCollection({
            url: collectionUrl,
            // iCloud's sync-collection returns hrefs+etags, NOT inline bodies — ask for getetag only and
            // multiget the changed hrefs below. (Requesting calendar-data here just wastes the round-trip.)
            props: ETAG_ONLY_PROPS,
            syncLevel: 1,
            syncToken: token ?? undefined,
          });
        } catch {
          throw new Error(failure);
        }
      };
      let from = syncToken;
      let responses = await report(from);
      // A token the server no longer accepts (the DAV:valid-sync-token precondition, RFC 6578 §3.2)
      // means: read the collection again from the start, as the RFC tells a client to. Once a refusal
      // is an error, the alternative is a connection that fails on every poll for good. (main read
      // this answer as "nothing changed" and jumped to the newest position, skipping every change
      // since the old token.) The full read returns every member as changed; a member removed while
      // the token was stale is not in it, so it is not reported removed.
      if (from != null && refusesSyncToken(responses)) {
        from = null;
        responses = await report(null);
      }
      // A server may cut the list of changes into parts (RFC 6578 §3.6): a part that is not the last
      // has a 507 entry and a token to continue from. Every part is read, and its changed bodies
      // fetched, before any position is returned; a failure in any part fails the whole call, so the
      // caller keeps the position it had. (main read the first part only and then took the
      // collection's newest token, skipping every later part.) A later part says the newer thing
      // about an href, so it replaces what an earlier part said.
      const removed = new Map<string, string>(); // key → the href the report named
      const bodies = new Map<string, DavObject>(); // key → the changed body, as the multiget gave it
      const etagByKey = new Map<string, string>();
      const asked = new Set<string>([from ?? ""]);
      let partToken: string | null = null;
      for (let part = 1; ; part++) {
        const entries = entriesOrThrow(responses, failure, true);
        partToken = reportToken(entries);
        const cut = entries.some((r) => r.status === 507);
        // Partition into deletions (404 / bodyless 4xx) vs changed hrefs. A DELETION is signalled by the
        // report's HTTP status (tsdav drops the props of a non-2xx propstat, so a 404 arrives props-empty)
        // — NEVER by an absent body: the report carries no bodies at all, so "no body" is not a deletion.
        const changedHrefs: string[] = [];
        for (const r of entries) {
          // The 507 marks the cut. It names the collection, in whatever form the server writes it.
          if (r.status === 507) continue;
          const href = r.href;
          if (href == null || isSelfHref(href, collectionUrl)) continue;
          const key = hrefKey(href, collectionUrl);
          const status = typeof r.status === "number" ? r.status : undefined;
          const hasProps = r.props != null && Object.keys(r.props).length > 0;
          if (status === 404 || (status != null && status >= 400 && status < 500 && !hasProps)) {
            removed.set(key, href);
            bodies.delete(key);
            continue;
          }
          removed.delete(key);
          changedHrefs.push(href);
          const etag = propStr(r.props, "getetag");
          if (etag != null) etagByKey.set(key, etag);
        }
        // Fetch the changed bodies with a multiget (the calendar-data / address-data come back here).
        if (changedHrefs.length > 0) {
          for (const o of await this.multiget(kind, collectionUrl, changedHrefs)) {
            bodies.set(hrefKey(o.href, collectionUrl), o);
          }
        }
        if (!cut) break;
        // A cut answer must say where to go on from, somewhere it has not already been, and the parts
        // must end. Otherwise the list cannot be read to its end, and no position is safe to return.
        if (partToken == null || asked.has(partToken) || part >= MAX_REPORT_PARTS) throw new Error(failure);
        asked.add(partToken);
        responses = await report(partToken);
      }
      const changed: DavObject[] = [...bodies].map(([key, o]) => ({
        href: o.href,
        etag: o.etag || etagByKey.get(key) || "",
        body: o.body,
      }));
      const deletions = [...removed.values()];
      // The position is the one the last part gave. An answer with no entries carries none that tsdav
      // keeps, and then the collection's token is read afterwards, as main did for every answer.
      const nextToken = partToken ?? (await this.fetchSyncToken(collectionUrl)) ?? from ?? "";
      return { changed, deletions, nextToken };
    },

    // Not on the frozen DavTransport interface — an internal helper the default transport uses to
    // read the collection's current DAV:sync-token after a sync-collection report.
    async fetchSyncToken(collectionUrl: string): Promise<string | null> {
      assertIcloudHost(collectionUrl);
      const { client } = await connect(kindOfUrl(collectionUrl), cred);
      try {
        const res = await client.propfind({
          url: collectionUrl,
          props: { [`${S.DAV}:sync-token`]: {} },
          depth: "0",
        });
        // A failed answer reads as "no token", as a failed request does: the caller then keeps the
        // position it already had, which is never past anything unread.
        const entries = multistatusEntries(res);
        // tsdav camelCases the response element: <D:sync-token> → props.syncToken (NOT "sync-token").
        return entries == null ? null : propStr(entries[0]?.props, "syncToken");
      } catch {
        return null;
      }
    },

    async fetchCtag(collectionUrl) {
      assertIcloudHost(collectionUrl);
      const { client } = await connect(kindOfUrl(collectionUrl), cred);
      const failure = "apple: ctag probe failed";
      try {
        const res = await client.propfind({
          url: collectionUrl,
          props: { [`${S.CALENDAR_SERVER}:getctag`]: {} },
          depth: "0",
        });
        return propStr(entriesOrThrow(res, failure, false)[0]?.props, "getctag");
      } catch {
        throw new Error(failure);
      }
    },

    async listEtags(collectionUrl) {
      assertIcloudHost(collectionUrl);
      const { client } = await connect(kindOfUrl(collectionUrl), cred);
      let res: DAVResponse[];
      try {
        res = await client.propfind({
          url: collectionUrl,
          props: { [`${S.DAV}:getetag`]: {} },
          depth: "1",
        });
      } catch {
        throw new Error("apple: etag listing failed");
      }
      const out: DavEtag[] = [];
      for (const r of entriesOrThrow(res, "apple: etag listing failed", false)) {
        if (r.href == null || isSelfHref(r.href, collectionUrl)) continue;
        const etag = propStr(r.props, "getetag");
        if (etag != null) out.push({ href: r.href, etag });
      }
      return out;
    },

    async multiget(kind, collectionUrl, hrefs) {
      if (hrefs.length === 0) return [];
      assertIcloudHost(collectionUrl); // the multiget REPORT is issued to this URL with the ASP
      const { client } = await connect(kind, cred);
      let res: DAVResponse[];
      try {
        res =
          kind === "caldav"
            ? await client.calendarMultiGet({
                url: collectionUrl,
                props: CAL_PROPS,
                objectUrls: hrefs,
                depth: "1",
              })
            : await client.addressBookMultiGet({
                url: collectionUrl,
                props: CARD_PROPS,
                objectUrls: hrefs,
                depth: "1",
              });
      } catch {
        throw new Error("apple: multiget failed");
      }
      // tsdav's multiget already throws for an HTTP error. It returns [] for an empty body or a
      // multistatus with no entries, and a web page as one entry without props: none of those is an
      // answer to the hrefs that were asked for.
      const dataKey = DATA_KEY[kind];
      const out: DavObject[] = [];
      for (const r of entriesOrThrow(res, "apple: multiget failed", false)) {
        if (r.href == null || isSelfHref(r.href, collectionUrl)) continue;
        const body = propStr(r.props, dataKey);
        if (body == null) continue;
        out.push({ href: r.href, etag: propStr(r.props, "getetag") ?? "", body });
      }
      return out;
    },

    async healthProbe(kind) {
      const serverUrl = serverUrlFor(kind);
      assertIcloudHost(serverUrl);
      try {
        const client = await createDAVClient({
          serverUrl,
          credentials: { username: cred.username, password: cred.appPassword },
          authMethod: "Basic",
          defaultAccountType: kind,
          // Host-guarded fetch (SSRF guard): the ASP never leaves *.icloud.com even under a redirect.
          fetch: guardedIcloudFetch,
        });
        const res = await client.propfind({
          url: serverUrl,
          props: { [`${S.DAV}:current-user-principal`]: {} },
          depth: "0",
        });
        const status = res[0]?.status ?? 0;
        return { ok: status > 0 && status < 400, status };
      } catch {
        // A thrown auth failure surfaces as unreachable (status 0) → caller treats as unhealthy.
        return { ok: false, status: 0 };
      }
    },
  } as DavTransport & {
    fetchSyncToken(collectionUrl: string): Promise<string | null>;
  };
}

/** Which DAV flavor a collection URL belongs to (contacts host ⇒ carddav, else caldav). */
function kindOfUrl(url: string): DavKind {
  return /contact|carddav|addressbook/i.test(url) ? "carddav" : "caldav";
}
