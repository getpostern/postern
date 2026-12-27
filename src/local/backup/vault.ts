// The vault key, as a backup sees it: which key the install seals with, the key file a restore needs, and
// a check, inside the backup's own snapshot, that the key opens the credentials the snapshot holds.
//
// Why a backup checks the key: a backup with a key that does not open its credentials restores into an
// install that refuses to start (the vault gate, ADR 0033) or, worse, into one whose every sync fails. The
// check runs in the same snapshot as the data, so it judges exactly the rows the archive holds, and a
// backup that fails it writes nothing.
//
// It is the boot gate's check (src/secrets/verify.ts) on a given client and a given set of keys. The gate
// works on the process-wide pool and the process's own key resolution, so it cannot judge another
// database or another install's key; the SCOPE below is its scope, word for word, and a test pins the two
// to the same answer on the same rows (snapshot.db.test.ts). Key resolution follows keyById in
// src/secrets/key.ts: the PCI_MASTER_KEY value answers for its key id (PCI_MASTER_KEY_ID, else "env"), and
// the key file answers for "file" and "auto".
//
// Nothing here prints, logs or returns key bytes. Errors carry counts, key ids, opaque refs and paths only.

import { existsSync, readFileSync } from "node:fs";
import type { ClientBase } from "pg";
import { aeadOpen } from "../../secrets/aead.js";
import { BackupRefused } from "./errors.js";

const KEY_BYTES = 32;

export interface VaultKeys {
  /** Where the sealing key comes from: the key file, or PCI_MASTER_KEY. */
  readonly custody: "file" | "env";
  /** The label of the PCI_MASTER_KEY value, when custody is "env" and PCI_MASTER_KEY_ID is set. */
  readonly envKeyId: string | null;
  /** The bytes of the key file, when there is one. A backup carries exactly these. */
  readonly file: Buffer | null;
  /** The key that opens rows sealed under `keyId`, or null. */
  keyFor(keyId: string): Buffer | null;
}

const present = (v: string | undefined): v is string => v !== undefined && v !== "";

/**
 * The keys of one install. `keyFile` is the absolute path of its key file (it may not exist); `envKey` and
 * `envKeyId` are PCI_MASTER_KEY and PCI_MASTER_KEY_ID as that install's configuration gives them.
 */
export function resolveVaultKeys(src: { keyFile: string; envKey?: string; envKeyId?: string }): VaultKeys {
  let env: Buffer | null = null;
  if (present(src.envKey)) {
    env = Buffer.from(src.envKey, "base64");
    if (env.length !== KEY_BYTES) {
      throw new BackupRefused(
        `PCI_MASTER_KEY must decode to exactly ${KEY_BYTES} bytes. Nothing was written.`,
      );
    }
  }
  let file: Buffer | null = null;
  if (existsSync(src.keyFile)) {
    file = readFileSync(src.keyFile);
    if (file.length !== KEY_BYTES) {
      throw new BackupRefused(
        `the vault key file ${src.keyFile} must be exactly ${KEY_BYTES} bytes. Nothing was written.`,
      );
    }
  }
  const envLabel = present(src.envKeyId) ? src.envKeyId : "env";
  return {
    custody: env ? "env" : "file",
    envKeyId: env && present(src.envKeyId) ? src.envKeyId : null,
    file,
    keyFor(keyId: string): Buffer | null {
      if (env && keyId === envLabel) return env;
      if (file && (keyId === "file" || keyId === "auto")) return file;
      return null;
    },
  };
}

/** The boot gate's scope (src/secrets/verify.ts, LIVE_SECRET_REFS): the refs a live connector depends on. */
const LIVE_SECRET_REFS = `
  select unnest(array[pc.secret_ref, pc.refresh_ref, pc.client_app_ref])
    from provider_credentials pc
   where exists (
     select 1 from connectors c
      where c.credential_id = pc.id and c.status <> 'revoked'
   )`;

export interface VaultFailure {
  readonly keyId: string;
  readonly ref: string;
  readonly rows: number;
  readonly reason: "no_key" | "did_not_open";
}

export interface VaultCheck {
  readonly sealedRows: number;
  readonly keyIds: string[];
  readonly failures: VaultFailure[];
}

/** One open per key id, in the caller's transaction. Read-only. */
export async function checkVault(client: ClientBase, keys: VaultKeys): Promise<VaultCheck> {
  const res = await client.query<{
    key_id: string;
    ref: string;
    ciphertext: Buffer;
    nonce: Buffer;
    aad: string | null;
    rows_for_key: number;
  }>(
    `select distinct on (key_id)
            key_id, ref, ciphertext, nonce, aad,
            count(*) over (partition by key_id)::int as rows_for_key
       from secrets
      where ref in (${LIVE_SECRET_REFS})
      order by key_id, created_at desc, ref desc`,
  );
  const keyIds: string[] = [];
  const failures: VaultFailure[] = [];
  let sealedRows = 0;
  for (const row of res.rows) {
    keyIds.push(row.key_id);
    sealedRows += row.rows_for_key;
    const key = keys.keyFor(row.key_id);
    if (!key) {
      failures.push({ keyId: row.key_id, ref: row.ref, rows: row.rows_for_key, reason: "no_key" });
      continue;
    }
    try {
      // The plaintext is dropped at once; it is never bound to a name.
      aeadOpen(key, row.ciphertext, row.nonce, row.aad ?? "");
    } catch {
      failures.push({ keyId: row.key_id, ref: row.ref, rows: row.rows_for_key, reason: "did_not_open" });
    }
  }
  return { sealedRows, keyIds, failures };
}

export function vaultRefusal(check: VaultCheck): BackupRefused {
  const f = check.failures[0];
  const more = check.failures.length > 1 ? ` (and ${check.failures.length - 1} more key id(s))` : "";
  return new BackupRefused(
    `backup refused: the vault key of this install does not open ${f.rows} stored secret(s) under key id ` +
      `'${f.keyId}' (first failing ref ${f.ref}; reason: ${f.reason})${more}. A backup made now would ` +
      `restore credentials that never open; Postern itself refuses to start with this key. Find the key that ` +
      `sealed them first. Nothing was written.`,
  );
}
