// The person's list of private callback origins (design note §8): exact `https://host:port` origins that
// may resolve to a private address (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7), the home network or
// this machine. Off (empty) by default; set only from the Console; read again at every call, so removing an
// origin stops calls to it at the next attempt. It never allows loopback, link-local, metadata, unspecified,
// multicast, or a port of Postern's own edges (src/wake/address.ts), and it loosens nothing else: no `http`,
// no redirects, the same signature, verification, deadline, size and caps.

import { pool } from "../db.js";

/** The listed origins now, as the URL standard serializes them; a malformed entry is never matched. */
export async function listedOrigins(): Promise<Set<string>> {
  const r = await pool.query<{ private_origins: string[] }>(`select private_origins from wake_settings where id`);
  const out = new Set<string>();
  for (const o of r.rows[0]?.private_origins ?? []) {
    try {
      const u = new URL(o);
      // Only an exact https origin can be listed: a path, credentials or plain http never match anything.
      if (u.protocol === "https:" && u.origin === o && u.username === "" && u.password === "") out.add(u.origin);
    } catch {
      // not an origin: matches nothing
    }
  }
  return out;
}
