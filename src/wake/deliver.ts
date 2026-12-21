// One signed POST to a saved request's callback: the verification challenge, a wake-up, or `terminated`.
// Every one takes the same hardened path (src/wake/sender.ts), with a call slot for its origin.

import { listedOrigins } from "./settings.js";
import { post, takeSlot, type Outcome } from "./sender.js";
import { signature } from "./sign.js";
import { parseCallbackUrl } from "./url.js";

let clock = (): number => Date.now();
/** Test seam: the clock of `webhook-timestamp` (null: the real one). A receiver drops a time far from its own. */
export function __setWakeClockForTests(f: (() => number) | null): void {
  clock = f ?? (() => Date.now());
}

/** The extension's header that names the subscription on every delivery. */
export const SUBSCRIPTION_HEADER = "x-mcp-subscription-id";

/**
 * POST `body` to `url`, signed with each of `keys` (the current secret and, during a rotation's grace, the
 * one before it). "busy": no call slot for the origin now (the caller tries again later; not an attempt).
 */
export async function deliverOnce(url: string, subscriptionId: string, keys: readonly Buffer[], webhookId: string, body: string): Promise<Outcome | "busy"> {
  const u = parseCallbackUrl(url);
  if (typeof u === "string") return { error: "connection_refused" };
  const release = takeSlot(u.origin);
  if (!release) return "busy";
  try {
    const listed = (await listedOrigins()).has(u.origin);
    const timestamp = Math.floor(clock() / 1000);
    return await post({ url: u, listed }, {
      "webhook-id": webhookId,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signature(keys, webhookId, timestamp, body),
      [SUBSCRIPTION_HEADER]: subscriptionId,
    }, body);
  } finally {
    release();
  }
}
