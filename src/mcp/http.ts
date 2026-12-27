import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
// The session transport: the package's web-standard transport behind the Node adapter, which converts
// Node's request and response with `@hono/node-server` — the same conversion the 1.x transport used, so
// the session edge's bytes (SSE framing, headers, no compression) come from the same code as before.
import { NodeStreamableHTTPServerTransport, toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
  PROTOCOL_VERSION_META_KEY,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import { AccessDenied, type AuthContext } from "../auth/index.js";
import { noteReachedAt } from "../gateway/reached-at.js";
import { CALLBACK_REFUSAL, carriesCallbackMark } from "../gateway/callback-mark.js";
import { recordListener } from "../gateway/listeners.js";
import { buildServer, type CtxResolver, type EdgeAudit } from "./server.js";
import { endStreams, type StreamFlow } from "./events.js";
import type { Socket } from "node:net";
import { extractBearer, sessionAuth, registerSessionStore } from "./bearer.js";
import { createRevisionCounter, negotiatedLegacyRevision } from "./revisions.js";
import {
  activeBridgeConfig,
  bridgeRoutes,
  gcBridgeRows,
  GC_INTERVAL_MS,
  type BridgeConfig,
  type BridgeDeps,
} from "./oauth-bridge.js";

const SESSION_HEADER = "mcp-session-id";
/** How long the edge's close lets its ended Events streams flush before it cuts their connections (see close()). */
const STREAM_CUT_GRACE_MS = 200;
/** The longest the edge's close waits for its ended streams' last checks (a check is one bounded count). */
const STREAM_SETTLE_MS = 5_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB cap — MCP JSON-RPC frames are small; this guards memory.

/** Initialize-denial audit throttle defaults: per-minute cap with a coalesced overflow line, so a
 *  Funnel-exposed edge's bot noise cannot flood the append-only audit_log. */
const INIT_DENY_AUDIT_CAP = 30;
const INIT_DENY_AUDIT_WINDOW_MS = 60_000;

/**
 * Hard cap on concurrent MCP sessions per edge (#99): the transport + ctx maps are otherwise
 * unbounded.
 *
 * At the cap a new initialize no longer simply fails (#147). Hosted clients (claude.ai, ChatGPT)
 * ABANDON sessions — every new chat or reconnect leaves one behind and nothing ever removes it — so
 * a plain refuse-at-cap hands every slot to zombies and starves the live callers the cap exists to
 * protect (prod, 2026-08-08: ~85 abandoned sessions/day filled the map in 6 days, and only a
 * container restart cleared it). Instead the initialize reclaims ONE slot, taken from the session
 * that has gone longest without serving a request, and only when that session has been idle at
 * least `SESSION_IDLE_RECLAIM_MS`. When nothing qualifies — every slot recently active, i.e.
 * genuine saturation — the refusal is byte-identical to the one that shipped before (503, same
 * JSON-RPC envelope; clients parse it).
 *
 * Still deliberate, and still the reason there is no TTL: an MCP client legitimately holds one
 * session idle for hours-to-days (the claude.ai `:443` standing-access finding), so a background
 * sweep that kills idle sessions is a functional regression. Nothing is ever reclaimed below the
 * cap; reclamation happens only on demand, only under pressure, and only to the single most-idle
 * session. Only an ALREADY-AUTHENTICATED caller can reach any of it, so it is not an anonymous DoS
 * lever.
 *
 * What a reclaim leaves the client in is exactly what a container restart leaves EVERY client in:
 * its next request carries a session id this edge no longer knows, and it gets the same response an
 * unknown session id has always got here. That response-class parity is the property this unit
 * pins — recovery beyond it is the client's own behaviour, not a protocol guarantee, and notably
 * the vendored SDK client has no unknown-session auto-reinitialize of its own (it special-cases
 * 401/403). What IS observed is that the hosted clients re-establish after session loss: every
 * container restart drops all 512 at once and they come back without human help.
 */
export const MAX_SESSIONS = 512;

/**
 * How long a session must have gone WITHOUT serving a request before the cap may reclaim it — the
 * unit's definition of "abandoned". One hour: long enough that a session in a live conversation is
 * never a candidate, short enough that a busy day's traffic cannot leave the edge deaf until
 * tomorrow. It is a floor, not a TTL: nothing sweeps on it, and even at the cap only the single
 * most-idle session goes.
 */
export const SESSION_IDLE_RECLAIM_MS = 60 * 60_000;

/**
 * One live session: its transport and the ONE recency stamp (epoch ms of the most recent request it
 * served). The stamp lives INSIDE the transport-map entry rather than in a map of its own, so there
 * is no third bookkeeping structure that could drift from the two stores that already exist.
 */
interface SessionEntry {
  transport: NodeStreamableHTTPServerTransport;
  lastSeen: number;
  /** The revision negotiated at this session's initialize: every request it serves is counted under it. */
  revision: string;
}

/**
 * The edge's own JSON writer — 401/404/400/500/503 envelopes only. Everything an agent actually
 * reads is written by the SDK transport, not here.
 *
 * Uncompressed, on purpose. Two reasons, and neither is an oversight:
 *  - Every body this writes is a JSON-RPC error envelope well under 200 bytes. gzip on that is
 *    strictly negative: a deflate header alone is most of it, and it cannot save a round trip.
 *  - Tool results leave over an SSE stream (see the transport below), and gzip over SSE needs a
 *    Z_SYNC_FLUSH per event or the client waits on a buffer that never fills. That is a transport
 *    change, and it is deliberately NOT in this wave.
 *
 * The wire-byte win on this edge came from serializing tool results compact (src/mcp/server.ts) —
 * that one lands in the agent's token budget as well as on the wire, which compression never would.
 */
function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

/** A JSON-RPC error envelope, so a 401/400 reaches the client as a protocol error, not a bare status. */
function rpcError(res: ServerResponse, status: number, code: number, message: string): void {
  json(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

/** The first modern protocol revision. Revision ids are ISO dates, so they order as strings. */
const FIRST_MODERN_REVISION = "2026-07-28";

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The `_meta` of one JSON-RPC message, when it has one. */
function metaOf(message: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(message) || !isPlainObject(message.params)) return undefined;
  return isPlainObject(message.params._meta) ? message.params._meta : undefined;
}

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The most messages a batch may hold before anything on the stateless path walks it: the bound the
 * package's own session transport applies to every batch (it refuses more than 100).
 */
const MAX_BATCH = 100;

/** The package's own header normalization (its `stripHttpOws`): spaces and tabs at either end, nothing else. */
function stripHttpOws(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 9 || value.charCodeAt(start) === 32)) start++;
  while (end > start && (value.charCodeAt(end - 1) === 9 || value.charCodeAt(end - 1) === 32)) end--;
  return value.slice(start, end);
}

/** Whether a message carries the envelope claim: the reserved protocol-version key in `params._meta`. */
function hasClaim(message: unknown): boolean {
  const meta = metaOf(message);
  return meta !== undefined && PROTOCOL_VERSION_META_KEY in meta;
}

/**
 * THE CHEAP LOOK: could this POST be a 2026-07-28 request? It runs on every POST before any bearer
 * check, so it costs next to nothing: a header compare and one property lookup, or for a batch at most
 * MAX_BATCH of them; no schema ever runs here (ADR 0035: what an anonymous byte costs is the only bound
 * on denying service, so it must cost no more than before).
 *
 * It must never say "no" to a request the package would route to its modern path, or that request would
 * skip the stateless edge's bearer check — so it is a superset of the package's own signals, read the way
 * the package reads them: an `MCP-Protocol-Version` header naming `2026-07-28` or later (normalized
 * exactly as the package normalizes it), or the envelope claim on the message, or on any element of a
 * batch the package would look at. A batch over MAX_BATCH is not walked: on the session edge it is never
 * served (no session → 400; a session's transport refuses it), and with the modern header it is refused
 * below, after the bearer check, without being walked.
 *
 * A "no" goes to the session edge exactly as before. A "yes" pays for the bearer check FIRST; only an
 * authorized request then reaches the package's classifier (`isLegacyRequest`) and validators.
 */
function couldBeModern(req: IncomingMessage, body: unknown): boolean {
  if (req.method !== "POST" || body === undefined) return false;
  const header = headerOf(req, "mcp-protocol-version");
  if (header !== undefined && stripHttpOws(header) >= FIRST_MODERN_REVISION) return true;
  if (Array.isArray(body)) return body.length <= MAX_BATCH && body.some(hasClaim);
  return hasClaim(body);
}

/**
 * The four Events methods whose body names an event in `params.name`. Postern's own list, never the package's
 * header table: no other method's name header is ever forgiven.
 */
const EVENT_NAME_METHODS: ReadonlySet<string> = new Set(["events/poll", "events/stream", "events/subscribe", "events/unsubscribe"]);

/**
 * The longest name, in UTF-8 bytes, that Postern writes an `Mcp-Name` header for: 1 KiB, so the header it writes is
 * at most 1,379 characters. Every event Postern serves has a name under 20 characters, and Node refuses a request
 * whose headers together pass 16 KiB (its default limit), so a real `Mcp-Name` header is always far shorter than that.
 * A name within this bound is one a real header could carry beside the request's other headers; a longer one is left
 * alone and refused as before. Written in-process, a header escapes Node's limit: without this bound a name of a few
 * MB (inside the 4 MiB body cap) became a header that overflows the package's Base64 check, which then answers 500.
 */
export const MAX_FORGIVEN_NAME_BYTES = 1024;

/** UTF-8 decoded as the package decodes an `Mcp-Name` sentinel: fatal on bad bytes, and a leading byte-order mark dropped. */
const PACKAGE_UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * AN EVENTS CALL WITHOUT ITS NAME HEADER (docs/specs/an-events-call-without-its-name-header.md). The package
 * refuses a request of the new revision whose body names something the `Mcp-Name` header must mirror when the
 * header is absent (400, -32020), before Postern's handler runs. Its table of such methods has the four Events
 * methods from 2.6.0 (2.5.0 has none of them), so a client on an older package sends them without the header,
 * correct by its own table. For exactly that case Postern writes the header from the body's own `params.name`:
 *  - only these four methods, only a single message that carries the envelope claim, and only when the request has
 *    no `Mcp-Name` at all. A header that is present, even empty, is the package's to judge, as before;
 *  - only for a string name of at most MAX_FORGIVEN_NAME_BYTES, one that a real header could carry;
 *  - the value is the Base64 sentinel of the name's UTF-8 bytes, and it is written only when decoding those bytes as
 *    the package does gives back exactly the name. That holds for every name but two kinds, which are left alone and
 *    refused as before: a lone surrogate (UTF-8 cannot carry it) and a name that begins with U+FEFF (the package's
 *    decoder drops it). So every header written decodes to exactly the body's name; a sentinel-shaped name too;
 *  - it runs after the bearer check and before the era decision, so both of the package's reads of this request
 *    (`packageSaysModern`, then its entry) see the same headers. A single message with the claim whose method is not
 *    `initialize` is never legacy by the package's rule, so the session edge never receives the header.
 * The handler reads the same `params.name` and validates it, and the package reads the header for nothing but this
 * comparison: the call reaches nothing that the same call with the header would not.
 */
function forgiveEventName(req: IncomingMessage, body: unknown): void {
  if (req.headers["mcp-name"] !== undefined) return;
  if (!isPlainObject(body) || typeof body.method !== "string" || !EVENT_NAME_METHODS.has(body.method) || !hasClaim(body)) return;
  const name = (body.params as Record<string, unknown>).name; // a plain object: the claim is in its `_meta`
  if (typeof name !== "string") return; // nothing to mirror: the package does not look for a header then
  // A UTF-16 unit is at least one UTF-8 byte, so a name longer than the bound in units is longer in bytes: never encoded.
  if (name.length > MAX_FORGIVEN_NAME_BYTES) return;
  const bytes = Buffer.from(name, "utf8");
  if (bytes.length > MAX_FORGIVEN_NAME_BYTES) return;
  if (PACKAGE_UTF8.decode(bytes) !== name) return;
  req.headers["mcp-name"] = `=?base64?${bytes.toString("base64")}?=`;
}

/**
 * The package's own era decision (`isLegacyRequest`, the same code its entry routes with), for a request
 * Postern has ALREADY authorized. A request it calls legacy after all (an `initialize` whose envelope names
 * a legacy revision, an all-legacy batch sent with the modern header) goes to the session edge.
 */
async function packageSaysModern(req: IncomingMessage, body: unknown): Promise<boolean> {
  const headers = new Headers();
  for (const name of ["mcp-protocol-version", "mcp-method", "mcp-name"]) {
    const v = headerOf(req, name);
    if (v !== undefined) headers.set(name, v);
  }
  return !(await isLegacyRequest(new Request("http://localhost/mcp", { method: "POST", headers }), body));
}

/** The revision a stateless request names, for the counts only (any text; unknown text counts as "other"). */
function claimedRevision(req: IncomingMessage, body: unknown): unknown {
  const claim = metaOf(body)?.[PROTOCOL_VERSION_META_KEY];
  return claim !== undefined ? claim : headerOf(req, "mcp-protocol-version");
}

/**
 * Who is asking, for a stateless request: ONLY what Postern put there after its own bearer check.
 *
 * The identity is held in a WeakMap keyed by the AuthInfo object Postern built for that one request and
 * handed to the package; the package passes AuthInfo through untouched and never derives it from the
 * request. Nothing a client sends — a header, `_meta`, a session id — is read here. DEFAULT DENY: a call
 * with no auth info, or with one Postern did not build, is refused. This resolver is given nothing but
 * that map, so it cannot reach the session edge's resolver (keyed by session id) even by mistake.
 */
export function createStatelessResolver(identity: WeakMap<AuthInfo, AuthContext>): CtxResolver {
  return async (hctx) => {
    const info = hctx.http?.authInfo;
    const ctx = info ? identity.get(info) : undefined;
    if (!ctx) throw new AccessDenied();
    // The credential's deadline, checked again per call, as on the session edge.
    if (ctx.expiresAt != null && ctx.expiresAt.getTime() <= Date.now()) throw new AccessDenied(undefined, "expired");
    return ctx;
  };
}

/** A bearer already checked by the stateless edge's cheap look, and the instant just before the check. */
interface CheckedBearer {
  ctx: AuthContext;
  resolvedAt: number;
}

/** Read and JSON-parse the request body, capped. Returns undefined for an empty body (GET/DELETE). */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim().length === 0) return undefined;
  return JSON.parse(raw);
}

/**
 * The remote MCP edge: MCP-over-Streamable-HTTP via the package's `NodeStreamableHTTPServerTransport`, mounted
 * on a Node `http` server at `POST/GET/DELETE /mcp`. Harness-agnostic: paste the URL + a bearer into
 * any client.
 *
 * Lifecycle (the locked "ctx resolved once per session" model):
 *  - An **initialize** POST (no `Mcp-Session-Id`): extract the bearer → `sessionAuth.authorize(token)`
 *    (the only DB hit; **401 before any tool runs** if the bearer is missing/unknown/revoked) → make a
 *    transport with a fresh session id → on `sessioninitialized`, `bind(sessionId, ctx)` → `connect` it
 *    to a `buildServer({ resolveCtx: sessionAuth.resolver(), audit })`.
 *  - A subsequent request carries `Mcp-Session-Id` → routed to that session's transport; the cached ctx
 *    is read in-memory (no second `resolveBearer`).
 *  - `DELETE` (or transport close) → `drop(sessionId)`.
 *
 * The bearer is never logged. Sessions are isolated per edge (one agent's ctx can't reach another's).
 *
 * OAuth bridge (mcp-auth-bridge, ADR 0029): when enabled (`opts.bridge`, defaulting to
 * MCP_PUBLIC_URL), the bridge's same-origin routes are dispatched BEFORE the /mcp check, 401s carry
 * the RFC 9728 `WWW-Authenticate` challenge, and the bridge GC interval runs for the edge's life.
 * Disabled (the default): none of that exists — the edge is byte-identical to the pre-bridge shape.
 */
export function startHttpEdge(opts: {
  host?: string;
  port: number;
  audit: EdgeAudit;
  /** Bridge config; ABSENT = derive from MCP_PUBLIC_URL (the one switch); explicit null = off. */
  bridge?: BridgeConfig | null;
  /** Test seam for the init-denial audit throttle (defaults: cap 30 / 60s window). */
  initDenyAudit?: { cap?: number; windowMs?: number };
  /** Test seam passed straight through to bridgeRoutes (injectable pool / clock). Ignored when the
   *  bridge is off — it can never mount a route by itself. */
  bridgeDeps?: BridgeDeps;
  /** Test seam for the session-capacity path (#147): an injectable clock, so a test can cross the
   *  idle threshold deterministically instead of putting fake timers next to real socket I/O, and a
   *  smaller cap, so it can reach the cap without opening 512 real sessions. Production passes
   *  neither — the defaults are `Date.now` and `MAX_SESSIONS`. */
  sessionDeps?: { now?: () => number; maxSessions?: number };
  /** Test seam for the revision counts (defaults: one line an hour, on stderr). */
  revisionLog?: { intervalMs?: number; log?: (line: string) => void };
  /** Test seam for the stateless edge's keep-alive comment interval (default: the package's 15 s). */
  statelessKeepAliveMs?: number;
}): { port: number; close(): Promise<void>; diagnostics(): { sessions: number; boundContexts: number } } {
  const transports = new Map<string, SessionEntry>();
  const now = opts.sessionDeps?.now ?? ((): number => Date.now());
  const maxSessions = opts.sessionDeps?.maxSessions ?? MAX_SESSIONS;
  // onEvict fires when an operator verb sweeps a session out of the ctx store (#99): tear the
  // transport down too, so the client sees the connection end rather than a silently dead session.
  const auth = sessionAuth({
    onEvict: (sessionId: string) => {
      const entry = transports.get(sessionId);
      transports.delete(sessionId);
      if (entry) void entry.transport.close().catch(() => {});
    },
  });
  // Mount this edge into the process-wide registry so endAgentSessions (called by the admin routes,
  // in the SAME process) can reach it. Unmounted first thing in close().
  const unregisterStore = registerSessionStore(auth);
  const bridge = opts.bridge !== undefined ? opts.bridge : activeBridgeConfig();
  const routes = bridge ? bridgeRoutes(bridge, opts.bridgeDeps) : null;

  // Bridge GC: owned interval, started at mount, torn down in close(). Hygiene, never revocation.
  const gcTimer = bridge
    ? setInterval(() => {
        void gcBridgeRows().catch(() => {
          // best-effort sweep; deadness is enforced at resolve/token time regardless
        });
      }, GC_INTERVAL_MS)
    : null;
  if (gcTimer && typeof gcTimer.unref === "function") gcTimer.unref();

  // ── Initialize-denial audit (throttled). Today's parity: with the bridge OFF an anonymous
  // (no-bearer) probe stays silent — pinned edge shape; a PRESENTED-but-refused bearer is always
  // audited (the forensic signal), and with the bridge ON everything is (throttled).
  const denyCap = opts.initDenyAudit?.cap ?? INIT_DENY_AUDIT_CAP;
  const denyWindowMs = opts.initDenyAudit?.windowMs ?? INIT_DENY_AUDIT_WINDOW_MS;

  /**
   * One throttled denial auditor. Each era's edge gets ITS OWN counter with the same cap and window:
   * a shared one would let a flood on one edge buy silence for the other's denials. No limiter is keyed
   * on the caller and nothing counts failures per key (ADR 0035): the throttle bounds the audit rows,
   * never who is served.
   */
  function denialAuditor(tool: "initialize" | "mcp_request", label: string): (e: AccessDenied, hadToken: boolean) => void {
    let denyWindowStart = 0;
    let denyCount = 0;
    let denyOverflow = 0;
    return (e, hadToken) => {
      if (!hadToken && !bridge) return;
      // Deliberately NOT the edge's injected `now`: this throttle is a wall-clock audit window, not
      // session recency, and the name is kept distinct so a test clock can never silently steer it.
      const at = Date.now();
      if (at - denyWindowStart >= denyWindowMs) {
        if (denyOverflow > 0) {
          // Coalesced overflow: ONE line summarizing the denials the previous window's cap swallowed.
          opts.audit({
            userId: null,
            agentId: null,
            tool,
            decision: "deny",
            denyReason: `throttled: ${denyOverflow} ${label} denials coalesced`,
          });
        }
        denyWindowStart = at;
        denyCount = 0;
        denyOverflow = 0;
      }
      if (denyCount < denyCap) {
        denyCount++;
        opts.audit({
          userId: null,
          agentId: null,
          tool,
          decision: "deny",
          // reason vocabulary (unknown agent/revoked/expired) — never the bearer itself.
          denyReason: e.reason ?? e.message,
        });
      } else {
        denyOverflow++;
      }
    };
  }
  const auditInitDeny = denialAuditor("initialize", "initialize");
  const auditStatelessDeny = denialAuditor("mcp_request", "stateless request");

  /** The 401 both edges answer a missing or refused bearer with; RFC 9728 challenge when the bridge is on. */
  function refuseUnauthorized(res: ServerResponse, token: string | null): void {
    if (bridge) {
      // RFC 9728: the challenge points clients at the protected-resource metadata — on the 401
      // status specifically (the header on a 200 is ignored).
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${bridge.publicUrl}/.well-known/oauth-protected-resource/mcp"` +
          (token != null ? `, error="invalid_token"` : ""),
      );
    }
    rpcError(res, 401, -32001, "Unauthorized");
  }

  const revisions = createRevisionCounter(opts.revisionLog);

  // ── Session capacity (#147). Two events an operator must be able to see in `docker compose logs`:
  // a slot reclaimed from an abandoned session, and a genuine-saturation refusal. Before this, the
  // refusal wrote only to the wire, so a box that had gone deaf left no trace at all.

  /**
   * Emit ONE operator-facing capacity line on stderr (stdout is the JSON-RPC channel on stdio).
   * Fire-and-forget: never awaited, never audited — capacity is operational, not an agent-visible
   * decision, and audit is the wrong channel for it. The line carries the event and the counts and
   * nothing else: the bearer is never logged, and neither is the session id, which routes straight
   * to a bound ctx and is therefore itself a credential.
   */
  function logCapacity(event: "reclaim" | "refuse", detail: string): void {
    try {
      console.error(
        `[pci-gateway] mcp_session_capacity ${event}: ${detail} (sessions ${transports.size}/${maxSessions})`,
      );
    } catch {
      // Best-effort telemetry: a logging failure must never become an edge failure.
    }
  }

  /**
   * Free ONE slot at the cap, or report that none may be freed.
   *
   * The victim is the session that has gone longest without serving a request — never one that
   * served more recently than a session left in place — and it is taken only if it has been idle at
   * least `SESSION_IDLE_RECLAIM_MS`. Otherwise this returns false and the caller refuses exactly as
   * the pre-#147 edge did.
   *
   * Removal touches BOTH stores (the cached ctx and the transport map) and does so ITSELF, before
   * the transport is torn down — never relying on `transport.onclose` to finish the job, since a
   * close that fails or never fires would otherwise leave a half-dead entry behind. The reclaimed id
   * then falls through to the no-valid-session branch, i.e. it gets exactly the response an unknown
   * session id has always got on this edge. That parity is the pinned property; what a given client
   * does with it is the client's own behaviour.
   */
  function reclaimIdleSession(): boolean {
    let victimId: string | undefined;
    let victim: SessionEntry | undefined;
    for (const [sessionId, entry] of transports) {
      if (victim === undefined || entry.lastSeen < victim.lastSeen) {
        victimId = sessionId;
        victim = entry;
      }
    }
    if (victimId === undefined || victim === undefined) return false;
    const idleMs = now() - victim.lastSeen;
    // Nothing here is abandoned — every slot is recently active. That is genuine saturation.
    if (idleMs < SESSION_IDLE_RECLAIM_MS) return false;
    // Logged BEFORE the removal so the count is the at-cap count the operator is diagnosing.
    logCapacity("reclaim", `freed the least-recently-used session after ${Math.round(idleMs / 1000)}s idle`);
    // Resolvable store FIRST, matching bearer.ts's evictAgent invariant: nothing may still resolve a
    // ctx for a session that is being torn down. These two lines are synchronous and adjacent by
    // design — NEVER insert an await between them, or a request landing in the gap would route to a
    // transport whose ctx has already gone.
    auth.drop(victimId);
    transports.delete(victimId);
    void victim.transport.close().catch(() => {});
    return true;
  }

  async function handleInitialize(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    checked?: CheckedBearer,
  ): Promise<void> {
    // 401 BEFORE any tool/session: a missing/unknown/revoked bearer never reaches buildServer.
    const token = extractBearer(req.headers);
    // Captured IMMEDIATELY before the resolve: any revoke stamped at or after this instant swept
    // without seeing this session, so bind() must refuse it (the initialize/revoke race fence). A bearer
    // the cheap look already had checked (`checked`) keeps the instant of THAT check, so one request is
    // never looked up twice.
    const resolvedAt = checked?.resolvedAt ?? Date.now();
    let ctx;
    try {
      ctx = checked?.ctx ?? (await auth.authorize(token));
    } catch (e) {
      if (e instanceof AccessDenied) {
        auditInitDeny(e, token != null);
        refuseUnauthorized(res, token);
        return;
      }
      throw e;
    }
    // The revision this session will be served under: what the server answers to the one asked for.
    const sessionRevision = negotiatedLegacyRevision(isPlainObject(body) && isPlainObject(body.params) ? body.params.protocolVersion : undefined);

    // Bounded session map (#99) that does not starve live callers (#147). Checked AFTER authorize
    // (so only an authenticated caller can reach it) and BEFORE the transport exists (so nothing is
    // left half-built). At the cap, reclaim one abandoned slot; if there is none to reclaim the
    // refusal is byte-identical to the pre-#147 one.
    if (transports.size >= maxSessions && !reclaimIdleSession()) {
      logCapacity("refuse", "no session idle long enough to reclaim");
      rpcError(res, 503, -32000, "Too many sessions");
      return;
    }

    // Set when the revoke fence refuses this session's bind (a revoke swept while this initialize
    // was still resolving). The transport is torn down AFTER handleRequest below, never from inside
    // the SDK callback: closing mid-handleRequest leaves the client's initialize hanging forever,
    // which is a worse failure than a denial. Refused or not, it is never added to `transports`, so
    // no request after this one can reach it — it is never served.
    let bindRefused = false;

    // `enableJsonResponse` is left at its default (false), so POST responses stay SSE streams. That
    // is the mode claude.ai and the ChatGPT connector are connected on today; flipping it is a
    // transport-mode change on a live public edge, and it is the prerequisite for compressing tool
    // results here at all. Both are deferred (BACKLOG), and the follow-on is witness-gated: log one
    // real hosted-client session's `accept-encoding` first — if the client never advertises gzip,
    // there is nothing to build.
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId: string) => {
        // Cache THIS session's ctx (resolved once); track the transport for later routing.
        if (!auth.bind(sessionId, ctx, resolvedAt)) {
          bindRefused = true;
          return;
        }
        transports.set(sessionId, { transport, lastSeen: now(), revision: sessionRevision });
        // Counted only once the session is real: an initialize refused at the cap, by the fence or by the
        // transport opened nothing and served nothing.
        revisions.noteSessionOpened();
        revisions.note("legacy", sessionRevision);
      },
      onsessionclosed: (sessionId: string) => {
        auth.drop(sessionId);
        transports.delete(sessionId);
      },
    });

    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) {
        auth.drop(sid);
        transports.delete(sid);
      }
    };

    // Each session gets its own server bound to the bearer-session resolver (the cached ctx) + audit.
    const server = buildServer({ resolveCtx: auth.resolver(), audit: opts.audit });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    // The fence refused this session (a revoke landed mid-initialize): tear the transport down now
    // that the response is out. Nothing was cached and nothing was routed to it.
    if (bindRefused) void transport.close().catch(() => {});
  }

  // ── The stateless edge (MCP 2026-07-28; ADR 0045). No session: every request is authorized on its own,
  // with the same check the session edge runs at initialize (static keys, and bridge tokens while this
  // process serves the bridge), reading the database each time — so a revoked, expired or narrowed key
  // takes effect on the next request, with no sweep and no cache. Nothing is kept between requests.

  const statelessIdentity = new WeakMap<AuthInfo, AuthContext>();
  const statelessResolver = createStatelessResolver(statelessIdentity);
  // ONE handler for the edge; it builds one server per request from the same eight tools, and refuses
  // every legacy request (they never reach it: the routing below sends them to the session edge).
  //
  // `responseMode: "sse"`: every answer is a stream from the moment the call is dispatched, so a long call
  // (invoke_action may wait 45 s, ADR 0038) sends its headers at once and a keep-alive comment every 15 s,
  // as the session edge does — tunnels and proxies cut a silent connection. A protocol error found while
  // dispatching (an unknown method, say) keeps its plain JSON answer and HTTP status.
  // The Events streams this edge holds (events.ts) end at its shutdown; each also ends with its client or its key.
  const streamOwner = {};
  // The flow of each held answer, by the AuthInfo Postern built for that request (as `statelessIdentity`):
  // whether its client reads what is written, and how to cut it. Read only by a stream's own checks.
  const statelessFlow = new WeakMap<AuthInfo, StreamFlow>();
  const flowOf = (hctx: { http?: { authInfo?: AuthInfo } }): StreamFlow | undefined => {
    const info = hctx.http?.authInfo;
    return info ? statelessFlow.get(info) : undefined;
  };
  // The connections that carry an Events stream now. At shutdown the streams are ended, and a connection
  // that still cannot finish its answer (a client that stopped reading) is cut after a short grace; no other
  // connection is cut here. (A tool call still running is ended by the package's own close below, as it was
  // before streams existed.)
  const streamSockets = new Set<Socket>();
  const modern = createMcpHandler(() => buildServer({ resolveCtx: statelessResolver, audit: opts.audit, era: "modern", streamOwner, flowOf }), {
    legacy: "reject",
    responseMode: "sse",
    ...(opts.statelessKeepAliveMs !== undefined ? { keepAliveMs: opts.statelessKeepAliveMs } : {}),
  });
  const serveModern = toNodeHandler(modern);

  /**
   * The bearer check of a request that could be modern: 401 (audited, throttled) or the context, with the
   * instant just before the lookup (the session edge's revoke fence needs it if the request turns out to
   * be a legacy `initialize`). Nothing of the package has run yet.
   */
  async function checkBearer(req: IncomingMessage, res: ServerResponse): Promise<CheckedBearer | undefined> {
    const token = extractBearer(req.headers);
    const resolvedAt = Date.now();
    try {
      return { ctx: await auth.authorize(token), resolvedAt };
    } catch (e) {
      if (e instanceof AccessDenied) {
        auditStatelessDeny(e, token != null);
        refuseUnauthorized(res, token);
        return undefined;
      }
      throw e;
    }
  }

  async function serveStateless(req: IncomingMessage, res: ServerResponse, body: unknown, ctx: AuthContext): Promise<void> {
    revisions.note("modern", claimedRevision(req, body));
    // The bearer itself never goes into AuthInfo: the package has no use for it, and nothing can log it.
    const authInfo: AuthInfo = { token: "", clientId: ctx.agentId, scopes: [] };
    // M7 of the review asked whether a module-level "last context" could stand in for this WeakMap: it
    // could not survive concurrent requests (each one awaits between this set and its resolver's read),
    // and the interleaving test (two keys with different grants, concurrent) is what holds that.
    statelessIdentity.set(authInfo, ctx);
    statelessFlow.set(authInfo, { backedUp: () => res.writableNeedDrain, cut: () => res.destroy() });
    const socket = req.socket;
    if (isPlainObject(body) && body.method === "events/stream") {
      streamSockets.add(socket);
      socket.once("close", () => streamSockets.delete(socket));
    } else {
      streamSockets.delete(socket); // a connection reused for anything else is that request's, as before
    }
    (req as IncomingMessage & { auth?: AuthInfo }).auth = authInfo;
    // The package's streams name `Connection: keep-alive` themselves, over a client's `close`; leave the
    // connection header to Node, which honours what the client asked for once the answer is complete.
    const writeHead = res.writeHead.bind(res) as (status: number, headers?: OutgoingHttpHeaders) => ServerResponse;
    res.writeHead = ((status: number, headers?: OutgoingHttpHeaders) => {
      if (headers && typeof headers === "object") delete headers.connection;
      const written = writeHead(status, headers);
      // The adapter writes the head but leaves it buffered until the first byte of the body, which on a
      // long call is the first keep-alive, 15 s later. Send a stream's head at once, as the session edge does.
      if (String(headers?.["content-type"] ?? "").includes("text/event-stream")) res.flushHeaders();
      return written;
    }) as typeof res.writeHead;
    await serveModern(req, res, body);
  }

  const httpServer: Server = createServer((req, res) => {
    unused.delete(req.socket);
    // The FIRST act: a request that carries the mark of Postern's own callbacks is refused before anything
    // reads it, the name it was reached by included (src/gateway/callback-mark.ts). A proxy on this machine
    // that forwards a listed callback origin to this port gets one fixed answer and nothing else.
    if (carriesCallbackMark(req.headers)) {
      json(res, 403, { error: CALLBACK_REFUSAL });
      return;
    }
    void (async () => {
      try {
        // Note the address this request named us by, for the Console's "has anything actually
        // reached me here?" observation (#119). BEFORE the path split, so EVERY inbound request
        // counts: a cloud MCP client fetches /.well-known/... long before it reaches /mcp, and even
        // a 404 proves traffic is arriving. EVIDENCE, NEVER TRUTH — this value is attacker-chosen
        // and src/gateway/reached-at.ts is a dead end that no gate reads. It changes NOTHING about
        // the response: not the bearer gate, not the bridge dispatch, not the OFF-path 404.
        noteReachedAt(req.headers.host);

        const url = req.url ?? "";
        const path = url.split("?")[0];

        // Bridge routes dispatch BEFORE the /mcp check — mounted only when the bridge is enabled;
        // with it off these paths 404 exactly as before.
        if (routes) {
          const handler = routes.get(`${req.method ?? "GET"} ${path}`);
          if (handler) {
            await handler(req, res);
            return;
          }
        }

        if (path !== "/mcp") {
          rpcError(res, 404, -32601, "Not found");
          return;
        }

        const sessionHeader = req.headers[SESSION_HEADER];
        const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

        // A POST's body is read once, here, under the cap — before the era can be decided. A POST that
        // names a live session is stamped first, on receipt, as it always was (#147): a slow body still
        // counts as the session serving. (A stateless request naming a session id can only refresh a
        // session its sender already holds the id of; it is served without it.)
        let body: unknown;
        let checked: CheckedBearer | undefined;
        if (req.method === "POST") {
          const named = sessionId ? transports.get(sessionId) : undefined;
          if (named) named.lastSeen = now();
          body = await readJsonBody(req);
          if (couldBeModern(req, body)) {
            // Bearer FIRST: nothing of the package runs for a caller Postern has not authorized.
            checked = await checkBearer(req, res);
            if (!checked) return;
            if (Array.isArray(body) && body.length > MAX_BATCH) {
              // Never walked: the package's own session transport refuses such a batch with this answer.
              rpcError(res, 400, -32600, `Invalid Request: Batch must not exceed ${MAX_BATCH} messages`);
              return;
            }
            forgiveEventName(req, body); // authorized only, and before both of the package's reads
            if (await packageSaysModern(req, body)) {
              await serveStateless(req, res, body, checked.ctx);
              return;
            }
            // The package calls it legacy after all: the session edge serves it, with the check made.
          }
        }

        if (req.method === "DELETE") {
          if (sessionId && transports.has(sessionId)) {
            const { transport, revision } = transports.get(sessionId)!;
            revisions.note("legacy", revision);
            await transport.handleRequest(req, res);
            // An accepted DELETE closes the transport (→ onclose/onsessionclosed drops it). A DELETE the
            // transport REFUSES (a bad MCP-Protocol-Version header, say) closes nothing, yet the session is
            // forgotten here all the same — so close it here too, or its standing GET stream would stay
            // open outside the cap and the revoke sweep, with nothing left that can reach it. The rule, on
            // every path: whenever this edge forgets a session, the transport is closed. Stores first.
            auth.drop(sessionId);
            transports.delete(sessionId);
            void transport.close().catch(() => {});
          } else {
            rpcError(res, 404, -32001, "Unknown session");
          }
          return;
        }

        // Existing session: route by Mcp-Session-Id to its transport (in-memory cached ctx, no DB).
        if (sessionId && transports.has(sessionId)) {
          const entry = transports.get(sessionId)!;
          // The ONE recency stamp (#147): this session is serving a request right now, so it is not
          // abandoned. Stamped on receipt (a POST was stamped above, before its body was read).
          if (req.method !== "POST") entry.lastSeen = now();
          revisions.note("legacy", entry.revision);
          await entry.transport.handleRequest(req, res, body);
          return;
        }

        // No (valid) session id. A POST initialize starts a new authenticated session; anything else is bad.
        if (req.method === "POST") {
          if (isInitializeRequest(body)) {
            await handleInitialize(req, res, body, checked);
          } else {
            rpcError(res, 400, -32000, "Missing or invalid Mcp-Session-Id");
          }
          return;
        }

        rpcError(res, 400, -32000, "Missing or invalid Mcp-Session-Id");
      } catch (e) {
        // Never leak internals (no bearer, no stack) onto the wire.
        if (!res.headersSent) rpcError(res, 500, -32603, "Internal error");
        else res.end();
      }
    })();
  });

  // HTTP keep-alive for transport reuse (the SDK recommends a persistent connection per session).
  httpServer.keepAliveTimeout = 60_000;
  // The connections that have not carried a request yet (see close()).
  const unused = new Set<Socket>();
  httpServer.on("connection", (socket: Socket) => {
    unused.add(socket);
    socket.once("close", () => unused.delete(socket));
  });
  recordListener(httpServer); // an edge of this process: the sender never calls its address and port
  httpServer.listen(opts.port, opts.host ?? "127.0.0.1");

  return {
    get port(): number {
      const addr = httpServer.address();
      return addr && typeof addr === "object" ? addr.port : opts.port;
    },
    diagnostics() {
      return { sessions: transports.size, boundContexts: auth.boundCount() };
    },
    async close(): Promise<void> {
      // Unmount FIRST: a torn-down edge must never be swept by a later endAgentSessions.
      unregisterStore();
      if (gcTimer) clearInterval(gcTimer);
      revisions.stop();
      // The streams end, and their last checks finish: no stream's pool client is left in a transaction.
      let settleTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        endStreams(streamOwner),
        new Promise<void>((r) => {
          settleTimer = setTimeout(r, STREAM_SETTLE_MS);
          settleTimer.unref?.();
        }),
      ]);
      clearTimeout(settleTimer);
      if (streamSockets.size > 0) {
        await new Promise((r) => setTimeout(r, STREAM_CUT_GRACE_MS)); // let the ended streams send their last bytes
        for (const s of streamSockets) s.destroy();
        streamSockets.clear();
      }
      await modern.close().catch(() => {});
      for (const { transport } of transports.values()) {
        try {
          await transport.close();
        } catch {
          // best-effort teardown
        }
      }
      transports.clear();
      const closed = new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
      // A connection that a client opened and never sent a request on carries nothing to lose, and Node does
      // not count it idle: it would hold this close until its client gives it up (an HTTP client's spare
      // connection, as seen with fetch: up to a minute). It is cut; a connection that carried a request is not.
      for (const s of unused) s.destroy();
      unused.clear();
      await closed;
    },
  };
}
