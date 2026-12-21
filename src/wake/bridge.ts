// A saved request made through the OAuth bridge belongs to the bridge's own authorization: the consent and
// its refresh-token family, not the hourly access token it was made with. It outlives each new access token
// of that family, and ends when the family is revoked (its rows deleted: a revoke, a rotation of the key,
// reuse detection), when the family's refresh window ends, or when the bridge is turned off.

import { pool } from "../db.js";
import { bridgeMountNoted, bridgeTokensAcceptable } from "../mcp/oauth-bridge.js";

/**
 * The newest live row of the family that `tokenId` belongs to, following each refresh forward from it, or
 * null when the family is gone or its refresh window has ended.
 */
export async function bridgeFamilyHead(tokenId: string | null): Promise<{ id: string; ends: Date } | null> {
  if (!tokenId) return null;
  const r = await pool.query<{ id: string; ends: Date }>(
    `with recursive fwd as (
       select t.id, t.refresh_expires_at, t.created_at, 0 as depth from oauth_bridge_tokens t where t.id = $1::uuid
       union all
       select t.id, t.refresh_expires_at, t.created_at, fwd.depth + 1 from oauth_bridge_tokens t join fwd on t.rotated_from = fwd.id
        where fwd.depth < 1000)
     select id::text as id, refresh_expires_at as ends from fwd order by depth desc, created_at desc limit 1`,
    [tokenId],
  );
  const head = r.rows[0];
  if (!head || head.ends.getTime() <= Date.now()) return null;
  return head;
}

export async function bridgeFamilyAlive(tokenId: string | null): Promise<boolean> {
  return (await bridgeFamilyHead(tokenId)) !== null;
}

/**
 * What this process can say of the bridge: "on" (it serves it, or its environment says so), "off" (it runs
 * the MCP edge and serves no bridge), or "unknown" (it runs no MCP edge, so it cannot tell). A process that
 * cannot judge a bridge request's authorization leaves the request alone: it never ends it, never sends it.
 */
export function bridgeJudgement(): "on" | "off" | "unknown" {
  if (bridgeTokensAcceptable()) return "on";
  return bridgeMountNoted() ? "off" : "unknown";
}

/** Whether two rows are of one refresh-token family (one is reached from the other by refreshes). */
export async function sameFamily(a: string | null, b: string | null | undefined): Promise<boolean> {
  if (!a || !b) return false;
  if (a === b) return true;
  const r = await pool.query<{ found: boolean }>(
    `with recursive fam as (
       select t.id, t.rotated_from from oauth_bridge_tokens t where t.id = $1::uuid
       union
       select t.id, t.rotated_from from oauth_bridge_tokens t join fam on (t.rotated_from = fam.id or t.id = fam.rotated_from))
     select exists (select 1 from fam where id = $2::uuid) as found`,
    [a, b],
  );
  return r.rows[0].found;
}
