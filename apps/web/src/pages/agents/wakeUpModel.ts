// The Wake-ups section's pure logic: what a saved request asks for, how its delivery is going, and the
// words the section says. Kept out of the component so every state is testable without a DOM.
//
// Every value comes from `GET /api/wake-ups` (src/rest/wake-routes.ts). Nothing here is invented: a time
// the gateway did not send is "none yet", an argument this Console does not know is printed as it is.

import { ago } from "../../api/format";
import { isSector, type Sector, type WakeFailureCategory, type WakeNotAllowed, type WakeUpRefusedAttempt, type WakeUpRequest, type WakeUpStream } from "../../api/types";

/** The arguments this Console reads in words. Any other key is shown as it is stored (`otherArguments`). */
const KNOWN = new Set(["sectors", "kinds", "intervalSeconds", "object", "where"]);
/** A request or stream about the health of connections (ADR 0047) asks for its sectors and its interval only. */
const KNOWN_HEALTH = new Set(["sectors", "intervalSeconds"]);

/** The event a request or a stream asks for; a gateway that does not say is one of changes. */
export const HEALTH_EVENT = "connections.health";
export const isHealth = (x: { name?: string }): boolean => x.name === HEALTH_EVENT;
/** What a health request or stream asks to be told about, first in its row. */
export const HEALTH_ASKS = "the health of its connections";

/**
 * "How wake-ups work" — the section's ONE fold (a-console-that-says-less, cut list 4.4). The section used to
 * print about 330 words of help before and after its list, on both agent pages; the list now comes first and
 * the mechanism folds here, closed on load. Each sentence is true for every request the list can show:
 *   - a wake-up carries counts and a position, never the content (the section gloss says "never the content");
 *   - the agent then reads with its own key, under the grant you gave it;
 *   - a change is only seen when a source syncs, and told at the agent's interval, 10 s to a day
 *     (src/wake/event.ts INTERVAL_SECONDS): nothing here is real time (ADR 0046);
 *   - a callback that fails is tried again later (src/wake/queue.ts), so a failing address delays it too —
 *     docs/SETUP.md §6 does not say so yet, so this fold must;
 *   - a health wake-up names the connection and one of six words, and never the source's name, the account
 *     or the error (ADR 0047): that sentence is kept word for word.
 * At most 60 words, no sentence over 14 (the cut list's rules 2 and 4). What moved out of the old help lives in
 * docs/SETUP.md §6 ("Postern tells; it does not act", the full list of what a wake-up says, pause and resume),
 * and how each request is delivered is its own row ("Delivered by": an origin, or a stream it holds open).
 */
export const HOW_WAKE_UPS_WORK =
  "A wake-up carries counts and a position. The agent reads the changes with its key, only what you allow. Wake-ups go after a sync, at the agent’s pace: 10 s to a day. A failing address is retried later. A health wake-up names the connection and one state word. It never carries the source’s name, the account or the error.";

/**
 * What the list of streams can know, said beside it (design note §19). A stream lives in the memory of the ONE
 * Postern process that holds it, and this Console talks to one process: the list must never claim to be all.
 * The claim stays on the line; which streams are missing, and how they end, fold under it (`STREAMS_WHY`).
 */
export const STREAMS_SCOPE = "Lists only streams this gateway process holds.";

/**
 * The streams the list cannot show, and how each ends. A keyed stream is checked every 5 s, so revoking its key
 * ends it within 5 s wherever it is held (src/mcp/events.ts); a stdio stream has no key, and its lifetime is an
 * hour (`DEFAULT_TIMING.lifetimeMs`). docs/SETUP.md §6 says the rest but not yet "after an hour".
 */
export const STREAMS_WHY =
  "Streams another process holds are not listed: stdio ones, or a second server’s. Revoking a key ends that key’s streams within 5 s. A stdio stream has no key. It ends when the agent closes it, its process stops, or after an hour.";

/**
 * Ending a stream, for the confirm. The agent can open another, as it can ask again after a removal, so the
 * confirm says how to stop it for good: over stdio there is no key, so only closing the agent does.
 */
export function endStreamBlast(s: Pick<WakeUpStream, "via">): string {
  return s.via === "local"
    ? "It ends now; the agent is told why and can open another. To stop it for good, close the agent."
    : "It ends now; the agent is told why and can open another. To stop it for good, revoke its key or take the sector away.";
}
/** The toast after an End. The confirm just said the agent can open another, so this does not say it again. */
export const endedToast = (agentId: string): string => `Ended ${agentId}’s stream.`;

/** How a stream reaches its agent: held open by it, through its key, a sign-in, or stdio (no key). */
export function streamDeliveryWords(s: Pick<WakeUpStream, "via">): string {
  return s.via === "local" ? "over stdio, as the operator · no key" : s.via === "sign-in" ? "through a sign-in" : "through its key";
}
export function streamWakeWords(s: WakeUpStream, now: Date = new Date()): string {
  return s.lastWakeAt ? `woken ${ago(s.lastWakeAt, now)}` : "no wake-up sent yet";
}
export function streamMatchWords(s: WakeUpStream, now: Date = new Date()): string {
  return s.lastMatchAt ? `matched ${ago(s.lastMatchAt, now)}` : "no match yet";
}
export function streamTimesWords(s: WakeUpStream, now: Date = new Date()): [string, string] {
  return [`opened ${ago(s.openedAt, now)}`, `ends ${ago(s.endsAt, now)} at the latest`];
}

/**
 * The empty list, for the whole gate and for one agent. Scoped to what the list can see: every saved request is
 * listed, but only the streams of this gateway process are (`STREAMS_SCOPE`), so "no agent has asked" would be
 * false while a stdio agent, or a second server, holds a stream.
 */
export const NO_WAKE_UPS = "No agent has a saved wake-up request or a stream in this gateway process.";
export const noWakeUpsFor = (agentId: string): string => `${agentId} has no saved wake-up request and no stream in this gateway process.`;

/**
 * The words of a removal, for the confirm. Postern TRIES to tell: an address may not answer. Removing does not stop
 * the agent asking again, so the confirm says what does: the same two ends as an End's confirm (ADR 0046).
 */
export const REMOVE_BLAST =
  "It ends now; a waiting wake-up is not sent. Your gate tries to tell the agent, then deletes its secrets. The agent can ask again. To stop it for good, revoke its key or take the sector away.";
/** The toast after a removal. It claims nothing about the agent hearing: the confirm said the gate only tries. */
export function removedToast(agentId: string): string {
  return `Removed. ${agentId} gets no more wake-ups from this request.`;
}
/**
 * What Pause and Resume do, said under the list where the person decides (fix round F3), not only in the
 * toast after the act. Pause keeps the request: its position and its lifetime stay (src/wake/console.ts
 * `pauseWakeUp`). Resume tells what matched meanwhile; a source-health request is told each connection
 * whose word changed meanwhile (src/wake/matcher.ts). The toasts below say the same once it is done.
 */
export const PAUSE_RESUME = "Pause keeps the request. Resume tells the agent what matched meanwhile, or the health changes it missed.";

/** A resume says what happens next: a suspended request stays suspended until its agent renews it. */
export function resumedToast(r: Pick<WakeUpRequest, "agentId" | "suspended" | "name">): string {
  if (r.suspended) return `Resumed. It stays suspended until ${r.agentId} renews it.`;
  return isHealth(r) ? `Resumed. ${r.agentId} is told the health changes it missed.` : `Resumed. ${r.agentId} is told what matched while paused.`;
}

/** The sectors line: the granted-sector chips the page already draws, or the words for "all of them". */
export function sectorsOf(args: Record<string, unknown>): { all: true } | { all: false; sectors: Sector[]; other: string[] } {
  const s = args.sectors;
  if (!Array.isArray(s) || s.length === 0) return { all: true };
  const names = s.map((x) => String(x));
  return { all: false, sectors: names.filter(isSector), other: names.filter((x) => !isSector(x)) };
}

/** "every 10 s at most" — the interval the agent chose, in the units a person reads. */
export function intervalWords(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const s = Math.round(seconds);
  const unit =
    s % 86_400 === 0 ? `${s / 86_400} ${s === 86_400 ? "day" : "days"}` : s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`;
  return `every ${unit} at most`;
}

/** The kinds of change, as the agent named them; none named is every kind. */
export function kindsWords(kinds: unknown): string {
  if (!Array.isArray(kinds) || kinds.length === 0) return "every kind of change";
  return kinds.map((k) => String(k)).join(", ");
}

/** A stored value, as it is: text stays text, anything else is its JSON. Never throws. */
export function asStored(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    const t = JSON.stringify(v);
    return t === undefined ? String(v) : t;
  } catch {
    return String(v);
  }
}

/** A value inside a condition: text in quotes, so where it starts and ends is plain; anything else as stored. */
function valueWords(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  return asStored(v);
}

/** One operator of `query`'s grammar in words (`src/core/query.ts`); an operator it does not know, as it is. */
function operatorWords(op: string, v: unknown): string {
  switch (op) {
    case "eq":
      return v === null ? "is empty" : `is ${valueWords(v)}`;
    case "neq":
      return v === null ? "is not empty" : `is not ${valueWords(v)}`;
    case "gt":
      return `is above ${valueWords(v)}`;
    case "gte":
      return `is at least ${valueWords(v)}`;
    case "lt":
      return `is below ${valueWords(v)}`;
    case "lte":
      return `is at most ${valueWords(v)}`;
    case "in":
      return `is one of ${valueWords(v)}`;
    case "contains":
      return `contains ${valueWords(v)}`;
    default:
      return `${op} ${valueWords(v)}`;
  }
}

/** A `where` in words: each field with each of its conditions, joined by "and". Never throws. */
function whereWords(where: unknown): string {
  if (where === null || typeof where !== "object" || Array.isArray(where)) return asStored(where);
  const parts: string[] = [];
  for (const [field, cond] of Object.entries(where as Record<string, unknown>)) {
    if (cond === null) parts.push(`${field} is empty`);
    else if (typeof cond === "object" && !Array.isArray(cond)) {
      const ops = Object.entries(cond as Record<string, unknown>);
      if (ops.length === 0) parts.push(`${field} ${asStored(cond)}`);
      for (const [op, v] of ops) parts.push(`${field} ${operatorWords(op, v)}`);
    } else if (Array.isArray(cond)) parts.push(`${field} ${asStored(cond)}`);
    else parts.push(`${field} is ${valueWords(cond)}`);
  }
  return parts.length > 0 ? parts.join(" and ") : asStored(where);
}

/**
 * A condition on values (`object` and `where`, the shape the next step stores), in words: "mail where
 * from_address is \"…\"". Only the record type, or only the condition, says just that. null: no condition.
 */
export function conditionWords(args: Record<string, unknown>): string | null {
  const hasObject = args.object !== undefined && args.object !== null;
  const hasWhere = args.where !== undefined && args.where !== null;
  if (hasObject && hasWhere) return `${asStored(args.object)} where ${whereWords(args.where)}`;
  if (hasObject) return `every ${asStored(args.object)} record`;
  if (hasWhere) return `where ${whereWords(args.where)}`;
  return null;
}

/**
 * The lines under the sectors: the kinds and the interval, then a condition in words (`object`, `where`),
 * then every other key exactly as it is stored.
 */
export function detailLines(args: Record<string, unknown>, name?: string): string[] {
  const out: string[] = [];
  if (name === HEALTH_EVENT) {
    // No kinds and no condition: a health request asks for its sectors (drawn above) and its interval.
    const interval = intervalWords(args.intervalSeconds);
    if (interval) out.push(interval);
    else if (args.intervalSeconds !== undefined) out.push(`intervalSeconds: ${asStored(args.intervalSeconds)}`);
    for (const [k, v] of Object.entries(args)) if (!KNOWN_HEALTH.has(k)) out.push(`${k}: ${asStored(v)}`);
    return out;
  }
  const interval = intervalWords(args.intervalSeconds);
  out.push(interval ? `${kindsWords(args.kinds)} · ${interval}` : kindsWords(args.kinds));
  if (args.intervalSeconds !== undefined && interval === null) out.push(`intervalSeconds: ${asStored(args.intervalSeconds)}`);
  const condition = conditionWords(args);
  if (condition !== null) out.push(condition);
  for (const [k, v] of Object.entries(args)) if (!KNOWN.has(k)) out.push(`${k}: ${asStored(v)}`);
  return out;
}

/** A delivery failure in plain words. The category is the extension's own; nothing more is known. */
export const FAILURE_WORDS: Record<WakeFailureCategory, string> = {
  connection_refused: "the address refused the connection",
  timeout: "the address did not answer in time",
  tls_error: "its certificate was not accepted",
  http_4xx: "the receiver refused the call (4xx)",
  http_5xx: "the receiver failed (5xx)",
  challenge_failed: "the address did not confirm",
};

/** Why the gate's own address rules refused the calls, and what the person can do. The agent is never told. */
export const NOT_ALLOWED_WORDS: Record<WakeNotAllowed, { why: string; act: string }> = {
  not_listed: { why: "its address is private and not on your list", act: "list its origin in Settings to allow it" },
  never: { why: "Postern never calls its address", act: "the agent must give another address" },
};

export type WakeState = "delivering" | "failing" | "not_allowed" | "suspended" | "paused";

/**
 * An agent asked to be told at an address the gate's rules refused, and nothing was saved: the person's only sign
 * of it. One line: who, where and when, why, and what helps. The agent itself is only told "could not be verified".
 */
export function refusedAttemptWords(a: WakeUpRefusedAttempt, now: Date = new Date()): string {
  const asked = `${a.agentId} asked to be told at ${a.origin}, ${ago(a.at, now)}.`;
  if (a.refused === "never") return `${asked} Postern never calls that address. The agent must give another one.`;
  if (a.listedNow) return `${asked} It is on your list now: the agent can ask again.`;
  return `${asked} Its address is private and not on your list. To allow it, list it in Settings.`;
}

/**
 * Paused is the person's own act and comes first; then calls the gate's own rules refuse, suspended or not, because
 * only the person or the agent can change that, and the line must say which (a renewal cannot pass a refusal by
 * rule; listing the origin lifts the suspension at once); then a suspension; then failing calls.
 */
export function stateOf(r: WakeUpRequest): WakeState {
  if (r.pausedAt !== null) return "paused";
  if (r.failing?.notAllowed) return "not_allowed";
  if (r.suspended) return "suspended";
  if (r.failing !== null) return "failing";
  return "delivering";
}

/**
 * The word for a state that needs the person's eye, and only for those. A healthy request has NO word: it shows
 * its last delivery time in the Last column, and nothing else (the cut list's ruling under its section 3, the
 * freshness grammar's hard ban 2). A healthy word is a claim about now that the list, read every few seconds,
 * cannot back; a time says only what happened, and that is all the list knows.
 */
export const STATE_WORD: Record<Exclude<WakeState, "delivering">, string> = {
  failing: "Failing",
  not_allowed: "Not allowed",
  suspended: "Suspended",
  paused: "Paused",
};

/** The line under the state word: why, and since when. A healthy request has neither word nor line: null. */
export function stateDetail(r: WakeUpRequest, now: Date = new Date()): string | null {
  const refused = r.failing?.notAllowed ? NOT_ALLOWED_WORDS[r.failing.notAllowed] : null;
  const failure = refused ? refused.why : r.failing?.category ? FAILURE_WORDS[r.failing.category] : "its calls fail";
  switch (stateOf(r)) {
    case "paused":
      if (refused) return `by you, ${ago(r.pausedAt, now)} · also not allowed: ${refused.act}`;
      return `by you, ${ago(r.pausedAt, now)}${r.suspended ? " · also suspended" : ""}`;
    case "suspended":
      return `${failure}, since ${ago(r.failing?.since ?? null, now)} · until the agent renews it`;
    case "not_allowed":
      return `${failure}, since ${ago(r.failing?.since ?? null, now)} · ${refused?.act ?? ""}`;
    case "failing":
      return `${failure}, since ${ago(r.failing?.since ?? null, now)} · tried again later`;
    case "delivering":
      return null;
  }
}

/** Less than this left and the end is said in ink: the request ends soon unless the agent renews it. */
export const ENDS_SOON_MS = 86_400_000;

export function endsWords(r: WakeUpRequest, now: Date = new Date()): { text: string; soon: boolean } {
  const left = Date.parse(r.expiresAt) - now.getTime();
  return { text: `ends ${ago(r.expiresAt, now)} unless renewed`, soon: Number.isFinite(left) && left < ENDS_SOON_MS };
}

/** The last match and the last accepted wake-up, or that none has happened yet. */
export function lastMatchWords(r: WakeUpRequest, now: Date = new Date()): string {
  return r.lastMatchAt ? `matched ${ago(r.lastMatchAt, now)}` : "no match yet";
}
export function lastDeliveryWords(r: WakeUpRequest, now: Date = new Date()): string {
  return r.lastDeliveryAt ? `delivered ${ago(r.lastDeliveryAt, now)}` : "nothing delivered yet";
}

/**
 * How it was saved, under its origin: only a sign-in is worth a line. "a call to this origin" said what the column
 * head ("Delivered by") and the origin above it already say. null: saved with the agent's key, nothing to add.
 */
export function deliveryWords(r: WakeUpRequest): string | null {
  return r.via === "sign-in" ? "saved through a sign-in" : null;
}
