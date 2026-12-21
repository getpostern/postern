// The MCP Events extension (`io.modelcontextprotocol/events`, revision 2026-07-28), served by Postern itself
// (ADR 0046 decision 9; plan docs/specs/tell-the-agent.md; design note docs/specs/tell-the-agent.design.md).
//
// ONE EVENT TYPE, `changes.matched`: "changes you asked about were recorded; read them with get_changes".
// A wake-up is a hint. It carries counts, kinds, sectors, record types and two positions, and no value of
// the person's data. It counts exactly what get_changes returns from `data.from` (core `countChanges`).
// Every cursor here is sealed text from the core: nothing in this file reads one, builds one, compares two,
// or keys anything on one (one position never gives the same text twice).
//
// TWO WAYS ARE SERVED HERE: poll (`events/poll`) and push (`events/stream`). Webhook is not built yet:
// `events/list` lists poll and push only, and `events/subscribe` / `events/unsubscribe` are not registered,
// so they answer as any unknown method does.
//
// POLL KEEPS NOTHING. Each poll is one count from the cursor the client sends (ADR 0045 decision 7), so it
// costs what is new since the client's last poll. At most one event per answer; `nextPollMs` is the
// interval the agent chose. Every named sector must be known and granted at every poll, as the read
// requires; a named sector that the cursor no longer follows (it was taken away, and is granted again) is
// followed again from the cursor's position.
//
// A STREAM IS STATE THAT AN AGENT ASKED FOR, WITH A STATED END (ADR 0046 decision 8). It lives in this
// process only, in `streams` below, and it ends when: its client goes away; its key is revoked, rotated or
// expired; none of the sectors it named is granted any more (or, following every sector, the key has none);
// the bridge it came through is turned off; a fifth stream of its key replaces it; its lifetime (an hour)
// is over; its client stops reading; a check fails for a reason that will not heal, or keeps failing; its
// edge shuts down. It re-reads its grant BY ITS ROW ID before every look at the record (`resolveGrant`):
// after the opening request there is no request, so nothing but that read can know what the key may see
// now. The operator verbs that sweep sessions (`endAgentSessions`) ask this process's streams of that key
// to check at once. One of several named sectors taken away narrows it; given back, it is followed again.
//
// A STREAM'S CHECK COSTS WHAT IS NEW. The stream keeps two positions: where its next wake-up starts (`from`)
// and how far it has counted (`probe`), with the counts in between per (sector, record type, kind). Each
// check counts only past `probe` and adds up; a sector taken away drops its own counts exactly. Only a
// sector given back, while counts wait, makes one count again from `from`, so that `data.from` still reads
// exactly what the wake-up says.
//
// THE BURST RULE (a stream): a check every 5 s. A wake-up goes out when changes wait and (a) none went out
// in the last `intervalSeconds`, and (b) the last check found nothing new (the burst paused) or the first
// waiting change has waited `intervalSeconds`. A heartbeat at least every 15 s keeps tunnels from cutting a
// quiet stream.
//
// SERVING IT TO A SESSION OF AN OLDER REVISION IS A REGISTRATION. The handlers depend on nothing but the
// resolver and the audit that the tools use, so adding `eventsExtension(deps)` to a legacy instance is all
// it would take (the plan, "After the design check"). Today only modern instances list it (server.ts).

import { createHash } from "node:crypto";
import { ProtocolError, ProtocolErrorCode, type ServerContext, type ServerExtension } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AccessDenied, ALL_SECTORS, resolveGrant, resolveLocal, type AuthContext } from "../auth/index.js";
import {
  CHANGE_KINDS,
  changesAuditSector,
  changesRecordedAfter,
  countChanges,
  summarizeGroups,
  type ChangesCount,
  type ChangesGroup,
} from "../core/changes.js";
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
/** The most entries an argument list may hold; checked before anything walks it. */
const MAX_LIST = 16;
/** A check that fails this many times in a row (the database away for a minute) ends the stream. */
export const MAX_CHECK_FAILURES = 12;
/** A stream whose writes stay backed up at this many checks in a row has a client that stopped reading. */
const STALLED_CHECKS = 2;

const DEFAULT_TIMING = { checkMs: 5_000, heartbeatMaxMs: 15_000, heartbeatMinMs: 5_000, lifetimeMs: 60 * 60_000, secondMs: 1_000 };
let timing = { ...DEFAULT_TIMING };
/** Test seam: shorter checks, heartbeats and lifetimes. Production never calls it. `null` restores the defaults. */
/**
 * Test seam: the stream's clock. `secondMs` is how long one of `intervalSeconds`' seconds lasts (1,000 in
 * production), so that a test can drive the burst rule, the reconnect bound and `nextPollMs` without waiting
 * ten real seconds; the arguments are still checked against the real bounds.
 */
export function __setStreamTimingForTests(t: Partial<typeof DEFAULT_TIMING> | null): void {
  timing = { ...DEFAULT_TIMING, ...(t ?? {}) };
}

export const WAKE_EVENT_DESCRIPTION =
  "A wake-up says that changes you asked about were recorded: how many (`data.count`), of which `kinds`, in " +
  "which `sectors` and record types (`objects`). It carries no values: read the changes with get_changes. " +
  "Keep your own position: call get_changes with the `cursor` that your last get_changes call returned, " +
  "follow `has_more`, and keep the new `cursor`. Only if you have no position yet (your first wake-up, or you " +
  "lost it), start from `data.from`. If a wake-up came without `data` and you have no position, call " +
  "get_changes with `since` set to the wake-up's `timestamp`. Each change has a `change_id` that never " +
  "changes, so a change you read twice is the same change. `data.more: true`: at least `count` changes; " +
  "another wake-up follows. `data.status: too_old` (with `data.too_old`), or `truncated: true` on a poll " +
  "answer or on a stream's `active`: some history is no longer held; get_changes says which sectors; read " +
  "their current state with query. A poll answer carries at most one wake-up; ask again after `nextPollMs`. " +
  "A stream ends after an hour at most: open it again with its cursor. Arguments, all optional: `sectors` " +
  "(default: every sector you are granted at each look), `kinds` (appeared, changed, removed, returned, " +
  `replaced; default: all), \`intervalSeconds\` (at most one wake-up per this many seconds, ${INTERVAL_SECONDS.min} ` +
  `to ${INTERVAL_SECONDS.max}, default ${INTERVAL_SECONDS.default}). Postern sees a change when it syncs, so ` +
  "nothing here is real time.";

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

/**
 * The subscription arguments, checked. Lists are bounded before anything walks them. A named sector is
 * checked against the grant by the count itself, as the read checks it (unknown or not granted: refused).
 */
function parseArguments(raw: unknown): WakeArgs {
  if (raw === undefined || raw === null) return { intervalSeconds: INTERVAL_SECONDS.default };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new QueryValidationError("arguments must be an object");
  const a = raw as Record<string, unknown>;
  for (const k in a) {
    if (!Object.hasOwn(a, k)) continue;
    if (k === "object" || k === "where") {
      throw new QueryValidationError(
        "conditions on values (`object`, `where`) are not served yet: leave them out, and filter what get_changes returns",
      );
    }
    if (!ARG_KEYS.has(k)) throw new QueryValidationError(`unknown argument: ${k.slice(0, 40)} (allowed: sectors, kinds, intervalSeconds)`);
  }
  const strings = (name: string, v: unknown): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length === 0 || v.length > MAX_LIST) {
      throw new QueryValidationError(`${name} must be a non-empty array of at most ${MAX_LIST} names (omit it for all)`);
    }
    if (!v.every((x) => typeof x === "string" && x.length <= 64)) throw new QueryValidationError(`${name} takes names`);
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
 * The sectors a stream named that are still granted. Its arguments are fixed for its life, so after its
 * open, losing one of several named sectors narrows it (ADR 0046 decision 4), as a cursor of the read is
 * narrowed; losing the last ends it. At the open every named sector must be granted: the count refuses one
 * that is not, before any SQL.
 */
function stillGranted(ctx: AuthContext, named: string[] | undefined): string[] | undefined {
  if (!named) return undefined;
  const left = named.filter((s) => ctx.grantedSectors.has(s));
  if (left.length === 0) throw new AccessDenied(named[0], undefined, "none of the sectors this stream named is granted any more");
  return left;
}

function requireEventName(name: unknown): void {
  if (name !== WAKE_EVENT_NAME) {
    throw new ProtocolError(CODES.notFound, `Unknown event type: ${String(name).slice(0, 60)}`, { kind: "event" });
  }
}

// ── The wake-up ────────────────────────────────────────────────────────────────────────────────────

/**
 * What one wake-up says: figures, the two cursors (sealed text), the sectors whose history was lost, and the
 * groups it counts (with their first and last change ids, for its `eventId`).
 */
interface Wake {
  count: number;
  kinds: ChangesCount["kinds"];
  sectors: string[];
  objects: string[];
  groups: readonly ChangesGroup[];
  more: boolean;
  from: string;
  cursor: string;
  tooOld: string[];
  firstSeen: string | null;
}

function wakeOf(c: ChangesCount): Wake {
  return { ...summarizeGroups(c.groups), groups: c.groups, more: c.more, from: c.from, cursor: c.cursor, tooOld: c.too_old ?? [], firstSeen: c.first_seen_at };
}

/** `data`, exactly as published. Only for a count above zero. */
function payload(w: Wake): Record<string, unknown> {
  const data: Record<string, unknown> = {
    status: w.tooOld.length > 0 ? "too_old" : "ok",
    count: w.count,
    more: w.more,
    kinds: w.kinds,
    sectors: w.sectors,
    objects: w.objects,
    from: w.from,
  };
  if (w.tooOld.length > 0) data.too_old = w.tooOld;
  return data;
}

/**
 * Stable for one range of one request (a replay of the same range gives the same id), and it tells nothing:
 * a one-way digest of the request and of what the wake-up counts, group by group (its sector, record type
 * and kind, how many, and the change ids of its first and last change). A cursor cannot serve: it is sealed
 * afresh at every answer, so one position never gives the same text twice. Change ids are random, and the
 * read gives the same caller these same ids, so the digest carries no counter of the database.
 */
function eventIdOf(args: WakeArgs, w: Wake): string {
  const groups = [...w.groups]
    .filter((g) => g.n > 0)
    .map((g) => [g.sector, g.object ?? "", g.kind, g.n, g.first, g.last])
    .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
  const digest = createHash("sha256")
    .update(JSON.stringify([WAKE_EVENT_NAME, args.sectors ?? "*", args.kinds ?? "*", groups]))
    .digest("base64url");
  return `wk_${digest.slice(0, 22)}`;
}

function occurrence(args: WakeArgs, w: Wake): { eventId: string; name: string; timestamp: string; data: Record<string, unknown> } {
  return { eventId: eventIdOf(args, w), name: WAKE_EVENT_NAME, timestamp: w.firstSeen ?? new Date().toISOString(), data: payload(w) };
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

type EndReason =
  | "client"
  | "revoked"
  | "rotated"
  | "expired"
  | "sector"
  | "replaced"
  | "lifetime"
  | "stalled"
  | "invalid"
  | "failing"
  | "shutdown";

/** The ends that are a refusal of the key's access (audited as a denial). */
const DENIED: ReadonlySet<EndReason> = new Set(["revoked", "rotated", "expired", "sector"]);

interface StreamEntry {
  readonly key: string;
  readonly userId: string;
  readonly agentId: string;
  readonly owner: object | undefined;
  readonly openedAt: number;
  /** Settles when the stream's handler is done: ended, and its last check (with its pool client) finished. */
  readonly settled: Promise<void>;
  /** The client is not reading what is written (the transport says so); unknown: false. */
  backedUp(): boolean;
  /** Look at the grant and the record now (an operator verb changed the key). */
  recheck(): void;
  end(reason: EndReason): void;
}

const streams = new Set<StreamEntry>();
/** Every stream whose work is not over yet, ended or not: its handler has not returned. */
const unsettled = new Set<Promise<void>>();

/** Tests and diagnostics: resolves when every stream's work is over (no check in flight, no client held). */
export async function streamsSettled(): Promise<void> {
  await Promise.all([...unsettled]);
}
/** Tests and diagnostics: streams whose work is not over yet (an ended stream whose last check still runs). */
export function unsettledStreamCount(): number {
  return unsettled.size;
}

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
export function endStreams(owner?: object): Promise<void> {
  const ending: Promise<void>[] = [];
  for (const s of [...streams]) {
    if (owner === undefined || s.owner === owner) {
      s.end("shutdown");
      ending.push(s.settled);
    }
  }
  // Resolves once each of them is over: its last check finished, its pool client released, no transaction.
  return Promise.all(ending).then(() => undefined);
}

/**
 * When each (key, arguments) last got a wake-up by a stream, so that a client that reconnects in a loop is
 * still held to its interval: a reconnect with a waiting backlog is told at once only when no wake-up went
 * to the same key and arguments within the interval. In memory, at most this many, the oldest dropped first.
 */
const RECENT_WAKES_MAX = 1_024;
const recentWakes = new Map<string, number>();
function noteWake(k: string, at: number): void {
  recentWakes.delete(k);
  recentWakes.set(k, at);
  if (recentWakes.size > RECENT_WAKES_MAX) recentWakes.delete(recentWakes.keys().next().value as string);
}
/** Test seam: forget the recent wake-ups. */
export function __resetRecentWakesForTests(): void {
  recentWakes.clear();
}
/** Diagnostics and tests: how many (key, arguments) the reconnect bound remembers. */
export function recentWakeCount(): number {
  return recentWakes.size;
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

/** What a transport can say about a held answer: whether its client reads, and how to cut it. */
export interface StreamFlow {
  backedUp(): boolean;
  cut(): void;
}

export interface EventsDeps {
  resolveCtx: CtxResolver;
  audit: EdgeAudit;
  /** The edge serving this instance: its shutdown ends the streams it holds (`endStreams`). */
  streamOwner?: object;
  /** The flow of the answer a request is held on (the HTTP edge); absent where there is none to watch. */
  flowOf?: (ctx: ServerContext) => StreamFlow | undefined;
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
    // Every named sector is checked by the count, at every poll, as the read checks it. Under a cursor, a
    // named sector that the cursor does not follow any more (it was taken away and is granted again) is
    // followed again from the cursor's position: the agent's arguments are fixed, so this is the only way
    // its poll can go on. Kinds are never widened.
    const counted = await timed("events_poll", { sectors: a.sectors?.length ?? 0 }, () =>
      countChanges(c, { cursor: params.cursor ?? null, sectors: a.sectors, kinds: a.kinds, widen: params.cursor != null }),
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
    const w = wakeOf(counted);
    return {
      events: w.count > 0 ? [occurrence(a, w)] : [],
      cursor: counted.cursor,
      truncated: counted.truncated,
      hasMore: counted.more,
      nextPollMs: a.intervalSeconds * timing.secondMs,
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

/** The `terminated` error an end carries; none for an end that is not a refusal (the client may come back). */
function terminatedError(reason: EndReason, text?: string): { code: number; message: string; data?: Record<string, unknown> } | undefined {
  if (DENIED.has(reason)) return { code: CODES.forbidden, message: text ?? "access denied" };
  if (reason === "replaced") {
    return {
      code: CODES.resourceExhausted,
      message: `Replaced by a newer stream of this key: at most ${STREAMS_PER_KEY} open streams per key`,
      data: { limit: "keyStreams", max: STREAMS_PER_KEY },
    };
  }
  if (reason === "invalid") return { code: CODES.invalidParams, message: text ?? "This stream's request is no longer valid: open it again" };
  if (reason === "failing") return { code: ProtocolErrorCode.InternalError, message: "Internal error" };
  return undefined; // client, lifetime, stalled, shutdown
}

/** The key's stream to end when a new one comes at the key's cap: one whose client stopped reading, else the oldest. */
function victimOf(key: string): StreamEntry | undefined {
  let victim: StreamEntry | undefined;
  for (const s of streams) {
    if (s.key !== key) continue;
    if (!victim) victim = s;
    else if (s.backedUp() !== victim.backedUp()) victim = s.backedUp() ? s : victim;
    else if (s.openedAt < victim.openedAt) victim = s;
  }
  return victim;
}

async function stream(deps: EventsDeps, params: StreamParams, sctx: ServerContext): Promise<Record<string, unknown>> {
  const requestId = requestIdOf(sctx);
  const meta = { [SUBSCRIPTION_ID_META_KEY]: sctx.mcpReq.id };
  const auditArgs = { name: params.name, arguments: params.arguments, cursor: params.cursor ?? null };
  const flow = deps.flowOf?.(sctx);
  let opened: AuthContext | undefined;
  let args: WakeArgs | undefined;
  let entry: StreamEntry | undefined;
  // Settles when this handler is done, whatever way it ends: every client of the pool it took is back.
  let resolveSettled!: () => void;
  const settled = new Promise<void>((r) => (resolveSettled = r));
  unsettled.add(settled);
  void settled.then(() => unsettled.delete(settled));
  try {
    requireEventName(params.name);
    opened = await deps.resolveCtx(sctx);
    args = parseArguments(params.arguments);
    // A stream must be able to check its key again without a request. Only the operator over stdio has no
    // grant row (and no revoke): a remote caller without one is refused rather than held unchecked.
    if (!opened.grant && opened !== (await resolveLocal())) throw new AccessDenied(undefined, "revoked");
    // One key is one grant, whichever credential of it (a static key, any of its bridge tokens) opened it.
    const key = opened.grant ? `grant:${opened.grant.id}` : `local:${opened.userId}`;
    let mine = 0;
    for (const s of streams) if (s.key === key) mine++;
    // At the key's own cap, its stream that gives the least sign of life is replaced (ADR 0037's precedent:
    // behind a tunnel that keeps dead connections open, refusing would lock the agent out of its own key's
    // push). The process's cap never takes another key's stream: it refuses.
    if (mine >= STREAMS_PER_KEY) victimOf(key)?.end("replaced");
    if (streams.size >= STREAMS_PER_PROCESS) {
      throw new ProtocolError(CODES.resourceExhausted, `Stream limit reached: at most ${STREAMS_PER_PROCESS} open streams`, { limit: "streams", max: STREAMS_PER_PROCESS });
    }
    // Until the stream is held, a sweep or an end that reaches it is kept, and acted on once it is held. An
    // end gives its place up at once, so that the caps count it no more.
    let early: { recheck: boolean; end?: EndReason } = { recheck: false };
    const self: { recheck: () => void; end: (r: EndReason) => void; backedUp: () => boolean } = {
      recheck: () => void (early.recheck = true),
      end: (r) => {
        early.end ??= r;
        if (entry) streams.delete(entry);
      },
      backedUp: () => false,
    };
    entry = {
      key,
      userId: opened.userId,
      agentId: opened.agentId,
      owner: deps.streamOwner,
      openedAt: Date.now(),
      settled,
      backedUp: () => self.backedUp(),
      recheck: () => self.recheck(),
      end: (r) => self.end(r),
    };
    streams.add(entry); // the place is taken before the first read, so two opens at once cannot both pass the cap
    const placed = entry;
    let first: ChangesCount;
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
    // A stated end (ADR 0046 decision 8): after its lifetime the stream ends, with no `terminated`, so its
    // client opens it again from its cursor; a connection held open by a dead client cannot keep it. (No await
    // lies between here and the first frame, so `finish` is defined before this can fire.)
    const lifeTimer = setTimeout(() => finish("lifetime"), timing.lifetimeMs);
    lifeTimer.unref?.();
    let checking = false;
    let inflight: Promise<void> = Promise.resolve();
    let checkAgain = false;
    let events = 0;
    let failures = 0;
    let stalled = 0;
    // The two positions (opaque cursors from the core) and what was counted between them.
    let from = first.from;
    let probe = first.cursor;
    let waiting = new Map<string, ChangesGroup>();
    let more = first.more;
    let tooOld = new Set<string>(first.too_old ?? []);
    let firstSeen: string | null = first.first_seen_at;
    let covered = new Set(a.sectors ?? [...ctx0.grantedSectors].filter((s) => ALL_SECTORS.includes(s)));
    let lastSentAt: number | null = null;
    let waitingSince: number | null = null;
    let lastNewAt = 0;
    const heartbeatMs = Math.min(Math.max(params.heartbeatMs ?? timing.heartbeatMaxMs, timing.heartbeatMinMs), timing.heartbeatMaxMs);
    const wakeKey = `${key}\u0000${JSON.stringify([a.sectors ?? "*", a.kinds ?? "*", a.intervalSeconds])}`;
    const recent = recentWakes.get(wakeKey);
    if (recent !== undefined && Date.now() - recent < a.intervalSeconds * timing.secondMs) lastSentAt = recent;

    const groupKey = (g: ChangesGroup): string => `${g.sector}\u0000${g.object ?? ""}\u0000${g.kind}`;
    const addGroups = (groups: readonly ChangesGroup[]): void => {
      for (const g of groups) {
        const k = groupKey(g);
        // Counts come in position order: the first change of a group is the one seen first, the last the newest.
        const had = waiting.get(k);
        waiting.set(k, had ? { ...had, n: had.n + g.n, last: g.last } : { ...g });
      }
    };
    const total = (): number => {
      let n = 0;
      for (const g of waiting.values()) n += g.n;
      return n;
    };
    const clearWaiting = (): void => {
      waiting = new Map();
      tooOld = new Set();
      firstSeen = null;
      waitingSince = null;
    };
    addGroups(first.groups);

    const write = (method: string, p: Record<string, unknown>): void => {
      if (done) return;
      chain = chain
        .then(() => sctx.mcpReq.notify({ method, params: { ...p, _meta: meta } }))
        .catch(() => finish("client"));
      armBeat();
    };
    const armBeat = (): void => {
      if (beatTimer) clearTimeout(beatTimer);
      if (done) return;
      beatTimer = setTimeout(() => write("notifications/events/heartbeat", { cursor: probe }), heartbeatMs);
      beatTimer.unref?.();
    };
    const schedule = (ms: number): void => {
      if (done) return;
      if (checkTimer) clearTimeout(checkTimer);
      checkTimer = setTimeout(() => {
        inflight = check();
      }, ms);
      checkTimer.unref?.();
    };
    const finish = (reason: EndReason, text?: string): void => {
      if (done) return;
      done = true;
      for (const t of [checkTimer, beatTimer, lifeTimer]) if (t) clearTimeout(t);
      streams.delete(placed);
      const error = terminatedError(reason, text);
      if (error) {
        chain = chain.then(() => sctx.mcpReq.notify({ method: "notifications/events/terminated", params: { error, _meta: meta } })).catch(() => {});
      }
      const denied = DENIED.has(reason);
      const failed = reason === "failing" || reason === "invalid";
      deps.audit({
        userId: ctx0.userId,
        agentId: ctx0.agentId,
        tool: "events_stream",
        sector: changesAuditSector({ sectors: a.sectors }),
        decision: denied ? "deny" : "allow",
        ...(denied ? { denyReason: reason } : { outcome: failed ? ("error" as const) : ("ok" as const) }),
        args: { ...auditArgs, phase: "end", reason, events },
        resultCount: events,
        requestId,
      });
      if (reason === "stalled") flow?.cut(); // its client reads nothing: free the connection too
      // The answer ends only once the check that may be running has finished: its transaction is over and its
      // pool client is back. Its place is free at once (above); its connection to the database is not left
      // in a transaction after the stream is gone.
      void Promise.all([chain, inflight]).then(() => resolveDone());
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
    self.backedUp = () => flow?.backedUp() === true;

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

    const send = (): void => {
      const groups = [...waiting.values()];
      const w: Wake = { ...summarizeGroups(groups), groups, more, from, cursor: probe, tooOld: [...tooOld].sort(), firstSeen };
      events++;
      write("notifications/events/event", { ...occurrence(a, w), cursor: probe });
      from = probe;
      clearWaiting();
      lastSentAt = Date.now();
      noteWake(wakeKey, lastSentAt);
    };

    /** The burst rule: changes wait; send when spaced from the last wake-up and the burst has settled. */
    const burst = (now: number): void => {
      if (waitingSince === null) waitingSince = now;
      const intervalMs = a.intervalSeconds * timing.secondMs;
      const spaced = lastSentAt === null || now - lastSentAt >= intervalMs;
      const settled = now - lastNewAt >= timing.checkMs || now - waitingSince >= intervalMs;
      if (spaced && settled) send();
    };

    const check = async (): Promise<void> => {
      checkTimer = undefined;
      if (done) return;
      checking = true;
      try {
        // A client that stopped reading: its writes have backed up at consecutive checks.
        stalled = flow?.backedUp() ? stalled + 1 : 0;
        if (stalled >= STALLED_CHECKS) {
          finish("stalled");
          return;
        }
        const { ctx, sectors } = await current();
        if (done) return;
        const now = Date.now();
        const following = new Set(sectors ?? [...ctx.grantedSectors].filter((s) => ALL_SECTORS.includes(s)));
        // A sector taken away: its own counts go, exactly; the rest stay.
        for (const [k, g] of waiting) if (!following.has(g.sector)) waiting.delete(k);
        const regained = [...following].some((s) => !covered.has(s));
        let c: ChangesCount | null;
        if (regained && total() > 0) {
          // A sector given back while counts wait: count once again from `from`, following it again, so that
          // `data.from` reads exactly what the wake-up says (the counts so far did not include it).
          c = await countChanges(ctx, { cursor: from, sectors, kinds: a.kinds, widen: true });
          if (done) return;
          clearWaiting();
          from = c.from;
        } else if (!regained && !(await changesRecordedAfter(ctx, { cursor: probe, sectors, widen: true }))) {
          // The cheap question first: nothing recorded past `probe` for this key's sectors, so no count.
          c = null;
          if (done) return;
          if (total() === 0) from = probe;
        } else {
          // What is new since the last check, and nothing else.
          c = await countChanges(ctx, { cursor: probe, sectors, kinds: a.kinds, widen: true });
          if (done) return;
          if (total() === 0) from = c.from; // nothing waits: the next wake-up starts where this count did
        }
        covered = following;
        failures = 0;
        if (c === null) {
          if (total() > 0) burst(now);
        } else if (c.status === "reset") {
          from = c.cursor;
          probe = c.cursor;
          clearWaiting();
          write("notifications/events/active", { cursor: probe, truncated: true, heartbeatMs });
        } else {
          addGroups(c.groups);
          probe = c.cursor;
          more = c.more;
          for (const s of c.too_old ?? []) tooOld.add(s);
          if (c.first_seen_at !== null && (firstSeen === null || c.first_seen_at < firstSeen)) firstSeen = c.first_seen_at;
          if (c.count > 0) lastNewAt = now;
          if (total() === 0) {
            // Nothing waits: the next wake-up starts here, and a loss of history is said now.
            const lost = tooOld.size > 0;
            from = probe;
            clearWaiting();
            if (lost) write("notifications/events/active", { cursor: probe, truncated: true, heartbeatMs });
          } else {
            burst(now);
          }
        }
      } catch (e) {
        if (done) return;
        if (e instanceof AccessDenied) {
          finish(endReasonOf(e), e.message);
          return;
        }
        if (e instanceof QueryValidationError || e instanceof ProtocolError) {
          finish("invalid", e.message); // a request that is no longer valid will not heal
          return;
        }
        // A failure that may pass (the database briefly away): said as a category, and nothing is counted or
        // sent; the stream goes on, and ends only when it keeps failing.
        failures++;
        if (failures >= MAX_CHECK_FAILURES) {
          finish("failing");
          return;
        }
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
    if (total() > 0) {
      write("notifications/events/active", { cursor: from, truncated: first.truncated, heartbeatMs });
      // A backlog the client asked for by its cursor is told at once, unless the same key and arguments got a
      // wake-up within the interval (a client reconnecting in a loop): then the burst rule tells it.
      if (lastSentAt === null) send();
      else lastNewAt = waitingSince = Date.now();
    } else {
      from = probe;
      write("notifications/events/active", { cursor: probe, truncated: first.truncated, heartbeatMs });
      clearWaiting();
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
  } finally {
    resolveSettled();
  }
}
