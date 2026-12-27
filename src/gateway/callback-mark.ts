// The mark of Postern's own callbacks (docs/specs/an-agent-on-the-same-machine-is-told.design.md §4).
//
// Postern calls addresses that an agent names (src/wake/sender.ts). An address of this machine may now be
// called for an origin the person listed, and a proxy on this machine can forward such an origin to one of
// Postern's own ports. The admin API has no sign-in, and a proxy that replaces the Host header passes the
// Host allow-list; so every call of the sender carries this mark, and the first act of BOTH edges (the REST
// listener's gate in src/rest/index.ts, the agent edge's handler in src/mcp/http.ts) refuses a request that
// carries any part of it, before the route, the body, the Host check or anything else reads the request.
//
// The mark is two things, and either one alone is refused, so that a proxy that drops one still delivers
// the other: a fixed user agent (with no version, so a receiver learns nothing it could not see anyway),
// and the four headers of every webhook call (Standard Webhooks and the MCP Events extension). No caller of
// Postern's own edges sends them: not the Console, a script, an MCP client, the push app of a phone, or a
// provider (Postern receives no provider webhook). What this cannot see: a proxy that removes all of them.

import type { IncomingHttpHeaders } from "node:http";

/** The user agent of every call the sender makes. */
export const CALLBACK_USER_AGENT = "Postern-Callback";

/** The headers every webhook call of the sender carries. */
export const CALLBACK_HEADERS = [
  "webhook-id",
  "webhook-timestamp",
  "webhook-signature",
  "x-mcp-subscription-id",
] as const;

/**
 * The ONE answer to a marked request, on both edges, with status 403: the same words on every path and method,
 * so it tells nothing about which routes exist. It says only that Postern refuses its own callbacks.
 */
export const CALLBACK_REFUSAL = "refused: Postern does not take calls from its own callbacks.";

const MARK_AGENT = /postern-callback/i;

/** Whether a request carries any part of the mark: the sender's user agent, or one of the webhook headers. */
export function carriesCallbackMark(headers: IncomingHttpHeaders): boolean {
  const ua = headers["user-agent"];
  if (typeof ua === "string" && MARK_AGENT.test(ua)) return true;
  return CALLBACK_HEADERS.some((h) => headers[h] !== undefined);
}
