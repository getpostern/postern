// One Google account by ONE app password — the COMPOSITE registered as provider "gmail" (plan
// docs/specs/google-by-one-app-password.md, ADR 0043). One `gmail` credential (the Google address +
// an app password) serves up to three read-only sectors: mail over IMAP (the unchanged
// GmailConnector), calendar over CalDAV and contacts over CardDAV (the iCloud DAV classes, with the
// Google DAV profile from dav-core). Same shape as AppleConnector (apple.ts), for the same reason:
// the registry keys by provider, so one provider serving several sectors registers ONE connector that
// routes on the connection's sector and on the record's object.
//
// WHY THE KEY STAYS "gmail". Every Gmail connection made before this change carries it, and the vault
// binds the provider into each sealed secret (src/secrets/index.ts), so a new key would orphan the
// stored app passwords. Keeping the key keeps every existing credential, secret, connector row,
// cursor and warm IMAP session exactly as they were.
//
// NOTHING IS READ ON UPGRADE. Only connector rows are scheduled, and this file creates none. A Gmail
// credential that had a mail connector before the upgrade still has only that one; calendar and
// contacts exist only after the person asks for them (POST /api/onboard/google), and that request
// checks the password first. The policy is Gmail's, unchanged.
//
// SECURITY: ctx.secret is the app password and ctx.username the Google address. Neither is logged or
// put in an error; the sub-connectors and dav-core keep that rule (see their headers).

import type { Connector, RawRecord, SyncContext, SyncPolicy, ActionSpec, ActionResult } from "./types.js";
import { GmailConnector } from "./gmail.js";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { IcloudContactsConnector } from "./icloud-contacts.js";
import {
  type DavConnectorNames,
  type DavCredential,
  type DavKind,
  type DavTransportFactory,
  googleDavTransportFactory,
} from "./dav-core.js";
import { RetryableError } from "../sync/errors.js";
import { withPartClaims } from "./composite-claims.js";

/** How the calendar and contacts sides name themselves (messages start `gmail:`, like mail's). */
export const GOOGLE_NAMES: DavConnectorNames = {
  provider: "gmail",
  missingCredential: "gmail: missing app password or Google address",
};

/** The sectors one Google app password can serve, in the order they are checked and created. */
export const GOOGLE_APP_PASSWORD_SECTORS = ["mail", "calendar", "contacts"] as const;
export type GoogleSector = (typeof GOOGLE_APP_PASSWORD_SECTORS)[number];

/** What the connect-time check of one sector found. `message` is secret-free. */
export type SectorCheck =
  | { outcome: "ok" }
  | { outcome: "refused" }
  | { outcome: "failed"; tryAgain: boolean; message: string };

/** The mail part: a mail connector that can also check a sign-in without reading anything. */
export type GmailMailPart = Connector & {
  checkSignIn(address: string, password: string): Promise<"ok" | "refused" | "failed">;
};

/** The parts (injectable for tests; production builds the real ones). */
export interface GmailAccountParts {
  mail?: GmailMailPart;
  calendar?: Connector;
  contacts?: Connector;
  /** The DAV transport the calendar and contacts parts, and the connect check, use. */
  dav?: DavTransportFactory;
}

export class GmailAccountConnector implements Connector {
  readonly provider = "gmail";
  // Placeholders for the single-sector fields; routing is on ctx.sector / rec.object. Mail is the
  // default route, as it was when "gmail" meant mail only.
  readonly sector = "mail";
  readonly objectType = "message";
  /**
   * Gmail's own policy: the scheduler resolves policy by provider. Its claims (the record of changes)
   * are the ones the parts declare: the runner checks them against this policy, and the parts are what
   * write (composite-claims.ts).
   */
  readonly policy: SyncPolicy;
  /** Read-only in every sector. */
  readonly actions: ActionSpec[] = [];

  private readonly mail: GmailMailPart;
  private readonly calendar: Connector;
  private readonly contacts: Connector;
  private readonly dav: DavTransportFactory;

  constructor(parts: GmailAccountParts = {}) {
    this.dav = parts.dav ?? googleDavTransportFactory;
    this.mail = parts.mail ?? new GmailConnector();
    this.calendar = parts.calendar ?? new IcloudCalendarConnector(this.dav, { names: GOOGLE_NAMES });
    this.contacts = parts.contacts ?? new IcloudContactsConnector(this.dav, { names: GOOGLE_NAMES });
    this.policy = withPartClaims(this.mail.policy, [this.mail, this.calendar, this.contacts]);
  }

  private forSector(sector: string | undefined): Connector {
    if (sector === "calendar") return this.calendar;
    if (sector === "contacts") return this.contacts;
    return this.mail;
  }

  private forObject(object: string | undefined): Connector {
    if (object === "calendar_event") return this.calendar;
    if (object === "contact") return this.contacts;
    return this.mail;
  }

  sync(ctx: SyncContext): AsyncIterable<RawRecord> {
    return this.forSector(ctx.sector).sync(ctx);
  }

  /** Only a mail cursor can survive a window change (the window is a mail concept). */
  keepsCursorOnWindowChange(cursor: string, sector: string): boolean {
    return sector === "mail" && this.mail.keepsCursorOnWindowChange?.(cursor, sector) === true;
  }

  normalize(rec: RawRecord): unknown {
    return this.forObject(rec.object).normalize(rec);
  }

  strongKeys(rec: RawRecord): Record<string, string> {
    return this.forObject(rec.object).strongKeys(rec);
  }

  /** Only mail has the live body drill; calendar and contacts are fully cached. */
  async fetchRecordLive(ctx: SyncContext, sourceObjectId: string): Promise<unknown> {
    const sub = this.forSector(ctx.sector);
    if (typeof sub.fetchRecordLive !== "function") {
      throw new Error(`gmail: live record fetch not supported for sector "${ctx.sector ?? "mail"}"`);
    }
    return sub.fetchRecordLive(ctx, sourceObjectId);
  }

  async execute(): Promise<ActionResult> {
    throw new Error("GmailAccountConnector has no actions (Google mail, calendar and contacts are read-only)");
  }

  /**
   * The connect-time check of one sector, with the exact address and password that would be stored.
   * Mail logs in and out over IMAP. Calendar and contacts list the account's collections, as the
   * first sync would, so a refusal, an answer Postern cannot read or an account with nothing to list
   * is found now instead of as a connection with no rows. Nothing is read beyond the listing, nothing
   * is written anywhere, and nothing is logged.
   */
  async checkSector(sector: GoogleSector, cred: DavCredential): Promise<SectorCheck> {
    if (sector === "mail") {
      const r = await this.mail.checkSignIn(cred.username, cred.appPassword);
      if (r === "ok") return { outcome: "ok" };
      if (r === "refused") return { outcome: "refused" };
      return { outcome: "failed", tryAgain: true, message: "gmail: mail server unreachable" };
    }
    const kind: DavKind = sector === "calendar" ? "caldav" : "carddav";
    try {
      await this.dav(cred).discover(kind);
      return { outcome: "ok" };
    } catch (err) {
      if (err instanceof Error && err.name === "DavRefusedError") return { outcome: "refused" };
      const message =
        err instanceof Error && err.message.startsWith("gmail:") ? err.message : `gmail: ${sector} check failed`;
      return { outcome: "failed", tryAgain: err instanceof RetryableError, message };
    }
  }
}
