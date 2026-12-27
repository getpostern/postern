// Minimal method+path router for the REST edge — Node built-in http only, no framework.
//
// Routes are registered as (METHOD, pattern) where a pattern segment ":name" captures a path param.
// Every route is behind the cross-site guard (cross-site.ts, ADR 0044) unless its registration names
// why another site may reach it — see Router.add; the REST listener applies the guard from that table
// before it dispatches anything. readJson caps the request body at 1 MB and parses only a
// body declared as JSON. The error->HTTP-status map keeps the edge honest: validation -> 400,
// missing/invalid bearer -> 401, AccessDenied / forbidden host / cross-site -> 403, unknown route
// -> 404, wrong method -> 405, a body not declared as JSON -> 415, anything unexpected -> 500 with NO
// internal detail leaked.

import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { ZodError } from "zod";
import { AccessDenied } from "../auth/index.js";
import {
  CursorKeyUnavailable,
  FetchLiveUnavailableError,
  INTERNAL_ERROR_MESSAGE,
  NotFoundError,
  QueryValidationError,
} from "../core/errors.js";
import { ConfigError } from "../oauth/providers.js";
import { ForbiddenHostError } from "./host-allowlist.js";
import { CrossSiteRequestError, CROSS_SITE_REFUSAL } from "./cross-site.js";

export const MAX_BODY_BYTES = 1024 * 1024; // 1 MB cap on request bodies (query/admin/read DSL)
export const MAX_INGEST_BODY_BYTES = 25 * 1024 * 1024; // 25 MB cap for the push-ingest route ONLY — device exports (e.g. Apple Health) are legitimately multi-MB; the route is per-connection-secret-gated so the surface is bounded (#28)

/** Thrown by handlers/validators for a 400. */
export class ValidationError extends Error {
  override name = "ValidationError";
}
/** Thrown when the bearer is missing or unparseable (401). */
export class UnauthorizedError extends Error {
  override name = "UnauthorizedError";
}
/** Body too large (413-ish; mapped to 400 per the spec's status map). */
export class PayloadTooLargeError extends Error {
  override name = "PayloadTooLargeError";
}
/** A body that does not declare itself JSON on a route that reads JSON (415). */
export class UnsupportedMediaTypeError extends Error {
  override name = "UnsupportedMediaTypeError";
}

/** The 415 text: what to send instead. The same on every route. */
export const JSON_BODY_REQUIRED = "the request body must be JSON, sent with Content-Type: application/json";

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
}

export type Handler = (ctx: RouteContext) => Promise<void> | void;

/**
 * Why a route may answer a request that a browser made for another site. Each value names what binds
 * the request to something the person started, INSTEAD of the cross-site guard:
 *   - "bearer"          the handler resolves an agent bearer before anything else (the read mirror).
 *   - "webhook-secret"  the per-connection ingest secret, checked before the body is read.
 *   - "oauth-callback"  a top-level navigation from the provider; the one-shot `state` that only
 *                       `/start` mints (and its PKCE verifier) binds it to the person's own consent.
 *   - "health-probe"    reads nothing and writes nothing.
 * A closed list on purpose: a new reason is a decision, and the route-table test names every route
 * that holds one, so adding one is a visible test change, never a silent default.
 */
export type CrossSiteAllowance = "bearer" | "webhook-secret" | "oauth-callback" | "health-probe";

export interface RouteOptions {
  crossSiteAllowed?: CrossSiteAllowance;
  /**
   * The route reads a request body. Absent: it reads none, and a request that carries one is refused
   * before the route acts (`refuseBody`), and reading one anyway is an internal error. Fail-closed on
   * purpose: a route that acts on its path alone must not be driven by a request that came with a body it
   * never looked at, such as a callback of Postern's own sender through a proxy that strips its mark
   * (docs/specs/an-agent-on-the-same-machine-is-told.design.md §9).
   */
  readsBody?: true;
}

/** One row of the route table, as registered — what the route-table test walks. */
export interface RouteEntry {
  readonly method: string;
  readonly pattern: string;
  readonly crossSiteAllowed: CrossSiteAllowance | null;
  /** Whether the route reads a request body (RouteOptions.readsBody). */
  readonly readsBody: boolean;
}

interface Route extends RouteEntry {
  segments: string[]; // pattern segments; ":name" = capture
  handler: Handler;
}

export class Router {
  private routes: Route[] = [];

  /**
   * Register a route. It is behind the cross-site guard unless `crossSiteAllowed` says why it may be
   * reached from another site — so a route added later is guarded with no action by its author, and
   * the only way out is to write the reason down here. The REST listener reads it from `match`.
   */
  add(method: string, pattern: string, handler: Handler, opts: RouteOptions = {}): this {
    const crossSiteAllowed = opts.crossSiteAllowed ?? null;
    this.routes.push({
      method: method.toUpperCase(),
      pattern,
      segments: splitPath(pattern),
      handler,
      crossSiteAllowed,
      readsBody: opts.readsBody === true,
    });
    return this;
  }

  get(pattern: string, handler: Handler, opts?: RouteOptions): this {
    return this.add("GET", pattern, handler, opts);
  }
  post(pattern: string, handler: Handler, opts?: RouteOptions): this {
    return this.add("POST", pattern, handler, opts);
  }
  patch(pattern: string, handler: Handler, opts?: RouteOptions): this {
    return this.add("PATCH", pattern, handler, opts);
  }
  delete(pattern: string, handler: Handler, opts?: RouteOptions): this {
    return this.add("DELETE", pattern, handler, opts);
  }

  /** The registered routes, in order. Read-only copies: the table cannot be edited through this. */
  get table(): readonly RouteEntry[] {
    return this.routes.map(({ method, pattern, crossSiteAllowed, readsBody }) => ({ method, pattern, crossSiteAllowed, readsBody }));
  }

  /**
   * Match method+path. Returns the handler + extracted params, or a discriminated miss:
   * - 'not_found' (no path matches) vs 'method_not_allowed' (path matches, method doesn't),
   *   so the dispatcher can answer 404 vs 405 correctly;
   * - 'bad_path' (a route's fixed segments match but a captured one is not valid percent-encoding).
   * Never throws: the listener's gate calls this before anything else, so a throw here would answer
   * a request before the guard had decided.
   */
  match(method: string, pathname: string):
    | { kind: "match"; handler: Handler; params: Record<string, string>; crossSiteAllowed: CrossSiteAllowance | null; readsBody: boolean }
    | { kind: "method_not_allowed"; allow: string[] }
    | { kind: "bad_path" }
    | { kind: "not_found" } {
    const parts = splitPath(pathname);
    let pathMatched = false;
    const allow = new Set<string>();

    for (const route of this.routes) {
      const params = matchSegments(route.segments, parts);
      if (params === null) continue;
      if (params === MALFORMED) return { kind: "bad_path" };
      pathMatched = true;
      allow.add(route.method);
      if (route.method === method.toUpperCase()) {
        return { kind: "match", handler: route.handler, params, crossSiteAllowed: route.crossSiteAllowed, readsBody: route.readsBody };
      }
    }
    if (pathMatched) return { kind: "method_not_allowed", allow: [...allow] };
    return { kind: "not_found" };
  }
}

/** Split a path into non-empty segments. "/api/agents/" -> ["api","agents"]. */
export function splitPath(p: string): string[] {
  return p.split("/").filter((s) => s.length > 0);
}

const MALFORMED = Symbol("malformed path segment");

/**
 * Match pattern segments against request segments, capturing ":name" params. null = no match;
 * MALFORMED = the fixed segments match but a captured one is not valid percent-encoding. Every fixed
 * segment is compared before any capture is decoded, so a bad escape never masks a plain miss.
 */
function matchSegments(pattern: string[], actual: string[]): Record<string, string> | typeof MALFORMED | null {
  if (pattern.length !== actual.length) return null;
  for (let i = 0; i < pattern.length; i++) {
    if (!pattern[i].startsWith(":") && pattern[i] !== actual[i]) return null;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    if (!pattern[i].startsWith(":")) continue;
    try {
      params[pattern[i].slice(1)] = decodeURIComponent(actual[i]);
    } catch {
      return MALFORMED;
    }
  }
  return params;
}

export interface ReadJsonOptions {
  /**
   * Parse the body as JSON whatever type it declares. ONLY for a route that checks a credential the
   * browser cannot attach on its own before it reads the body — the bearer mirror and push ingest. A
   * page cannot present that credential, so the declared type is not what keeps a page out there,
   * and their clients keep today's parsing. Every other reader keeps the default.
   */
  anyDeclaredType?: boolean;
}

/** Does the request carry a body at all? Decided from the framing headers, before reading anything. */
function hasBody(req: IncomingMessage): boolean {
  if (req.headers["transfer-encoding"] !== undefined) return true;
  const length = req.headers["content-length"];
  return length !== undefined && Number(length) !== 0;
}

/**
 * Does `Content-Type` declare JSON? The media type is compared EXACTLY, parameters ignored. Never a
 * substring test: `text/plain; x=application/json` is still text/plain, and a page may send it with no
 * preflight. A missing header is not JSON either: a page can send a typeless Blob as a body.
 */
function declaresJson(header: string | undefined): boolean {
  if (header === undefined) return false;
  return header.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

/**
 * Read + JSON-parse the request body, capping at MAX_BODY_BYTES. Over the cap -> PayloadTooLargeError
 * (the stream is destroyed so we don't buffer past the limit); malformed JSON -> ValidationError.
 * An empty body parses to {}.
 *
 * A body is parsed only when the request declares it JSON (ADR 0044). Anything else is refused with
 * UnsupportedMediaTypeError (415) BEFORE a byte is read. This is the second lock behind the
 * cross-site guard: a page cannot send `application/json` to another origin without a preflight, and
 * no preflight is ever approved here, so even a browser that states nothing cannot get a JSON body in.
 */
/** A request with a body, on a route that reads none (400, BODY_NOT_TAKEN). */
export class BodyNotTakenError extends Error {
  override name = "BodyNotTakenError";
}

/** The 400 text for a body on a route that reads none. The same on every such route. */
export const BODY_NOT_TAKEN = "this route takes no request body: send none";

/** Requests whose route reads no body: `readJson` refuses them, so a route cannot read one it did not declare. */
const takesNoBody = new WeakSet<IncomingMessage>();

/**
 * Before a route that reads no body: accept no body, or exactly the two bytes `{}` (what a script's
 * `fetch(…, { body: "{}" })` sends, and what the repository's own release proof and docs send to such
 * routes); refuse anything else with BodyNotTakenError, before the route acts. Postern's own sender never
 * sends either form (src/wake/sender.ts refuses them), so a callback that reached this edge through a
 * proxy that stripped its mark is refused here all the same. At most 3 bytes are read; the rest drains.
 */
export function refuseBody(req: IncomingMessage): Promise<void> {
  takesNoBody.add(req);
  if (!hasBody(req)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      if (err) {
        req.resume(); // drain, so the refusal can still be sent
        reject(err);
      } else resolve();
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2) return settle(new BodyNotTakenError(BODY_NOT_TAKEN));
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("latin1");
      settle(raw === "" || raw === "{}" ? undefined : new BodyNotTakenError(BODY_NOT_TAKEN));
    });
    req.on("error", (e) => settle(e));
  });
}

export function readJson(
  req: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
  opts: ReadJsonOptions = {},
): Promise<unknown> {
  if (takesNoBody.has(req)) {
    return Promise.reject(new Error("internal: this route reads a body it did not declare (RouteOptions.readsBody)"));
  }
  if (!opts.anyDeclaredType && hasBody(req) && !declaresJson(req.headers["content-type"])) {
    return Promise.reject(new UnsupportedMediaTypeError(JSON_BODY_REQUIRED));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const onData = (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        // Stop buffering but DRAIN the rest of the request so the response can still flush a clean
        // 400 (destroying the socket would surface as a reset to the client instead of a 400).
        req.off("data", onData);
        req.resume();
        reject(new PayloadTooLargeError(`request body exceeds the ${maxBytes}-byte limit`));
        return;
      }
      chunks.push(chunk);
    };

    req.on("data", onData);
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ValidationError("request body is not valid JSON"));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Below this many bytes a response is never compressed.
 *
 * A sub-kilobyte body fits in the first congestion window whether or not it is deflated, so gzip
 * cannot save it a round trip — it only spends CPU on both ends. What is worth compressing on this
 * edge is the other end of the distribution: the bearer-gated read mirror's row pages and the
 * Console's list endpoints, which run to tens or hundreds of KB and deflate ~20x.
 *
 * This is a CPU/benefit threshold and nothing else. It is NOT a security boundary, and the
 * compression-oracle argument in `sendJson` deliberately does not rest on it: `POST /api/agents`
 * returns the minted key alongside the caller's own `agentId` and `sectors`, neither of which is
 * length-capped (admin.ts — `z.string().min(1)`, no `.max()`; the body cap is 1 MB), so a caller can
 * push a secret-bearing response over this line whenever it likes. Verified by driving the real
 * handler: ~1000 characters of `agentId` is enough.
 */
export const COMPRESS_MIN_BYTES = 1024;

/**
 * Does this request ADVERTISE gzip?
 *
 * RFC 9110 §12.5.3: a comma-separated list of content codings, each with an optional q-value, where
 * `gzip;q=0` means explicitly unacceptable. Only an explicit `gzip` (or the legacy `x-gzip`) token
 * with a non-zero q counts.
 *
 * A bare `*` is NOT honoured, and that is a STANDING rule for the API edge — not a launch-week
 * fence to be relaxed once the release calms down. Real clients name gzip: every browser, curl,
 * undici and every HTTP library in wide use send the token explicitly, so honouring `*` buys no
 * client anything and only widens the set of callers who get encoded bytes they never asked for.
 * `*` is a wildcard, not an ask, and refuse-don't-guess is this file's rule (it is the same rule
 * that makes `gzip;q=0` a refusal below).
 *
 * The request is read off `res.req`, which Node sets on every ServerResponse its HTTP server
 * creates. A hand-built response double (the unit tests have several) has no `req`, and then this
 * answers false — identity, i.e. it fails toward today's behaviour rather than away from it.
 *
 * HEAD is excluded: Node suppresses the body of a HEAD response, so a Content-Length computed from
 * compressed bytes would describe bytes that never leave. No HEAD route is registered today (a HEAD
 * lands on the 404/405 path), so this is a fence, not a fix.
 *
 * THE TWIN, and why it is not drift: `src/rest/static.ts` carries a second Accept-Encoding parser
 * for the Console's static assets, and it deliberately takes the OPPOSITE line on that one case — it
 * HONOURS a bare `*`, because its client is a browser fetching a bundle and a browser's `*` is a
 * genuine offer it will honour. This one serves API callers and holds the stricter line above. Two
 * postures, one per audience, on purpose. Change either without the other only knowingly.
 */
function acceptsGzip(res: ServerResponse): boolean {
  const req = (res as { req?: IncomingMessage }).req;
  if (!req) return false;
  if ((req.method ?? "").toUpperCase() === "HEAD") return false;
  const raw = req.headers["accept-encoding"];
  const header = Array.isArray(raw) ? raw.join(",") : raw;
  if (!header) return false;
  for (const part of header.split(",")) {
    const [codingRaw, ...params] = part.split(";");
    const coding = codingRaw.trim().toLowerCase();
    if (coding !== "gzip" && coding !== "x-gzip") continue;
    // Optional whitespace is legal around the `=` of a parameter (`gzip ; q = 0`), so squeeze it out
    // before matching. Matching on the raw text instead would miss that spelling of a REFUSAL and
    // fail OPEN — the one direction this function is not allowed to fail in.
    const q = params.map((p) => p.replace(/\s+/g, "").toLowerCase()).find((p) => p.startsWith("q="));
    if (q === undefined) return true;
    const qv = Number(q.slice(2));
    // q=0 (or an unparseable q) means the client does not want gzip. Refuse rather than guess.
    return Number.isFinite(qv) && qv > 0;
  }
  return false;
}

/**
 * Write a JSON response with the given status, gzipped when — and only when — the client asked for
 * it and the body is big enough to be worth it.
 *
 * This is the single choke point for the REST edge: the loopback Console, the admin/OAuth routes and
 * the bearer-gated read mirror all reach the wire through here, and the mirror is the one that pays
 * a WAN hop. A client that does not advertise gzip gets byte-identical output to before this
 * existed — same status, same single `content-type` header, same payload, no `Vary`. `Vary` rides
 * only on the response that actually varies; a cache holding an identity copy may hand it to
 * anybody, so the unsafe direction (a compressed body reaching a client that cannot read it) is the
 * one that needs the header, and it has it.
 *
 * Compression is SYNCHRONOUS on purpose. sendJson's contract is that the response is fully written
 * by the time it returns — `handle()` in index.ts leans on exactly that when it decides between
 * `sendJson(error)` and a bare `res.end()` after a throw — and deferring the write into a zlib
 * callback would open a window in which a late throw double-writes the response. Deflating a 230 KB
 * page measures ~0.8 ms of CPU here, against a WAN transfer of roughly 20x the bytes it removes.
 *
 * No compression-size oracle (BREACH/CRIME) is reachable here — but NOT for the reason one would
 * reach for first. `POST /api/agents` really does return a freshly minted key in the same body as
 * the caller's own unbounded `agentId`/`sectors`, so "no response mixes a secret with attacker-chosen
 * content" is FALSE on this edge, and the size threshold is not a fence (see COMPRESS_MIN_BYTES).
 * Three independent properties close it instead, each verified against the code:
 *  (a) Every secret-bearing response mints a FRESH secret for that request (admin.ts calls
 *      mintAgentKey() on each POST, for both the agent key and the ingest secret). BREACH works by
 *      iterating guesses against ONE stable secret and watching the length move; against a value
 *      that is re-randomised every response there is nothing to converge on.
 *  (b) There is no CORS anywhere in src/ — no route emits an Access-Control-Allow-* header. A
 *      cross-origin page can therefore neither read one of these bodies nor size an opaque one.
 *  (c) These routes sit behind the loopback Host allowlist, which is the ONLY authz they have (the
 *      cross-site guard refuses a browser acting for another site; it identifies nobody). Any caller
 *      able to issue the probes can equally well issue one plain request and read the key out of the
 *      response. There is no authentication for a size oracle to bypass.
 *
 * MAINTENANCE: (b) and (c) are properties of today's topology, not of this function. If CORS is ever
 * added, or the REST edge is ever exposed beyond loopback, this argument must be re-derived BEFORE
 * compression is allowed to survive the change — length-capping the echoed fields or excluding
 * secret-bearing responses from the compressed path would then become load-bearing.
 */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  // Order matters: the header check is O(header) and the length check is a full UTF-8 scan of the
  // payload. Asking "did this client even opt in?" FIRST means a client that never advertised gzip —
  // the one the no-behaviour-change rule exists to protect — pays nothing at all for this branch.
  if (
    acceptsGzip(res) &&
    typeof payload === "string" &&
    Buffer.byteLength(payload) >= COMPRESS_MIN_BYTES
  ) {
    const deflated = gzipSync(payload);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-encoding": "gzip",
      // Explicit, and measured from the bytes actually written — never the uncompressed length.
      "content-length": String(deflated.length),
      vary: "Accept-Encoding",
    });
    res.end(deflated);
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

/**
 * Map a thrown error to an HTTP status + a SAFE body. Internal errors (500) never leak their message
 * — only the fixed INTERNAL_ERROR_MESSAGE — so secrets/stack detail can't escape via an error path.
 *
 * Two kinds of message pass. The core's caller errors (src/core/errors.ts CALLER_ERRORS, the one closed
 * list every edge reads): AccessDenied, QueryValidationError, NotFoundError, FetchLiveUnavailableError,
 * CursorKeyUnavailable. And this edge's own: its transport errors (fixed text, or the shape of the
 * request), and ConfigError for the loopback admin routes, where the operator sets an app up. The read
 * mirror never lets a ConfigError reach here (src/rest/mirror.ts runAudited makes every non-caller error
 * internal), so an agent gets the caller list and nothing else.
 */
export function errorToStatus(err: unknown): { status: number; body: { error: string } } {
  if (err instanceof PayloadTooLargeError) return { status: 400, body: { error: "payload too large" } };
  if (err instanceof UnsupportedMediaTypeError) return { status: 415, body: { error: JSON_BODY_REQUIRED } };
  if (err instanceof BodyNotTakenError) return { status: 400, body: { error: BODY_NOT_TAKEN } };
  if (err instanceof ValidationError) return { status: 400, body: { error: err.message } };
  if (err instanceof QueryValidationError) return { status: 400, body: { error: err.message } };
  if (err instanceof ConfigError) return { status: 400, body: { error: err.message } };
  if (err instanceof ZodError) {
    // Flatten the issues so the 400 NAMES the offending field + reason (e.g. "bogus: Unrecognized
    // key(s)…", "limit: …") instead of an opaque "validation failed" the agent can't self-correct
    // from (#2). ZodError messages describe the input SHAPE only — no row data, no secrets — so they
    // are safe to surface, unlike the generic-500 branch below that intentionally hides internals.
    const detail = err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    return { status: 400, body: { error: `validation failed: ${detail}` } };
  }
  if (err instanceof UnauthorizedError) return { status: 401, body: { error: "unauthorized" } };
  if (err instanceof AccessDenied) return { status: 403, body: { error: err.hint ? `access denied. ${err.hint}` : "access denied" } };
  if (err instanceof NotFoundError) return { status: 404, body: { error: err.message } };
  if (err instanceof FetchLiveUnavailableError) return { status: 502, body: { error: err.message } };
  if (err instanceof CursorKeyUnavailable) return { status: 503, body: { error: err.message } };
  if (err instanceof ForbiddenHostError) return { status: 403, body: { error: "forbidden host" } };
  if (err instanceof CrossSiteRequestError) return { status: 403, body: { error: CROSS_SITE_REFUSAL } };
  // Unknown: never surface the message (no internal/secret leak). The REST listener logs the detail.
  return { status: 500, body: { error: INTERNAL_ERROR_MESSAGE } };
}
