// The two ways to connect one Google account (ADR 0043): one app password (provider "gmail") and
// Google sign-in (provider "google"). Both can read calendar and contacts, and Postern cannot tell
// whether two such connections are the same account, so the gateway asks before one path starts a
// sector the other already reads (`sectorsReadBy` in src/rest/google-accounts.ts).
//
// This is the same question asked of the SERVED connection list, so a screen can put it to the person
// BEFORE anything is sent, and can say why a sign-in sector is paused afterwards. It never replaces the
// gateway's own answer: the gateway still refuses (409) when the list a screen read was stale.

import type { ConnectorStatus } from "./types";

/**
 * The sectors among `sectors` that a connection of `provider` reads here, in the order of `sectors`.
 * Any status counts, as on the gateway: a paused or revoked connection's rows are still served, so an
 * agent would still get them twice.
 */
export function sectorsReadBy(
  connectors: readonly ConnectorStatus[] | undefined,
  provider: string,
  sectors: readonly string[],
): string[] {
  const found = new Set((connectors ?? []).filter((c) => c.provider === provider).map((c) => c.sector));
  return sectors.filter((s) => found.has(s));
}
