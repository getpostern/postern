// One signed POST to a saved request's callback: the verification challenge, a wake-up, or `terminated`.
// Every one takes the same hardened path (src/wake/sender.ts). A delivery takes a slot of the deliveries'
// pool here; a verification's slot is taken and held by its caller (src/wake/requests.ts).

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
 * One signed POST of `body` to `url`, signed with each of `keys` (the current secret and, during a rotation's
 * grace, the one before it), with no call slot: its caller holds one.
 */
export async function signedPost(url: string, subscriptionId: string, keys: readonly Buffer[], webhookId: string, body: string): Promise<Outcome> {
  const u = parseCallbackUrl(url);
  if (typeof u === "string") return { error: "connection_refused" };
  const listed = (await listedOrigins()).has(u.origin);
  const timestamp = Math.floor(clock() / 1000);
  return post({ url: u, listed }, {
    "webhook-id": webhookId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signature(keys, webhookId, timestamp, body),
    [SUBSCRIPTION_HEADER]: subscriptionId,
  }, body);
}

/**
 * A delivery (a wake-up or `terminated`) for the key `grantId`, with a slot of the deliveries' pool. "key": the
 * key has its most deliveries at once; "wait": no turn yet in the process or at the origin (the caller tries
 * again soon; neither is an attempt).
 */
export async function deliverOnce(grantId: string, url: string, subscriptionId: string, keys: readonly Buffer[], webhookId: string, body: string): Promise<Outcome | "key" | "wait"> {
  const u = parseCallbackUrl(url);
  if (typeof u === "string") return { error: "connection_refused" };
  const release = takeSlot("deliver", grantId, u.origin);
  if (typeof release === "string") return release;
  try {
    return await signedPost(url, subscriptionId, keys, webhookId, body);
  } finally {
    release();
  }
}
