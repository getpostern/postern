// The two ways to connect a Google account — one app password (provider "gmail", ADR 0043) and
// Google sign-in (provider "google", ADR 0006) — can each read calendar and contacts. Postern cannot
// tell from what it stores whether two such connections are the same Google account, so it never
// guesses: before one path starts a sector the other already reads, it asks the person. These two
// helpers are the shared part of that rule, used by POST /api/onboard/google (google-onboard.ts) and
// by the sign-in callback (oauth-routes.ts).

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
