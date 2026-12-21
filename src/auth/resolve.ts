import { createHash } from "node:crypto";
import { pool } from "../db.js";
import { ALL_SECTORS, LOCAL_USER_ID, sectorOf } from "./sectors.js";
import { AccessDenied } from "./errors.js";

/**
 * Who is asking. Resolved once per session on the MCP session edge (clients of revisions before
 * 2026-07-28), once per request on the stateless edge (no session, no cache: ADR 0045) and on the REST
 * mirror. Once resolved, the grant check is an in-memory Set membership test — never a DB round-trip per
 * call. A '*' grant is PRE-EXPANDED to ALL_SECTORS at resolve time.
 */
export interface AuthContext {
  readonly userId: string;
  readonly agentId: string; // 'operator' (local stdio) | agent_grants.agent_id (remote)
  readonly grantedSectors: ReadonlySet<string>;
  /**
   * Hard deadline for this credential, or null/undefined = none (operator, never-expiring key).
   * resolveBearer: agent_grants.expires_at. Bridge tokens: min(access_expires_at, grant.expires_at).
   * (Frozen seam for mcp-auth-bridge — populated by the expiry unit; readers treat absent as no deadline.)
   */
  readonly expiresAt?: Date | null;
  /**
   * The grant this context was resolved from, for a caller that must check it again later without a request
   * (a held event stream, ADR 0046): absent for the operator over stdio. `keyHash` is the hash of the key the
   * grant held at the moment of the check (`agent_grants.key_hash`, a hash, never the key), so a later check
   * can tell a rotated key from the same one. `bridgeTokenId` is set when the caller came through the OAuth
   * bridge: the access token row it presented.
   */
  readonly grant?: GrantRef;
}

/** See `AuthContext.grant`. */
export interface GrantRef {
  readonly id: string;
  readonly keyHash: string;
  readonly bridgeTokenId?: string;
}

let localCtx: AuthContext | undefined;

/**
 * The local stdio operator: the seeded user, all sectors, zero setup — the gateway is not a guard
 * against you on your own box. Memoized: resolve once = the "once per session" model (no DB, no I/O).
 */
export async function resolveLocal(): Promise<AuthContext> {
  if (!localCtx) {
    localCtx = {
      userId: LOCAL_USER_ID,
      agentId: "operator",
      grantedSectors: new Set(ALL_SECTORS),
    };
  }
  return localCtx;
}

/** sha256 hex of the presented bearer — the only form ever compared; the raw key is never stored or logged. */
function sha256Hex(bearer: string): string {
  return createHash("sha256").update(bearer).digest("hex");
}

/**
 * A remote bearer caller: sha256(bearer) → agent_grants row. Default-deny per sector.
 * - unknown hash → AccessDenied('unknown agent'); revoked row → AccessDenied('revoked');
 *   past agent_grants.expires_at → AccessDenied('expired') — a key is dead AT its expiry instant.
 * - '*' grant expands to ALL_SECTORS; otherwise the granted sectors are intersected with ALL_SECTORS.
 * - empty sectors is NOT an error: the agent connects but every assertSector denies (default-deny).
 */
export async function resolveBearer(bearer: string): Promise<AuthContext> {
  const keyHash = sha256Hex(bearer);
  const res = await pool.query(
    `select id, user_id, agent_id, sectors, revoked_at, expires_at from agent_grants where key_hash = $1`,
    [keyHash],
  );
  const row = res.rows[0];
  // Credential failures carry `reason`, never `sector` — the audit deny_reason vocabulary stays out
  // of the sector column on every path (ADR 0029; errors.ts documents the two fields).
  if (!row) throw new AccessDenied(undefined, "unknown agent");
  if (row.revoked_at != null) throw new AccessDenied(undefined, "revoked");
  const expiresAt = row.expires_at != null ? new Date(row.expires_at) : null;
  if (expiresAt != null && expiresAt.getTime() <= Date.now()) throw new AccessDenied(undefined, "expired");

  const sectors: string[] = Array.isArray(row.sectors) ? row.sectors : [];
  const grantedSectors = sectors.includes("*")
    ? new Set(ALL_SECTORS)
    : new Set(sectors.filter((s) => ALL_SECTORS.includes(s)));

  return {
    userId: row.user_id as string,
    agentId: row.agent_id as string,
    grantedSectors,
    expiresAt,
    ...(typeof row.id === "string" ? { grant: { id: row.id, keyHash } } : {}),
  };
}

/**
 * The grant behind a context resolved earlier, checked again NOW, by its row id: for a caller that holds
 * no request any more (a held event stream checks it before every look at the record, ADR 0046). It denies
 * as `resolveBearer` does, and also when the key was replaced since (`rotated`: a mint replaces
 * `key_hash`, and rotation is the compromise response), when the grant row is gone (`revoked`: a grant is
 * removed only after a revoke), and, for a caller that came through the OAuth bridge, when its access
 * token row is gone (`revoked`) or past its expiry (`expired`). The sectors are the ones granted NOW.
 * One indexed read; nothing is cached.
 */
export async function resolveGrant(ref: GrantRef): Promise<AuthContext> {
  const res = await pool.query(
    `select g.user_id, g.agent_id, g.sectors, g.revoked_at, g.expires_at, g.key_hash,
            t.access_expires_at, t.id is not null as token_found
       from agent_grants g
       left join oauth_bridge_tokens t on t.id = $2::uuid and t.agent_grant_id = g.id
      where g.id = $1::uuid`,
    [ref.id, ref.bridgeTokenId ?? null],
  );
  const row = res.rows[0];
  if (!row) throw new AccessDenied(undefined, "revoked");
  if (row.revoked_at != null) throw new AccessDenied(undefined, "revoked");
  if (row.key_hash !== ref.keyHash) throw new AccessDenied(undefined, "rotated");
  const now = Date.now();
  const grantExp = row.expires_at != null ? new Date(row.expires_at).getTime() : null;
  if (grantExp != null && grantExp <= now) throw new AccessDenied(undefined, "expired");
  let accessExp: number | null = null;
  if (ref.bridgeTokenId !== undefined) {
    if (row.token_found !== true) throw new AccessDenied(undefined, "revoked");
    accessExp = new Date(row.access_expires_at).getTime();
    if (accessExp <= now) throw new AccessDenied(undefined, "expired");
  }
  const deadlines = [grantExp, accessExp].filter((x): x is number => x !== null);
  const sectors: string[] = Array.isArray(row.sectors) ? row.sectors : [];
  return {
    userId: row.user_id as string,
    agentId: row.agent_id as string,
    grantedSectors: sectors.includes("*") ? new Set(ALL_SECTORS) : new Set(sectors.filter((s) => ALL_SECTORS.includes(s))),
    expiresAt: deadlines.length > 0 ? new Date(Math.min(...deadlines)) : null,
    grant: ref,
  };
}

/**
 * `resolveGrant` for many grants in one indexed read (the matcher's tick, ADR 0046): for each ref, the
 * context its key has NOW, or the AccessDenied that `resolveGrant` would throw for it. Static-key refs
 * only (a saved request belongs to its grant, not to a bridge access token, which lives an hour).
 */
export async function resolveGrants(refs: GrantRef[]): Promise<Map<string, AuthContext | AccessDenied>> {
  const out = new Map<string, AuthContext | AccessDenied>();
  if (refs.length === 0) return out;
  const ids = [...new Set(refs.map((r) => r.id))];
  const res = await pool.query(
    `select g.id::text as id, g.user_id, g.agent_id, g.sectors, g.revoked_at, g.expires_at, g.key_hash
       from agent_grants g where g.id = any($1::uuid[])`,
    [ids],
  );
  const rows = new Map<string, Record<string, unknown>>(res.rows.map((r) => [r.id as string, r]));
  const now = Date.now();
  for (const ref of refs) {
    const key = `${ref.id}\u0000${ref.keyHash}`;
    const row = rows.get(ref.id);
    if (!row || row.revoked_at != null) out.set(key, new AccessDenied(undefined, "revoked"));
    else if (row.key_hash !== ref.keyHash) out.set(key, new AccessDenied(undefined, "rotated"));
    else if (row.expires_at != null && new Date(row.expires_at as string).getTime() <= now) out.set(key, new AccessDenied(undefined, "expired"));
    else {
      const sectors: string[] = Array.isArray(row.sectors) ? (row.sectors as string[]) : [];
      out.set(key, {
        userId: row.user_id as string,
        agentId: row.agent_id as string,
        grantedSectors: sectors.includes("*") ? new Set(ALL_SECTORS) : new Set(sectors.filter((x) => ALL_SECTORS.includes(x))),
        expiresAt: row.expires_at != null ? new Date(row.expires_at as string) : null,
        grant: { id: ref.id, keyHash: ref.keyHash },
      });
    }
  }
  return out;
}

/** The key `resolveGrants` answers a ref under. */
export const grantKey = (ref: GrantRef): string => `${ref.id}\u0000${ref.keyHash}`;

/**
 * The single chokepoint every read calls FIRST: map the target to its coarse sector and require a
 * grant. Throws AccessDenied (with .sector set) BEFORE any SQL runs.
 */
export function assertSector(ctx: AuthContext, target: string): void {
  const s = sectorOf(target);
  if (!ctx.grantedSectors.has(s)) throw new AccessDenied(s);
}
