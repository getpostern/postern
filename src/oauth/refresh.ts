// OAuth token refresh on the sync path — the generic credential-resolution seam.
//
// `runner.syncConnection` calls resolveAccessToken() once, in step 3, to turn a credential row into a
// usable access token. For static / non-OAuth credentials (SimpleFIN, Home Assistant, Gmail IMAP,
// Plaid) this is exactly what the runner did before: open secret_ref at purpose 'access'. For an
// OAuth credential (google / microsoft / whoop) whose access token is at/within EXPIRY_MARGIN of
// expiry — or whose expiry is unknown — we proactively trade the refresh token for a fresh access
// token, re-seal it, repoint the credential row, retire the superseded vault rows, and return the
// fresh token. One seam, zero per-connector code; fetch_live will reuse it.
//
// Concurrency (Wave 5): one credential fans out to MULTIPLE connections (google →
// calendar+contacts), so overlapping syncs can race the refresh. Two guards, both in-process only
// (V0 is a single-process box):
//   - SINGLE-FLIGHT: a per-credential Map of in-flight promises — overlapping callers share ONE
//     refresh instead of racing the token endpoint (the second race loses the rotated refresh token).
//   - RE-READ: inside the critical section the credential row is re-read by id — a caller holding a
//     stale snapshot (refs captured before a sibling's refresh retired them) short-circuits to the
//     CURRENT refs instead of double-refreshing with a dead refresh token.
//
// NEVER logs access tokens, refresh tokens, or any secret material. Errors carry status only (see
// exchange.ts — a non-2xx surfaces the status code, never the token-bearing body).

import { pool } from "../db.js";
import { deleteSecret, open, seal } from "../secrets/index.js";
import { refreshToken, type TokenEndpointError } from "./exchange.js";
import { isOAuthProvider, type OAuthProvider } from "./providers.js";

/** Everything resolveAccessToken needs from a connector's credential row (no secret material). */
export interface CredentialRef {
  credentialId: string;
  userId: string;
  provider: string;
  secretRef: string | null;
  refreshRef: string | null;
  expiresAt: Date | null;
}

/**
 * What resolveAccessToken hands back: the plaintext token plus the CURRENT vault ref behind it —
 * the NEW ref after a refresh, the existing one otherwise — so callers (runner → SyncContext)
 * never carry a retired secretRef forward.
 */
export interface ResolvedCredential {
  token: string | null;
  secretRef: string | null;
}

/** Refresh a token this many ms before it actually expires (clock-skew + in-flight headroom). */
const EXPIRY_MARGIN_MS = 120_000; // 120s

/**
 * Per-credential single-flight slot. `finally` clears it — a failed refresh must reject every
 * sharer but never wedge the slot. In-process only (V0 single-process box; no cross-process lock).
 */
const inflight = new Map<string, Promise<ResolvedCredential>>();

/**
 * Return a usable access token + its CURRENT vault ref (plaintext never logged), refreshing +
 * persisting first when an OAuth credential is at/within EXPIRY_MARGIN of expiry (or its
 * expires_at is null). Static credentials and non-OAuth providers are opened as-is, lock-free —
 * the pre-refresh behaviour, byte-for-byte.
 *
 * Throws on refresh failure (open/refreshToken/seal) so the caller (syncConnection) flips the
 * connection to status='error'. Nothing is half-written: the credential row is repointed ONLY after a
 * successful refresh + re-seal — never on failure.
 */
export async function resolveAccessToken(cred: CredentialRef): Promise<ResolvedCredential> {
  const { credentialId, userId, provider, secretRef, refreshRef, expiresAt } = cred;

  // 1. Static / non-refreshable — non-OAuth provider, or no refresh token to trade. Open access
  //    as-is, lock-free. (SimpleFIN / Home Assistant / Gmail / Plaid — identical to the pre-refresh path.)
  if (!isOAuthProvider(provider) || refreshRef == null) {
    return openAsResolved(userId, provider, secretRef);
  }

  // 2. OAuth, still valid — expiry is known and comfortably beyond the margin: open access,
  //    no refresh, no lock.
  if (expiresAt != null && expiresAt.getTime() - Date.now() > EXPIRY_MARGIN_MS) {
    return openAsResolved(userId, provider, secretRef);
  }

  // 3. OAuth, expired / expiring / unknown expiry PER THE CALLER'S SNAPSHOT — a refresh may be
  //    needed. Single-flight: an overlapping caller shares the in-flight promise; the critical
  //    section re-reads the row so a stale snapshot can never trigger a second refresh.
  const existing = inflight.get(credentialId);
  if (existing) return existing;
  const flight = refreshLocked(cred).finally(() => inflight.delete(credentialId));
  inflight.set(credentialId, flight);
  return flight;
}

/**
 * The critical section. RE-READS the credential row by id — never trusts the caller's snapshot
 * (a sibling's refresh may have already rotated the refs and retired the old vault rows) — and
 * short-circuits to the open-access path if the row is now fresh. Otherwise: trade the refresh
 * token, re-seal, repoint the row, retire the superseded vault rows.
 */
async function refreshLocked(cred: CredentialRef): Promise<ResolvedCredential> {
  const { credentialId, userId, provider } = cred;

  const reread = await pool.query(
    `select secret_ref, refresh_ref, expires_at from provider_credentials where id = $1`,
    [credentialId],
  );
  const row = reread.rows[0];
  if (!row) throw new Error(`credential not found: ${credentialId}`);
  const secretRef = (row.secret_ref ?? null) as string | null;
  const refreshRef = (row.refresh_ref ?? null) as string | null;
  const expiresAt = (row.expires_at ?? null) as Date | null;

  const now = Date.now();

  // Fresh now (a sibling refreshed between the snapshot and the lock) — or the refresh token is
  // gone from the row: open the CURRENT access ref, no second refresh.
  if (refreshRef == null || (expiresAt != null && expiresAt.getTime() - now > EXPIRY_MARGIN_MS)) {
    return openAsResolved(userId, provider, secretRef);
  }

  // Still expired / expiring / unknown — trade the refresh token for a fresh access token.
  const rt = (await open(refreshRef, { userId, provider, purpose: "refresh" })).toString("utf8");
  // refreshToken throws on a non-2xx (status only, never the body) — let it propagate (→ markError).
  let tokens: Awaited<ReturnType<typeof refreshToken>>;
  try {
    tokens = await refreshToken(provider as OAuthProvider, rt);
  } catch (err) {
    // By name, not instanceof: refresh.test.ts replaces exchange.js with a partial mock.
    const e = err as Partial<TokenEndpointError> | null;
    if (e == null || typeof e !== "object" || e.name !== "TokenEndpointError" || e.code !== "invalid_grant") throw err;
    // An `invalid_grant` is the person's grant only if the refresh token traded is still the one stored.
    // The single-flight above is per process; another Postern process (each stdio process runs its own
    // scheduler) can trade the same token first, and a provider that rotates refresh tokens then refuses
    // the second trader. Re-read the row, waiting for a write in flight (FOR UPDATE): if its refresh token
    // is no longer the one traded here, the other process won, and its tokens are the ones to use.
    const current = await currentRefs(credentialId);
    if (current && current.refreshRef !== refreshRef) return openAsResolved(userId, provider, current.secretRef);
    e.storedCredentialChecked = true; // still the stored token: the source refused THIS credential
    throw err;
  }

  // Write back in ONE transaction, with the credential row locked, and only if the row still holds the
  // refs this refresh started from. A re-consent (the OAuth callback) that committed while the token was
  // traded has replaced the row and deleted the refs it replaced: writing this refresh's refs over it
  // would point the row at a deleted refresh secret (a foreign-key failure, one failed sync) or orphan
  // the new consent's tokens. Then the row's own tokens win and nothing of this refresh is kept. The
  // new secrets are sealed inside the transaction and the superseded ones deleted inside it, so after
  // commit the vault holds exactly what the row points to, and a failure leaves nothing behind. The
  // token endpoint is called before it: a network call never holds the row lock.
  const rotated = tokens.refreshToken != null;
  const newExpiresAt = tokens.expiresInSec != null ? new Date(now + tokens.expiresInSec * 1000) : null;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const cur = await client.query(
      `select secret_ref, refresh_ref from provider_credentials where id = $1 for update`,
      [credentialId],
    );
    const held = cur.rows[0];
    if (!held || (held.secret_ref ?? null) !== secretRef || (held.refresh_ref ?? null) !== refreshRef) {
      await client.query("rollback");
      if (!held) throw new Error(`credential not found: ${credentialId}`);
      return openAsResolved(userId, provider, (held.secret_ref ?? null) as string | null);
    }
    const newSecretRef = await seal({ userId, provider, purpose: "access" }, tokens.accessToken, client);
    const newRefreshRef = rotated
      ? await seal({ userId, provider, purpose: "refresh" }, tokens.refreshToken!, client)
      : refreshRef;
    await client.query(
      `update provider_credentials set secret_ref = $1, refresh_ref = $2, expires_at = $3 where id = $4`,
      [newSecretRef, newRefreshRef, newExpiresAt, credentialId],
    );
    // Retire the superseded vault rows, in the same transaction. Each under its own savepoint: a delete
    // that fails leaves that one row behind and never fails the refresh (vault hygiene must not escalate
    // into a sync failure, nor lose a rotated refresh token).
    for (const old of [secretRef, rotated ? refreshRef : null]) {
      if (old == null) continue;
      await client.query("savepoint retire");
      try {
        await deleteSecret(old, client);
        await client.query("release savepoint retire");
      } catch {
        await client.query("rollback to savepoint retire");
      }
    }
    await client.query("commit");
    return { token: tokens.accessToken, secretRef: newSecretRef };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * The credential row's current refs, read under its row lock so a refresh that is writing new refs is
 * waited for, not read around. Null when the row is gone.
 */
async function currentRefs(credentialId: string): Promise<{ secretRef: string | null; refreshRef: string | null } | null> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const r = await client.query(`select secret_ref, refresh_ref from provider_credentials where id = $1 for update`, [credentialId]);
    await client.query("commit");
    const row = r.rows[0];
    return row ? { secretRef: (row.secret_ref ?? null) as string | null, refreshRef: (row.refresh_ref ?? null) as string | null } : null;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Open a credential's access secret (when present) and return it with its CURRENT ref. */
async function openAsResolved(
  userId: string,
  provider: string,
  secretRef: string | null,
): Promise<ResolvedCredential> {
  if (!secretRef) return { token: null, secretRef: null };
  const token = (await open(secretRef, { userId, provider, purpose: "access" })).toString("utf8");
  return { token, secretRef };
}
