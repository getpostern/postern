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
 * POST `body` to `url` for the key `grantId`, signed with each of `keys` (the current secret and, during a
 * rotation's grace, the one before it). "key": the key has its most calls at once; "wait": no turn yet in the
 * process or at the origin (the caller tries again soon; neither is an attempt). `verify`: a verification,
 * which waits its turn for up to `waitMs` and then goes, past the process's and the origin's limits, so that
 * what other keys do never refuses it; `onPost` is told when its attempt begins.
 */
export async function deliverOnce(
  grantId: string,
  url: string,
  subscriptionId: string,
  keys: readonly Buffer[],
  webhookId: string,
  body: string,
  verify?: { waitMs: number; onPost: () => void },
): Promise<Outcome | "key" | "wait"> {
  const u = parseCallbackUrl(url);
  if (typeof u === "string") return { error: "connection_refused" };
  let release = takeSlot(grantId, u.origin);
  if (verify) {
    const until = performance.now() + verify.waitMs;
    while (release === "wait" && performance.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
      release = takeSlot(grantId, u.origin);
    }
    if (release === "wait") release = takeSlot(grantId, u.origin, true);
  }
  if (typeof release === "string") return release;
  verify?.onPost();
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
