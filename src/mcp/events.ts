// The MCP Events extension (`io.modelcontextprotocol/events`, revision 2026-07-28), served by Postern itself
// (ADR 0046 decision 9; plan docs/specs/tell-the-agent.md; design note docs/specs/tell-the-agent.design.md).
//
// TWO EVENT TYPES, listed in this order, so a client that reads only the first entry is unchanged:
//   * `changes.matched`: "changes you asked about were recorded; read them with get_changes". A wake-up is a
//     hint. It carries counts, kinds, sectors, record types and two positions, and no value of the person's
//     data. It counts exactly what get_changes returns from `data.from` (core `countChanges`).
//   * `connections.health` (ADR 0047): "the health of connections you can read changed". A wake-up lists, for
//     each connection, its id, its sector, one word and when Postern recorded it, and the sectors it is the
//     baseline for: exactly what the core read `readHealth` returns from the same position (src/core/health.ts,
//     its meaning in src/wake/health-event.ts). It is offered by poll, push and webhook, as changes are.
// Every cursor here is sealed text from the core: nothing in this file reads one, builds one, or keys anything
// on one (one position never gives the same text twice). Two are compared in one place only: a health stream
// asks whether the text it keeps is the text its client was last sent.
//
// THE WAYS: poll (`events/poll`) and push (`events/stream`) for both event types. Webhook (`events/subscribe`,
// `events/unsubscribe`, src/wake/) for both, to a caller with a key.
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
// edge shuts down; the person who runs the gateway ends it from the Console (`endStream`, by the registry's
// own random id, which no client ever receives: the `subscriptionId` a client sees is its request's id).
// It re-reads its grant BY ITS ROW ID before every look at the record (`resolveGrant`):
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
// A HEALTH STREAM keeps one position: where its next wake-up starts. Each check is a look: the cheap question
// (`healthChangedAfter`) hands back that position narrowed to the sectors the key follows now, and the stream
// keeps it, also when there is nothing to tell, so a sector taken away and given back gets the baseline; a
// position that moved is written to the client at once, so the client keeps it too. Only
// when there is something to tell does it read, and a wake-up is what that read returns. The burst rule is the
// one above, on what the read lists: told when spaced from the last wake-up, and once a look finds the same
// list as the look before it (or it has waited the interval). A start, or a position that cannot be continued,
// owes the baseline, which is the first wake-up after `active` when it lists anything. Every stream of a key,
// of either type, counts against the same caps, and ends the same ways.
//
// SERVING IT TO A SESSION OF AN OLDER REVISION IS A REGISTRATION. The handlers depend on nothing but the
// resolver and the audit that the tools use, so adding `eventsExtension(deps)` to a legacy instance is all
// it would take (the plan, "After the design check"). Today only modern instances list it (server.ts).

import { randomBytes } from "node:crypto";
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
import { healthChangedAfter, readHealth, type HealthRead } from "../core/health.js";
import { QueryValidationError } from "../core/query.js";
import { REGISTRY } from "../core/schema.js";
import { timed } from "../obs/duration.js";
import { bridgeTokensAcceptable } from "./oauth-bridge.js";
import {
  INTERVAL_SECONDS,
  WAKE_EVENT_NAME,
  occurrence,
  parseArguments,
  stillGranted,
  wakeOf,
  type Wake,
  type WakeArgs,
} from "../wake/event.js";

export { INTERVAL_SECONDS, WAKE_EVENT_NAME, parseArguments, stillGranted, wakeOf, occurrence, type Wake, type WakeArgs };
import type { CtxResolver, EdgeAudit } from "./server.js";
import { canonicalArgs, REMOVED_MESSAGE, subscribe, unsubscribe, WakeRefusal } from "../wake/requests.js";
import {
  HEALTH_EVENT_NAME,
  HEALTH_INPUT_SCHEMA,
  HEALTH_PAYLOAD_SCHEMA,
  healthEventIdOf,
  healthOccurrence,
  parseHealthArguments,
  type HealthArgs,
} from "../wake/health-event.js";
import { originOf } from "../wake/url.js";
import { compareText } from "../core/text-order.js";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
const SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId";

/** The Events error codes (the extension's own table; the package's client maps them back to kinds). */
export const CODES = { invalidParams: -32602, notFound: -32023, forbidden: -32024, resourceExhausted: -32025, unsupported: -32026, callbackEndpointError: -32027 } as const;

/** At most this many open streams per key (a grant), and in this process. */
export const STREAMS_PER_KEY = 4;
export const STREAMS_PER_PROCESS = 64;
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

/**
 * The one sentence that `changes.matched` and get_changes each carry (ADR 0047): silence from them is not proof that
 * a source still delivers.
 */
export const SILENCE_SENTENCE =
  "No change can mean that a source stopped delivering: read describe_context, or ask for connections.health where your client can, before you trust silence.";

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
  "A stream ends after an hour at most: open it again with its cursor. By callback, a wake-up can come twice " +
  "with the same `webhook-id` after a failure; an agent that keeps its own position loses nothing by it. A " +
  "`terminated` message means the saved request is gone: subscribe again to go on. Arguments, all optional: `sectors` " +
  "(default: every sector you are granted at each look), `kinds` (appeared, changed, removed, returned, " +
  `replaced; default: all), \`intervalSeconds\` (at most one wake-up per this many seconds, ${INTERVAL_SECONDS.min} ` +
  `to ${INTERVAL_SECONDS.max}, default ${INTERVAL_SECONDS.default}), \`object\` (one record type, such as ` +
  "finance.transaction) with `where` in query's grammar. Conditions take exact values: a JSON number, a JSON " +
  "boolean, an ISO 8601 time with a zone, text with no NUL. A change matches when its record satisfies `where` as " +
  "the record is now (a removed one as it was last served; a removal that can no longer be checked is told). A " +
  "record that leaves the condition is not told, so a condition on a state misses the change back: to hear both " +
  "directions, name the record (such as `entity_id`), not its state. Read with the same `object` and `where`. " +
  "Postern sees a change when it syncs, so nothing here is real time. " +
  SILENCE_SENTENCE;

/** The published JSON Schema of the arguments (events/list). */
export const WAKE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    sectors: { type: "array", items: { type: "string", enum: [...ALL_SECTORS] }, minItems: 1 },
    kinds: { type: "array", items: { type: "string", enum: [...CHANGE_KINDS] }, minItems: 1 },
    intervalSeconds: { type: "integer", minimum: INTERVAL_SECONDS.min, maximum: INTERVAL_SECONDS.max },
    object: { type: "string", enum: Object.keys(REGISTRY).sort() },
    where: { type: "object" },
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

/**
 * What an agent reads about `connections.health` (events/list; pinned in published-tools.json). It follows the one
 * rule for asking the person that describe_context states, and states no second one. The bounds it names are the
 * check's (src/wake/health-check.ts: every 30 s, a 2-minute hold after a start), a stream's look (5 s) and the
 * dwells of ADR 0047 decision 2.
 */
export const HEALTH_EVENT_DESCRIPTION =
  "A health wake-up says that the health of connections you can read changed. Each entry of `data.connections` " +
  "names a connection (`connection_id`, as describe_context names it), its `sector`, one `word`, and when Postern " +
  "recorded that word (`at`). The words: delivering (its data arrives; this includes a first load, a run in " +
  "progress and a fault that has not lasted); quiet (a source that sends when it wants has sent nothing for two " +
  "days, which is not a fault); stopped (no new data arrives, and Postern keeps trying); needs_person (Postern " +
  "knows of something that only the person can fix; it does not say whether data still arrives: read the " +
  "connection in describe_context, and follow describe_context's rule for asking the person); paused (the person " +
  "paused it); removed (the person removed it; describe_context no longer lists it). A wake-up carries no names, " +
  "accounts, providers or errors: read describe_context for them. `data.baseline` names the sectors that this " +
  "wake-up is the baseline for: for those, it lists every connection that is not delivering, so a connection of " +
  "them that it does not list is delivering. A start owes you the baseline for the sectors you follow, and so " +
  "does a sector given back to your key after a look without it. When a connection of those sectors is not " +
  "delivering, the next wake-up is that baseline; when every one is delivering, no wake-up is sent for it. " +
  "Every other wake-up lists each connection whose word changed, once, with its word now. Keep the `cursor` of " +
  "your last poll answer or stream frame, and give it back. `truncated: true` on a poll answer or on a stream's " +
  "`active`: your position could not be continued, and you are owed the baseline again. A wake-up without data: call " +
  "describe_context. Silence means that nothing changed only up to a bound: Postern tells that a source stopped " +
  "once describe_context has shown it loud for as long as it waits for that kind of source (a poll source that " +
  "fails or is overdue: its own cadence and retries; a stream: five minutes down), then within about a minute " +
  "(two after Postern starts), and never sooner than your interval after your last wake-up; a source that sends " +
  "when it wants is told quiet only after two days. Postern cannot tell you that Postern itself stopped: watch " +
  "your poll or your stream fail. Told only through a callback address, you get no such sign: poll now and then, or " +
  "read describe_context, to check. Arguments, all optional: `sectors` (default: every sector you are granted at " +
  `each look) and \`intervalSeconds\` (at most one wake-up per this many seconds, ${INTERVAL_SECONDS.min} to ` +
  `${INTERVAL_SECONDS.max}, default ${INTERVAL_SECONDS.default}). A poll answer carries at most one wake-up; ask ` +
  "again after `nextPollMs`. A stream ends after an hour at most: open it again with its cursor.";

/** `changes.matched` or `connections.health`; any other name is refused as unknown, in the same words. */
function requireKnownEvent(name: unknown): void {
  if (name !== HEALTH_EVENT_NAME) requireEventName(name);
}

/** The arguments, by the event named, each by its own parser. */
function argumentsOf(name: string, raw: unknown): WakeArgs | HealthArgs {
  return name === HEALTH_EVENT_NAME ? parseHealthArguments(raw) : parseArguments(raw);
}

export function requireEventName(name: unknown): void {
  if (name !== WAKE_EVENT_NAME) {
    throw new ProtocolError(CODES.notFound, `Unknown event type: ${String(name).slice(0, 60)}`, { kind: "event" });
  }
}

// ── Errors on the wire ─────────────────────────────────────────────────────────────────────────────

/** An error a handler may answer with: the Events codes for what the caller can act on, else a bare internal error. */
export function wireError(e: unknown): ProtocolError {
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
  | "shutdown"
  // The person who runs the gateway ended it from the Console (`endStream`).
  | "removed";

/** The ends that are a refusal of the key's access (audited as a denial). */
const DENIED: ReadonlySet<EndReason> = new Set(["revoked", "rotated", "expired", "sector"]);

/** What a stream has done so far, read on demand by the Console's list; nothing is stored or timed for it. */
interface StreamActivity {
  lastMatchAt: number | null;
  lastWakeAt: number | null;
  wakeUps: number;
}

interface StreamEntry {
  /** The registry's own id, random: only good for ending this stream from the admin API. Never sent to a client. */
  readonly id: string;
  readonly key: string;
  readonly userId: string;
  readonly agentId: string;
  /** Through the agent's key, through a sign-in of the OAuth bridge, or over stdio as the operator (no key). */
  readonly via: "key" | "sign-in" | "local";
  /** The event type it tells: `changes.matched` or `connections.health`. */
  readonly name: string;
  readonly args: WakeArgs | HealthArgs;
  readonly owner: object | undefined;
  readonly openedAt: number;
  /** When its lifetime ends at the latest. */
  readonly endsAt: number;
  view(): StreamActivity;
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

/** A health stream's arguments, as the Console's list shows them. */
export interface HealthStreamArguments {
  sectors: string[] | null;
  intervalSeconds: number;
}

/** One open stream, as the Console's list shows it (src/rest/wake-routes.ts). No cursor, token or transport id. */
export interface StreamView {
  id: string;
  agentId: string;
  via: "key" | "sign-in" | "local";
  /** The event type it tells. */
  name: string;
  arguments: ReturnType<typeof canonicalArgs> | HealthStreamArguments;
  openedAt: string;
  endsAt: string;
  lastMatchAt: string | null;
  lastWakeAt: string | null;
  wakeUps: number;
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/**
 * The streams of `userId` that THIS process holds (a stream lives in the memory of the one process that serves
 * it), optionally of one agent. Read from the registry as it is: no statement, no timer.
 */
export function listStreams(userId: string, agentId?: string): StreamView[] {
  const out: StreamView[] = [];
  for (const s of streams) {
    if (s.userId !== userId || (agentId !== undefined && s.agentId !== agentId)) continue;
    const v = s.view();
    out.push({
      id: s.id,
      agentId: s.agentId,
      via: s.via,
      name: s.name,
      arguments: s.name === HEALTH_EVENT_NAME ? { sectors: s.args.sectors ?? null, intervalSeconds: s.args.intervalSeconds } : canonicalArgs(s.args as WakeArgs),
      openedAt: new Date(s.openedAt).toISOString(),
      endsAt: new Date(s.endsAt).toISOString(),
      lastMatchAt: isoOrNull(v.lastMatchAt),
      lastWakeAt: isoOrNull(v.lastWakeAt),
      wakeUps: v.wakeUps,
    });
  }
  return out.sort((x, y) => (x.agentId === y.agentId ? compareText(x.openedAt, y.openedAt) : x.agentId < y.agentId ? -1 : 1));
}

/**
 * End one stream of `userId` that this process holds, as the person who runs the gateway: the same end as every
 * other (`finish`), with `terminated` (`forbidden`, REMOVED_MESSAGE). Its place is free at once; its answer
 * ends once its last check is over. False when this process holds no such stream of that user.
 */
export function endStream(userId: string, id: string): boolean {
  for (const s of streams) {
    if (s.id === id && s.userId === userId) {
      s.end("removed");
      return true;
    }
  }
  return false;
}

/** Diagnostics and tests: the open streams, all or of one owner. */
export function openStreamCount(owner?: object): number {
  let n = 0;
  for (const s of streams) if (owner === undefined || s.owner === owner) n++;
  return n;
}

/** What a stream fills in once it is held. Until then, an end or a sweep that reaches it is kept in `early`. */
interface StreamHooks {
  recheck(): void;
  end(r: EndReason): void;
  backedUp(): boolean;
  view(): StreamActivity;
}

/**
 * Take a stream's place in the registry, under the caps that every event type shares: at the key's own cap, its
 * stream that gives the least sign of life is replaced (ADR 0037's precedent: behind a tunnel that keeps dead
 * connections open, refusing would lock the agent out of its own key's push); the process's cap never takes
 * another key's stream: it refuses. The place is taken before the first read, so two opens at once cannot both
 * pass the cap. A stream must be able to check its key again without a request: only the operator over stdio has
 * no grant row (and no revoke), so a remote caller without one is refused rather than held unchecked.
 */
async function placeStream(
  deps: EventsDeps,
  opened: AuthContext,
  name: string,
  args: WakeArgs | HealthArgs,
  settled: Promise<void>,
): Promise<{ entry: StreamEntry; key: string; hooks: StreamHooks; early: { recheck: boolean; end?: EndReason } }> {
  if (!opened.grant && opened !== (await resolveLocal())) throw new AccessDenied(undefined, "revoked");
  // One key is one grant, whichever credential of it (a static key, any of its bridge tokens) opened it.
  const key = opened.grant ? `grant:${opened.grant.id}` : `local:${opened.userId}`;
  let mine = 0;
  for (const s of streams) if (s.key === key) mine++;
  if (mine >= STREAMS_PER_KEY) victimOf(key)?.end("replaced");
  if (streams.size >= STREAMS_PER_PROCESS) {
    throw new ProtocolError(CODES.resourceExhausted, `Stream limit reached: at most ${STREAMS_PER_PROCESS} open streams`, { limit: "streams", max: STREAMS_PER_PROCESS });
  }
  // Until the stream is held, a sweep or an end that reaches it is kept, and acted on once it is held. An end
  // gives its place up at once, so that the caps count it no more.
  const early: { recheck: boolean; end?: EndReason } = { recheck: false };
  const hooks: StreamHooks = {
    recheck: () => void (early.recheck = true),
    end: (r) => {
      early.end ??= r;
      streams.delete(entry); // only ever called once the entry below exists
    },
    backedUp: () => false,
    view: () => ({ lastMatchAt: null, lastWakeAt: null, wakeUps: 0 }),
  };
  const openedAt = Date.now();
  const entry: StreamEntry = {
    id: `str_${randomBytes(16).toString("base64url")}`,
    key,
    userId: opened.userId,
    agentId: opened.agentId,
    via: !opened.grant ? "local" : opened.grant.bridgeTokenId !== undefined ? "sign-in" : "key",
    name,
    args,
    owner: deps.streamOwner,
    openedAt,
    endsAt: openedAt + timing.lifetimeMs,
    settled,
    backedUp: () => hooks.backedUp(),
    recheck: () => hooks.recheck(),
    end: (r) => hooks.end(r),
    view: () => hooks.view(),
  };
  streams.add(entry);
  return { entry, key, hooks, early };
}

/**
 * What a held stream's key may see now: its grant re-read BY ITS ROW ID, and the sectors it named that are still
 * granted (one of several taken away narrows it; the last, or every sector of a key that named none, ends it).
 */
async function currentAccess(grant: AuthContext["grant"], ctx0: AuthContext, named: string[] | undefined): Promise<{ ctx: AuthContext; sectors: string[] | undefined }> {
  const ctx = grant ? await resolveGrant(grant) : ctx0;
  if (grant?.bridgeTokenId !== undefined && !bridgeTokensAcceptable()) throw new AccessDenied(undefined, "revoked");
  if (ctx.expiresAt != null && ctx.expiresAt.getTime() <= Date.now()) throw new AccessDenied(undefined, "expired");
  const sectors = stillGranted(ctx, named);
  if (!named && ![...ctx.grantedSectors].some((s) => ALL_SECTORS.includes(s))) {
    throw new AccessDenied(undefined, undefined, "this key is granted no sector any more");
  }
  return { ctx, sectors };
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
const SUBSCRIBE_PARAMS = z.looseObject({
  name: z.string(),
  arguments: z.unknown().optional(),
  delivery: z.looseObject({ mode: z.string(), url: z.unknown().optional(), secret: z.unknown().optional() }),
  ttlMs: z.number().nullable().optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().optional(),
});
const UNSUBSCRIBE_PARAMS = z.looseObject({
  name: z.string(),
  arguments: z.unknown().optional(),
  delivery: z.looseObject({ url: z.unknown().optional() }),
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
      // Webhook is offered only to a caller with a key: a saved request belongs to a grant, which every later
      // step re-reads. The operator over stdio has none, and is offered poll and push. `changes.matched` comes
      // first, so a client that reads only the first entry is unchanged.
      ext.setRequestHandler("events/list", { params: LIST_PARAMS }, async (_params, sctx) => {
        const ctx = await deps.resolveCtx(sctx).catch(() => undefined);
        return {
          events: [
            {
              name: WAKE_EVENT_NAME,
              description: WAKE_EVENT_DESCRIPTION,
              delivery: ctx?.grant ? ["poll", "push", "webhook"] : ["poll", "push"],
              inputSchema: WAKE_INPUT_SCHEMA,
              payloadSchema: WAKE_PAYLOAD_SCHEMA,
            },
            {
              name: HEALTH_EVENT_NAME,
              description: HEALTH_EVENT_DESCRIPTION,
              delivery: ctx?.grant ? ["poll", "push", "webhook"] : ["poll", "push"],
              inputSchema: HEALTH_INPUT_SCHEMA,
              payloadSchema: HEALTH_PAYLOAD_SCHEMA,
            },
          ],
        };
      });
      // Each method answers by the event named; every name but these two is refused as unknown, as before.
      const isHealth = (p: { name: string }): boolean => p.name === HEALTH_EVENT_NAME;
      ext.setRequestHandler("events/subscribe", { params: SUBSCRIBE_PARAMS }, (params, sctx) => subscribeHandler(deps, params, sctx));
      ext.setRequestHandler("events/unsubscribe", { params: UNSUBSCRIBE_PARAMS }, (params, sctx) => unsubscribeHandler(deps, params, sctx));
      ext.setRequestHandler("events/poll", { params: POLL_PARAMS }, (params, sctx) => (isHealth(params) ? healthPoll(deps, params, sctx) : poll(deps, params, sctx)));
      ext.setRequestHandler("events/stream", { params: STREAM_PARAMS }, (params, sctx) => (isHealth(params) ? healthStream(deps, params, sctx) : stream(deps, params, sctx)));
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
      countChanges(c, { cursor: params.cursor ?? null, sectors: a.sectors, kinds: a.kinds, object: a.object, where: a.where, widen: params.cursor != null }),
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

/**
 * `events/poll` for `connections.health`: one read of the core from the cursor the client sends, so a poll keeps
 * nothing. The arguments are checked and bounded before anything else runs; a named sector is checked by the read,
 * in its own words, before any SQL. A start with no cursor answers nothing and owes the baseline: the next answer
 * is the baseline. At most one event per answer, and no pages (`hasMore` is always false).
 */
async function healthPoll(deps: EventsDeps, params: PollParams, sctx: ServerContext): Promise<Record<string, unknown>> {
  const requestId = requestIdOf(sctx);
  const auditArgs = { name: params.name, arguments: params.arguments, cursor: params.cursor ?? null };
  let ctx: AuthContext | undefined;
  let args: HealthArgs | undefined;
  try {
    args = parseHealthArguments(params.arguments);
    ctx = await deps.resolveCtx(sctx);
    const read = await readHealth(ctx, { cursor: params.cursor ?? null, sectors: args.sectors });
    deps.audit({
      userId: ctx.userId,
      agentId: ctx.agentId,
      tool: "events_poll",
      sector: changesAuditSector({ sectors: args.sectors }),
      decision: "allow",
      args: auditArgs,
      resultCount: read.entries.length,
      outcome: "ok",
      requestId,
    });
    const ev = healthOccurrence(args, read);
    return { events: ev ? [ev] : [], cursor: read.cursor, truncated: read.reset, hasMore: false, nextPollMs: args.intervalSeconds * timing.secondMs };
  } catch (e) {
    // Refused before the caller was resolved (its arguments): the caller is resolved for the audit line only.
    ctx ??= await deps.resolveCtx(sctx).catch(() => undefined);
    auditFailure(deps, "events_poll", ctx, e, auditArgs, args, requestId);
    throw wireError(e);
  }
}

/** One audit line for a refused or failed events request: deny for an access denial, else an error. */
function auditFailure(
  deps: EventsDeps,
  tool: "events_poll" | "events_stream" | "events_subscribe" | "events_unsubscribe",
  ctx: AuthContext | undefined,
  e: unknown,
  auditArgs: unknown,
  args: { sectors?: string[] } | undefined,
  requestId: string | null,
): void {
  const sector = changesAuditSector({ sectors: args?.sectors });
  // Why the address rules refused a callback that was not verified: for the person's audit line only. The
  // caller's answer is the same one answer, at the same moment, whatever this says.
  if (e instanceof WakeRefusal && e.refused && auditArgs !== null && typeof auditArgs === "object") {
    auditArgs = { ...(auditArgs as Record<string, unknown>), refused: e.refused };
  }
  if (e instanceof AccessDenied) {
    deps.audit({ userId: ctx?.userId ?? null, agentId: ctx?.agentId ?? null, tool, sector: e.sector ?? sector, decision: "deny", denyReason: e.reason ?? e.message, args: auditArgs, requestId });
  } else {
    deps.audit({ userId: ctx?.userId ?? null, agentId: ctx?.agentId ?? null, tool, sector, decision: "allow", outcome: "error", args: auditArgs, requestId });
  }
}

// ── The webhook way: subscribe, refresh, unsubscribe (src/wake/) ───────────────────────────────────

type SubscribeParams = z.infer<typeof SUBSCRIBE_PARAMS>;
type UnsubscribeParams = z.infer<typeof UNSUBSCRIBE_PARAMS>;

/** A refusal of the webhook way, as it is (its code, its words, data from a closed list), or the usual mapping. */
function wakeWireError(e: unknown): ProtocolError {
  if (e instanceof WakeRefusal) return new ProtocolError(e.code, e.message, e.data);
  return wireError(e);
}

/**
 * `events/subscribe` with webhook delivery: a saved request, or the refresh of the caller's own. The audit
 * keeps the callback's origin, never its path, and never the secret.
 */
async function subscribeHandler(deps: EventsDeps, params: SubscribeParams, sctx: ServerContext): Promise<Record<string, unknown>> {
  const requestId = requestIdOf(sctx);
  const auditArgs = { name: params.name, arguments: params.arguments, origin: originOf(params.delivery.url), ttlMs: params.ttlMs ?? null };
  let ctx: AuthContext | undefined;
  let args: WakeArgs | HealthArgs | undefined;
  try {
    requireKnownEvent(params.name);
    ctx = await deps.resolveCtx(sctx);
    if (params.delivery.mode !== "webhook") throw new ProtocolError(CODES.unsupported, "events/subscribe serves webhook delivery only (poll with events/poll, push with events/stream)");
    args = argumentsOf(params.name, params.arguments);
    const a = await subscribe(ctx, { name: params.name, args, url: params.delivery.url, secret: params.delivery.secret, ttlMs: params.ttlMs, cursor: params.cursor });
    deps.audit({
      userId: ctx.userId,
      agentId: ctx.agentId,
      tool: "events_subscribe",
      sector: changesAuditSector({ sectors: args.sectors }),
      decision: "allow",
      outcome: "ok",
      args: { ...auditArgs, refresh: !a.created },
      requestId,
    });
    const out: Record<string, unknown> = { id: a.id, refreshBefore: a.refreshBefore, cursor: a.cursor, truncated: a.truncated };
    if (a.deliveryStatus) out.deliveryStatus = a.deliveryStatus;
    return out;
  } catch (e) {
    auditFailure(deps, "events_subscribe", ctx, e, auditArgs, args, requestId);
    throw wakeWireError(e);
  }
}

/** `events/unsubscribe`: the caller's own saved request only; it goes at once, with its secret. */
async function unsubscribeHandler(deps: EventsDeps, params: UnsubscribeParams, sctx: ServerContext): Promise<Record<string, unknown>> {
  const requestId = requestIdOf(sctx);
  const auditArgs = { name: params.name, arguments: params.arguments, origin: originOf(params.delivery.url) };
  let ctx: AuthContext | undefined;
  let args: WakeArgs | HealthArgs | undefined;
  try {
    requireKnownEvent(params.name);
    ctx = await deps.resolveCtx(sctx);
    args = argumentsOf(params.name, params.arguments);
    await unsubscribe(ctx, { name: params.name, args, url: params.delivery.url });
    deps.audit({
      userId: ctx.userId,
      agentId: ctx.agentId,
      tool: "events_unsubscribe",
      sector: changesAuditSector({ sectors: args.sectors }),
      decision: "allow",
      outcome: "ok",
      args: auditArgs,
      requestId,
    });
    return {};
  } catch (e) {
    auditFailure(deps, "events_unsubscribe", ctx, e, auditArgs, args, requestId);
    throw wakeWireError(e);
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
  if (reason === "removed") return { code: CODES.forbidden, message: REMOVED_MESSAGE };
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
    const placement = await placeStream(deps, opened, WAKE_EVENT_NAME, args, settled);
    const { key, early } = placement;
    const self = placement.hooks;
    entry = placement.entry;
    const placed = entry;
    let first: ChangesCount;
    try {
      first = await countChanges(opened, { cursor: params.cursor ?? null, sectors: args.sectors, kinds: args.kinds, object: args.object, where: args.where });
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
    // For the Console's list only (`listStreams`): when a check last found a match, and when a wake-up last went.
    let lastMatchAt: number | null = null;
    let lastWakeAt: number | null = null;
    const heartbeatMs = Math.min(Math.max(params.heartbeatMs ?? timing.heartbeatMaxMs, timing.heartbeatMinMs), timing.heartbeatMaxMs);
    const wakeKey = `${key}\u0000${JSON.stringify([a.sectors ?? "*", a.kinds ?? "*", a.intervalSeconds, ...(a.object ? [a.object, a.where ?? {}] : [])])}`;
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
    if (first.count > 0) lastMatchAt = Date.now();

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
    self.view = () => ({ lastMatchAt, lastWakeAt, wakeUps: events });

    /** What the key may see now: its grant re-read, and the sectors it named that are still granted. */
    const current = (): Promise<{ ctx: AuthContext; sectors: string[] | undefined }> => currentAccess(grant, ctx0, a.sectors);

    const send = (): void => {
      const groups = [...waiting.values()];
      const w: Wake = { ...summarizeGroups(groups), groups, more, from, cursor: probe, tooOld: [...tooOld].sort(), firstSeen };
      events++;
      write("notifications/events/event", { ...occurrence(a, w), cursor: probe });
      from = probe;
      clearWaiting();
      lastSentAt = Date.now();
      lastWakeAt = lastSentAt;
      noteWake(wakeKey, lastSentAt);
    };

    /** The burst rule: changes wait; send when spaced from the last wake-up and the burst has settled. */
    const burst = (now: number): void => {
      if (waitingSince === null) waitingSince = now;
      const intervalMs = a.intervalSeconds * timing.secondMs;
      const spaced = lastSentAt === null || now - lastSentAt >= intervalMs;
      const settled = now - lastNewAt >= timing.checkMs || now - waitingSince >= intervalMs;
      if (!spaced || !settled) return;
      // With a condition, the counts so far were taken at different moments of records that may have moved:
      // it is counted once more, from its position, at the moment it is sent, as a poll and a saved request
      // count (design note §18). Without one, the counts add up to the read.
      if (a.object) recountDue = true;
      else send();
    };
    let recountDue = false;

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
          c = await countChanges(ctx, { cursor: from, sectors, kinds: a.kinds, object: a.object, where: a.where, widen: true });
          if (done) return;
          clearWaiting();
          from = c.from;
        } else if (!regained && !(await changesRecordedAfter(ctx, { cursor: probe, sectors, object: a.object, where: a.where, widen: true }))) {
          // The cheap question first: nothing recorded past `probe` for this key's sectors, so no count.
          c = null;
          if (done) return;
          if (total() === 0) from = probe;
        } else {
          // What is new since the last check, and nothing else.
          c = await countChanges(ctx, { cursor: probe, sectors, kinds: a.kinds, object: a.object, where: a.where, widen: true });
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
          if (c.count > 0) lastNewAt = lastMatchAt = now;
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
        if (recountDue && !done) {
          recountDue = false;
          const r = await countChanges(ctx, { cursor: from, sectors, kinds: a.kinds, object: a.object, where: a.where, widen: true });
          if (done) return;
          clearWaiting();
          probe = r.cursor;
          if (r.status === "reset") {
            from = r.cursor;
            write("notifications/events/active", { cursor: probe, truncated: true, heartbeatMs });
          } else if (r.count === 0) {
            from = r.cursor; // nothing matches now: nothing is said, and the position moves past what was looked at
          } else {
            from = r.from;
            addGroups(r.groups);
            more = r.more;
            for (const s of r.too_old ?? []) tooOld.add(s);
            firstSeen = r.first_seen_at;
            send();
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

/**
 * `events/stream` for `connections.health`. The same registry, caps, ends, frames and audit as a changes stream;
 * what it looks at is the core read of health (`readHealth`) and its cheap question (`healthChangedAfter`).
 */
async function healthStream(deps: EventsDeps, params: StreamParams, sctx: ServerContext): Promise<Record<string, unknown>> {
  const requestId = requestIdOf(sctx);
  const meta = { [SUBSCRIPTION_ID_META_KEY]: sctx.mcpReq.id };
  const auditArgs = { name: params.name, arguments: params.arguments, cursor: params.cursor ?? null };
  const flow = deps.flowOf?.(sctx);
  let opened: AuthContext | undefined;
  let args: HealthArgs | undefined;
  let entry: StreamEntry | undefined;
  // Settles when this handler is done, whatever way it ends: every client of the pool it took is back.
  let resolveSettled!: () => void;
  const settled = new Promise<void>((r) => (resolveSettled = r));
  unsettled.add(settled);
  void settled.then(() => unsettled.delete(settled));
  try {
    // The arguments first, checked and bounded before anything else runs.
    args = parseHealthArguments(params.arguments);
    opened = await deps.resolveCtx(sctx);
    const placement = await placeStream(deps, opened, HEALTH_EVENT_NAME, args, settled);
    const { key, early, hooks } = placement;
    entry = placement.entry;
    const placed = entry;
    const a = args;
    // The first look. With a cursor: the cheap question, whose narrowed position is the one to keep, then the read
    // when there is something to tell. A start, or a position that cannot be continued, answers nothing and owes
    // the baseline, which is read now, so that it is the first wake-up after `active`.
    let pos: string;
    let truncated = false;
    let owed: HealthRead | null = null;
    try {
      if (params.cursor != null) {
        const look = await healthChangedAfter(opened, { cursor: params.cursor, sectors: a.sectors });
        pos = look.cursor;
        if (look.changed) owed = await readHealth(opened, { cursor: pos, sectors: a.sectors });
        if (owed?.reset) {
          truncated = true;
          pos = owed.cursor;
          owed = null;
        }
      } else {
        pos = (await readHealth(opened, { cursor: null, sectors: a.sectors })).cursor;
      }
      if (params.cursor == null || truncated) owed = await readHealth(opened, { cursor: pos, sectors: a.sectors });
    } catch (e) {
      streams.delete(placed);
      throw e;
    }

    // ── Held. From here on every path ends through `finish`, which removes the entry and every timer.
    const ctx0 = opened;
    const grant = opened.grant;
    let done = false;
    let resolveDone!: () => void;
    const ended = new Promise<void>((r) => (resolveDone = r));
    let chain: Promise<void> = Promise.resolve();
    let checkTimer: NodeJS.Timeout | undefined;
    let beatTimer: NodeJS.Timeout | undefined;
    const lifeTimer = setTimeout(() => finish("lifetime"), timing.lifetimeMs);
    lifeTimer.unref?.();
    let checking = false;
    let inflight: Promise<void> = Promise.resolve();
    let checkAgain = false;
    let events = 0;
    let failures = 0;
    let stalled = 0;
    // What waits: the wake-up the last look found (by its id), since when, and when what it lists last changed.
    let waitingId: string | null = null;
    let waitingSince: number | null = null;
    let lastNewAt = 0;
    let lastSentAt: number | null = null;
    let lastMatchAt: number | null = null;
    let lastWakeAt: number | null = null;
    const heartbeatMs = Math.min(Math.max(params.heartbeatMs ?? timing.heartbeatMaxMs, timing.heartbeatMinMs), timing.heartbeatMaxMs);
    const wakeKey = `${key}\u0000${JSON.stringify([HEALTH_EVENT_NAME, a.sectors ?? "*", a.intervalSeconds])}`;
    const recent = recentWakes.get(wakeKey);
    if (recent !== undefined && Date.now() - recent < a.intervalSeconds * timing.secondMs) lastSentAt = recent;
    // The cursor of the last frame written: a check that leaves `pos` elsewhere writes it at once (ADR 0047 decision 8).
    let told: string | null = null;

    const write = (method: string, p: Record<string, unknown>): void => {
      if (done) return;
      if (typeof p.cursor === "string") told = p.cursor;
      chain = chain
        .then(() => sctx.mcpReq.notify({ method, params: { ...p, _meta: meta } }))
        .catch(() => finish("client"));
      armBeat();
    };
    const armBeat = (): void => {
      if (beatTimer) clearTimeout(beatTimer);
      if (done) return;
      beatTimer = setTimeout(() => write("notifications/events/heartbeat", { cursor: pos }), heartbeatMs);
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
      if (reason === "stalled") flow?.cut();
      void Promise.all([chain, inflight]).then(() => resolveDone());
    };
    hooks.end = (r) => finish(r);
    hooks.recheck = () => {
      if (done) return;
      if (checking) {
        checkAgain = true;
        return;
      }
      schedule(0);
    };
    hooks.backedUp = () => flow?.backedUp() === true;
    hooks.view = () => ({ lastMatchAt, lastWakeAt, wakeUps: events });

    const clearWaiting = (): void => {
      waitingId = null;
      waitingSince = null;
    };
    /** Tell what one read lists: the wake-up is that read, and the position moves to the read's own. */
    const send = (read: HealthRead): void => {
      const ev = healthOccurrence(a, read);
      if (!ev) return;
      events++;
      write("notifications/events/event", { ...ev, cursor: read.cursor });
      pos = read.cursor;
      clearWaiting();
      lastSentAt = Date.now();
      lastWakeAt = lastSentAt;
      noteWake(wakeKey, lastSentAt);
    };
    /** The burst rule, on what a read lists: told when spaced from the last wake-up and the list has settled. */
    const consider = (read: HealthRead, now: number): void => {
      const id = healthEventIdOf(a, read);
      if (id !== waitingId) {
        waitingId = id;
        lastNewAt = now;
        lastMatchAt = now;
        waitingSince ??= now;
      }
      const intervalMs = a.intervalSeconds * timing.secondMs;
      const spaced = lastSentAt === null || now - lastSentAt >= intervalMs;
      const calm = now - lastNewAt >= timing.checkMs || now - (waitingSince ?? now) >= intervalMs;
      if (spaced && calm) send(read);
    };

    const check = async (): Promise<void> => {
      checkTimer = undefined;
      if (done) return;
      checking = true;
      try {
        stalled = flow?.backedUp() ? stalled + 1 : 0;
        if (stalled >= STALLED_CHECKS) {
          finish("stalled");
          return;
        }
        const { ctx, sectors } = await currentAccess(grant, ctx0, a.sectors);
        if (done) return;
        const now = Date.now();
        // A look: the position it hands back is the one to keep, also when there is nothing to tell.
        const look = await healthChangedAfter(ctx, { cursor: pos, sectors });
        if (done) return;
        pos = look.cursor;
        failures = 0;
        if (!look.changed) {
          clearWaiting();
        } else {
          const read = await readHealth(ctx, { cursor: pos, sectors });
          if (done) return;
          if (read.reset) {
            pos = read.cursor;
            clearWaiting();
            write("notifications/events/active", { cursor: pos, truncated: true, heartbeatMs });
          } else if (read.entries.length === 0) {
            pos = read.cursor; // nothing to tell (a baseline of sectors that all deliver): the position still moves
            clearWaiting();
          } else {
            consider(read, now);
          }
        }
      } catch (e) {
        if (done) return;
        if (e instanceof AccessDenied) {
          finish(endReasonOf(e), e.message);
          return;
        }
        if (e instanceof QueryValidationError || e instanceof ProtocolError) {
          finish("invalid", e.message);
          return;
        }
        failures++;
        if (failures >= MAX_CHECK_FAILURES) {
          finish("failing");
          return;
        }
        write("notifications/events/error", { error: { code: ProtocolErrorCode.InternalError, message: "Internal error" } });
      } finally {
        checking = false;
      }
      // A look that narrowed the position (or a read that moved it with nothing to tell) is written now, not at the
      // next heartbeat: a client that keeps the last frame's cursor keeps this one. The same text writes nothing.
      if (pos !== told) write("notifications/events/heartbeat", { cursor: pos });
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

    // What the position owes that lists nothing (a baseline of sectors that all deliver) moves it before `active`,
    // so that the first frame carries the position the stream keeps.
    if (owed && owed.entries.length === 0) {
      pos = owed.cursor;
      owed = null;
    }
    // The first frame: where the stream starts, and whether the position given could not be continued.
    write("notifications/events/active", { cursor: pos, truncated, heartbeatMs });
    if (owed && owed.entries.length > 0) {
      // What the position owes is told at once, unless the same key and arguments got a wake-up within the
      // interval (a client reconnecting in a loop): then the burst rule tells it.
      lastMatchAt = Date.now();
      if (lastSentAt === null) send(owed);
      else {
        waitingId = healthEventIdOf(a, owed);
        lastNewAt = waitingSince = Date.now();
      }
    }
    if (signal.aborted) finish("client");
    if (early.end) finish(early.end);
    schedule(early.recheck ? 0 : timing.checkMs);
    await ended;
    return { _meta: meta };
  } catch (e) {
    if (entry) streams.delete(entry);
    // Refused before the caller was resolved (its arguments): the caller is resolved for the audit line only.
    opened ??= await deps.resolveCtx(sctx).catch(() => undefined);
    auditFailure(deps, "events_stream", opened, e, { ...auditArgs, phase: "open" }, args, requestId);
    throw wireError(e);
  } finally {
    resolveSettled();
  }
}
