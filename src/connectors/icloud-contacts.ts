// iCloud CardDAV contacts connector (read-only; provider "apple", sector "contacts"). Shares the
// Apple credential + dav-core with icloud-calendar + icloud-mail. Spec §Contacts, ADR 0030.
//
// SYNC (per address book, re-discovered every run — partition host never persisted): CardDAV
// sync-token is UNRELIABLE on iCloud, so this uses ctag+etag-diff (dav-core.runCtagEtagDiff):
//   1. Depth:0 getctag gate — an unchanged ctag ⇒ nothing to do.
//   2. Depth:1 getetag listing diffed against the stored etag map → changed/new hrefs + hrefs that
//      VANISHED from the listing (deletions — a set difference, not a 404-in-report).
//   3. multiget the changed vCards → parse with vcard4 (with a defensive fallback for iCloud's
//      vCard 3.0 VERSION quirk) → normalize.
// One CardDAV resource (one href) = one vCard = one contact (soid = UID), so href ↔ soid is 1:1 and
// the persisted etag map (href → {etag, soid}) is the cursor. Deletions yielded before upserts.
//
// A CARD NOT READ (src/connectors/dav-unread.ts, the rule shared with calendars). A card asked for and
// not returned (left out, or its own entry failed), a card that is not vCard data, and a card the
// listing names without an etag are not removed and not skipped: each has an `unread` record (with the
// etag it failed at), is asked again on the next polls, then once a day, and is given up a week after
// its first failure, until its etag moves (a new version). The book's gate lets a run through while one
// is due. The run is a success all the same, and reports the count (ctx.unreadable). A run in which the
// server drops a large share of the cards it was asked for is a failed run (isBrokenRun). What a run
// that wrote nothing decided about those records is remembered in this process until a saved cursor
// carries it (the runner saves a cursor only from a record), as the calendar connector does.
//
// SECURITY (S1): ctx.secret is the ASP, ctx.username the Apple ID — credentials, never logged; every
// failure is a clean `apple: …` message.

import { parse as parseVcard } from "vcard4";
import type {
  Connector,
  RawRecord,
  SyncContext,
  SyncPolicy,
  ActionSpec,
  ActionResult,
} from "./types.js";
import {
  runCtagEtagDiff,
  davHrefKey,
  type DavConnectorNames,
  type DavCredential,
  type DavObject,
  type DavTransport,
  type DavTransportFactory,
  getDavTransportFactory,
  ICLOUD_NAMES,
} from "./dav-core.js";
import {
  type Unread,
  clampUnread,
  failedAgain,
  isBrokenRun,
  mayAsk,
  mergeUnread,
  parseUnread,
} from "./dav-unread.js";
import { RetryableError } from "../sync/errors.js";

// ── Normalized row (the REGISTRY `contacts` scalars minus `id`; never `raw`) ──────────
export interface ContactRow {
  source_object_id: string; // the vCard UID (or the href basename when UID is absent)
  display_name: string | null;
  given_name: string | null;
  family_name: string | null;
  primary_email: string | null;
  primary_phone: string | null;
  company: string | null;
  job_title: string | null;
  updated_at: string | null; // REV
}

/** The `raw` payload: the projected fields + the raw vCard text (spec: store raw vCard in raw). */
interface AppleContactRaw extends ContactRow {
  uid: string;
  vcard: string;
}

/** A card not read: the rule's record, and the etag of the version that failed (dav-unread.ts). */
type UnreadCard = Unread & { etag: string };

/** One address book in the cursor. */
interface BookState {
  ctag: string | null;
  hrefEtags: Record<string, { etag: string; soid: string }>;
  /** key → a card that could not be read. */
  unread?: Record<string, UnreadCard>;
}

/** Per-connection cursor (JSON): per-book ctag + the href → {etag, soid} map (the etag-diff cursor). */
interface ContactsCursor {
  books: Record<string, BookState>;
}

/** What this process decided about cards not read, until a saved cursor carries it (see the head note). */
interface ContactsMemory {
  /** The cursor the last run that yielded records carried; seen again in ctx.cursor ⇒ it was saved. */
  emitted: string | null;
  /** book key → its cards not read, as the last run left them. */
  unread: Map<string, Record<string, UnreadCard>>;
}

// ── vCard field extraction (module-private, pure) ────────────────────────────────────

/** The minimal field set both the vcard4 path and the fallback path produce. */
interface VCardFields {
  uid: string | null;
  fn: string | null;
  given: string | null;
  family: string | null;
  email: string | null;
  tel: string | null;
  company: string | null;
  jobTitle: string | null;
  rev: string | null;
}

/**
 * Best-effort E.164 (mirrors microsoft.ts cleanPhone): strip formatting, keep a leading `+`, NO
 * country inference. Deterministic.
 */
function cleanPhone(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (trimmed === "") return null;
  const plus = trimmed.startsWith("+") ? "+" : "";
  const digits = trimmed.replace(/\D/g, "");
  return digits === "" ? null : `${plus}${digits}`;
}

function firstStr(v: unknown): string | null {
  if (typeof v === "string") return v === "" ? null : v;
  if (Array.isArray(v)) {
    for (const x of v) {
      const s = firstStr(x);
      if (s != null) return s;
    }
  }
  return null;
}

/** iCloud sends vCard 3.0, which vcard4 (RFC 6350 / 4.0) rejects — bump the VERSION line to 4.0. */
function bumpVersion(body: string): string {
  if (/^VERSION:/im.test(body)) return body.replace(/^VERSION:[^\r\n]*/im, "VERSION:4.0");
  // No VERSION line — inject one right after BEGIN:VCARD (still lets vcard4 tokenize).
  return body.replace(/^(BEGIN:VCARD[^\r\n]*)/im, "$1\r\nVERSION:4.0");
}

/** Extract via vcard4 (the spec parser). Throws on a genuinely unparseable card → caller falls back. */
function extractViaVcard4(body: string): VCardFields {
  const parsedRaw = parseVcard(bumpVersion(body));
  const parsed = Array.isArray(parsedRaw) ? parsedRaw[0] : parsedRaw;
  const get = (name: string): { value: unknown; parameters: Record<string, string | string[]> }[] =>
    parsed.getProperty(name);

  const nVal = get("N")[0]?.value;
  let given: string | null = null;
  let family: string | null = null;
  if (nVal != null && typeof nVal === "object" && !Array.isArray(nVal)) {
    const n = nVal as Record<string, unknown>;
    family = firstStr(n.familyNames);
    given = firstStr(n.givenNames);
  } else if (typeof nVal === "string") {
    // "Family;Given;Additional;Prefix;Suffix"
    const parts = nVal.split(";");
    family = parts[0] ? parts[0] : null;
    given = parts[1] ? parts[1] : null;
  }

  const org = get("ORG")[0]?.value;
  return {
    uid: firstStr(get("UID")[0]?.value),
    fn: firstStr(get("FN")[0]?.value),
    given,
    family,
    email: firstStr(get("EMAIL")[0]?.value),
    tel: firstStr(get("TEL")[0]?.value),
    company: firstStr(org),
    jobTitle: firstStr(get("TITLE")[0]?.value),
    rev: firstStr(get("REV")[0]?.value),
  };
}

/** Minimal line-based fallback (RFC 6350 unfolding) for a card vcard4 can't tokenize. Never throws. */
function extractViaLines(body: string): VCardFields {
  // Unfold: a line beginning with a space/tab continues the previous logical line.
  const unfolded: string[] = [];
  for (const rawLine of body.split(/\r\n|\r|\n/)) {
    if ((rawLine.startsWith(" ") || rawLine.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += rawLine.slice(1);
    } else {
      unfolded.push(rawLine);
    }
  }
  const first: Record<string, string> = {};
  for (const line of unfolded) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const left = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const name = left.split(";")[0].toUpperCase();
    if (!(name in first)) first[name] = value; // keep the FIRST occurrence
  }
  const n = (first.N ?? "").split(";");
  const org = (first.ORG ?? "").split(";")[0];
  return {
    uid: first.UID ? first.UID : null,
    fn: first.FN ? first.FN : null,
    given: n[1] ? n[1] : null,
    family: n[0] ? n[0] : null,
    email: first.EMAIL ? first.EMAIL : null,
    tel: first.TEL ? first.TEL : null,
    company: org ? org : null,
    jobTitle: first.TITLE ? first.TITLE : null,
    rev: first.REV ? first.REV : null,
  };
}

function revToIso(rev: string | null): string | null {
  if (rev == null) return null;
  const t = Date.parse(rev);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** display_name = FN, falling back to "given family" then ORG when FN is empty (iCloud quirk). */
function displayNameOf(f: VCardFields): string | null {
  if (f.fn != null && f.fn.trim() !== "") return f.fn;
  const joined = [f.given, f.family].filter((x) => x != null && x !== "").join(" ").trim();
  if (joined !== "") return joined;
  return f.company != null && f.company !== "" ? f.company : null;
}

/**
 * Parse ONE vCard resource into a normalized contact `raw` payload. `hrefBasename` seeds the
 * source_object_id when the card has no UID (defensive — iCloud cards always carry one). Pure +
 * defensive: returns null only when there is no usable id at all. Exported for unit tests.
 */
export function parseVCard(body: string, hrefBasename: string): AppleContactRaw | null {
  let fields: VCardFields;
  try {
    fields = extractViaVcard4(body);
  } catch {
    fields = extractViaLines(body);
  }
  // A totally empty parse (e.g. vcard4 succeeded but returned nothing usable) → fallback for the id.
  const uid = fields.uid ?? (hrefBasename !== "" ? hrefBasename : null);
  if (uid == null || uid === "") return null;

  return {
    source_object_id: uid,
    uid,
    display_name: displayNameOf(fields),
    given_name: fields.given ?? null,
    family_name: fields.family ?? null,
    primary_email: fields.email ?? null,
    primary_phone: cleanPhone(fields.tel),
    company: fields.company ?? null,
    job_title: fields.jobTitle ?? null,
    updated_at: revToIso(fields.rev),
    vcard: body,
  };
}

/** The last path segment of an href (the CardDAV resource name), used as a UID fallback. */
function hrefBasename(href: string): string {
  const clean = href.replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  return base.replace(/\.vcf$/i, "");
}

// ── Cursor (de)serialization ─────────────────────────────────────────────────────────

function parseCursor(cursor: string | undefined): ContactsCursor {
  const empty: ContactsCursor = { books: {} };
  if (!cursor) return empty;
  try {
    const parsed: unknown = JSON.parse(cursor);
    const books = (parsed as { books?: unknown } | null)?.books;
    if (books != null && typeof books === "object" && !Array.isArray(books)) {
      const out: ContactsCursor = { books: {} };
      for (const [url, v] of Object.entries(books as Record<string, unknown>)) {
        if (v == null || typeof v !== "object") continue;
        const o = v as Record<string, unknown>;
        const stored =
          o.hrefEtags != null && typeof o.hrefEtags === "object" && !Array.isArray(o.hrefEtags)
            ? sanitizeHrefEtags(o.hrefEtags as Record<string, unknown>)
            : {};
        // Every href is read as its key (davHrefKey), so a cursor that stored hrefs as the server wrote
        // them works as it is. Two forms of one href that a build before this one tracked apart become
        // one entry, read again (its etag is unknown) so that it is written once.
        const hrefEtags: Record<string, { etag: string; soid: string }> = {};
        for (const [href, e] of Object.entries(stored)) {
          const key = davHrefKey(href, url);
          const had = hrefEtags[key];
          hrefEtags[key] = had == null ? e : { etag: "", soid: had.soid };
        }
        const unread: Record<string, UnreadCard> = {};
        const rawUnread = o.unread != null && typeof o.unread === "object" && !Array.isArray(o.unread) ? o.unread : {};
        for (const [href, v] of Object.entries(rawUnread as Record<string, unknown>)) {
          const u = parseUnread(v);
          const etag = (v as { etag?: unknown }).etag;
          if (u == null || typeof etag !== "string") continue;
          const key = davHrefKey(href, url);
          const had = unread[key];
          unread[key] = had == null ? { ...u, etag } : { ...mergeUnread(had, u), etag: had.since <= u.since ? had.etag : etag };
        }
        out.books[url] = { ctag: typeof o.ctag === "string" ? o.ctag : null, hrefEtags, unread };
      }
      return out;
    }
  } catch {
    // garbled cursor → fresh full sync
  }
  return empty;
}

function sanitizeHrefEtags(m: Record<string, unknown>): Record<string, { etag: string; soid: string }> {
  const out: Record<string, { etag: string; soid: string }> = {};
  for (const [href, v] of Object.entries(m)) {
    if (v != null && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.etag === "string" && typeof o.soid === "string") {
        out[href] = { etag: o.etag, soid: o.soid };
      }
    }
  }
  return out;
}

// ── Connector ────────────────────────────────────────────────────────────────────────

export class IcloudContactsConnector implements Connector<ContactRow> {
  readonly provider: string;
  readonly sector = "contacts";
  readonly objectType = "contact";

  readonly policy: SyncPolicy = {
    mode: "poll",
    defaultIntervalSec: 900,
    // Floor 300s (spec D5): conservative, ctag-gated so an unchanged book costs one Depth:0 PROPFIND.
    minIntervalSec: 300,
    freshnessToleranceSec: 900,
    supportsIncremental: true,
  };

  readonly actions: ActionSpec[] = [];

  private readonly factoryOverride: DavTransportFactory | null;
  private readonly names: DavConnectorNames;
  private readonly now: () => number;
  private readonly memory = new Map<string, ContactsMemory>();

  /**
   * `opts.names`: how another provider that reads CardDAV with this class names itself (iCloud's by
   * default). `opts.now`: the clock (tests).
   */
  constructor(factory?: DavTransportFactory, opts: { names?: DavConnectorNames; now?: () => number } = {}) {
    this.factoryOverride = factory ?? null;
    this.names = opts.names ?? ICLOUD_NAMES;
    this.provider = this.names.provider;
    this.now = opts.now ?? Date.now;
  }

  private transport(cred: DavCredential): DavTransport {
    return (this.factoryOverride ?? getDavTransportFactory())(cred);
  }

  /**
   * Per address book (re-discovered every run): ctag gate → etag-diff → multiget changed vCards.
   * Deletions (vanished hrefs) are yielded BEFORE upserts; the final cursor rides the LAST record.
   */
  async *sync(ctx: SyncContext): AsyncIterable<RawRecord> {
    const username = ctx.username;
    const appPassword = ctx.secret;
    if (!username || !appPassword) throw new Error(this.names.missingCredential);
    const cred: DavCredential = { username, appPassword };

    const transport = this.transport(cred);
    const now = this.now();
    const prior = parseCursor(ctx.cursor);
    const nextCursor: ContactsCursor = { books: {} };
    // What this process decided after the cursor it was given was written (see the head note).
    // It is dropped once the cursor it led to is seen saved, or when a saved cursor was cleared since (an
    // erase starts the connection over). Runs that saved nothing leave `emitted` null: their memory holds.
    let remembered = this.memory.get(ctx.connectionId);
    if (
      remembered != null &&
      remembered.emitted != null &&
      (remembered.emitted === ctx.cursor || Object.keys(prior.books).length === 0)
    ) {
      this.memory.delete(ctx.connectionId);
      remembered = undefined;
    }
    const unreadOut = new Map<string, Record<string, UnreadCard>>();

    const books = await transport.discover("carddav");
    const deletions: RawRecord[] = [];
    const upserts: RawRecord[] = [];
    let unreadCount = 0;
    // The broken-run line (dav-unread.ts): cards asked for, and not back, among cards not failing before.
    let freshAsked = 0;
    let freshNotBack = 0;

    for (const book of books) {
      // A book is found in the cursor by its key too (another form of its URL is the same book).
      const bookKey = davHrefKey(book.url, book.url);
      const storedAs =
        book.url in prior.books ? book.url : Object.keys(prior.books).find((u) => davHrefKey(u, u) === bookKey);
      const stored: BookState = (storedAs != null ? prior.books[storedAs] : undefined) ?? { ctag: null, hrefEtags: {} };
      const hrefEtags: Record<string, { etag: string; soid: string }> = { ...stored.hrefEtags };
      const unread: Record<string, UnreadCard> = {};
      for (const [key, u] of Object.entries(remembered?.unread.get(bookKey) ?? stored.unread ?? {})) {
        unread[key] = { ...clampUnread(u, now), etag: u.etag };
      }
      const failingAtStart = new Set(Object.keys(unread));
      unreadOut.set(bookKey, unread);
      const fail = (key: string, etag: string) => {
        unread[key] = { ...failedAgain(unread[key], now), etag };
      };

      // ctag gate (Depth:0). A card not read that is due again lets the run through.
      let liveCtag: string | null = null;
      try {
        liveCtag = await transport.fetchCtag(book.url, "carddav");
      } catch {
        liveCtag = null;
      }
      const due = Object.values(unread).some((u) => mayAsk(u, now));
      if (stored.ctag != null && liveCtag != null && liveCtag === stored.ctag && !due) {
        nextCursor.books[book.url] = { ctag: stored.ctag, hrefEtags, ...(failingAtStart.size > 0 ? { unread } : {}) };
        unreadCount += failingAtStart.size;
        continue;
      }

      const priorEtags: Record<string, string> = {};
      for (const [href, e] of Object.entries(stored.hrefEtags)) priorEtags[href] = e.etag;

      const diff = await runCtagEtagDiff(transport, book.url, priorEtags, liveCtag ?? undefined, "carddav");
      const liveEtags = diff.etags ?? {};

      // Vanished hrefs (keys) → tombstone their stored soids.
      for (const key of diff.removedHrefs) {
        const soid = stored.hrefEtags[key]?.soid;
        if (soid != null) deletions.push({ object: "contact", deleted: true, externalId: soid, raw: null });
        delete hrefEtags[key];
      }
      // A card the listing names and has no etag for is there and not readable now: kept, counted.
      const listed = new Set<string>(Object.keys(liveEtags));
      for (const href of diff.unreadableHrefs ?? []) {
        const key = davHrefKey(href, book.url);
        listed.add(key);
        if (mayAsk(unread[key], now)) fail(key, "");
      }
      // A card not read that the listing no longer names is gone with it.
      for (const key of Object.keys(unread)) if (!listed.has(key)) delete unread[key];

      // Changed/new hrefs → multiget + parse. Every lookup is by key (davHrefKey). A card that failed at
      // this etag is asked for only when the rule says so; a new etag is a new version, asked at once.
      const ask: string[] = [];
      for (const href of diff.changed) {
        const key = davHrefKey(href, book.url);
        const u = unread[key];
        if (u != null && u.etag !== liveEtags[key]) delete unread[key];
        else if (!mayAsk(u, now)) continue;
        ask.push(href);
        if (!failingAtStart.has(key)) freshAsked++;
      }
      if (ask.length > 0) {
        const objs = (await transport.multiget("carddav", book.url, ask)) as DavObject[];
        const byKey = new Map<string, DavObject>();
        for (const o of objs) byKey.set(davHrefKey(o.href, book.url), o);
        for (const href of ask) {
          const key = davHrefKey(href, book.url);
          const obj = byKey.get(key);
          if (obj == null) {
            // Asked for and not returned (left out, or its own entry failed): not read, and not
            // removed. The stored etag stays; the rule decides when it is asked again.
            if (!failingAtStart.has(key)) freshNotBack++;
            fail(key, liveEtags[key] ?? "");
            continue;
          }
          // A card with no UID is named after its href; one already tracked keeps the id it has, so
          // another form of its href never makes it a second row.
          const raw = parseVCard(obj.body, hrefEtags[key]?.soid ?? hrefBasename(href));
          if (raw == null) {
            // Not vCard data: kept as it was (its etag is not advanced), and read again by the rule.
            fail(key, liveEtags[key] ?? obj.etag);
            continue;
          }
          upserts.push({ object: "contact", externalId: raw.source_object_id, raw });
          hrefEtags[key] = { etag: obj.etag, soid: raw.source_object_id };
          delete unread[key];
        }
      }
      unreadCount += Object.keys(unread).length;

      nextCursor.books[book.url] = {
        ctag: diff.ctag || liveCtag,
        hrefEtags,
        ...(Object.keys(unread).length > 0 ? { unread } : {}),
      };
    }

    // A server that dropped a large share of what it was asked for failed this run: nothing is written,
    // nothing is remembered, and the run is tried again (dav-unread.ts, isBrokenRun).
    if (isBrokenRun(freshAsked, freshNotBack)) {
      throw new RetryableError(
        `${this.names.provider} contacts: the server did not return ${freshNotBack} of the ${freshAsked} ` +
          "cards it was asked for; nothing was written, and the sync is tried again",
      );
    }
    // The cards this connection holds and could not read: the connection shows the count, and the run
    // is a success for everything else.
    ctx.unreadable = unreadCount;

    const cursorStr = JSON.stringify(nextCursor);
    const ordered = [...deletions, ...upserts];
    this.memory.set(ctx.connectionId, { emitted: ordered.length > 0 ? cursorStr : null, unread: unreadOut });
    for (let i = 0; i < ordered.length; i++) {
      if (i === ordered.length - 1) ordered[i].cursor = cursorStr;
      yield ordered[i];
    }
  }

  /** Map the parsed contact raw payload → the REGISTRY `contacts` scalars (never `id`/`raw`). */
  normalize(rec: RawRecord): ContactRow {
    const r = rec.raw as AppleContactRaw;
    return {
      source_object_id: r.source_object_id,
      display_name: r.display_name ?? null,
      given_name: r.given_name ?? null,
      family_name: r.family_name ?? null,
      primary_email: r.primary_email ?? null,
      primary_phone: r.primary_phone ?? null,
      company: r.company ?? null,
      job_title: r.job_title ?? null,
      updated_at: r.updated_at ?? null,
    };
  }

  /** Deterministic strong keys: { ical_uid: the vCard UID }. */
  strongKeys(rec: RawRecord): Record<string, string> {
    const r = rec.raw as AppleContactRaw | undefined;
    const uid = r?.uid;
    return uid != null && uid !== "" ? { ical_uid: String(uid) } : {};
  }

  /** Read-only (ADR 0030): CardDAV writes are a deferred follow-on. */
  async execute(): Promise<ActionResult> {
    throw new Error("IcloudContactsConnector has no actions (contacts is read-only in V0)");
  }
}
