// Cross-site guard for the REST routes that carry no bearer (ADR 0044). The admin, onboarding and
// OAuth-start routes trust whoever reaches the port, and the loopback Host allowlist only stops a
// page that rebinds its OWN name to this machine. A page on another site can still send a "simple"
// request straight to http://127.0.0.1:<port>/api/… — the browser sets a loopback Host, so that check
// passes. It cannot read the answer and does not need to. This guard refuses such a request before
// the body is read and before the handler runs. A page can also FRAME the Console and borrow one
// click: the framed Console's own requests are same-origin, so every response refuses framing too.
//
// It decides only from facts the BROWSER sets and a page cannot: `Sec-Fetch-Site` and `Origin` are
// forbidden request headers (Fetch standard), so no `fetch`, XHR or form can write them, and `Host`
// is forbidden too. In order:
//   1. `Sec-Fetch-Site` present → only `same-origin` (a page at this exact origin) or `none` (the
//      person typed the address) pass. `same-site` is refused: another port on localhost is another
//      program. Any other value is refused.
//   2. `Origin` present → `null` is refused (sandboxed frames, `data:` pages, tainted redirects). Any
//      other value must name the same host and port as `Host`. This step is load-bearing, not a
//      fallback: a browser sends no `Sec-Fetch-*` at all to a plain-http name that is not loopback
//      (a LAN name in REST_ALLOWED_HOSTS), but it always sends `Origin` on a POST/PATCH/DELETE.
//   3. Neither present → passes. A program (curl, an agent, a script) sends neither, and the trust
//      model does not change for it: reaching the port is still the authorization.
//
// The gate that applies all of this is the first act of the REST listener (gate in index.ts).
// No CORS header is ever added here or anywhere (see sendJson in router.ts for why that matters).

import type { IncomingMessage, ServerResponse } from "node:http";
import { LOOPBACK_HOSTS } from "./host-allowlist.js";

/**
 * The ONE refusal, word for word the same on every route, so that it tells a page nothing about
 * which routes exist. Written for the person who meets it: the usual innocent cause is a proxy that
 * replaced the Host header, so it names that fix.
 */
export const CROSS_SITE_REFUSAL =
  "refused: this request came from a web page that is not this gateway's own Console, and a page on " +
  "another site may not use the admin API. If you opened the Console through a proxy, the proxy must " +
  "pass on the original Host header, port included. The person who runs this gateway may then list " +
  "that name in REST_ALLOWED_HOSTS; an agent asks them first.";

/** A browser stated that another site made this request. REST: 403 with CROSS_SITE_REFUSAL. */
export class CrossSiteRequestError extends Error {
  override name = "CrossSiteRequestError";
  constructor() {
    super(CROSS_SITE_REFUSAL);
  }
}

const LOOPBACK: ReadonlySet<string> = new Set(LOOPBACK_HOSTS);

/** Lowercase, drop IPv6 brackets and ONE trailing dot (`localhost.` is the same DNS name). */
function normalizeName(name: string): string {
  let n = name.toLowerCase();
  if (n.startsWith("[") && n.endsWith("]")) n = n.slice(1, -1);
  if (n.endsWith(".")) n = n.slice(0, -1);
  return n;
}

/**
 * Split a Host header into a normalized name and an explicit port (null when absent). Null for
 * anything that is not a plain `uri-host [":" port]` — userinfo, whitespace, a path, an unbracketed
 * IPv6 literal (its colons cannot be told from a port) — so a malformed value never matches.
 */
function parseHost(raw: string | undefined): { name: string; port: number | null } | null {
  if (raw === undefined) return null;
  const value = raw.trim();
  if (value === "" || /[@\s/\\?#]/.test(value)) return null;
  let name: string;
  let portText: string | undefined;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return null;
    name = value.slice(0, end + 1);
    const rest = value.slice(end + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return null;
      portText = rest.slice(1);
    }
  } else {
    const colon = value.indexOf(":");
    if (colon !== value.lastIndexOf(":")) return null;
    name = colon === -1 ? value : value.slice(0, colon);
    if (colon !== -1) portText = value.slice(colon + 1);
  }
  let port: number | null = null;
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) return null;
    port = Number(portText);
  }
  const normalized = normalizeName(name);
  return normalized === "" ? null : { name: normalized, port };
}

/**
 * Does `Origin` name the server the request was sent to? Exact host compare (never a suffix or a
 * substring), ports compared as numbers with the scheme's default filled in, and the loopback names
 * treated as one machine on the same port — the Console opened at `localhost` and the API reached at
 * `127.0.0.1` is the same person.
 */
function originMatchesHost(origin: string, hostHeader: string | undefined): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false; // includes the literal `null`
  }
  // A browser sends a serialized origin and nothing else. Anything with a path, userinfo or a
  // non-canonical spelling did not come from one, and a guard refuses what it cannot read.
  if (url.origin !== origin) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;

  const host = parseHost(hostHeader);
  if (host === null) return false;

  if (host.port === null) {
    // A browser leaves the port out of Host only when it is the scheme's default.
    if (url.port !== "") return false;
  } else {
    const originPort = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (originPort !== host.port) return false;
  }

  const originName = normalizeName(url.hostname);
  return originName === host.name || (LOOPBACK.has(originName) && LOOPBACK.has(host.name));
}

/** True when the browser itself states that another site made this request. */
export function isCrossSite(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined) {
    if (typeof site !== "string") return true;
    const value = site.trim().toLowerCase();
    if (value !== "same-origin" && value !== "none") return true;
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (typeof origin !== "string") return true;
    if (!originMatchesHost(origin.trim(), req.headers.host)) return true;
  }
  return false;
}

/** Throw CrossSiteRequestError when the browser states another site made this request. */
export function assertNotCrossSite(req: IncomingMessage): void {
  if (isCrossSite(req)) throw new CrossSiteRequestError();
}

/**
 * The two ways browsers honour to refuse framing, as the OAuth bridge sends them. Set on EVERY
 * response this edge sends (gate in index.ts), so the Console document on any path, its assets, a 304
 * and an error all carry them. Nothing frames the Console on purpose; `DENY` refuses even this origin.
 */
export const FRAME_REFUSAL_HEADERS: Readonly<Record<string, string>> = {
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
};

export function refuseFraming(res: ServerResponse): void {
  for (const [name, value] of Object.entries(FRAME_REFUSAL_HEADERS)) res.setHeader(name, value);
}

/** What a browser fetches into a frame or an embedding element (Fetch standard destinations). */
const FRAMED_DESTINATIONS: ReadonlySet<string> = new Set(["iframe", "frame", "embed", "object", "fencedframe"]);

/**
 * True when the browser states that another site is loading this document into a frame or an embed.
 * A request for a Console page is refused then, so the page is never sent at all; the frame-refusal
 * headers stay the rule for a browser that sends no fetch metadata. A top-level navigation
 * (`Sec-Fetch-Dest: document`) is never refused here: a link from another site, or the provider's
 * redirect after a consent, must still open the Console.
 */
export function isFramedByAnotherSite(req: IncomingMessage): boolean {
  const dest = req.headers["sec-fetch-dest"];
  if (typeof dest !== "string" || !FRAMED_DESTINATIONS.has(dest.trim().toLowerCase())) return false;
  const site = req.headers["sec-fetch-site"];
  return typeof site !== "string" || site.trim().toLowerCase() !== "same-origin";
}
