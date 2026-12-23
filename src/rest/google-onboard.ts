// POST /api/onboard/google — one Google account by ONE app password: mail, calendar and contacts
// (plan docs/specs/google-by-one-app-password.md, ADR 0043). Operator-local like every onboarding
// route: the loopback Host allowlist (localOnly, in index.ts) is the only guard, and this adds none.
//
// The request is either a new address and app password, or `useStoredPassword: true` ("add calendar
// and contacts" to a Gmail connection that already has a stored app password). In order:
//
//   1. SHAPE. A new password must be shaped exactly like a Google app password: 16 lowercase letters,
//      in four groups of four, with any spaces only between the groups.
//      Postern cannot see whether an account has 2-Step Verification; without it there is no app
//      password, so what arrives is the normal Google password. It is refused here, before it is sent
//      anywhere (422).
//   2. ONE ACCOUNT. A stored Gmail credential for another Google address that still has connections
//      is never replaced: the old account's cursor would carry over to the new one. Refused with words
//      that say why (409). One with no connection left is removed with its secret when the new one is
//      written, so it never blocks another address for good.
//   3. THE SAME ACCOUNT BY BOTH PATHS. Postern cannot tell from what it stores whether a Google
//      sign-in connection is the same account, so it does not guess. When Google sign-in already reads
//      calendar or contacts here, the request stops (409) until the person answers in `otherSignIn`:
//      "another-account" (start everything) or "leave-out" (do not start what sign-in reads).
//   4. CHECK WITH GOOGLE. Mail first: a refusal stops everything (422), nothing is written. Then each
//      DAV sector. A sector Google refuses is NOT created, so a refused password is not sent again on
//      every poll; the answer names it and the way round it (Google sign-in). A failure worth trying
//      again, or an answer Postern cannot read, stops everything (502), nothing is written.
//   5. WRITE, in one transaction under a per-user lock that every writer of a Google credential or
//      connector takes, re-checking steps 2 and 3 inside it. The password is sealed INSIDE that
//      transaction, after every check that can refuse, and the password it replaces is deleted in it:
//      a refusal, or a process that dies before commit, leaves nothing in the vault, and after commit
//      the vault holds exactly the secret the row points to. The upsert itself refuses to change a
//      row whose address is not the one checked.
//
// CONNECTING ADDS WHAT IT NAMES AND LEAVES THE REST AS IT IS. "Use the stored password" adds only the
// sectors the stored password does not read yet (no connection, or one that was disconnected): a
// calendar the person paused is not checked, not touched and not started by "Add contacts". A new
// password makes a connection in an error state work again, but never undoes a pause, whether the
// person paused it or it waits for the same-account answer (resume, with the answer, starts those).
//
// The address and the password never appear in a response, an error or a log line. The password is
// sealed into the vault; the row holds only its reference.

import { z } from "zod";
import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { seal, open, deleteSecret } from "../secrets/index.js";
import { LOCAL_USER_ID } from "../auth/sectors.js";
import { getConnector } from "../sync/registry.js";
import { sendJson, ValidationError, type RouteContext } from "./router.js";
import { lockGoogleAccounts, sectorsReadBy } from "../core/google-accounts.js";
import {
  GmailAccountConnector,
  GOOGLE_APP_PASSWORD_SECTORS,
  type GoogleSector,
  type SectorCheck,
} from "../connectors/gmail-account.js";

// ── Shapes ─────────────────────────────────────────────────────────────────────────────

const otherSignIn = z.enum(["another-account", "leave-out"]);

const onboardBody = z.union([
  z
    .object({
      address: z.string().min(1).max(320),
      appPassword: z.string().min(1).max(200),
      otherSignIn: otherSignIn.optional(),
    })
    .strict(),
  z
    .object({
      useStoredPassword: z.literal(true),
      otherSignIn: otherSignIn.optional(),
    })
    .strict(),
]);

/**
 * The app password exactly as Google issues it, with the spaces between its groups gone, or null when
 * it is not one. Google makes app passwords of 16 LOWERCASE letters and shows them in four groups of
 * four. Anything else (mixed case, a digit, a dash, a space inside a group, more letters) is most
 * likely an account password, which is never sent anywhere.
 */
export function appPasswordOf(raw: string): string | null {
  const m = /^\s*([a-z]{4})\s*([a-z]{4})\s*([a-z]{4})\s*([a-z]{4})\s*$/.exec(raw);
  return m ? m.slice(1).join("") : null;
}

/** A trimmed address that can be a Google account's, or null. */
function addressOf(raw: string): string | null {
  const a = raw.trim();
  // One "@" with text on both sides, a dot in the domain, no space or control character.
  return /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(a) ? a : null;
}

/**
 * The form of a Google address that names one account: case does not matter anywhere, and for
 * gmail.com (and its old name googlemail.com) dots and a "+tag" in the name do not either (Google's
 * own rule). Used only to compare; the address stored is the one the person typed.
 */
export function googleAccountKey(address: string): string {
  const a = address.trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at <= 0) return a;
  let name = a.slice(0, at);
  let domain = a.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") name = name.split("+")[0].replace(/\./g, "");
  return `${name}@${domain}`;
}

// ── The words ──────────────────────────────────────────────────────────────────────────
// Each is complete on its own, says what happened and what to do, and names no address, password,
// URL or anything Google said.

export const NOT_AN_APP_PASSWORD =
  "This is not a Google app password, so Postern did not send it anywhere. A Google app password is " +
  "16 lowercase letters, shown in four groups of four. You make it yourself: turn on 2-Step Verification (that " +
  "only makes the app-passwords page appear), then open myaccount.google.com/apppasswords and make an " +
  "app password. Never enter your normal Google password here.";

export const APP_PASSWORD_REFUSED =
  "Google did not accept this address and app password, and nothing was saved. The possible causes, " +
  "most likely first: 1. It is the normal Google password, not an app password. 2. The app password " +
  "was mistyped or only part of it was copied. 3. The app password was deleted at " +
  "myaccount.google.com/apppasswords. 4. The address is not the Google account that made the app " +
  "password. 5. The account cannot use app passwords (a work or school administrator turned them off, " +
  "or Advanced Protection is on): connect with Google sign-in instead.";

export const STORED_PASSWORD_REFUSED =
  "Google no longer accepts the app password Postern holds for this account, and nothing was changed. " +
  "Make a new app password at myaccount.google.com/apppasswords and connect with it.";

export const NO_STORED_PASSWORD =
  "Postern holds no app password for a Google account. Connect with your Google address and an app password.";

export const CHANGED_MEANWHILE =
  "The Google app password Postern holds changed while this request was checking it, and nothing was " +
  "changed. Send the request again.";

export const ANOTHER_ADDRESS =
  "Postern already holds an app password for another Google address, and one Google account can be " +
  "connected by app password at a time. Nothing was changed. To change accounts, disconnect the " +
  "connections of the account that is there now, then connect the other address.";

function sectorWords(sectors: readonly string[]): string {
  return sectors.length === 2 ? `${sectors[0]} and ${sectors[1]}` : sectors.join(", ");
}

export function signedInOverlap(sectors: readonly string[]): string {
  const w = sectorWords(sectors);
  return (
    `Google sign-in already reads ${w} here. If this app password is for the same Google account, an ` +
    `agent would get every item in ${w} twice. Nothing was changed. Send the request again with ` +
    `otherSignIn "another-account" if it is a different Google account, or "leave-out" to connect ` +
    `only what Google sign-in does not read. To move ${w} to the app password, disconnect ${w} from ` +
    "Google sign-in first."
  );
}

function sectorRefused(sector: string): string {
  return (
    `Google refused the app password for ${sector}, so ${sector} was not connected. Mail works with ` +
    `this app password. Connect ${sector} with Google sign-in instead.`
  );
}

function notReached(sector: string, tryAgain: boolean): string {
  return tryAgain
    ? `Postern could not reach Google's ${sector} server, and nothing was saved. Try again in a few minutes.`
    : `Google's ${sector} server gave an answer Postern could not read, and nothing was saved. Try again ` +
        `later. If it keeps happening, connect ${sector} with Google sign-in.`;
}

export const USE_GOOGLE_ONBOARD =
  "A Google app password reads calendar and contacts only through POST /api/onboard/google " +
  '(with useStoredPassword: true), which checks the password with Google and asks before a sector ' +
  "is read twice. This request connects mail only.";

// ── The route ──────────────────────────────────────────────────────────────────────────

export interface StoredCredential {
  id: string;
  username: string | null;
  secretRef: string | null;
  /** Whether any connector row (any status) hangs off it: a cursor that a new address would inherit. */
  hasConnectors: boolean;
}

/** The one Gmail credential of a user, `for update` inside a transaction when `lock` is set. */
export async function storedGmail(
  q: Pick<PoolClient, "query">,
  userId: string,
  lock: boolean,
): Promise<StoredCredential | null> {
  const res = await q.query(
    `select pc.id, pc.username, pc.secret_ref,
            exists (select 1 from connectors c where c.credential_id = pc.id) as has_connectors
       from provider_credentials pc
      where pc.user_id = $1 and pc.provider = 'gmail' and pc.external_item_id is null
      ${lock ? "for update of pc" : ""}`,
    [userId],
  );
  const row = res.rows[0];
  return row
    ? {
        id: row.id,
        username: row.username ?? null,
        secretRef: row.secret_ref ?? null,
        hasConnectors: row.has_connectors === true,
      }
    : null;
}

/**
 * Does a stored Gmail credential belong to another Google account than `address`? A row with no
 * address (never written by a supported path: Gmail has required one since #121) names no account,
 * so it can be replaced.
 */
export function isAnotherAccount(storedUsername: string | null | undefined, address: string): boolean {
  return storedUsername != null && googleAccountKey(storedUsername) !== googleAccountKey(address);
}

/**
 * Does the stored credential keep `address` out? Only when it is another account AND something hangs
 * off it. A credential with no connector reads nothing and carries no cursor, and there is nothing the
 * person could disconnect to clear it, so it is removed (never taken over) rather than blocking every
 * other address for good.
 */
export function blocksAddress(stored: StoredCredential | null, address: string): boolean {
  return stored != null && stored.hasConnectors && isAnotherAccount(stored.username, address);
}

/**
 * Write the one Gmail credential for `address`, INSIDE the caller's transaction and after the caller
 * took lockGoogleAccounts and read `now` with storedGmail(…, true). Every path that creates or changes
 * a Gmail credential goes through here (this route and POST /api/credentials).
 *
 *   - The password is sealed here, after every check that can refuse, on the caller's client, so a
 *     refusal or a crash before commit leaves nothing in the vault.
 *   - The upsert changes only the row that was read under the lock, and only while its address is
 *     still the one read: it never changes a credential to another Google account. A row that
 *     appeared some other way is left as it is, and null is returned (the caller rolls back, 409).
 *   - Another account's credential with nothing hanging off it is deleted first, with its secret, so
 *     the new account gets a new id: nothing that named the old credential reaches the new account.
 *   - The password the new one replaces is deleted in the same transaction.
 *
 * Returns the credential id, or null when nothing may be written.
 */
export async function writeGmailCredential(
  client: PoolClient,
  userId: string,
  now: StoredCredential | null,
  address: string,
  password: string,
): Promise<string | null> {
  let checked = now;
  if (checked != null && isAnotherAccount(checked.username, address)) {
    if (checked.hasConnectors) return null;
    await client.query(`delete from provider_credentials where id = $1`, [checked.id]);
    if (checked.secretRef != null) await deleteSecret(checked.secretRef, client);
    checked = null;
  }
  const secretRef = await seal({ userId, provider: "gmail", purpose: "access" }, password, client);
  const cr = await client.query(
    `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
     values ($1, 'gmail', 'static_token', $2, $3, 'active')
     on conflict (user_id, provider) where external_item_id is null do update set
       secret_ref = excluded.secret_ref,
       username   = excluded.username,
       custody    = 'static_token',
       status     = 'active'
     where provider_credentials.id = $4 and provider_credentials.username is not distinct from $5
     returning id`,
    [userId, secretRef, address, checked?.id ?? null, checked?.username ?? null],
  );
  if (!cr.rows[0]) return null;
  if (checked?.secretRef != null && checked.secretRef !== secretRef) await deleteSecret(checked.secretRef, client);
  return cr.rows[0].id as string;
}

function googleConnector(): GmailAccountConnector {
  const c = getConnector("gmail");
  if (c instanceof GmailAccountConnector) return c;
  // Not registered (a test that registered nothing): the real one.
  return new GmailAccountConnector();
}

export async function postGoogleOnboard(ctx: RouteContext, raw: unknown): Promise<void> {
  const parsed = onboardBody.safeParse(raw);
  if (!parsed.success) throw new ValidationError("invalid request body");
  const body = parsed.data;
  const userId = LOCAL_USER_ID;
  const stored = await storedGmail(pool, userId, false);

  // 1 + 2: who and with what.
  let address: string;
  let password: string;
  let fresh: boolean;
  let wanted: GoogleSector[];
  if ("useStoredPassword" in body) {
    if (stored == null || stored.secretRef == null || stored.username == null) {
      sendJson(ctx.res, 409, { error: NO_STORED_PASSWORD, code: "no_stored_password" });
      return;
    }
    address = stored.username;
    password = (
      await open(stored.secretRef, { userId, provider: "gmail", purpose: "access" })
    ).toString("utf8");
    fresh = false;
    // Mail is checked, never touched: this path adds what the stored password does not read yet, and
    // nothing else (a paused or failing sector is left as it is).
    const have = await pool.query(
      `select sector from connectors where credential_id = $1 and status <> 'revoked'`,
      [stored.id],
    );
    const reads = new Set((have.rows as Array<{ sector: string }>).map((r) => r.sector));
    wanted = (["calendar", "contacts"] as GoogleSector[]).filter((s) => !reads.has(s));
  } else {
    const a = addressOf(body.address);
    if (a == null) throw new ValidationError("address must be a Google address, such as name@gmail.com");
    const p = appPasswordOf(body.appPassword);
    if (p == null) {
      sendJson(ctx.res, 422, { error: NOT_AN_APP_PASSWORD, code: "not_an_app_password" });
      return;
    }
    // Answered before Google is asked, on purpose: this edge is the loopback operator's (the Host
    // allowlist), who can already read the stored account's own mail through the operator routes, so
    // telling them a guessed address is not the stored one reveals nothing new; and asking Google first
    // would send a password that is refused anyway.
    if (blocksAddress(stored, a)) {
      sendJson(ctx.res, 409, { error: ANOTHER_ADDRESS, code: "another_address" });
      return;
    }
    address = a;
    password = p;
    fresh = true;
    wanted = [...GOOGLE_APP_PASSWORD_SECTORS];
  }

  // 3: the same account by both paths — ask, never guess.
  const overlap = await sectorsReadBy(pool, userId, "google", wanted);
  if (overlap.length > 0 && body.otherSignIn == null) {
    sendJson(ctx.res, 409, { error: signedInOverlap(overlap), code: "signed_in_overlap", sectors: overlap });
    return;
  }
  const leftOut = body.otherSignIn === "leave-out" ? overlap : [];
  const toCheck = wanted.filter((s) => !leftOut.includes(s));

  // 4: check with Google. Mail first, always (it tells a dead password from a closed DAV door).
  const connector = googleConnector();
  const cred = { username: address, appPassword: password };
  const mail = await connector.checkSector("mail", cred);
  if (mail.outcome === "refused") {
    sendJson(ctx.res, 422, {
      error: fresh ? APP_PASSWORD_REFUSED : STORED_PASSWORD_REFUSED,
      code: "app_password_refused",
    });
    return;
  }
  if (mail.outcome === "failed") {
    sendJson(ctx.res, 502, { error: notReached("mail", true), code: "google_unreachable", sector: "mail" });
    return;
  }
  const accepted: GoogleSector[] = [];
  const refused: GoogleSector[] = [];
  for (const sector of toCheck) {
    const r: SectorCheck = sector === "mail" ? mail : await connector.checkSector(sector, cred);
    if (r.outcome === "ok") accepted.push(sector);
    else if (r.outcome === "refused") refused.push(sector);
    else {
      sendJson(ctx.res, 502, {
        error: notReached(sector, r.tryAgain),
        code: r.tryAgain ? "google_unreachable" : "google_unreadable",
        sector,
      });
      return;
    }
  }

  // 5: write, all of it in one transaction (see the head of this file).
  const client = await pool.connect();
  try {
    await client.query("begin");
    await lockGoogleAccounts(client, userId);
    const now = await storedGmail(client, userId, true);
    if (fresh && blocksAddress(now, address)) {
      await client.query("rollback");
      sendJson(ctx.res, 409, { error: ANOTHER_ADDRESS, code: "another_address" });
      return;
    }
    if (!fresh && (now == null || now.secretRef !== stored?.secretRef)) {
      // The stored password changed (or went) while this request was checking the old one.
      await client.query("rollback");
      sendJson(ctx.res, 409, { error: CHANGED_MEANWHILE, code: "changed_meanwhile" });
      return;
    }
    const overlapNow = await sectorsReadBy(client, userId, "google", accepted);
    if (overlapNow.some((s) => !overlap.includes(s))) {
      await client.query("rollback");
      sendJson(ctx.res, 409, { error: signedInOverlap(overlapNow), code: "signed_in_overlap", sectors: overlapNow });
      return;
    }

    let credentialId: string;
    if (fresh) {
      const written = await writeGmailCredential(client, userId, now, address, password);
      if (written == null) {
        await client.query("rollback");
        sendJson(ctx.res, 409, { error: ANOTHER_ADDRESS, code: "another_address" });
        return;
      }
      credentialId = written;
    } else {
      credentialId = (now as StoredCredential).id;
    }

    const connectors: { connectionId: string; sector: string; status: string }[] = [];
    for (const sector of accepted) {
      const r = await client.query(
        // A new row starts; a row there already starts again unless it is paused (see the head note).
        `insert into connectors (user_id, credential_id, sector, provider, status)
         values ($1, $2, $3, 'gmail', 'active')
         on conflict (credential_id, sector) do update set status =
           case when connectors.status = 'paused' then 'paused' else 'active' end,
           activated_at = clock_timestamp()
         returning id, sector, status`,
        [userId, credentialId, sector],
      );
      connectors.push({ connectionId: r.rows[0].id, sector: r.rows[0].sector, status: r.rows[0].status });
    }
    await client.query("commit");
    sendJson(ctx.res, 201, {
      credentialId,
      provider: "gmail",
      connectors,
      refused: refused.map((sector) => ({ sector, message: sectorRefused(sector) })),
      leftOut,
    });
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
