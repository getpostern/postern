// The vault key's backup state, for the Console (ADR 0033; plan docs/specs/after-an-erase-a-bank-is-told-truly.md,
// Part 2). Admin routes like their neighbours: registered behind `localOnly`, so the loopback Host allowlist and
// the cross-site guard of ADR 0044 apply. No sign-in is added and none is meant.
//
//   GET  /api/vault-key              -> where the key lives and whether its backup is acknowledged
//   POST /api/vault-key/acknowledge  -> the person states that they hold a copy
//
// They consume ADR 0033's frozen seam unchanged: vaultKeyStatus() and acknowledgeVaultKey(). NEITHER READS THE
// KEY: the status asks only whether two files exist, and the acknowledgement writes a timestamp beside the key.
// No answer, error or audit line carries a byte of it.

import { resolve } from "node:path";
import { z } from "zod";
import { acknowledgeVaultKey, installKind, vaultKeyStatus, type InstallKind, type VaultKeyCustody } from "../secrets/key.js";
import { LOCAL_USER_ID } from "../auth/sectors.js";
import { auditAdmin } from "../core/lifecycle.js";
import { sendJson, ValidationError, type RouteContext } from "./router.js";

/** What the Console reads. `keyPath` is absolute (the configured path may be relative to the process). */
export interface VaultKeyView {
  /** 'env': the person manages the key (PCI_MASTER_KEY); 'file': Postern keeps it in a file. */
  custody: VaultKeyCustody;
  /** The key file's absolute path when custody is 'file'; null when 'env'. A path, never the key. */
  keyPath: string | null;
  /** custody 'file': does the key file exist? custody 'env': always true. */
  keyExists: boolean;
  /** True when custody is 'env', or the person acknowledged that they hold a copy. */
  backupAcknowledged: boolean;
  /**
   * 'npm', 'image', or null for neither (POSTERN_INSTALL; src/secrets/key.ts installKind). Where the key file
   * sits, what destroys it and how to copy it differ between the two installs, and the Console says the one
   * that is true here.
   */
  install: InstallKind;
}

function view(): VaultKeyView {
  const s = vaultKeyStatus();
  return {
    custody: s.custody,
    keyPath: s.keyPath === null ? null : resolve(s.keyPath),
    keyExists: s.keyExists,
    backupAcknowledged: s.backupAcknowledged,
    install: installKind(),
  };
}

/** GET /api/vault-key — the key's custody, its path, whether its backup is acknowledged, and the install kind. */
export async function getVaultKeyRoute(ctx: RouteContext): Promise<void> {
  sendJson(ctx.res, 200, view());
}

/** The acknowledgement must name the key file it is about: the path the person was shown. */
const acknowledgeBody = z.object({ confirm: z.string().min(1) });

/**
 * POST /api/vault-key/acknowledge { confirm: <keyPath> } — the person's statement that they hold a copy of the
 * key. Postern cannot check it. The body echoes the path that GET served, so an acknowledgement is bound to
 * the key on the person's screen (a fat-finger guard, like the erase token; NOT auth). A path that does not
 * match, or no key file yet, is a 400 and writes nothing. A self-managed key has nothing to acknowledge: the
 * answer is its status, unchanged. Then the boot banner stops (src/secrets/key.ts vaultBackupNotice).
 */
export async function acknowledgeVaultKeyRoute(ctx: RouteContext, body: unknown): Promise<void> {
  const before = view();
  if (before.custody === "env") {
    sendJson(ctx.res, 200, before);
    return;
  }
  const parsed = acknowledgeBody.safeParse(body);
  if (!parsed.success) throw new ValidationError("invalid request body: confirm must be the key path that GET /api/vault-key serves");
  if (parsed.data.confirm !== before.keyPath) {
    throw new ValidationError("confirm does not match the key path; read GET /api/vault-key and send the path it serves");
  }
  if (!before.keyExists) throw new ValidationError("there is no key file at that path yet, so there is no backup to acknowledge");
  try {
    acknowledgeVaultKey();
  } catch (e) {
    auditAdmin(LOCAL_USER_ID, "acknowledge_vault_key", {}, "error");
    throw e;
  }
  auditAdmin(LOCAL_USER_ID, "acknowledge_vault_key", {}, "ok");
  sendJson(ctx.res, 200, view());
}
