// One provider's credential row is written by more than one route (POST /api/credentials, the OAuth
// callback), and each write seals a new secret and deletes the one it replaces, all in one transaction.
// A `select … for update` of the row it replaces locks nothing when there is no row yet: two FIRST
// writes at once both read "no prior secret", both seal, and the second upsert overwrites the first
// one's reference, leaving its secret in the vault with no row pointing to it.
//
// So every such write takes this lock first, inside its transaction (after lockGoogleAccounts, when it
// takes that one too: one order, so two writers never wait on each other). The second write then waits
// for the first to commit, reads the row the first wrote, and deletes the secret it replaces. After
// commit the vault holds exactly what the rows point to, also for two first writes at once.
//
// The row lock (`for update`) on the read of the row stays: it is what makes a token refresh's
// write-back (src/oauth/refresh.ts, which locks the row and takes no advisory lock) and these writes
// wait for each other.

import type { PoolClient } from "pg";

/** Serialize the credential writes of one (user, provider), inside the caller's transaction. */
export async function lockCredential(client: PoolClient, userId: string, provider: string): Promise<void> {
  await client.query(
    `select pg_advisory_xact_lock(hashtext('postern:credential:' || $1::text || ':' || $2::text))`,
    [userId, provider],
  );
}
