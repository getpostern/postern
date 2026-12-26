// A start that would make a vault key which opens nothing is refused before the key is made.
//
// THE TRAP. A backup of an install whose key is given as PCI_MASTER_KEY holds no key. Restored and started
// without that setting, the gateway's key resolution finds no key and writes a new key file (src/secrets/
// key.ts, first-run generation); only then does the vault gate refuse. The stray file stays, and it is now
// the key that every later start resolves. So, on this path, a start on a database that holds stored
// credentials, with neither a key file in the home nor PCI_MASTER_KEY in settings.env, refuses first.
//
// THE SCOPE is the vault gate's own (ADR 0033 D3): secrets that a credential with a live connector points
// at. A vault that holds only orphans boots today with a new key, and must still boot here.

import { existsSync } from "node:fs";
import pg from "pg";
import type { PosternHome, Settings } from "./seams.js";
import { LocalRefusal } from "./home.js";

/** The same text as LIVE_SECRET_REFS in src/secrets/verify.ts (a test holds the two together). It is copied
 * because importing that module would load the gateway's configuration before the command has set it. */
export const LIVE_SECRET_REFS_COPY = `
  select unnest(array[pc.secret_ref, pc.refresh_ref, pc.client_app_ref])
    from provider_credentials pc
   where exists (
     select 1 from connectors c
      where c.credential_id = pc.id and c.status <> 'revoked'
   )`;

/** Does the database at `url` hold a secret that a live connection needs? False on a database not yet migrated. */
export async function holdsLiveCredentials(url: string): Promise<boolean> {
  const c = new pg.Client({ connectionString: url });
  c.on("error", () => {});
  await c.connect();
  try {
    const t = await c.query<{ ok: boolean }>(
      `select to_regclass('public.secrets') is not null and to_regclass('public.provider_credentials') is not null
          and to_regclass('public.connectors') is not null as ok`,
    );
    if (!t.rows[0]?.ok) return false;
    const r = await c.query<{ held: boolean }>(
      `select exists (select 1 from secrets where ref in (${LIVE_SECRET_REFS_COPY})) as held`,
    );
    return r.rows[0]?.held === true;
  } finally {
    await c.end().catch(() => {});
  }
}

/** Refuse when the vault holds live credentials and no key can be resolved without making a new one. */
export function checkVaultKeyAvailable(
  home: PosternHome,
  settings: Settings,
  holdsCredentials: boolean,
): void {
  if (!holdsCredentials) return;
  if (existsSync(home.vaultKeyFile) || settings.values.PCI_MASTER_KEY) return;
  throw new LocalRefusal(
    `This install's database holds stored credentials, but there is no vault key: no ${home.vaultKeyFile}, and ` +
      `no PCI_MASTER_KEY in ${home.settingsFile}. A new key would open none of them, so Postern makes none. ` +
      `Put back the key file from the backup that belongs to this database, or set PCI_MASTER_KEY (and ` +
      `PCI_MASTER_KEY_ID, if you used one) in settings.env. Nothing was changed.`,
  );
}
