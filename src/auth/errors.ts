/**
 * Raised on an authentication failure (unknown/revoked/expired credential) or an authorization
 * failure (an ungranted sector). Two DISTINCT fields, never conflated (mcp-auth-bridge):
 *  - `sector` — set only when the denial is per-sector (assertSector / sectorOf).
 *  - `reason` — the credential-failure vocabulary ("unknown agent" | "revoked" | "expired", and
 *    "rotated" when a held stream finds its key replaced, `resolveGrant`),
 *    threaded into audit `deny_reason` so the sector column stays clean on both audit paths.
 *  - `hint` — optional: one sentence on what the caller can do instead (get_changes: how a cursor goes on
 *    without a sector taken away). It names nothing the caller did not ask for, so both edges show it.
 * The single-arg constructor stays backward-compatible (sector-position callers unchanged).
 */
export class AccessDenied extends Error {
  readonly sector?: string;
  readonly reason?: string;
  readonly hint?: string;
  constructor(sector?: string, reason?: string, hint?: string) {
    const base = reason ? `access denied: ${reason}` : sector ? `access denied: ${sector}` : "access denied";
    super(hint ? `${base}. ${hint}` : base);
    this.name = "AccessDenied";
    this.sector = sector;
    this.reason = reason;
    this.hint = hint;
  }
}
