// Standard Webhooks signing, as the MCP Events extension asks for it: `webhook-id`, `webhook-timestamp`
// (Unix seconds) and `webhook-signature` (`v1,` and base64 of HMAC-SHA256 over `id.timestamp.body`, one
// per secret, space-separated). The secret is `whsec_` and base64 of 24 to 64 random bytes.

import { createHmac, randomBytes } from "node:crypto";

const PREFIX = "whsec_";
const PADDED_BASE64 = /^(?:[\d+/A-Za-z]{4})*(?:[\d+/A-Za-z]{2}==|[\d+/A-Za-z]{3}=)?$/;

/** The key bytes of a Standard Webhooks secret; undefined when the text is not one. */
export function secretKey(secret: string): Buffer | undefined {
  if (typeof secret !== "string" || !secret.startsWith(PREFIX)) return undefined;
  const encoded = secret.slice(PREFIX.length);
  if (!PADDED_BASE64.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64");
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : undefined;
}

/** A new delivery id: random, never derived from the event's id. `control`: a control body's type. */
export function newWebhookId(control?: "verification" | "terminated"): string {
  const r = randomBytes(16).toString("base64url");
  return control ? `msg_${control}_${r}` : `msg_${r}`;
}

/**
 * THE CHOICE OF A QUEUED DELIVERY'S ID, in one place (its one call site: `insertDelivery`, src/wake/requests.ts).
 * The specification: unique per message, kept across retries, never derived from the event's id; so it is
 * random. If a client people use turned out to need the event's id here, this is the one line to change:
 * return `eventId` for an event. The consequence then: a wake-up that is given up and told again from the
 * same position, over the same changes, would carry the same id as the first, and a receiver that drops a
 * repeated id would drop it.
 */
export function deliveryId(kind: "event" | "terminated", _eventId: string | null): string {
  return newWebhookId(kind === "terminated" ? "terminated" : undefined);
}

/** The `webhook-signature` header for `body`, signed by each key. */
export function signature(keys: readonly Buffer[], webhookId: string, timestampSeconds: number, body: string): string {
  return keys.map((k) => `v1,${createHmac("sha256", k).update(`${webhookId}.${timestampSeconds}.${body}`).digest("base64")}`).join(" ");
}
