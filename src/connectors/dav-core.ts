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
//
// TWO PROFILES. The default transport is iCloud's, unchanged: it finds the account by asking the
// server which account is signed in. `googleDavTransportFactory` (bottom of this file) is Google's:
// Google's CalDAV server does not answer that question, so the calendar side reads the account's own
// address directly; its hosts are exact names; each call is told its kind; and its errors say which
// of "refused", "try again" and "could not be read" happened (see "Google" below).

import {
  createDAVClient,
  DAVNamespace,
  DAVNamespaceShort,
  createAccount,
  davRequest,
  getDAVAttribute,
  propfind as davPropfind,
  syncCollection as davSyncCollection,
} from "tsdav";
import type { DAVResponse } from "tsdav";
import { RetryableError } from "../sync/errors.js";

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
  /**
   * The listing names this member but did not give its etag (a refused or failed propstat). It is
   * there, so it is not removed, and nothing is known about it, so it is not fetched.
   */
  readonly unreadable?: true;
}

export interface SyncCollectionResult {
  changed: DavObject[];
  deletions: string[];
  nextToken: string;
  /**
   * True when this was a read from the start (no token, or a token the server refused): the report
   * then lists every member and names no removal, so a member the caller holds that is not in
   * `members` is gone. Absent from transports that never read from the start on their own.
   */
  fullRead?: boolean;
  /** On a full read: every member href the report listed (readable or not), as the server wrote it. */
  members?: string[];
  /**
   * Changed members whose body was asked for and did not come back (left out of the multiget answer,
   * or a 5xx or other non-404 status on its own entry), and members the report listed as changed
   * with a refusal on their entry (a 403). None of them is removed; none was read. A caller that
   * stores the position past them skips their change, so it must not (see the calendar and contacts
   * connectors). Absent from transports that never leave a change unread.
   */
  unread?: string[];
}

export interface CtagEtagDiffResult {
  changed: string[];
  removedHrefs: string[];
  ctag: string;
  /** key (davHrefKey) → the etag the listing gave, for every member listed with one. */
  etags?: Record<string, string>;
  /** Members the listing names but cannot give an etag for (there, but not readable now), as written. */
  unreadableHrefs?: string[];
}

// ── The injectable transport seam ───────────────────────────────────────────────────
// Every network operation dav-core needs, expressed tsdav-agnostically so a test can fake it with a
// plain object. The factory is credential-bound (mirrors gmail's ImapClientFactory taking options).

// `kind` on the three URL-only calls: the caller says which kind of collection the URL is. A
// transport that is not told falls back to guessing from the URL (iCloud's hosts make that safe);
// the Google transport refuses to guess, because a Google calendar URL carries the account address
// and an address with "contact" in it would read a calendar as an address book.
export interface DavTransport {
  /** .well-known + principal + home-set discovery → the account's collections (partition host resolved live). */
  discover(kind: DavKind): Promise<DavCollection[]>;
  /** RFC 6578 sync-collection REPORT. 404-in-report hrefs → deletions; returns the next sync-token. */
  syncCollection(collectionUrl: string, syncToken: string | null, kind?: DavKind): Promise<SyncCollectionResult>;
  /** Cheap Depth:0 getctag probe (the change gate). null when the collection advertises none. */
  fetchCtag(collectionUrl: string, kind?: DavKind): Promise<string | null>;
  /** Depth:1 getetag listing (member resources only — the collection self-href is excluded). */
  listEtags(collectionUrl: string, kind?: DavKind): Promise<DavEtag[]>;
  /** calendar/address-book multiget of specific hrefs → their raw bodies. */
  multiget(kind: DavKind, collectionUrl: string, hrefs: string[]): Promise<DavObject[]>;
  /** PROPFIND Depth:0 auth probe. 401 ⇒ ASP revoked/wrong (ADR 0020 re-link). */
  healthProbe(kind: DavKind): Promise<{ ok: boolean; status: number }>;
}

export type DavTransportFactory = (cred: DavCredential) => DavTransport;

/**
 * How a DAV connector names itself in what it throws and logs: the provider key its messages start
 * with, and the words for a credential with no password or no account name. iCloud's are the
 * defaults; the Google composite passes its own.
 */
export interface DavConnectorNames {
  readonly provider: string;
  readonly missingCredential: string;
}

export const ICLOUD_NAMES: DavConnectorNames = {
  provider: "apple",
  missingCredential: "apple: missing app-specific password or Apple ID",
};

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
  kind?: DavKind,
): Promise<CtagEtagDiffResult> {
  const ctag = knownCtag ?? (await transport.fetchCtag(collectionUrl, kind)) ?? "";
  const listing = await transport.listEtags(collectionUrl, kind);
  // Both sides are compared by key (davHrefKey): a listing that writes an href in another form than
  // the stored one names the same member. `changed` keeps the listing's own form (it is sent).
  const prior = new Map<string, string>();
  for (const [href, etag] of Object.entries(priorEtags)) prior.set(davHrefKey(href, collectionUrl), etag);
  const seen = new Set<string>();
  const changed: string[] = [];
  const etags: Record<string, string> = {};
  const unreadableHrefs: string[] = [];
  for (const { href, etag, unreadable } of listing) {
    const key = davHrefKey(href, collectionUrl);
    if (seen.has(key)) continue;
    seen.add(key);
    if (unreadable) {
      // There, but not readable now: keep what is stored, fetch nothing (the caller counts it).
      unreadableHrefs.push(href);
      continue;
    }
    etags[key] = etag;
    if (prior.get(key) !== etag) changed.push(href);
  }
  const removedHrefs = Object.keys(priorEtags).filter((h) => !seen.has(davHrefKey(h, collectionUrl)));
  return { changed, removedHrefs, ctag, etags, unreadableHrefs };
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
  // tsdav turns text that is all digits into a number (only when the number is exact: a longer run of
  // digits stays text), so "<getctag>63912</getctag>" arrives as 63912. Its decimal form is the text.
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const key of ["_cdata", "_text", "value"]) {
      if (typeof o[key] === "string") return o[key] as string;
      if (typeof o[key] === "number" && Number.isSafeInteger(o[key])) return String(o[key]);
    }
  }
  return null;
}

/**
 * THE key of an href, made here and nowhere else. A server names one resource in more than one form:
 * relative or absolute, "@" or "%40" in the account's address, with or without a trailing slash. Two
 * hrefs with one key are one resource. The key is the path, each segment with its escapes read and
 * then written again in one form (so "a%2Fb" stays one segment), with no trailing slash. Every store
 * and every lookup of an href uses it: the change report, the multiget, the listing, a collection's own
 * entry, and the cursors of the calendar and contacts connectors. What is sent to a server is always
 * an href the server wrote, never a key.
 */
export function davHrefKey(href: string, base: string): string {
  let path = href;
  try {
    path = new URL(href, base).pathname;
  } catch {
    // keep the raw form
  }
  return path
    .split("/")
    .map((seg) => {
      let read = seg;
      try {
        read = decodeURIComponent(seg);
      } catch {
        // a malformed escape: the segment as it was (still one form)
      }
      return encodeURIComponent(read);
    })
    .join("/")
    .replace(/\/+$/, "");
}

/** Is this href the collection's own entry (in any form), or no href at all? */
function isSelfHref(href: string | undefined, collectionUrl: string): boolean {
  if (!href) return true;
  return davHrefKey(href, collectionUrl) === davHrefKey(collectionUrl, collectionUrl);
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
function entriesOrThrow(
  responses: DAVResponse[],
  failure: string | ((responses: DAVResponse[]) => Error),
  allowNone: boolean,
): DAVResponse[] {
  const entries = multistatusEntries(responses);
  if (entries == null || (entries.length === 0 && !allowNone)) {
    throw typeof failure === "string" ? new Error(failure) : failure(responses);
  }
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
 * At most this many parts of one change report are read in one call. The bound stops a server that
 * keeps cutting its answer with a new token each time; reaching it fails the call with its own words
 * (io.tooLong), so nothing is stored. 200 parts is 50,000 changes at Google's 250 a part, more than a
 * first read of a large calendar, and it caps a looping server at 200 requests a poll. Nothing carries
 * over between polls, so a collection past the bound fails every poll the same way until it has fewer
 * changes to read (see the message).
 */
const MAX_REPORT_PARTS = 200;

/** The words for a list of changes past MAX_REPORT_PARTS: what happened, and that nothing was stored. */
function tooLongMessage(provider: string, kind: DavKind): string {
  const what = kind === "caldav" ? "calendar" : "contacts";
  return (
    `${provider}: ${what} list of changes too long — one ${what} sent more than ${MAX_REPORT_PARTS} parts, ` +
    "more than one sync reads, so nothing was stored"
  );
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

/** What reading one change report needs from a transport (see readChangesInParts). */
interface ChangeReportIo {
  /** One sync-collection REPORT from `token`. Throws the call's failure when the request fails. */
  report(token: string | null): Promise<DAVResponse[]>;
  /** The bodies of these member hrefs, and the ones it says are gone (a multiget). Throws the call's failure. */
  multiget(hrefs: string[]): Promise<MultigetAnswer>;
  /** The collection's current token, or null (lenient: a failure reads as none). */
  collectionToken(): Promise<string | null>;
  /** The error for an answer that is not a multistatus, or for a list that cannot be read to its end. */
  failed(responses: DAVResponse[]): Error;
  /** The error for a list of changes with more parts than one call reads (MAX_REPORT_PARTS). */
  tooLong(): Error;
}

/** What one multiget answered, entry by entry. */
interface MultigetAnswer {
  /** The bodies that came back. */
  objects: DavObject[];
  /** Members whose own entry says 404: removed (between the report and the multiget, say). */
  gone: string[];
}

/**
 * The multiget REPORT body, as tsdav's calendarMultiGet / addressBookMultiGet build it (same element
 * order, same namespaces), so the request on the wire is the one that has always been sent. dav-core
 * sends it itself because tsdav's multiget fails the whole answer when ONE entry is not 2xx: one
 * event deleted during the read would fail every other event with it.
 */
function multigetInit(kind: DavKind, hrefs: string[], headers: Record<string, string>) {
  return {
    method: "REPORT" as const,
    headers: { depth: "1", ...headers },
    namespace: kind === "caldav" ? "c" : "card",
    body:
      kind === "caldav"
        ? {
            "calendar-multiget": {
              _attributes: getDAVAttribute([DAVNamespace.DAV, DAVNamespace.CALDAV]),
              [`${S.DAV}:prop`]: CAL_PROPS,
              [`${S.DAV}:href`]: hrefs,
            },
          }
        : {
            "addressbook-multiget": {
              _attributes: getDAVAttribute([DAVNamespace.DAV, DAVNamespace.CARDDAV]),
              [`${S.DAV}:prop`]: CARD_PROPS,
              [`${S.DAV}:href`]: hrefs,
            },
          },
  };
}

/**
 * Read a multiget answer entry by entry: a body that came back, a member whose own entry is 404
 * (gone), or neither (a 5xx, a 403, an entry with no body: not back, and not removed).
 */
function multigetEntries(kind: DavKind, collectionUrl: string, answer: DAVResponse[]): MultigetAnswer {
  const { entries, statuses } = perHref(answer);
  const dataKey = DATA_KEY[kind];
  const objects: DavObject[] = [];
  const gone: string[] = [];
  entries.forEach((r, i) => {
    if (r.href == null || isSelfHref(r.href, collectionUrl)) return;
    if (statuses[i] === 404) {
      gone.push(r.href);
      return;
    }
    if (statuses[i] >= 300) return;
    const body = propStr(r.props, dataKey);
    if (body == null) return;
    objects.push({ href: r.href, etag: propStr(r.props, "getetag") ?? "", body });
  });
  return { objects, gone };
}

/**
 * Each entry's own status, read from its status line. tsdav reads a status line only when it has a
 * reason phrase ("HTTP/1.1 507 Insufficient Storage"); RFC 9110 lets the phrase be empty
 * ("HTTP/1.1 507"), and tsdav then gives the status of the whole answer (207) instead. tsdav maps the
 * entries from the parsed answer in order, one per <response>, so entry i is response i.
 */
function ownStatuses(entries: DAVResponse[]): number[] {
  const raw: unknown = entries.find((r) => r.raw != null)?.raw?.multistatus?.response;
  const bodies: unknown[] = Array.isArray(raw) ? raw : raw != null ? [raw] : [];
  return entries.map((r, i) => {
    const line: unknown = bodies.length === entries.length ? (bodies[i] as { status?: unknown } | null)?.status : undefined;
    const m = typeof line === "string" ? /^\S+\s+(\d{3})(?:\s|$)/.exec(line.trim()) : null;
    return m ? Number(m[1]) : r.status;
  });
}

/**
 * One entry per href, each with its entry's own status. RFC 4918 (§14.24) lets one <response> name
 * several hrefs with one status ("two members are gone": href, href, 404); tsdav then gives `href` as
 * an array. Read as one href, both members were missed: their removal was lost and their rows stayed
 * live. Every reader of an answer reads it through this.
 */
function perHref(entries: DAVResponse[]): { entries: DAVResponse[]; statuses: number[] } {
  const statuses = ownStatuses(entries);
  const out: DAVResponse[] = [];
  const st: number[] = [];
  entries.forEach((r, i) => {
    const raw: unknown = r.href;
    for (const h of Array.isArray(raw) ? raw : [raw]) {
      out.push({ ...r, href: h == null ? undefined : String(h) });
      st.push(statuses[i]);
    }
  });
  return { entries: out, statuses: st };
}

/**
 * RFC 6578 sync-collection, read to its end: every part, its changed bodies, then one position. The
 * same for every profile; only the requests and the errors differ (`io`).
 */
async function readChangesInParts(
  collectionUrl: string,
  syncToken: string | null,
  io: ChangeReportIo,
): Promise<SyncCollectionResult> {
  let from = syncToken;
  let responses = await io.report(from);
  // A token the server no longer accepts (the DAV:valid-sync-token precondition, RFC 6578 §3.2)
  // means: read the collection again from the start, as the RFC tells a client to. Once a refusal
  // is an error, the alternative is a connection that fails on every poll for good. (main read
  // this answer as "nothing changed" and jumped to the newest position, skipping every change
  // since the old token.) The full read returns every member as changed; a member removed while
  // the token was stale is not in it, so it is not reported removed.
  if (from != null && refusesSyncToken(responses)) {
    from = null;
    responses = await io.report(null);
  }
  // A server may cut the list of changes into parts (RFC 6578 §3.6): a part that is not the last
  // has a 507 entry and a token to continue from. Every part is read, and its changed bodies
  // fetched, before any position is returned; a failure in any part fails the whole call, so the
  // caller keeps the position it had. (main read the first part only and then took the
  // collection's newest token, skipping every later part.) A later part says the newer thing
  // about an href, so it replaces what an earlier part said.
  const removed = new Map<string, string>(); // key → the href the report named
  const bodies = new Map<string, DavObject>(); // key → the changed body, as the multiget gave it
  const present = new Map<string, string>(); // key → a member the report listed (for a full read)
  const unread = new Map<string, string>(); // key → a changed member that was not read (see `unread`)
  const etagByKey = new Map<string, string>();
  const asked = new Set<string>([from ?? ""]);
  let partToken: string | null = null;
  for (let part = 1; ; part++) {
    const answer = entriesOrThrow(responses, io.failed, true);
    partToken = reportToken(answer);
    const { entries, statuses } = perHref(answer);
    const cut = statuses.some((st) => st === 507);
    // A member is REMOVED only when its entry says 404 (RFC 6578 §3.5.2). Any other refusal of one
    // entry ("403 Forbidden") says the member is there but cannot be read now: it is neither removed
    // nor fetched, and the caller keeps what it holds. An absent body never means removed either: the
    // report carries no bodies at all.
    const changedHrefs: string[] = [];
    entries.forEach((r, i) => {
      // The 507 marks the cut. It names the collection, in whatever form the server writes it.
      if (statuses[i] === 507) return;
      const href = r.href;
      if (href == null || isSelfHref(href, collectionUrl)) return;
      const key = davHrefKey(href, collectionUrl);
      if (statuses[i] === 404) {
        removed.set(key, href);
        bodies.delete(key);
        present.delete(key);
        unread.delete(key);
        return;
      }
      removed.delete(key);
      present.set(key, href);
      if (statuses[i] >= 300) {
        // Listed as changed, and refused: its change is not read (and what an earlier part said is
        // no longer known to be current).
        bodies.delete(key);
        unread.set(key, href);
        return;
      }
      changedHrefs.push(href);
      const etag = propStr(r.props, "getetag");
      if (etag != null) etagByKey.set(key, etag);
    });
    // Fetch the changed bodies with a multiget (the calendar-data / address-data come back here). A
    // member the multiget says is gone was removed meanwhile; one it did not answer is not read.
    if (changedHrefs.length > 0) {
      const got = await io.multiget(changedHrefs);
      const answered = new Set<string>();
      for (const o of got.objects) {
        const key = davHrefKey(o.href, collectionUrl);
        bodies.set(key, o);
        unread.delete(key);
        answered.add(key);
      }
      for (const href of got.gone) {
        const key = davHrefKey(href, collectionUrl);
        if (answered.has(key)) continue;
        removed.set(key, href);
        bodies.delete(key);
        present.delete(key);
        unread.delete(key);
        answered.add(key);
      }
      for (const href of changedHrefs) {
        const key = davHrefKey(href, collectionUrl);
        if (answered.has(key)) continue;
        bodies.delete(key);
        unread.set(key, href);
      }
    }
    if (!cut) break;
    // A cut answer must say where to go on from, somewhere it has not already been, and the parts
    // must end. Otherwise the list cannot be read to its end, and no position is safe to return.
    if (partToken == null || asked.has(partToken)) throw io.failed([]);
    if (part >= MAX_REPORT_PARTS) throw io.tooLong();
    asked.add(partToken);
    responses = await io.report(partToken);
  }
  const changed: DavObject[] = [...bodies].map(([key, o]) => ({
    href: o.href,
    etag: o.etag || etagByKey.get(key) || "",
    body: o.body,
  }));
  const deletions = [...removed.values()];
  // The position is the one the last part gave. An answer with no entries carries none that tsdav
  // keeps, and then the collection's token is read afterwards, as main did for every answer.
  const nextToken = partToken ?? (await io.collectionToken()) ?? from ?? "";
  // A read from the start (none asked for, or the token was refused) lists every member and no
  // removal: the caller removes what it holds that is not in `members`.
  const notRead = unread.size > 0 ? { unread: [...unread.values()] } : {};
  return from == null
    ? { changed, deletions, nextToken, fullRead: true, members: [...present.values()], ...notRead }
    : { changed, deletions, nextToken, ...notRead };
}

/**
 * The members of a Depth:1 getetag listing. A member listed without its etag (tsdav drops the props
 * of a propstat that is not 2xx, so "403 Forbidden" on one member arrives with none) is still there:
 * it is returned `unreadable`, so the caller neither removes it nor fetches it. A Depth:1 listing
 * names only members that exist; a member whose own status is 404 is the one exception, and is left
 * out.
 */
function etagListing(answer: DAVResponse[], collectionUrl: string): DavEtag[] {
  const { entries, statuses } = perHref(answer);
  const out: DavEtag[] = [];
  entries.forEach((r, i) => {
    if (r.href == null || isSelfHref(r.href, collectionUrl) || statuses[i] === 404) return;
    const etag = statuses[i] < 300 ? propStr(r.props, "getetag") : null;
    if (etag != null) out.push({ href: r.href, etag });
    else out.push({ href: r.href, etag: "", unreadable: true });
  });
  return out;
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

    async syncCollection(collectionUrl, syncToken, told) {
      assertIcloudHost(collectionUrl); // never attach the ASP to a non-icloud collection URL
      const kind = told ?? kindOfUrl(collectionUrl);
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
      return readChangesInParts(collectionUrl, syncToken, {
        report,
        multiget: (hrefs) => this.multigetAnswer(kind, collectionUrl, hrefs),
        collectionToken: () => this.fetchSyncToken(collectionUrl),
        failed: () => new Error(failure),
        tooLong: () => new Error(tooLongMessage("apple", kind)),
      });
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

    async fetchCtag(collectionUrl, told) {
      assertIcloudHost(collectionUrl);
      const { client } = await connect(told ?? kindOfUrl(collectionUrl), cred);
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

    async listEtags(collectionUrl, told) {
      assertIcloudHost(collectionUrl);
      const { client } = await connect(told ?? kindOfUrl(collectionUrl), cred);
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
      return etagListing(entriesOrThrow(res, "apple: etag listing failed", false), collectionUrl);
    },

    async multiget(kind, collectionUrl, hrefs) {
      return (await this.multigetAnswer(kind, collectionUrl, hrefs)).objects;
    },

    // Not on the frozen interface: the multiget with each entry read on its own (multigetEntries).
    async multigetAnswer(kind: DavKind, collectionUrl: string, hrefs: string[]): Promise<MultigetAnswer> {
      if (hrefs.length === 0) return { objects: [], gone: [] };
      assertIcloudHost(collectionUrl); // the multiget REPORT is issued to this URL with the ASP
      const { client } = await connect(kind, cred);
      let res: DAVResponse[];
      try {
        // The client's own davRequest, with the Basic header in the request (its defaults put the
        // header where davRequest does not read it) and its host-guarded fetch.
        res = await client.davRequest({ url: collectionUrl, init: multigetInit(kind, hrefs, basicAuth(cred)) });
      } catch {
        throw new Error("apple: multiget failed");
      }
      // An HTTP error, an empty body, a multistatus with no entries, or a web page: none of those is
      // an answer to the hrefs that were asked for.
      return multigetEntries(kind, collectionUrl, entriesOrThrow(res, "apple: multiget failed", false));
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
    multigetAnswer(kind: DavKind, collectionUrl: string, hrefs: string[]): Promise<MultigetAnswer>;
  };
}

/** Which DAV flavor a collection URL belongs to (contacts host ⇒ carddav, else caldav). */
function kindOfUrl(url: string): DavKind {
  return /contact|carddav|addressbook/i.test(url) ? "carddav" : "caldav";
}

// ── Google ────────────────────────────────────────────────────────────────────────────────
//
// The same three-sector shape as iCloud, with an app password made at the Google account. What is
// different, and why:
//
// NO ACCOUNT NAMED. Google's CalDAV server does not answer "which account is signed in"
// (current-user-principal), so tsdav's discovery cannot find the account and stops. The calendar side
// therefore lists the account's own address (`googleCalendarAccountUrl`) at Depth 1 and keeps only the
// entries that are calendars: that listing also holds an inbox, an outbox and a user entry. Google's
// CardDAV server does answer the question, so the contacts side uses the documented discovery
// (.well-known → principal → address-book home). No call goes through `createDAVClient`, which would
// run discovery again on every request; each call is one request to the collection it names.
//
// EXACT HOSTS. The app password is sent only to the hosts in GOOGLE_DAV_HOSTS, over https on the
// default port. A rule on the end of the name ("*.google.com") would include hosts that serve other
// people's content. Every request is checked before it is sent, each hop of a redirect is checked
// before the password is sent again, and a collection URL a listing names is checked before any call
// uses it. A refused host gets no request at all, and the call fails even when tsdav would have gone on
// to another address on its own (tsdav's discovery tries several roots).
//
// LOUD, AND WHICH KIND OF LOUD. A failed call says one of four things, worked out from what the call
// saw (never from Google's words):
//   - refused (an answer of 401): `gmail: calendar sign-in refused — …`, a DavRefusedError. The server
//     said this credential is not valid, and the words say what to do. The scheduler stops polling it.
//   - denied (an answer of 403): `gmail: calendar access denied by Google (403) — …`, a DavRefusedError
//     too (at connect time both mean "not this way", gmail-account.ts), but NOT a refused credential:
//     Google answers 403 for a usage limit as well as for a closed door, so the connection keeps polling
//     (small-debts item 1, review B1; when in doubt it is not a refusal).
//   - try again (a network failure, a timeout, 408/425/429/5xx): a RetryableError.
//   - another host: the server sent Postern somewhere that is not on the list.
//   - could not be read (anything else that is not the multistatus asked for).
// The words never carry the address, the password, a URL or anything Google said.

/** The hosts the Google app password may go to. Exact names; nothing else. */
export const GOOGLE_DAV_HOSTS: ReadonlySet<string> = new Set(["www.google.com", "www.googleapis.com"]);

/** Google's CardDAV service root (discovery starts at its .well-known). */
const GOOGLE_CARDDAV_ROOT = "https://www.googleapis.com/";

/** One Google request may take this long, answer included, before it counts as a network failure. */
const GOOGLE_REQUEST_TIMEOUT_MS = 60_000;

/** The account's CalDAV address: the user's own collection, which lists the user's calendars. */
export function googleCalendarAccountUrl(address: string): string {
  return `https://www.google.com/calendar/dav/${encodeURIComponent(address)}/`;
}

/** A call Google turned down (an answer of 401, or 403). The message says which, and what to do. */
export class DavRefusedError extends Error {
  override name = "DavRefusedError";
}

/** A request or a redirect that would have taken the password to a host not on the list. */
class DavHostError extends Error {
  override name = "DavHostError";
}

/** Is this an https URL on the default port whose host is exactly one of `hosts`? */
function isListedHost(url: string, hosts: ReadonlySet<string>): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    hosts.has(parsed.hostname.toLowerCase())
  );
}

/** What one Google call saw on the wire: each answer's status, and whether it failed before one. */
interface CallRecord {
  statuses: number[];
  network: boolean;
  offHost: boolean;
}

function newRecord(): CallRecord {
  return { statuses: [], network: false, offHost: false };
}

/**
 * A fetch for ONE call: every request and every redirect hop goes to a listed host or is not sent;
 * each hop is recorded. A caller that asks for `redirect: "manual"` (tsdav's own discovery reads the
 * redirect itself) gets the 3xx back once its target has been checked; any other caller has the
 * redirect followed here, hop by hop. A request that takes longer than the timeout is aborted.
 */
function makeGoogleFetch(record: CallRecord, base?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const realFetch = base ?? globalThis.fetch;
    let url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    const callerReadsRedirect = init?.redirect === "manual";
    const hopInit: RequestInit = {
      ...(init ?? {}),
      redirect: "manual",
      signal: init?.signal ?? AbortSignal.timeout(GOOGLE_REQUEST_TIMEOUT_MS),
    };
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isListedHost(url, GOOGLE_DAV_HOSTS)) {
        record.offHost = true;
        throw new DavHostError("gmail: refusing to send the app password to a host that is not listed");
      }
      let resp: Response;
      try {
        resp = await realFetch(url, hopInit);
      } catch (err) {
        record.network = true;
        throw err;
      }
      record.statuses.push(resp.status);
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get("location");
        if (loc == null || loc === "") return resp;
        let next: string;
        try {
          next = new URL(loc, url).href;
        } catch {
          next = "";
        }
        if (!isListedHost(next, GOOGLE_DAV_HOSTS)) {
          record.offHost = true;
          throw new DavHostError("gmail: refusing to send the app password to a host that is not listed");
        }
        if (callerReadsRedirect) return resp;
        url = next;
        continue;
      }
      return resp;
    }
    throw new Error("gmail: too many redirects");
  };
}

function serviceOf(kind: DavKind): "calendar" | "contacts" {
  return kind === "caldav" ? "calendar" : "contacts";
}

/** The text for a 403 on one sector: what happened, what it can mean, then what to do if it lasts. */
export function googleDeniedMessage(kind: DavKind): string {
  const s = serviceOf(kind);
  return (
    `gmail: ${s} access denied by Google (403) — Google answers this for a usage limit, which passes, ` +
    `and when ${s} is closed to app passwords. If it lasts, connect ${s} with Google sign-in instead.`
  );
}

/** The refusal text for one sector: what happened, then what to do. */
export function googleRefusalMessage(kind: DavKind): string {
  const s = serviceOf(kind);
  return (
    `gmail: ${s} sign-in refused — Google did not accept the app password for ${s}. ` +
    `If mail still works, connect ${s} with Google sign-in instead. ` +
    "If mail fails too, make a new app password and reconnect with it."
  );
}

/** Errors already worked out by googleFailure: a call passes them through unchanged. */
const CLASSIFIED = new WeakSet<Error>();

/**
 * The error for a failed Google call, from what the call saw. `answer` is the failed answer when
 * the call got one back (tsdav returns an answer that is not a multistatus as one entry with no
 * props, carrying the HTTP status): it counts by its own status. An empty `answer` is a multistatus
 * that did not hold what was asked for. With no `answer` (the call threw), every status the call
 * recorded counts: a refusal first, then a network failure, then a status worth trying again.
 */
function googleFailure(kind: DavKind, record: CallRecord, answer?: DAVResponse[]): Error {
  const s = serviceOf(kind);
  let e: Error;
  if (record.offHost) {
    e = new Error(
      `gmail: ${s} stopped — a Google server pointed Postern at a host that is not on its list, ` +
        "and the app password was not sent there",
    );
  } else if (answer != null) {
    const only = answer.length === 1 && answer[0].props === undefined ? answer[0] : undefined;
    const status = typeof only?.status === "number" ? only.status : 0;
    if (status === 401) e = new DavRefusedError(googleRefusalMessage(kind));
    else if (status === 403) e = new DavRefusedError(googleDeniedMessage(kind));
    else if (isTransientStatus(status)) e = new RetryableError(`gmail: ${s} server returned ${status}`);
    else e = new Error(`gmail: ${s} answer could not be read`);
  } else if (record.statuses.some((st) => st === 401)) {
    e = new DavRefusedError(googleRefusalMessage(kind));
  } else if (record.statuses.some((st) => st === 403)) {
    e = new DavRefusedError(googleDeniedMessage(kind));
  } else if (record.network) {
    e = new RetryableError(`gmail: ${s} server unreachable`);
  } else {
    const transient = record.statuses.find((st) => isTransientStatus(st));
    e =
      transient != null
        ? new RetryableError(`gmail: ${s} server returned ${transient}`)
        : new Error(`gmail: ${s} answer could not be read`);
  }
  CLASSIFIED.add(e);
  return e;
}

/** 408, 425, 429 and every 5xx (the runner's own rule, src/sync/retryability.ts). */
function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/** The HTTP Basic header, built here so tsdav's debug line that names the account is never reached. */
function basicAuth(cred: DavCredential): Record<string, string> {
  return {
    authorization: "Basic " + Buffer.from(`${cred.username}:${cred.appPassword}`, "utf8").toString("base64"),
  };
}

/** The Google transport, one per credential. Every method is one call with its own record. */
export const googleDavTransportFactory: DavTransportFactory = (cred) => {
  const headers = basicAuth(cred);

  /** Run one call: its own fetch and record, any error turned into one of the four failures. */
  async function call<T>(kind: DavKind, run: (f: typeof fetch, record: CallRecord) => Promise<T>): Promise<T> {
    const record = newRecord();
    let out: T;
    try {
      out = await run(makeGoogleFetch(record), record);
    } catch (err) {
      if (err instanceof Error && CLASSIFIED.has(err)) throw err;
      throw googleFailure(kind, record);
    }
    // tsdav's discovery goes on to another root by itself when a request fails. A refused host
    // anywhere in the call fails the call, so a redirect off the list is never quietly survived.
    if (record.offHost) throw googleFailure(kind, record);
    return out;
  }

  /** A failed answer inside a call, classified by its own status. */
  const failAnswer = (kind: DavKind, record: CallRecord) => (responses: DAVResponse[]) =>
    googleFailure(kind, record, responses);

  const told = (kind: DavKind | undefined): DavKind => {
    if (kind == null) throw new Error("gmail: a DAV call was not told whether it is calendar or contacts");
    return kind;
  };

  const checkUrl = (kind: DavKind, url: string) => {
    if (!isListedHost(url, GOOGLE_DAV_HOSTS)) throw googleFailure(kind, { ...newRecord(), offHost: true });
  };

  const transport: DavTransport & {
    fetchSyncToken(url: string): Promise<string | null>;
    multigetAnswer(kind: DavKind, collectionUrl: string, hrefs: string[]): Promise<MultigetAnswer>;
  } = {
    async discover(kind) {
      return call(kind, async (f, record) => {
        const fail = failAnswer(kind, record);
        let listUrl: string;
        let base: string;
        if (kind === "caldav") {
          listUrl = googleCalendarAccountUrl(cred.username);
          base = listUrl;
        } else {
          const account = await createAccount({
            account: { serverUrl: GOOGLE_CARDDAV_ROOT, accountType: "carddav" },
            headers,
            fetch: f,
          });
          if (!account.homeUrl) throw fail([]);
          listUrl = account.homeUrl;
          base = account.rootUrl ?? listUrl;
        }
        checkUrl(kind, listUrl);
        const res = await davPropfind({
          url: listUrl,
          props: kind === "caldav" ? CALENDAR_LIST_PROPS : BOOK_LIST_PROPS,
          depth: "1",
          headers,
          fetch: f,
        });
        const entries = entriesOrThrow(res, fail, false);
        const found = kind === "caldav" ? calendarsFrom(entries, base) : addressBooksFrom(entries, base);
        // A Google account always has its main calendar and its main address book. A listing that
        // names none is not "an empty account": it is an answer Postern did not understand.
        if (found.length === 0) throw fail([]);
        for (const c of found) checkUrl(kind, c.url);
        return found;
      });
    },

    async syncCollection(collectionUrl, syncToken, kindArg) {
      const kind = told(kindArg);
      checkUrl(kind, collectionUrl);
      return call(kind, async (f, record) =>
        readChangesInParts(collectionUrl, syncToken, {
          report: (token) =>
            davSyncCollection({
              url: collectionUrl,
              props: ETAG_ONLY_PROPS,
              syncLevel: 1,
              syncToken: token ?? undefined,
              headers,
              fetch: f,
            }),
          multiget: (hrefs) => transport.multigetAnswer(kind, collectionUrl, hrefs),
          collectionToken: () => transport.fetchSyncToken(collectionUrl),
          failed: failAnswer(kind, record),
          tooLong: () => {
            const e = new Error(tooLongMessage("gmail", kind));
            CLASSIFIED.add(e);
            return e;
          },
        }),
      );
    },

    // Lenient, as the iCloud one: a failed read is "no token", and the caller keeps its position.
    async fetchSyncToken(collectionUrl) {
      if (!isListedHost(collectionUrl, GOOGLE_DAV_HOSTS)) return null;
      try {
        const res = await davPropfind({
          url: collectionUrl,
          props: { [`${S.DAV}:sync-token`]: {} },
          depth: "0",
          headers,
          fetch: makeGoogleFetch(newRecord()),
        });
        const entries = multistatusEntries(res);
        return entries == null ? null : propStr(entries[0]?.props, "syncToken");
      } catch {
        return null;
      }
    },

    async fetchCtag(collectionUrl, kindArg) {
      const kind = told(kindArg);
      checkUrl(kind, collectionUrl);
      return call(kind, async (f, record) => {
        const res = await davPropfind({
          url: collectionUrl,
          props: { [`${S.CALENDAR_SERVER}:getctag`]: {} },
          depth: "0",
          headers,
          fetch: f,
        });
        return propStr(entriesOrThrow(res, failAnswer(kind, record), false)[0]?.props, "getctag");
      });
    },

    async listEtags(collectionUrl, kindArg) {
      const kind = told(kindArg);
      checkUrl(kind, collectionUrl);
      return call(kind, async (f, record) => {
        const res = await davPropfind({
          url: collectionUrl,
          props: { [`${S.DAV}:getetag`]: {} },
          depth: "1",
          headers,
          fetch: f,
        });
        return etagListing(entriesOrThrow(res, failAnswer(kind, record), false), collectionUrl);
      });
    },

    async multiget(kind, collectionUrl, hrefs) {
      return (await transport.multigetAnswer(kind, collectionUrl, hrefs)).objects;
    },

    async multigetAnswer(kind, collectionUrl, hrefs) {
      if (hrefs.length === 0) return { objects: [], gone: [] };
      checkUrl(kind, collectionUrl);
      return call(kind, async (f, record) => {
        const res = await davRequest({ url: collectionUrl, init: multigetInit(kind, hrefs, headers), fetch: f });
        return multigetEntries(kind, collectionUrl, entriesOrThrow(res, failAnswer(kind, record), false));
      });
    },

    async healthProbe(kind) {
      const url = kind === "caldav" ? googleCalendarAccountUrl(cred.username) : GOOGLE_CARDDAV_ROOT;
      const record = newRecord();
      try {
        const res = await davPropfind({
          url,
          props: { [`${S.DAV}:resourcetype`]: {} },
          depth: "0",
          headers,
          fetch: makeGoogleFetch(record),
        });
        const status = res[0]?.status ?? 0;
        return { ok: status > 0 && status < 400, status };
      } catch {
        return { ok: false, status: 0 };
      }
    },
  };
  return transport;
};
