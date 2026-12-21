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

/** The `webhook-signature` header for `body`, signed by each key. */
export function signature(keys: readonly Buffer[], webhookId: string, timestampSeconds: number, body: string): string {
  return keys.map((k) => `v1,${createHmac("sha256", k).update(`${webhookId}.${timestampSeconds}.${body}`).digest("base64")}`).join(" ");
}
