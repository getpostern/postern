// THE HEALTH WAKE-UP, what it means (ADR 0047): the arguments of `connections.health` and what one wake-up says.
// Owned by Postern, not by the MCP adapter: poll, push and the webhook way all build their wake-up here, from one
// read of the core (`readHealth`, src/core/health.ts), so a wake-up lists exactly what that read returns.
//
// One wake-up carries, for each connection, its id, its sector, its word and when Postern recorded the word, and the
// sectors it is the baseline for. Nothing else: no label, no account, no provider, no error text, no place of the
// order. The detail is read through describe_context, under the grant.

import { createHash } from "node:crypto";
import { HEALTH_WORDS } from "../core/health-word.js";
import { QueryValidationError } from "../core/query.js";
import { ALL_SECTORS } from "../auth/sectors.js"; // where it is defined: read when this module loads
import type { HealthRead } from "../core/health.js";
import { INTERVAL_SECONDS } from "./event.js";

export const HEALTH_EVENT_NAME = "connections.health";

/** The most sectors an argument list may hold; checked before anything walks it. */
const MAX_LIST = 16;

export interface HealthArgs {
  /** Absent: every sector the key is granted, at each look. */
  sectors?: string[];
  intervalSeconds: number;
}

const ARG_KEYS = new Set(["sectors", "intervalSeconds"]);

/** The arguments, checked. A named sector is checked against the grant by the read itself, in its own words. */
export function parseHealthArguments(raw: unknown): HealthArgs {
  if (raw === undefined || raw === null) return { intervalSeconds: INTERVAL_SECONDS.default };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new QueryValidationError("arguments must be an object");
  const a = raw as Record<string, unknown>;
  for (const k in a) {
    if (!Object.hasOwn(a, k)) continue;
    if (!ARG_KEYS.has(k)) throw new QueryValidationError(`unknown argument: ${k.slice(0, 40)} (allowed: sectors, intervalSeconds)`);
  }
  let intervalSeconds: number = INTERVAL_SECONDS.default;
  if (a.intervalSeconds !== undefined) {
    const n = a.intervalSeconds;
    if (typeof n !== "number" || !Number.isInteger(n) || n < INTERVAL_SECONDS.min || n > INTERVAL_SECONDS.max) {
      throw new QueryValidationError(`intervalSeconds must be an integer from ${INTERVAL_SECONDS.min} to ${INTERVAL_SECONDS.max}`);
    }
    intervalSeconds = n;
  }
  if (a.sectors === undefined) return { intervalSeconds };
  const v = a.sectors;
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_LIST) {
    throw new QueryValidationError(`sectors must be a non-empty array of at most ${MAX_LIST} names (omit it for all)`);
  }
  if (!v.every((x) => typeof x === "string" && x.length <= 64)) throw new QueryValidationError("sectors takes names");
  return { sectors: [...new Set(v as string[])].sort(), intervalSeconds };
}

/** The published JSON Schema of the arguments. */
export const HEALTH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    sectors: { type: "array", items: { type: "string", enum: [...ALL_SECTORS] }, minItems: 1 },
    intervalSeconds: { type: "integer", minimum: INTERVAL_SECONDS.min, maximum: INTERVAL_SECONDS.max },
  },
  additionalProperties: false,
} as const;

/** The published JSON Schema of `data`: exactly what a health wake-up carries, and nothing else. */
export const HEALTH_PAYLOAD_SCHEMA = {
  type: "object",
  properties: {
    connections: {
      type: "array",
      items: {
        type: "object",
        properties: {
          connection_id: { type: "string" },
          sector: { type: "string", enum: [...ALL_SECTORS] },
          word: { type: "string", enum: [...HEALTH_WORDS] },
          at: { type: "string" },
        },
        required: ["connection_id", "sector", "word", "at"],
        additionalProperties: false,
      },
    },
    baseline: { type: "array", items: { type: "string", enum: [...ALL_SECTORS] } },
  },
  required: ["connections", "baseline"],
  additionalProperties: false,
} as const;

/** `data`, exactly as published. */
export function healthPayload(read: HealthRead): Record<string, unknown> {
  return {
    connections: read.entries.map((e) => ({ connection_id: e.connection_id, sector: e.sector, word: e.word, at: e.at })),
    baseline: [...read.baseline],
  };
}

/**
 * Stable for one answer (a replay of the same entries has the same id), and it tells nothing: a one-way digest of
 * the event's name, the arguments' sectors and the caller's own entries (id, word, time). Never a place of the
 * order, which counts every user's changes: an entry does not carry one.
 */
export function healthEventIdOf(args: HealthArgs, read: HealthRead): string {
  const entries = read.entries
    .map((e) => [e.connection_id, e.word, e.at])
    .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
  const digest = createHash("sha256")
    .update(JSON.stringify([HEALTH_EVENT_NAME, args.sectors ?? "*", [...read.baseline].sort(), entries]))
    .digest("base64url");
  return `hl_${digest.slice(0, 22)}`;
}

/**
 * One wake-up from one read, or null when the read lists no connection: a wake-up never lists none (a baseline
 * with nothing that is not delivering says nothing, and its position still moves). Its `timestamp` is the earliest
 * time it lists.
 */
export function healthOccurrence(args: HealthArgs, read: HealthRead): { eventId: string; name: string; timestamp: string; data: Record<string, unknown> } | null {
  if (read.entries.length === 0) return null;
  const timestamp = read.entries.map((e) => e.at).sort()[0];
  return { eventId: healthEventIdOf(args, read), name: HEALTH_EVENT_NAME, timestamp, data: healthPayload(read) };
}
