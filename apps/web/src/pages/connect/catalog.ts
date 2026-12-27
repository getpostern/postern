// The connect catalog — the nine connectable sources + the Add-a-source grid, ported from the Paper
// design (app 01KY3S7JMA16R0QZVSX084WWDD): `Add a source` 1WR-0 and the nine connect screens
// (25W-0 587-0 559-0 529-0 · 2C9-0 5B9-0 5EC-0 · 5HD-0 · 2F2-0). Every string here started as the
// design's own copy, read via get_jsx — nothing is invented.
//
// THE CARD COPY NOW DIVERGES FROM THE PLATE in two waves, deliberately, under #106 and build-notes
// §17.0 ("where a plate and the shipped code disagree about what the API SERVES, the code wins and
// the plate is corrected"). A plate correction is owed for each:
//   1. Apple Health step 1 drew "add the Postern Health shortcut — scan the code or open the link".
//      No shortcut is published, no endpoint serves one, and there is no link — the screen drew an
//      empty QR placeholder where the code would be. A first instruction that cannot be followed.
//   2. Apple Health's footnote claimed Postern "backs it up". Postern keeps the metrics a device
//      chooses to push, from the day pushing starts; that is a faithful cache, not a backup.
//   3. Apple Health's `cta` was "Add the Postern Health shortcut", the label of the disabled button
//      #106 §2b removed. It now names the button the screen actually draws.
//   4. (#121, the G1 fresh-install walkthrough, 2026-07-29/30) The Google, Gmail, Microsoft and
//      Apple Health steps now carry the traps a stranger hit LIVE, per docs/product/
//      onboarding-guide.md §3: Google's API-enablement + consent-screen/Test-users steps and the
//      two consent screens; Gmail's 2SV precondition + the direct app-passwords URL; Microsoft's
//      exact account-type and platform option names + "skip API permissions"; Apple Health leads
//      with Health Auto Export (the path that verifiably runs in production) rather than a
//      hand-built Shortcut. Steps gained an optional `warn` lane for these proven wrong turns.
// The plate's FORM is untouched by all of these — only claims about what is served and what the
// walkthrough proved a stranger needs.
//
// This is a STATIC product catalog (no fetch): the gateway exposes no "list providers" route, so the
// set of connectable sources is a product fact the Console owns. Each entry drives a LIVE typed REST
// call when the operator connects (see connectApi.ts).
//
// `providerKey` is the EXACT string the backend registers (`src/connectors/*.ts` → `readonly
// provider`): apple · gmail · simplefin · home_assistant · microsoft · google · whoop · plaid ·
// apple_health. `tile` is the ported ProviderTile id. `slug` is the URL segment (/connect/:slug) AND
// the field-guide slug on the public site — one string, two uses, no mapping to keep in step
// (#136; see `guideUrl` at the foot of this file).
//
// Provider taxonomy is honest (#55): Apple/iCloud (mail+calendar+contacts) and Apple Health (device
// push) are distinct cards. Google is ONE card with two ways in (ADR 0043; a-console-that-says-less
// Acceptance 8, design note `a-console-that-says-less.unit2.design.md`): `gmail` is the first way, one
// app password for mail (IMAP), calendar (CalDAV) and contacts (CardDAV), and the card opens it;
// `google` is the second, Google sign-in with your own app, for calendar and contacts only (it never
// asks for a Gmail scope, ADR 0002). It has a screen and a route, and no card of its own. Each screen
// names the other in one line and a link (`otherPath`).

import type { ProviderId } from "../../marks";
import type { Sector } from "../../marks";
import type { OAuthProvider } from "../../api/client";

/** The four credential shapes the connect template adapts its middle to (build-notes §2.1). */
export type Custody = "paste" | "oauth" | "plaid" | "device";

/** One field the paste/oauth configure card collects. `wire` names which submit argument it feeds. */
export interface ConnectField {
  /** Small-caps field label (e.g. "Apple ID"). */
  label: string;
  /** Placeholder shown when empty (the design's own ghost text). */
  placeholder: string;
  /** Monospace input (tokens/secrets) vs body input (ids/addresses). */
  mono?: boolean;
  /** Masked input — value never echoed to the DOM as plain text (secrets/passwords/tokens). */
  secret?: boolean;
  /** Which submit argument this field supplies. */
  wire: "username" | "secret" | "instanceUrl" | "clientId" | "clientSecret";
  /** An always-visible line under the input, for a constraint the placeholder cannot carry.
   *  Not an error: it is rendered whether or not the field is valid. */
  hint?: string;
}

/** The proof of a claim, folded under it (kit `FoldedNote`): closed on load, opened by the person.
 *  `about` names the claim for a screen reader ("Why? {about}"); `note` is at most 60 words. */
export interface Fold {
  about: string;
  note: string;
}

/** One numbered "at the source" step. `redirect` splices the templated redirect URI inline (OAuth). */
export interface ConnectStep {
  before: string;
  /** When true, the gateway-served redirect URI is rendered — copyable — after `before` (the
   *  guide's rule: pasted, never hand-typed). The old inline `after` tail was removed with the
   *  Copyable: a block box ends the sentence, so trailing prose belongs in `before` or `warn`. */
  redirect?: boolean;
  /** An always-visible caution under the step, for a wrong turn PROVEN live (the G1 walkthrough,
   *  #121). The step-grain sibling of `ConnectField.hint`: not an error, rendered whether or not
   *  anything is wrong — it exists so the wrong turn is named BEFORE it is taken. */
  warn?: string;
}

export interface ProviderDef {
  slug: string;
  providerKey: string;
  tile: ProviderId;
  name: string;
  custody: Custody;
  /** Every sector the credential fans out to (the connect footer's chips + the card's sector run). */
  sectors: Sector[];
  /** The sector a single-connector paste/device credential is created against. Undefined for the
   *  Apple fan-out (server-side) and for OAuth (auto-created from scopes). */
  connectSector?: Sector;

  // ── Add-a-source card (1WR-0) ── only on a source with a card of its own (`CardDef`). Google
  // sign-in has none: it is the second way into the Google card.
  /** The card's one-line descriptor under the name. */
  cardSub?: string;
  /** The card's mono sector caption, beside the sector specimens ("Mail · Calendar · Contacts",
   *  "Finance · small fee", …). Named for the run, not for the dots it used to sit next to (§17.2). */
  cardSectorRun?: string;

  // ── Connect screen (masthead) ──
  /** The italic line under the provider name on the connect screen. */
  mastheadSub: string;

  // ── Connect screen (left column: steps at the source) ──
  stepsHeader: string;
  steps: ConnectStep[];
  footnote: string;
  /** The folded proof of the footnote's last claim, when it has one. */
  footnoteWhy?: Fold;

  // ── Connect screen (right card) ──
  /** The right-card small-caps header ("Paste it here" / "Configure the app" / "Your ingest endpoint"). */
  formHeader: string;
  fields: ConnectField[];
  /** The primary submit label. */
  cta: string;
  /** The "creates {sectors} — …" footer line after the sector chips. */
  createsLine: string;
  /** One line under the right card's header, in ink, for the thing a person must not get wrong on
   *  this form (the Google app-password card: this is not a Google sign-in). */
  formLead?: string;
  /** The other way to connect the same account, with WHEN to take it: one block and an in-app link
   *  to that screen (ADR 0043: Google's two ways name each other). `why` folds the proof of `when`. */
  otherPath?: { when: string; why?: Fold; label: string; slug: string };

  // ── OAuth-specific ──
  oauthProvider?: OAuthProvider;
  /** Confidential clients (google/whoop/plaid) require a client secret; public (microsoft) does not. */
  confidential?: boolean;
}

/** A source with its own card on Add a source: the card copy is required. */
export type CardDef = ProviderDef & { cardSub: string; cardSectorRun: string };

// ── Paste-token sources ──

const ICLOUD: CardDef = {
  slug: "icloud",
  providerKey: "apple",
  tile: "apple",
  name: "iCloud",
  custody: "paste",
  sectors: ["mail", "calendar", "contacts"],
  cardSub: "Apple ID + app-specific password",
  cardSectorRun: "Mail · Calendar · Contacts",
  mastheadSub: "Apple ID + app-specific password",
  stepsHeader: "Get your app-specific password",
  steps: [
    { before: "Sign in at appleid.apple.com with your Apple ID." },
    { before: "Under Sign-In & Security → App-Specific Passwords, generate a new one." },
    { before: 'Name it "Postern" and copy the xxxx-xxxx-xxxx-xxxx code.' },
  ],
  // "Apple ID password" is the plate's wording and is the correct one: the thing Postern never sees
  // is specifically the Apple ID password, and naming it that way is what separates it from the
  // app-specific password on the next line. The service is iCloud; the credential is an Apple ID
  // app-password (§18.4.1), so "Apple ID" stays everywhere the CREDENTIAL is named.
  // "scoped" was false: an app password has no scopes (the same correction ADR 0043 made for Google).
  footnote:
    "Postern never sees your Apple ID password. This revocable app-specific password is sealed in the local vault.",
  formHeader: "Paste it here",
  fields: [
    { label: "Apple ID", placeholder: "you@icloud.com", wire: "username" },
    { label: "App-specific password", placeholder: "xxxx-xxxx-xxxx-xxxx", mono: true, secret: true, wire: "secret" },
  ],
  cta: "Connect iCloud",
  createsLine: "— from this one credential.",
};

// ONE Google account by ONE app password: mail over IMAP, calendar over CalDAV, contacts over CardDAV
// (ADR 0043, plan docs/specs/google-by-one-app-password.md). The fan-out is server-side
// (POST /api/onboard/google), so there is no single `connectSector`. The slug stays `gmail`: it is the
// route and the field-guide slug, and the provider key the backend registers. The NAME and the MARK are
// Google's: this is the Google card on Add a source, and its first way in (Unit 2 design note §1).
//
// The plan's first-time-user defect is why the copy reads as it does: a stranger took this form for a
// Google sign-in, and believed Google makes the app password once 2-Step Verification is on. So the
// steps come first and say the person makes it; the field label says it is not the Google password;
// and one ink line at the top of the card (`formLead`) says never to enter the normal one.
const GMAIL: CardDef = {
  slug: "gmail",
  providerKey: "gmail",
  tile: "google",
  name: "Google",
  custody: "paste",
  sectors: ["mail", "calendar", "contacts"],
  // The card names both ways: Google sign-in has no card of its own, so a person whose account cannot
  // make an app password must still see that this card is theirs.
  cardSub: "one app password, or Google sign-in",
  cardSectorRun: "Mail · Calendar · Contacts",
  mastheadSub: "mail, calendar and contacts, by one app password",
  stepsHeader: "Make an app password yourself",
  steps: [
    {
      // The page the next step needs DOES NOT EXIST until 2SV is on (G1 walkthrough, #121), and turning
      // 2SV on does not make a password: the person makes it, in step 2.
      before: "Turn on 2-Step Verification at myaccount.google.com. It only unlocks the app-passwords page.",
    },
    {
      // The DIRECT URL is the working instruction (onboarding-guide §2 Gmail): the Security page's
      // search does not find the page. Google shows the password in one dialog only; its format is
      // the field's ghost text.
      before:
        "Open myaccount.google.com/apppasswords and make an app password yourself, named Postern. Copy it now: Google shows it once.",
      warn: "Go to that address directly: the Security page’s search does not find it.",
    },
    { before: "Paste your Google address and that app password here." },
  ],
  // "Scoped" was false: an app password has no scopes, and opens more than these three services
  // (ADR 0043). What is true is what Postern does with it. "Google does not promise" is said once, on
  // the other-way line, where it decides the path.
  footnote:
    "The app password can do more than read. Postern only reads, every calendar included, and seals it in the local vault.",
  formHeader: "Paste it here",
  formLead: "This is not a Google sign-in. Never enter your Google password here.",
  fields: [
    { label: "Google address", placeholder: "you@gmail.com", wire: "username" },
    {
      label: "App password (not your Google password)",
      placeholder: "xxxx xxxx xxxx xxxx",
      mono: true,
      secret: true,
      wire: "secret",
      hint: "Spaces are fine.",
    },
  ],
  cta: "Connect with app password",
  createsLine: "— from one app password.",
  // The other way, in one block: the caveat that decides it, and when to take it. The reasons an
  // account cannot make one fold under that claim. "For a second Google account" is said by the
  // already-connected notice, the one state where it applies; "main calendar only" by the sign-in
  // screen's creates line.
  otherPath: {
    when: "Google does not promise app passwords for calendar and contacts. If it stops working there, or your account cannot make one, use Google sign-in.",
    why: {
      about: "which accounts cannot make one",
      note: "A work or school administrator can turn app passwords off. An account in Advanced Protection cannot make one either.",
    },
    label: "Connect with Google sign-in →",
    slug: "google",
  },
};

/**
 * SimpleFIN Bridge, where a person links their banks and requests the access URL. Stated once, so a
 * page that names the Bridge (the connection detail links it) does not write the address a second
 * time. The connect screen prints its host as text: a provider's console is never an anchor here.
 */
export const SIMPLEFIN_BRIDGE_URL = "https://bridge.simplefin.org";
const SIMPLEFIN_BRIDGE_HOST = new URL(SIMPLEFIN_BRIDGE_URL).host;

const SIMPLEFIN: CardDef = {
  slug: "simplefin",
  providerKey: "simplefin",
  tile: "simplefin",
  name: "SimpleFIN",
  custody: "paste",
  sectors: ["finance"],
  connectSector: "finance",
  cardSub: "access URL from the Bridge",
  cardSectorRun: "Finance · small fee",
  mastheadSub: "access URL from the Bridge",
  stepsHeader: "Get your access URL",
  steps: [
    { before: `Create an account at ${SIMPLEFIN_BRIDGE_HOST} (a small monthly or yearly fee).` },
    { before: "Connect your banks in the Bridge, then request an access URL." },
    { before: "Copy the setup token — or the full access URL." },
  ],
  footnote:
    "Postern never sees your bank logins — SimpleFIN's Bridge holds those. Postern gets a read-only access URL, sealed in the local vault.",
  formHeader: "Paste it here",
  fields: [
    { label: "Access URL", placeholder: `https://…@${SIMPLEFIN_BRIDGE_HOST}/…`, secret: true, wire: "secret" },
  ],
  cta: "Connect SimpleFIN",
  // Where the banks are linked is the footnote's custody sentence and step 2: said once.
  createsLine: "— read-only.",
};

const HOME_ASSISTANT: CardDef = {
  slug: "home-assistant",
  providerKey: "home_assistant",
  tile: "homeassistant",
  name: "Home Assistant",
  custody: "paste",
  sectors: ["home"],
  connectSector: "home",
  cardSub: "long-lived token + instance URL",
  cardSectorRun: "Home · can act",
  mastheadSub: "long-lived token + instance URL",
  stepsHeader: "Create a long-lived token",
  // The tokens live on the profile's SECURITY tab in current Home Assistant releases (its own docs:
  // "User profile > Security tab"); scrolling the default tab never reaches them, which is where a
  // first user got stuck. The names follow Home Assistant's sentence-case labels.
  steps: [
    { before: "Open Home Assistant → your profile (bottom-left)." },
    { before: "Open the Security tab, then scroll to Long-lived access tokens → Create token." },
    { before: 'Name it "Postern" and copy the token — it’s shown once.' },
  ],
  // "HA" is this repo's shorthand, not the reader's — the person is looking at a screen headed Home
  // Assistant and has never met the abbreviation (#106).
  // "state changes stream in live" broke the grammar's one phrasing ("Instant — connected", served
  // only while the stream is connected); "reads AND acts" is the creates line.
  footnote: "The token can do only what your Home Assistant user can do. It is sealed in the local vault.",
  formHeader: "Paste it here",
  fields: [
    // An mDNS `.local` name may not resolve where the gateway runs: never inside a container, and on the npm
    // install only where the machine runs an mDNS resolver (most Linux servers do not). So the example a user
    // copies has to be a LAN IP, and the constraint has to be beside the input they are typing into (#96 §3).
    // We TEACH it; we do not reject `.local` in validateShape: where mDNS resolves, it is a fine address. The
    // headless fallback for the same address is HA_URL in the npm install's settings.env (src/local/settings.ts).
    // "Your machine's LAN IP" was not enough on its own: Home Assistant's network page lists several
    // addresses, and a first user could not tell which one was meant. So the hint says where to look
    // and which one to take — the same words the setup guide gives an agent.
    {
      label: "Instance URL",
      placeholder: "http://192.168.1.50:8123",
      wire: "instanceUrl",
      // "usually 8123" is the ghost text.
      hint: "Use the connected adapter’s IPv4 address and port, from Settings → System → Network. A .local name may not resolve where Postern runs.",
    },
    { label: "Long-lived token", placeholder: "paste the token", mono: true, secret: true, wire: "secret" },
  ],
  cta: "Connect Home Assistant",
  createsLine: "— the only sector that can act, not just read.",
};

// ── OAuth (BYO app) sources ──

const MICROSOFT: CardDef = {
  slug: "microsoft",
  providerKey: "microsoft",
  tile: "microsoft",
  name: "Microsoft",
  custody: "oauth",
  oauthProvider: "microsoft",
  confidential: false,
  sectors: ["mail", "calendar", "contacts"],
  cardSub: "client ID only, no secret",
  cardSectorRun: "Mail · Calendar · Contacts",
  mastheadSub: "register your own app, then consent",
  stepsHeader: "Register your app",
  // The two questions the G1 walkthrough had to stop and ask (#121, onboarding-guide §2 Microsoft):
  // which account types, and which platform. Both exact option names are on the card now, and the
  // one silently-expensive wrong pick (SPA) is named with its consequence.
  steps: [
    {
      before:
        'Sign in at entra.microsoft.com → App registrations → New registration. Supported account types: "Any Entra ID Tenant + Personal Microsoft accounts".',
    },
    {
      before: 'Add this redirect URI under the platform "Public client/native (mobile & desktop)":',
      redirect: true,
      warn: 'Also listed as "Mobile and desktop applications". Not Single-page application (SPA): it caps sign-ins at 24 hours.',
    },
    {
      before: "Register, then copy the Application (client) ID from Overview. Skip API permissions: you grant scopes at sign-in.",
    },
  ],
  // "No secret" is the disabled field's ghost text and the card's sub-line.
  footnote: "Postern holds only a scoped, revocable token, and refreshes it on its own.",
  formHeader: "Configure the app",
  fields: [
    { label: "Application (client) ID", placeholder: "00000000-0000-0000-0000-000000000000", wire: "clientId" },
    { label: "Client secret", placeholder: "not required — public client (PKCE)", mono: true, wire: "clientSecret" },
  ],
  cta: "Save & sign in with Microsoft",
  createsLine: "— from this one consent.",
};

const GOOGLE: ProviderDef = {
  slug: "google",
  providerKey: "google",
  tile: "google",
  name: "Google",
  custody: "oauth",
  oauthProvider: "google",
  confidential: true,
  // calendar + contacts ONLY: sign-in never asks for a Gmail scope (ADR 0002), so mail is read only
  // by the app-password path (the `gmail` card). The Add-a-source card artboard drew three dots incl.
  // Mail; that is drift — the Google connect screen (5B9-0) and the backend both fan out to
  // calendar+contacts. Ported honest; drift reported. This is the SECOND way into the Google card
  // (ADR 0043): no card of its own, a screen and a route that stay (the OAuth return lands here, and
  // Settings links here to edit the app). It names the first way (`otherPath`).
  sectors: ["calendar", "contacts"],
  mastheadSub: "Google sign-in, with your own app",
  stepsHeader: "Register your app",
  // Every step and warn below is a dead-end hit LIVE on the G1 fresh-install walkthrough (#121,
  // onboarding-guide §2 Google): the missing API-enablement step (with the legacy-Contacts-API
  // decoy — the cause of the 403-after-consent, twice), the missing consent-screen/Test-users step
  // (Google refuses the app's own creator until listed), and the two consent screens that read as
  // failures. NEVER add a Gmail scope or suggest enabling the Gmail API here (ADR 0002 — it would
  // trigger Google's annual CASA assessment for every self-hosted deployment); mail stays on the
  // app-password path.
  //
  // Each wrong turn keeps ONE line here, at the step where it is taken. What it costs (the 403 after a
  // good consent, the prominent button that ends the sign-in, a consent that grants nothing) is in the
  // field guide, linked at the top of these steps (cut list 4.3, rule 4).
  steps: [
    {
      before:
        'At console.cloud.google.com, pick or create one project for every step here. Under APIs & Services → Library, enable "Google Calendar API" and "People API".',
      warn: 'Not the legacy "Contacts API": contacts come through the People API.',
    },
    {
      before:
        "Set up the OAuth consent screen first, with audience External. Under Test users, add your own address: Google refuses anyone not listed.",
      // The Testing status is this same screen's: the 7-day expiry and its way out belong here.
      warn: "In Testing, Google ends access every 7 days. For a personal app, In production stops that: a form, not a review.",
    },
    {
      before: "Create an OAuth client, type Web application, and paste this redirect URI:",
      redirect: true,
    },
    {
      before: "Copy the client ID and client secret into the card here, then sign in.",
      warn: 'On "Google hasn’t verified this app", click the small Continue link. On the scopes screen, tick every box: they start empty.',
    },
  ],
  footnote: "The client secret is sealed in the local vault.",
  formHeader: "Configure the app",
  fields: [
    { label: "Client ID", placeholder: "…apps.googleusercontent.com", wire: "clientId" },
    { label: "Client secret", placeholder: "GOCSPX-…", mono: true, secret: true, wire: "clientSecret" },
  ],
  cta: "Save & sign in with Google",
  createsLine: "— from this one consent, main calendar only. Mail connects only by app password.",
  otherPath: {
    when: "Or use one app password: mail, contacts and every calendar, with no Cloud project. Google does not promise it for calendar and contacts.",
    label: "Connect with an app password →",
    slug: "gmail",
  },
};

const WHOOP: CardDef = {
  slug: "whoop",
  providerKey: "whoop",
  tile: "whoop",
  name: "Whoop",
  custody: "oauth",
  oauthProvider: "whoop",
  confidential: true,
  sectors: ["health"],
  cardSub: "client ID + secret",
  cardSectorRun: "Health",
  mastheadSub: "register your own app, then consent",
  stepsHeader: "Register your app",
  steps: [
    { before: "Sign in at developer.whoop.com and create a new app." },
    // The redirect renders as a copyable block, so the offline-scope clause rides the sentence
    // BEFORE it rather than dangling after the box.
    { before: "Request the offline scope, and add this redirect URI:", redirect: true },
    { before: "Copy the client ID and client secret." },
  ],
  footnote: "The client secret is sealed in the local vault.",
  formHeader: "Configure the app",
  fields: [
    { label: "Client ID", placeholder: "your Whoop client id", wire: "clientId" },
    { label: "Client secret", placeholder: "your Whoop secret", mono: true, secret: true, wire: "clientSecret" },
  ],
  cta: "Save & sign in with Whoop",
  createsLine: "— recovery, sleep and day-strain, read-only.",
};

// ── Plaid (BYO app + hosted Link) ──

const PLAID: CardDef = {
  slug: "plaid",
  providerKey: "plaid",
  tile: "plaid",
  name: "Plaid",
  custody: "plaid",
  confidential: true,
  sectors: ["finance"],
  connectSector: "finance",
  cardSub: "connect banks in a hosted flow",
  cardSectorRun: "Finance · paid coverage",
  mastheadSub: "register your app, then link banks",
  stepsHeader: "Register your app",
  steps: [
    { before: "Sign in at dashboard.plaid.com → Developers → Keys." },
    { before: "Copy your client_id and the Production secret." },
    { before: "New US and Canada teams start on the free Trial, no Production request. An older team requests Production access first." },
  ],
  // "paid coverage" is the card's sector run. "Console defaults to Production" overstated a choice: the
  // Console always sends production (connectApi.ts `startPlaid`), so there is nothing to default.
  footnote:
    "The secret is sealed in the local vault. Banks link on Plaid’s own page: Postern never sees your bank login.",
  formHeader: "Configure the app",
  fields: [
    { label: "Client ID", placeholder: "your Plaid client_id", wire: "clientId" },
    { label: "Secret", placeholder: "your Production secret", mono: true, secret: true, wire: "clientSecret" },
  ],
  cta: "Save & add a bank",
  // What a Plaid link reads, where the person decides to link (a-brokerage-by-plaid-links-as-empty): holdings
  // through Plaid are not read in this release (src/connectors/plaid.ts HOLDINGS_GATE_READS_LISTED_ACCOUNTS).
  createsLine: "— read-only: bank and card accounts with their transactions. No holdings.",
};

// ── Apple Health (on-device push) ──

const APPLE_HEALTH: CardDef = {
  slug: "apple-health",
  providerKey: "apple_health",
  tile: "apple_health",
  name: "Apple Health",
  custody: "device",
  sectors: ["health"],
  connectSector: "health",
  cardSub: "your iPhone pushes here",
  cardSectorRun: "Health · on-device",
  mastheadSub: "your iPhone pushes here",
  stepsHeader: "Set up the push",
  // HAE-FIRST (#121, onboarding-guide §2 Apple Health): the shortcut-first framing led with the
  // path nobody has verified long-term, while the Health Auto Export app is what has run in
  // production since June — so the app leads, with the exact settings that work, and the hand-built
  // Shortcut stays as the alternative beside the payload template. Still NO Postern-published
  // shortcut to scan or open (#106: never claim more than the data supports).
  //
  // "samples stream in" broke the grammar (a webhook is "Device controlled"; nothing streams), and the
  // Shortcut route is said once, inside "Build the request yourself" on the right. The header the secret
  // travels in is said where the secret is shown.
  steps: [
    { before: "Create your ingest endpoint on the right: its URL and secret." },
    {
      before: "In the Health Auto Export app, add a REST API automation to that endpoint.",
      warn: "Settings that work: JSON · export version v2 · file length day · Aggregate Data on. REST automations may need its paid tier.",
    },
    { before: "Pick your metrics and schedule, then run it once." },
  ],
  // "so Postern backs it up" claimed more than is true: Postern keeps the metrics your device chooses
  // to send, from the day you start sending them — that is a faithful cache of a push, not a backup of
  // your Health store (#106). "the shortcut posts" named the path the steps no longer lead with: what
  // posts is the phone, whichever app does it.
  footnote:
    "Your phone posts straight to your own gateway, with no third party between. An agent sees only what it pushes.",
  footnoteWhy: {
    about: "an agent sees only what your phone pushes",
    note: "Nothing can read Apple Health from off your phone.",
  },
  formHeader: "Your ingest endpoint",
  fields: [],
  cta: "Create your ingest endpoint",
  createsLine: "— your device pushes on its own schedule; Postern cannot pull.",
};

/** Every source, in the Add-a-source grid order (paste · oauth · hosted · device). */
export const PROVIDERS: ProviderDef[] = [
  ICLOUD,
  GMAIL,
  SIMPLEFIN,
  HOME_ASSISTANT,
  MICROSOFT,
  GOOGLE,
  WHOOP,
  PLAID,
  APPLE_HEALTH,
];

/** The Add-a-source grid, grouped exactly as the design lays it out (1WR-0). */
export interface AddSourceGroup {
  header: string;
  gloss?: string;
  providers: CardDef[];
}

// Google is one card, in "Paste a token" where its first way is (ADR 0043; Unit 2 design note §1).
// Google sign-in is reached from that card's screen, so "Sign in with the provider" holds the two
// sources whose only way is a sign-in.
export const ADD_SOURCE_GROUPS: AddSourceGroup[] = [
  {
    header: "Paste a token",
    gloss: "link it at the source, then paste what it gives you",
    providers: [ICLOUD, GMAIL, SIMPLEFIN, HOME_ASSISTANT],
  },
  {
    header: "Sign in with the provider",
    gloss: "register your own app once, then click through consent",
    providers: [MICROSOFT, WHOOP],
  },
  { header: "Hosted link", providers: [PLAID] },
  { header: "On your device", providers: [APPLE_HEALTH] },
];

/** Resolve a URL slug to its provider def, or undefined for an unknown slug. */
export function providerBySlug(slug: string | undefined): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.slug === slug);
}

/**
 * Every provider key whose live connection means this card's account is connected: its own, and its
 * other way's (`otherPath`, the catalog's one statement that two screens connect the same account).
 * The Google card is connected for a live `gmail` OR a live `google` connection; every other card has
 * one way, so one key.
 */
export function waysIn(def: ProviderDef): string[] {
  const other = def.otherPath ? providerBySlug(def.otherPath.slug) : undefined;
  return other ? [def.providerKey, other.providerKey] : [def.providerKey];
}

// ── The field guides on the public site (#136) ──

/**
 * Where the field guides live — stated ONCE, and never derived from the box this Console happens to
 * run on.
 *
 * A gate's own origin, remote-access host, exposure state and env say nothing about where the guides
 * are published: Postern ships to strangers' machines, on loopback and behind Funnels, and every one
 * of those installs reads the same public site. Deriving this from anything local would give each
 * install a different (mostly broken) answer to a question that has one.
 */
const GUIDES_ORIGIN = "https://docs.getpostern.com";

/**
 * The field guide for a source — `https://docs.getpostern.com/connect/<slug>` (#149: the guides
 * moved from the landing site to the docs site, 2026-08-08).
 *
 * The catalog `slug` IS the guide slug. The docs site publishes `/connect/<slug>` for google ·
 * microsoft · icloud · plaid · simplefin · whoop · home-assistant · apple-health (`gmail` is a
 * docs-side redirect to the google guide, mirroring the landing site's alias; `remote-access`
 * lives under `/start/`, not `/connect/` — see REMOTE_ACCESS_GUIDE_URL below), so the mapping is
 * the identity and there is no second table to drift.
 *
 * ONE derivation, deliberately: nine hand-typed URLs is how one renamed page 404s from a shipped
 * Console — silently, because nothing in this repo can see the site's routes — and how the tenth
 * provider ships linkless. Add a source, and its guide link exists the same commit.
 *
 * `encodeURIComponent` so a slug can never grow the URL an extra path segment, a query string or a
 * fragment. The guide URL carries NO parameters, ever: nothing about this gate — not its host, not a
 * connection id, not which step failed — travels to the public site.
 */
export function guideUrl(def: ProviderDef): string {
  return guideUrlForSlug(def.slug);
}

/**
 * The same derivation for a guide that is NOT a connectable source.
 *
 * `remote-access` is published on the site and has no catalog entry — it is the Tailscale + Funnel
 * walkthrough behind the hosted-connect page's step 1 — so `guideUrl(def)` cannot reach it. The
 * general form lives HERE, beside `GUIDES_ORIGIN`, rather than beside its caller: the whole point of
 * the one derivation is that no second file writes a guides URL, and an origin typed once in
 * `pages/agents` goes stale on a site rename exactly as silently as nine typed in this group would.
 *
 * `guideUrl` now routes through it, so the two can never disagree about the origin or the encoding.
 */
export function guideUrlForSlug(slug: string): string {
  return `${GUIDES_ORIGIN}/connect/${encodeURIComponent(slug)}`;
}

/**
 * The remote-access field guide — published under `/start/`, not `/connect/`: it is setup
 * documentation, not a connectable source. Derived from the same `GUIDES_ORIGIN` so this and
 * `guideUrlForSlug` can never disagree about where the docs live.
 */
export const REMOTE_ACCESS_GUIDE_URL = `${GUIDES_ORIGIN}/start/remote-access`;
