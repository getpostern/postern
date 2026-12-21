// The MCP Events extension (`io.modelcontextprotocol/events`, revision 2026-07-28), served by Postern itself
// (ADR 0046 decision 9; plan docs/specs/tell-the-agent.md; design note docs/specs/tell-the-agent.design.md).
//
// ONE EVENT TYPE, `changes.matched`: "changes you asked about were recorded; read them with get_changes".
// A wake-up is a hint. It carries counts, kinds, sectors, record types and two positions, and no value of
// the person's data. It counts exactly what get_changes returns from `data.from` (core `countChanges`).
//
// TWO WAYS ARE SERVED HERE: poll (`events/poll`) and push (`events/stream`). Webhook is not built yet:
// `events/list` lists poll and push only, and `events/subscribe` / `events/unsubscribe` are not registered,
// so they answer as any unknown method does.
//
// POLL KEEPS NOTHING. Each poll is one read from the cursor the client sends (ADR 0045 decision 7). At most
// one event per answer; `nextPollMs` is the interval the agent chose.
//
// A STREAM IS STATE THAT AN AGENT ASKED FOR, WITH A STATED END (ADR 0046 decision 8). It lives in this
// process only, in `streams` below, and it ends when: its client goes away; its key is revoked, rotated or
// expired; none of the sectors it named is granted any more (or, following every sector, the key has none);
// the bridge it came through is turned off; its edge shuts down. It re-reads its grant BY ITS ROW ID before
// every look at the record (`resolveGrant`): after the opening request there is no request, so nothing but
// that read can know what the key may see now. The operator verbs that sweep sessions (`endAgentSessions`)
// ask this process's streams of that key to check at once.
//
// THE BURST RULE (a stream): a check every 5 s. A wake-up goes out when changes match and (a) none went out
// in the last `intervalSeconds`, and (b) the last check found no new match (the burst paused) or the first
// waiting match has waited `intervalSeconds`. The position moves only when a wake-up goes out, or when
// nothing matched, so nothing is skipped. A heartbeat at least every 15 s keeps tunnels from cutting a
// quiet stream.
//
// SERVING IT TO A SESSION OF AN OLDER REVISION IS A REGISTRATION. The handlers depend on nothing but the
// resolver and the audit that the tools use, so adding `eventsExtension(deps)` to a legacy instance is all
// it would take (the plan, "After the design check"). Today only modern instances list it (server.ts).

import { createHash } from "node:crypto";
import { ProtocolError, ProtocolErrorCode, type ServerContext, type ServerExtension } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AccessDenied, ALL_SECTORS, resolveGrant, resolveLocal, type AuthContext } from "../auth/index.js";
import { CHANGE_KINDS, changesAuditSector, countChanges, type ChangesCount } from "../core/changes.js";
import { QueryValidationError } from "../core/query.js";
import { timed } from "../obs/duration.js";
import { bridgeTokensAcceptable } from "./oauth-bridge.js";
import type { CtxResolver, EdgeAudit } from "./server.js";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const WAKE_EVENT_NAME = "changes.matched";
const SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId";

/** The Events error codes (the extension's own table; the package's client maps them back to kinds). */
const CODES = { invalidParams: -32602, notFound: -32023, forbidden: -32024, resourceExhausted: -32025 } as const;

/** `intervalSeconds`: at most one wake-up per this many seconds for one request. */
export const INTERVAL_SECONDS = { min: 10, max: 86_400, default: 60 } as const;
/** At most this many open streams per key (a grant), and in this process. */
export const STREAMS_PER_KEY = 4;
export const STREAMS_PER_PROCESS = 64;

const DEFAULT_TIMING = { checkMs: 5_000, heartbeatMaxMs: 15_000, heartbeatMinMs: 5_000 };
let timing = { ...DEFAULT_TIMING };
/** Test seam: shorter checks and heartbeats. Production never calls it. `null` restores the defaults. */
export function __setStreamTimingForTests(t: Partial<typeof DEFAULT_TIMING> | null): void {
  timing = { ...DEFAULT_TIMING, ...(t ?? {}) };
}

export const WAKE_EVENT_DESCRIPTION =
  "Changes you asked about were recorded in Postern. One event stands for every matching change since the " +
  "previous one, at most one per `intervalSeconds`: `data.count` changes, by `kinds`, in `sectors` and record " +
  "types (`objects`). It carries no values. To read them, call get_changes with `cursor` set to `data.from` " +
  "(add includeCurrent: true for each record's current values) and follow `has_more`. If the event reached you " +
  "without `data`, call get_changes with `since` set to the event's `timestamp` (or the time of your last turn) " +
  "and the sectors you asked about. `data.more: true` means at least `count`; more follow. `data.status: " +
  "too_old` means some changes in the sectors of `data.too_old` are no longer held: read their current state " +
  "with query. Arguments, all optional: `sectors` (default: every sector you are granted at each look), " +
  "`kinds` (appeared, changed, removed, returned, replaced; default: all), `intervalSeconds` " +
  `(${INTERVAL_SECONDS.min} to ${INTERVAL_SECONDS.max}, default ${INTERVAL_SECONDS.default}). Postern sees a ` +
  "change when it syncs, so a wake-up is never real time.";

/** The published JSON Schema of the arguments (events/list). */
export const WAKE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    sectors: { type: "array", items: { type: "string", enum: [...ALL_SECTORS] }, minItems: 1 },
    kinds: { type: "array", items: { type: "string", enum: [...CHANGE_KINDS] }, minItems: 1 },
    intervalSeconds: { type: "integer", minimum: INTERVAL_SECONDS.min, maximum: INTERVAL_SECONDS.max },
  },
  additionalProperties: false,
} as const;

/** The published JSON Schema of `data`, exactly what a wake-up carries and nothing else. */
export const WAKE_PAYLOAD_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["ok", "too_old"] },
    count: { type: "integer", minimum: 1 },
    more: { type: "boolean" },
    kinds: { type: "object", additionalProperties: { type: "integer" } },
    sectors: { type: "array", items: { type: "string" } },
    objects: { type: "array", items: { type: "string" } },
    from: { type: "string" },
    too_old: { type: "array", items: { type: "string" } },
  },
  required: ["status", "count", "more", "kinds", "sectors", "objects", "from"],
  additionalProperties: false,
} as const;

// ── Arguments ──────────────────────────────────────────────────────────────────────────────────────

interface WakeArgs {
  sectors?: string[];
  kinds?: string[];
  intervalSeconds: number;
}

const ARG_KEYS = new Set(["sectors", "kinds", "intervalSeconds"]);

/** The subscription arguments, checked. A sector is checked against the grant by the read itself. */
function parseArguments(raw: unknown): WakeArgs {
  if (raw === undefined || raw === null) return { intervalSeconds: INTERVAL_SECONDS.default };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new QueryValidationError("arguments must be an object");
  const a = raw as Record<string, unknown>;
  for (const k of Object.keys(a)) {
    if (k === "object" || k === "where") {
      throw new QueryValidationError(
        "conditions on values (`object`, `where`) are not served yet: leave them out, and filter what get_changes returns",
      );
    }
    if (!ARG_KEYS.has(k)) throw new QueryValidationError(`unknown argument: ${k.slice(0, 40)} (allowed: sectors, kinds, intervalSeconds)`);
  }
  const strings = (name: string, v: unknown): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string")) {
      throw new QueryValidationError(`${name} must be a non-empty array of names (omit it for all)`);
    }
    return [...new Set(v as string[])].sort();
  };
  let intervalSeconds: number = INTERVAL_SECONDS.default;
  if (a.intervalSeconds !== undefined) {
    const n = a.intervalSeconds;
    if (typeof n !== "number" || !Number.isInteger(n) || n < INTERVAL_SECONDS.min || n > INTERVAL_SECONDS.max) {
      throw new QueryValidationError(`intervalSeconds must be an integer from ${INTERVAL_SECONDS.min} to ${INTERVAL_SECONDS.max}`);
    }
    intervalSeconds = n;
  }
  return { sectors: strings("sectors", a.sectors), kinds: strings("kinds", a.kinds), intervalSeconds };
}

/**
 * The sectors a request named that are still granted. A request's arguments are fixed for its life, so
 * after its start, losing one of several named sectors narrows it (ADR 0046 decision 4), as a cursor of
 * the read is narrowed; losing the last ends it. At the start every named sector must be granted: the read
 * refuses one that is not, before any SQL.
 */
function stillGranted(ctx: AuthContext, named: string[] | undefined): string[] | undefined {
  if (!named) return undefined;
  const left = named.filter((s) => ctx.grantedSectors.has(s));
  if (left.length === 0) throw new AccessDenied(named[0], undefined, "none of the sectors this request named is granted any more");
  return left;
}

function requireEventName(name: unknown): void {
  if (name !== WAKE_EVENT_NAME) {
    throw new ProtocolError(CODES.notFound, `Unknown event type: ${String(name).slice(0, 60)}`, { kind: "event" });
  }
}

// ── The wake-up ────────────────────────────────────────────────────────────────────────────────────

/** `data`, exactly as published. Only for a count above zero. */
function payload(c: ChangesCount): Record<string, unknown> {
  const data: Record<string, unknown> = {
    status: c.status === "too_old" ? "too_old" : "ok",
    count: c.count,
    more: c.more,
    kinds: c.kinds,
    sectors: c.sectors,
    objects: c.objects,
    from: c.from,
  };
  if (c.too_old) data.too_old = c.too_old;
  return data;
}

/** Stable for one range of one request: a replay of the same range gives the same id. */
function eventIdOf(args: WakeArgs, c: ChangesCount): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([WAKE_EVENT_NAME, args.sectors ?? "*", args.kinds ?? "*", c.from, c.cursor]))
    .digest("base64url");
  return `wk_${digest.slice(0, 22)}`;
}

function occurrence(args: WakeArgs, c: ChangesCount): { eventId: string; name: string; timestamp: string; data: Record<string, unknown> } {
  return { eventId: eventIdOf(args, c), name: WAKE_EVENT_NAME, timestamp: c.first_seen_at ?? new Date().toISOString(), data: payload(c) };
}

// ── Errors on the wire ─────────────────────────────────────────────────────────────────────────────

/** An error a handler may answer with: the Events codes for what the caller can act on, else a bare internal error. */
function wireError(e: unknown): ProtocolError {
  if (e instanceof ProtocolError) return e;
  if (e instanceof QueryValidationError) return new ProtocolError(CODES.invalidParams, e.message);
  if (e instanceof AccessDenied) return new ProtocolError(CODES.forbidden, e.message);
  return new ProtocolError(ProtocolErrorCode.InternalError, "Internal error"); // never a driver's own text
}

function requestIdOf(ctx: ServerContext): string | null {
  const id = ctx.mcpReq.id;
  return id == null ? null : String(id);
}

// ── Streams: the process-wide registry ─────────────────────────────────────────────────────────────

type EndReason = "client" | "revoked" | "rotated" | "expired" | "sector" | "shutdown";

interface StreamEntry {
  readonly key: string;
  readonly userId: string;
  readonly agentId: string;
  readonly owner: object | undefined;
  /** Look at the grant and the record now (an operator verb changed the key). */
  recheck(): void;
  end(reason: EndReason): void;
}

const streams = new Set<StreamEntry>();

/** The operator-verb hook (bearer.ts `endAgentSessions`): this process's streams of that key check at once. */
export function recheckAgentStreams(userId: string, agentId: string): void {
  for (const s of [...streams]) {
    if (s.userId === userId && s.agentId === agentId) {
      try {
        s.recheck();
      } catch {
        // one bad stream must never stop the others
      }
    }
  }
}

/**
 * End every stream that an edge serves, at its shutdown, or every stream in the process (no owner given).
 * Closing an edge's servers would abort them too; this ends them first, as a shutdown (audited so, and with
 * no `terminated`: the client may come back with its cursor).
 */
export function endStreams(owner?: object): void {
  for (const s of [...streams]) if (owner === undefined || s.owner === owner) s.end("shutdown");
}

/** Diagnostics and tests: the open streams, all or of one owner. */
export function openStreamCount(owner?: object): number {
  let n = 0;
  for (const s of streams) if (owner === undefined || s.owner === owner) n++;
  return n;
}

// ── The extension ──────────────────────────────────────────────────────────────────────────────────

const LIST_PARAMS = z.looseObject({ cursor: z.string().optional() });
const POLL_PARAMS = z.looseObject({
  name: z.string(),
  arguments: z.unknown().optional(),
  cursor: z.string().nullable().optional(),
  maxEvents: z.number().optional(),
  maxAgeMs: z.number().optional(),
});
const STREAM_PARAMS = z.looseObject({
  name: z.string(),
  arguments: z.unknown().optional(),
  cursor: z.string().nullable().optional(),
  heartbeatMs: z.number().optional(),
  maxAgeMs: z.number().optional(),
});

export interface EventsDeps {
  resolveCtx: CtxResolver;
  audit: EdgeAudit;
  /** The edge serving this instance: its shutdown ends the streams it holds (`endStreams`). */
  streamOwner?: object;
}

/**
 * The extension for one server instance. Cheap to build (the stateless edge builds one server per request):
 * the schemas above are shared values, and a stream's state lives in the process-wide registry.
 */
export function eventsExtension(deps: EventsDeps): ServerExtension {
  return {
    id: EVENTS_EXTENSION_ID,
    setup(ext) {
      ext.setRequestHandler("events/list", { params: LIST_PARAMS }, async () => ({
        events: [
          {
            name: WAKE_EVENT_NAME,
            description: WAKE_EVENT_DESCRIPTION,
            delivery: ["poll", "push"],
            inputSchema: WAKE_INPUT_SCHEMA,
            payloadSchema: WAKE_PAYLOAD_SCHEMA,
          },
        ],
      }));
      ext.setRequestHandler("events/poll", { params: POLL_PARAMS }, (params, sctx) => poll(deps, params, sctx));
      ext.setRequestHandler("events/stream", { params: STREAM_PARAMS }, (params, sctx) => stream(deps, params, sctx));
    },
  };
}

type PollParams = z.infer<typeof POLL_PARAMS>;
type StreamParams = z.infer<typeof STREAM_PARAMS>;

async function poll(deps: EventsDeps, params: PollParams, sctx: ServerContext): Promise<Record<string, unknown>> {
  const requestId = requestIdOf(sctx);
  let ctx: AuthContext | undefined;
  let args: WakeArgs | undefined;
  try {
    requireEventName(params.name);
    ctx = await deps.resolveCtx(sctx);
    args = parseArguments(params.arguments);
    const a = args;
    const c = ctx;
    // A first poll (no cursor) starts the request: every named sector must be granted. Later polls go on
    // with those still granted.
    const sectors = params.cursor == null ? a.sectors : stillGranted(c, a.sectors);
    const counted = await timed("events_poll", { sectors: sectors?.length ?? 0 }, () =>
      countChanges(c, { cursor: params.cursor ?? null, sectors, kinds: a.kinds }),
    );
    deps.audit({
      userId: ctx.userId,
      agentId: ctx.agentId,
      tool: "events_poll",
      sector: changesAuditSector({ sectors: a.sectors }),
      decision: "allow",
      args: { name: params.name, arguments: params.arguments, cursor: params.cursor ?? null },
      resultCount: counted.count,
      outcome: "ok",
      requestId,
    });
    return {
      events: counted.count > 0 ? [occurrence(a, counted)] : [],
      cursor: counted.cursor,
      truncated: counted.truncated,
      hasMore: counted.more,
      nextPollMs: a.intervalSeconds * 1000,
    };
  } catch (e) {
    auditFailure(deps, "events_poll", ctx, e, { name: params.name, arguments: params.arguments, cursor: params.cursor ?? null }, args, requestId);
    throw wireError(e);
  }
}

/** One audit line for a refused or failed events request: deny for an access denial, else an error. */
function auditFailure(
  deps: EventsDeps,
  tool: "events_poll" | "events_stream",
  ctx: AuthContext | undefined,
  e: unknown,
  auditArgs: unknown,
  args: WakeArgs | undefined,
  requestId: string | null,
): void {
  const sector = changesAuditSector({ sectors: args?.sectors });
  if (e instanceof AccessDenied) {
    deps.audit({ userId: ctx?.userId ?? null, agentId: ctx?.agentId ?? null, tool, sector: e.sector ?? sector, decision: "deny", denyReason: e.reason ?? e.message, args: auditArgs, requestId });
  } else {
    deps.audit({ userId: ctx?.userId ?? null, agentId: ctx?.agentId ?? null, tool, sector, decision: "allow", outcome: "error", args: auditArgs, requestId });
  }
}

/** The reason an access denial ends a stream with. */
function endReasonOf(e: AccessDenied): EndReason {
  if (e.reason === "rotated") return "rotated";
  if (e.reason === "expired") return "expired";
  if (e.reason) return "revoked";
  return "sector";
}

async function stream(deps: EventsDeps, params: StreamParams, sctx: ServerContext): Promise<Record<string, unknown>> {
  const requestId = requestIdOf(sctx);
  const meta = { [SUBSCRIPTION_ID_META_KEY]: sctx.mcpReq.id };
  const auditArgs = { name: params.name, arguments: params.arguments, cursor: params.cursor ?? null };
  let opened: AuthContext | undefined;
  let args: WakeArgs | undefined;
  let first: ChangesCount;
  let entry: StreamEntry | undefined;
  // ── Open: check everything, take a place under the caps, read once. Nothing is held before this succeeds.
  let finish!: (reason: EndReason, error?: ProtocolError) => void;
  try {
    requireEventName(params.name);
    opened = await deps.resolveCtx(sctx);
    args = parseArguments(params.arguments);
    // A stream must be able to check its key again without a request. Only the operator over stdio has no
    // grant row (and no revoke): a remote caller without one is refused rather than held unchecked.
    if (!opened.grant && opened !== (await resolveLocal())) throw new AccessDenied(undefined, "revoked");
    const key = opened.grant ? `grant:${opened.grant.id}` : `local:${opened.userId}`;
    if (streams.size >= STREAMS_PER_PROCESS) {
      throw new ProtocolError(CODES.resourceExhausted, `Stream limit reached: at most ${STREAMS_PER_PROCESS} open streams`, { limit: "streams", max: STREAMS_PER_PROCESS });
    }
    let mine = 0;
    for (const s of streams) if (s.key === key) mine++;
    if (mine >= STREAMS_PER_KEY) {
      throw new ProtocolError(CODES.resourceExhausted, `Stream limit for this key reached: at most ${STREAMS_PER_KEY} open streams`, { limit: "keyStreams", max: STREAMS_PER_KEY });
    }
    // Until the stream is held, a sweep or a shutdown that reaches it is kept, and acted on once it is held.
    let early: { recheck: boolean; end?: EndReason } = { recheck: false };
    const self: { recheck: () => void; end: (r: EndReason) => void } = {
      recheck: () => void (early.recheck = true),
      end: (r) => void (early.end ??= r),
    };
    entry = {
      key,
      userId: opened.userId,
      agentId: opened.agentId,
      owner: deps.streamOwner,
      recheck: () => self.recheck(),
      end: (r) => self.end(r),
    };
    streams.add(entry); // the place is taken before the first read, so two opens at once cannot both pass the cap
    const placed = entry;
    try {
      first = await countChanges(opened, { cursor: params.cursor ?? null, sectors: args.sectors, kinds: args.kinds });
    } catch (e) {
      streams.delete(placed);
      throw e;
    }
    // ── Held. From here on every path ends through `finish`, which removes the entry and every timer.
    const a = args;
    const ctx0 = opened;
    const grant = opened.grant;
    let done = false;
    let resolveDone!: () => void;
    const ended = new Promise<void>((r) => (resolveDone = r));
    let chain: Promise<void> = Promise.resolve();
    let checkTimer: NodeJS.Timeout | undefined;
    let beatTimer: NodeJS.Timeout | undefined;
    let checking = false;
    let checkAgain = false;
    let events = 0;
    let position = first.cursor;
    let lastSentAt: number | null = null;
    let waitingSince: number | null = null;
    let lastMatchAt = 0;
    let lastCount = 0;
    const heartbeatMs = Math.min(Math.max(params.heartbeatMs ?? timing.heartbeatMaxMs, timing.heartbeatMinMs), timing.heartbeatMaxMs);

    const write = (method: string, p: Record<string, unknown>): void => {
      if (done && method !== "notifications/events/terminated") return;
      chain = chain
        .then(() => sctx.mcpReq.notify({ method, params: { ...p, _meta: meta } }))
        .catch(() => finish("client"));
      armBeat();
    };
    const armBeat = (): void => {
      if (beatTimer) clearTimeout(beatTimer);
      if (done) return;
      beatTimer = setTimeout(() => write("notifications/events/heartbeat", { cursor: position }), heartbeatMs);
      beatTimer.unref?.();
    };
    const schedule = (ms: number): void => {
      if (done) return;
      if (checkTimer) clearTimeout(checkTimer);
      checkTimer = setTimeout(() => void check(), ms);
      checkTimer.unref?.();
    };
    finish = (reason, error) => {
      if (done) return;
      done = true;
      if (checkTimer) clearTimeout(checkTimer);
      if (beatTimer) clearTimeout(beatTimer);
      streams.delete(placed);
      if (error) {
        chain = chain.then(() => sctx.mcpReq.notify({ method: "notifications/events/terminated", params: { error: { code: error.code, message: error.message }, _meta: meta } })).catch(() => {});
      }
      const denied = reason === "revoked" || reason === "rotated" || reason === "expired" || reason === "sector";
      deps.audit({
        userId: ctx0.userId,
        agentId: ctx0.agentId,
        tool: "events_stream",
        sector: changesAuditSector({ sectors: a.sectors }),
        decision: denied ? "deny" : "allow",
        ...(denied ? { denyReason: reason } : { outcome: "ok" as const }),
        args: { ...auditArgs, phase: "end", reason, events },
        resultCount: events,
        requestId,
      });
      void chain.then(() => resolveDone());
    };
    self.end = (r) => finish(r);
    self.recheck = () => {
      if (done) return;
      if (checking) {
        checkAgain = true;
        return;
      }
      schedule(0);
    };

    /** What the key may see now: its grant re-read, and the sectors it named that are still granted. */
    const current = async (): Promise<{ ctx: AuthContext; sectors: string[] | undefined }> => {
      const ctx = grant ? await resolveGrant(grant) : ctx0;
      if (grant?.bridgeTokenId !== undefined && !bridgeTokensAcceptable()) throw new AccessDenied(undefined, "revoked");
      if (ctx.expiresAt != null && ctx.expiresAt.getTime() <= Date.now()) throw new AccessDenied(undefined, "expired");
      const named = a.sectors;
      const sectors = stillGranted(ctx, named);
      if (!named && ![...ctx.grantedSectors].some((s) => ALL_SECTORS.includes(s))) {
        throw new AccessDenied(undefined, undefined, "this key is granted no sector any more");
      }
      return { ctx, sectors };
    };

    const send = (c: ChangesCount): void => {
      events++;
      write("notifications/events/event", { ...occurrence(a, c), cursor: c.cursor });
      position = c.cursor;
      lastSentAt = Date.now();
      waitingSince = null;
      lastCount = 0;
    };

    const check = async (): Promise<void> => {
      checkTimer = undefined;
      if (done) return;
      checking = true;
      try {
        const { ctx, sectors } = await current();
        if (done) return;
        const c = await countChanges(ctx, { cursor: position, sectors, kinds: a.kinds });
        if (done) return;
        const now = Date.now();
        if (c.status === "reset" || (c.count === 0 && c.truncated)) {
          position = c.cursor;
          waitingSince = null;
          lastCount = 0;
          write("notifications/events/active", { cursor: position, truncated: true, heartbeatMs });
        } else if (c.count === 0) {
          position = c.cursor; // nothing matched up to here: moving on skips nothing
          waitingSince = null;
          lastCount = 0;
        } else {
          if (waitingSince === null) waitingSince = now;
          if (c.count !== lastCount) lastMatchAt = now;
          lastCount = c.count;
          const intervalMs = a.intervalSeconds * 1000;
          const spaced = lastSentAt === null || now - lastSentAt >= intervalMs;
          const settled = now - lastMatchAt >= timing.checkMs || now - waitingSince >= intervalMs;
          if (spaced && settled) send(c);
        }
      } catch (e) {
        if (done) return;
        if (e instanceof AccessDenied) {
          finish(endReasonOf(e), new ProtocolError(CODES.forbidden, e.message));
          return;
        }
        // A failure that may pass (the database, say): said as a category, the stream goes on.
        write("notifications/events/error", { error: { code: ProtocolErrorCode.InternalError, message: "Internal error" } });
      } finally {
        checking = false;
      }
      if (checkAgain) {
        checkAgain = false;
        schedule(0);
      } else {
        schedule(timing.checkMs);
      }
    };

    const signal = sctx.mcpReq.signal;
    signal.addEventListener("abort", () => finish("client"), { once: true });

    deps.audit({
      userId: ctx0.userId,
      agentId: ctx0.agentId,
      tool: "events_stream",
      sector: changesAuditSector({ sectors: a.sectors }),
      decision: "allow",
      outcome: "ok",
      args: { ...auditArgs, phase: "open" },
      requestId,
    });

    // The first frame: where the stream starts, and whether history was lost since the cursor given.
    if (first.count > 0) {
      write("notifications/events/active", { cursor: first.from, truncated: first.truncated, heartbeatMs });
      send(first); // a backlog the client asked for by its cursor: told at once
    } else {
      write("notifications/events/active", { cursor: first.cursor, truncated: first.truncated, heartbeatMs });
    }
    if (signal.aborted) finish("client");
    if (early.end) finish(early.end);
    schedule(early.recheck ? 0 : timing.checkMs);
    early = { recheck: false };
    await ended;
    return { _meta: meta };
  } catch (e) {
    if (entry) streams.delete(entry);
    auditFailure(deps, "events_stream", opened, e, { ...auditArgs, phase: "open" }, args, requestId);
    throw wireError(e);
  }
}
