// The two ways to connect a Google account — one app password (provider "gmail", ADR 0043) and
// Google sign-in (provider "google", ADR 0006) — can each read calendar and contacts. Postern cannot
// tell from what it stores whether two such connections are the same Google account, so it never
// guesses: before one path starts a sector the other already reads, it asks the person. These two
// helpers are the shared part of that rule, used by POST /api/onboard/google, the sign-in callback,
// POST /api/connectors, resume and sync-now (see readByBothPaths below for every place).

import type { PoolClient } from "pg";

/**
 * Serialize the two Google paths for one user, inside the caller's transaction: the app-password
 * connect here and the sign-in callback take the same lock, so neither can start a sector the other
 * is starting at the same moment.
 */
export async function lockGoogleAccounts(client: PoolClient, userId: string): Promise<void> {
  await client.query(`select pg_advisory_xact_lock(hashtext('postern:google-accounts:' || $1::text))`, [userId]);
}

/**
 * The sectors among `sectors` that a connection of `provider` already reads for this user. Any
 * status counts, because a paused or revoked connection's rows are still served.
 */
export async function sectorsReadBy(
  q: Pick<PoolClient, "query">,
  userId: string,
  provider: string,
  sectors: readonly string[],
): Promise<string[]> {
  const res = await q.query(
    `select distinct sector from connectors where user_id = $1 and provider = $2 and sector = any($3)`,
    [userId, provider, [...sectors]],
  );
  const found = new Set(res.rows.map((r) => r.sector as string));
  return sectors.filter((s) => found.has(s));
}

/** The two Google paths: one app password ("gmail") and Google sign-in ("google"). */
export type GooglePath = "gmail" | "google";

/** The other path to the same kind of Google account, or null for a provider that is neither. */
export function otherGooglePath(provider: string): GooglePath | null {
  return provider === "gmail" ? "google" : provider === "google" ? "gmail" : null;
}

/**
 * ONE RULE, wherever a Google connector is created or made active (ADR 0043 §4): the two paths never
 * both read one sector until the person has said they are different Google accounts. The places, and
 * how each keeps it:
 *   - POST /api/onboard/google      asks (409 `signed_in_overlap`) until `otherSignIn` answers it;
 *   - the sign-in callback          starts the sector PAUSED (held) and names it in `held`;
 *   - POST /api/connectors          starts a sign-in sector PAUSED the same way, never un-holds one,
 *                                    and refuses calendar and contacts for an app password outright;
 *   - resume                        refuses (409 `read_by_both_paths`) until `anotherAccount: true`;
 *   - sync now on a paused row      refuses the same way: a manual pull would read the sector too;
 *   - the scheduler                 picks up only active, error and syncing rows, never a paused one;
 *   - the end-of-sync write         never makes a paused row active (`status not in ('paused','revoked')`).
 * Each is proven in rest/google-onboard.db.test.ts, the end-of-sync write in sync/flow.db.test.ts
 * ("status-guard class (#41)"). fetch_live reads only active rows (core/context.ts).
 */
export function readByBothPaths(provider: GooglePath, sector: string): string {
  const other = provider === "google" ? "a Google app password" : "Google sign-in";
  const self = provider === "google" ? "this Google sign-in" : "this app password";
  return (
    `${other[0].toUpperCase()}${other.slice(1)} also reads ${sector} here. If ${self} is for the same ` +
    `Google account, an agent would get every item in ${sector} twice, so nothing was changed. If it is ` +
    `another Google account, resume this connection with anotherAccount: true. If it is the same ` +
    "account, disconnect one of the two."
  );
}
