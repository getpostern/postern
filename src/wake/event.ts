// THE WAKE-UP, what it means (ADR 0046): the event type's arguments and what one wake-up says. Owned by
// Postern, not by the MCP adapter: poll, push and the webhook way (src/wake/) all tell the same wake-up.

import { createHash } from "node:crypto";
import { AccessDenied, type AuthContext } from "../auth/index.js";
import { canonicalWhere, summarizeGroups, WHERE_BOUNDS, type ChangesCount, type ChangesGroup } from "../core/changes.js";
import { QueryValidationError } from "../core/query.js";
import { REGISTRY } from "../core/schema.js";

export const WAKE_EVENT_NAME = "changes.matched";

/** `intervalSeconds`: at most one wake-up per this many seconds for one request. */
export const INTERVAL_SECONDS = { min: 10, max: 86_400, default: 60 } as const;
/** The most entries an argument list may hold; checked before anything walks it. */
const MAX_LIST = 16;

// ── Arguments ──────────────────────────────────────────────────────────────────────────────────────

export interface WakeArgs {
  sectors?: string[];
  kinds?: string[];
  intervalSeconds: number;
  /** A condition on values (design note §15): one REGISTRY key; its sector is then the one sector. */
  object?: string;
  /** With `object`: `where` in query's grammar, keys sorted. */
  where?: Record<string, unknown>;
}

const ARG_KEYS = new Set(["sectors", "kinds", "intervalSeconds", "object", "where"]);

/**
 * The subscription arguments, checked. Lists are bounded before anything walks them. A named sector is
 * checked against the grant by the count itself, as the read checks it (unknown or not granted: refused).
 */
export function parseArguments(raw: unknown): WakeArgs {
  if (raw === undefined || raw === null) return { intervalSeconds: INTERVAL_SECONDS.default };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new QueryValidationError("arguments must be an object");
  const a = raw as Record<string, unknown>;
  for (const k in a) {
    if (!Object.hasOwn(a, k)) continue;
    if (!ARG_KEYS.has(k)) throw new QueryValidationError(`unknown argument: ${k.slice(0, 40)} (allowed: sectors, kinds, intervalSeconds, object, where)`);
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
  let sectors = strings("sectors", a.sectors);
  // A condition: its shape and bounds here; query's own validator and the grant are applied by the count,
  // before anything is saved or opened. Its object's sector is the request's one sector.
  if (a.where !== undefined && a.object === undefined) throw new QueryValidationError("where needs object: the REGISTRY key whose records it is about (such as finance.transaction)");
  if (a.object === undefined) return { sectors, kinds: strings("kinds", a.kinds), intervalSeconds };
  if (typeof a.object !== "string" || !Object.hasOwn(REGISTRY, a.object)) throw new QueryValidationError("object takes one REGISTRY key (such as finance.transaction)");
  const sector = a.object.split(".")[0];
  if (sectors && !sectors.includes(sector)) throw new QueryValidationError(`object ${a.object} is not in the sectors named (${sectors.join(", ")})`);
  sectors = [sector];
  let where: Record<string, unknown> | undefined;
  if (a.where !== undefined) {
    if (a.where === null || typeof a.where !== "object" || Array.isArray(a.where)) throw new QueryValidationError("where must be an object of fields, as query takes it");
    if (JSON.stringify(a.where).length > WHERE_BOUNDS.jsonChars) throw new QueryValidationError(`where may be at most ${WHERE_BOUNDS.jsonChars} characters of JSON`);
    where = canonicalWhere(a.where as Record<string, unknown>);
  }
  return { sectors, kinds: strings("kinds", a.kinds), intervalSeconds, object: a.object, ...(where ? { where } : {}) };
}

/**
 * The sectors a stream named that are still granted. Its arguments are fixed for its life, so after its
 * open, losing one of several named sectors narrows it (ADR 0046 decision 4), as a cursor of the read is
 * narrowed; losing the last ends it. At the open every named sector must be granted: the count refuses one
 * that is not, before any SQL.
 */
export function stillGranted(ctx: AuthContext, named: string[] | undefined): string[] | undefined {
  if (!named) return undefined;
  const left = named.filter((s) => ctx.grantedSectors.has(s));
  if (left.length === 0) throw new AccessDenied(named[0], undefined, "none of the sectors this stream named is granted any more");
  return left;
}

// ── The wake-up ────────────────────────────────────────────────────────────────────────────────────

/**
 * What one wake-up says: figures, the two cursors (sealed text), the sectors whose history was lost, and the
 * groups it counts (with their first and last change ids, for its `eventId`).
 */
export interface Wake {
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

export function wakeOf(c: ChangesCount): Wake {
  return { ...summarizeGroups(c.groups), groups: c.groups, more: c.more, from: c.from, cursor: c.cursor, tooOld: c.too_old ?? [], firstSeen: c.first_seen_at };
}

/** `data`, exactly as published. Only for a count above zero. */
export function payload(w: Wake): Record<string, unknown> {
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
 * Stable for one range (a replay of the same range gives the same id), and it tells nothing: a one-way
 * digest of the event's name, the request's arguments (sectors and kinds) and of what the wake-up counts,
 * group by group (its sector, record type and kind, how many, and the change ids of its first and last
 * change). The request itself (its id, its callback) is not in it: two requests of one key with the same
 * arguments and the same range get the same id. They differ only in their callback (otherwise they are one
 * request), so they reach different receivers, and a receiver sees each range once. A cursor cannot serve: it is sealed
 * afresh at every answer, so one position never gives the same text twice. Change ids are random, and the
 * read gives the same caller these same ids, so the digest carries no counter of the database.
 */
export function eventIdOf(args: WakeArgs, w: Wake): string {
  const groups = [...w.groups]
    .filter((g) => g.n > 0)
    .map((g) => [g.sector, g.object ?? "", g.kind, g.n, g.first, g.last])
    .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
  const digest = createHash("sha256")
    .update(JSON.stringify([WAKE_EVENT_NAME, args.sectors ?? "*", args.kinds ?? "*", ...(args.object ? [args.object, args.where ?? {}] : []), groups]))
    .digest("base64url");
  return `wk_${digest.slice(0, 22)}`;
}

export function occurrence(args: WakeArgs, w: Wake): { eventId: string; name: string; timestamp: string; data: Record<string, unknown> } {
  return { eventId: eventIdOf(args, w), name: WAKE_EVENT_NAME, timestamp: w.firstSeen ?? new Date().toISOString(), data: payload(w) };
}
