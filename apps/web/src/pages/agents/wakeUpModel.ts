// The Wake-ups section's pure logic: what a saved request asks for, how its delivery is going, and the
// words the section says. Kept out of the component so every state is testable without a DOM.
//
// Every value comes from `GET /api/wake-ups` (src/rest/wake-routes.ts). Nothing here is invented: a time
// the gateway did not send is "none yet", an argument this Console does not know is printed as it is.

import { ago } from "../../api/format";
import { isSector, type Sector, type WakeFailureCategory, type WakeUpRequest, type WakeUpStream } from "../../api/types";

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
 * The help text above the list. Addressed to "you", plain and short, and true: a wake-up carries counts and a
 * position, never your data; the gate tells and does not act; nothing is real time.
 */
export const WAKE_UPS_HELP = [
  "An agent can ask your gate to tell it when something it reads has changed. Your gate then calls an address the agent named, or tells it on a stream the agent holds open.",
  "A wake-up says how many changes there are, of which kinds, in which sectors and record types, and when, with a position to read from. It never carries their content. The agent reads the changes with its own key, and sees only what you allow. Your gate tells; it does not act.",
  "Your gate sees a change when it syncs a source, then tells at the pace the agent chose, from every ten seconds to once a day, and later while the agent’s address fails. It is not real time.",
  "An agent can also ask to be told when one of your sources stops delivering, needs you, or delivers again. That wake-up names the connection and one word for its state. It never carries the source’s name, the account or the error.",
] as const;

/** What the two actions do, said once under the list. */
export const WAKE_UPS_ACTIONS_NOTE =
  "Pause stops the calls and keeps the request. When you resume, the agent is told about what matched in the meantime, at the pace it chose (about the health of its connections: each connection whose word changed, once, with its word now); a suspended request stays suspended until the agent renews it. Remove ends the request now, and your gate tries to tell the agent that it ended. End closes a stream and tells the agent why. An agent can ask again: to stop it for good, revoke its key or take the sector away.";

/**
 * What the list of streams can know, said beside it (design note §19). A stream lives in the memory of the ONE
 * Postern process that holds it, and this Console talks to one process: the list must never claim to be all.
 */
export const STREAMS_SCOPE =
  "Open streams are shown only when this gateway process holds them. A stream that another Postern process holds is not shown here: one an agent started over stdio, or one held by a second server. Revoking the agent’s key ends such a stream within five seconds. A stream over stdio has no key: it ends when the agent closes it, when that process stops, or after an hour.";

/** Ending a stream, for the confirm and the toast. The agent can open another, as it can ask again after a removal. */
export function endStreamBlast(s: Pick<WakeUpStream, "via">): string {
  return s.via === "local"
    ? "The stream ends now, and the agent is told why. It can open a new one: over stdio there is no key to revoke, so close the agent to stop it for good."
    : "The stream ends now, and the agent is told why. It can open a new one: to stop it for good, revoke its key or take the sector away.";
}
export const endedToast = (agentId: string): string => `Ended. ${agentId}’s stream is closed; the agent can open a new one.`;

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
  return [`opened ${ago(s.openedAt, now)}`, `ends ${ago(s.endsAt, now)} at the latest; the agent may open it again`];
}

/** The empty list, for the whole gate and for one agent. */
export const NO_WAKE_UPS = "No agent has asked to be told about a change or about a source’s health.";
export const noWakeUpsFor = (agentId: string): string => `${agentId} has not asked to be told about a change or about a source’s health.`;

/** The words of a removal, for the confirm and the toasts. Postern TRIES to tell: an address may not answer. */
export const REMOVE_BLAST =
  "The request ends now, and a wake-up that waits is not sent. Your gate tries to tell the agent’s address that it ended, and deletes its secrets once that is done. The agent can ask again.";
export function removedToast(agentId: string): string {
  return `Removed. ${agentId} gets no more wake-ups from this request; your gate tries to tell it that the request ended.`;
}
/** A resume says what happens next: a suspended request stays suspended until its agent renews it. */
export function resumedToast(r: Pick<WakeUpRequest, "agentId" | "suspended" | "name">): string {
  if (r.suspended) return `Resumed. It stays suspended until ${r.agentId} renews it.`;
  return isHealth(r)
    ? `Resumed. ${r.agentId} is told, once for each connection, the health that changed while it was paused.`
    : `Resumed. ${r.agentId} is told about what matched while it was paused.`;
}

/** The sectors line: the granted-sector chips the page already draws, or the words for "all of them". */
export function sectorsOf(args: Record<string, unknown>): { all: true } | { all: false; sectors: Sector[]; other: string[] } {
  const s = args.sectors;
  if (!Array.isArray(s) || s.length === 0) return { all: true };
  const names = s.map((x) => String(x));
  return { all: false, sectors: names.filter(isSector), other: names.filter((x) => !isSector(x)) };
}

/** "at most one wake-up every 10 s" — the interval the agent chose, in the units a person reads. */
export function intervalWords(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const s = Math.round(seconds);
  const unit =
    s % 86_400 === 0 ? `${s / 86_400} ${s === 86_400 ? "day" : "days"}` : s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`;
  return `at most one wake-up every ${unit}`;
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

export type WakeState = "delivering" | "failing" | "suspended" | "paused";

/** Paused is the person's own act and comes first; then a suspension; then failing calls. */
export function stateOf(r: WakeUpRequest): WakeState {
  if (r.pausedAt !== null) return "paused";
  if (r.suspended) return "suspended";
  if (r.failing !== null) return "failing";
  return "delivering";
}

export const STATE_WORD: Record<WakeState, string> = {
  delivering: "Delivering",
  failing: "Failing",
  suspended: "Suspended",
  paused: "Paused",
};

/** The line under the state word: why, and since when. */
export function stateDetail(r: WakeUpRequest, now: Date = new Date()): string {
  const failure = r.failing?.category ? FAILURE_WORDS[r.failing.category] : "its calls fail";
  switch (stateOf(r)) {
    case "paused":
      return `by you, ${ago(r.pausedAt, now)}${r.suspended ? " · also suspended" : ""}`;
    case "suspended":
      return `${failure}, since ${ago(r.failing?.since ?? null, now)} · it resumes when the agent renews it`;
    case "failing":
      return `${failure}, since ${ago(r.failing?.since ?? null, now)} · tried again later`;
    case "delivering":
      return r.lastDeliveryAt ? "calls are accepted" : "no wake-up sent yet";
  }
}

/** Less than this left and the end is said in ink: the request ends soon unless the agent renews it. */
export const ENDS_SOON_MS = 86_400_000;

export function endsWords(r: WakeUpRequest, now: Date = new Date()): { text: string; soon: boolean } {
  const left = Date.parse(r.expiresAt) - now.getTime();
  return { text: `ends ${ago(r.expiresAt, now)} unless the agent renews it`, soon: Number.isFinite(left) && left < ENDS_SOON_MS };
}

/** The last match and the last accepted wake-up, or that none has happened yet. */
export function lastMatchWords(r: WakeUpRequest, now: Date = new Date()): string {
  return r.lastMatchAt ? `matched ${ago(r.lastMatchAt, now)}` : "no match yet";
}
export function lastDeliveryWords(r: WakeUpRequest, now: Date = new Date()): string {
  return r.lastDeliveryAt ? `delivered ${ago(r.lastDeliveryAt, now)}` : "nothing delivered yet";
}

/** How it is delivered: a call to the origin (never the path), saved with a key or through a sign-in. */
export function deliveryWords(r: WakeUpRequest): string {
  return r.via === "sign-in" ? "a call to this origin · saved through a sign-in" : "a call to this origin";
}
