// Catalog invariants — the taxonomy honesty #55 turns on (Gmail ≠ Google, Apple ≠ Apple Health), and
// the provider keys that must match the backend `readonly provider` exactly or a live connect 404s.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROVIDERS, ADD_SOURCE_GROUPS, SIMPLEFIN_BRIDGE_URL, providerBySlug, waysIn } from "./catalog";

/** The exact backend provider keys (`src/connectors/*.ts`). A drift here is a dead connect flow. */
const BACKEND_KEYS = new Set([
  "apple",
  "gmail",
  "simplefin",
  "home_assistant",
  "microsoft",
  "google",
  "whoop",
  "plaid",
  "apple_health",
]);

describe("catalog", () => {
  it("has all nine sources, each with a backend-recognised provider key", () => {
    expect(PROVIDERS).toHaveLength(9);
    for (const p of PROVIDERS) expect(BACKEND_KEYS.has(p.providerKey)).toBe(true);
  });

  it("uses unique slugs, resolvable back to the def", () => {
    const slugs = PROVIDERS.map((p) => p.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const p of PROVIDERS) expect(providerBySlug(p.slug)).toBe(p);
  });

  it("keeps the honest provider taxonomy (#55): Gmail and Google are distinct, Apple and Apple Health are distinct", () => {
    const gmail = providerBySlug("gmail")!;
    const google = providerBySlug("google")!;
    const apple = providerBySlug("icloud")!;
    const appleHealth = providerBySlug("apple-health")!;

    expect(gmail.providerKey).toBe("gmail");
    expect(google.providerKey).toBe("google");
    expect(apple.providerKey).toBe("apple");
    expect(appleHealth.providerKey).toBe("apple_health");

    // Google SIGN-IN fans out to calendar + contacts ONLY: it never asks for a Gmail scope (ADR 0002).
    // The Add-a-source card artboard drew three dots incl. Mail; that is drift, corrected here.
    expect(google.sectors).toEqual(["calendar", "contacts"]);
    expect(google.sectors).not.toContain("mail");
    // ONE app password reads all three (ADR 0043): mail over IMAP, calendar and contacts over DAV.
    expect(gmail.sectors).toEqual(["mail", "calendar", "contacts"]);
    // Each Google path names the other, as an in-app route to that screen.
    expect(gmail.otherPath?.slug).toBe("google");
    expect(google.otherPath?.slug).toBe("gmail");
  });

  // The Bridge address is stated once and exported (the connection detail links it); the connect
  // screen's step and ghost text are built from it, so the two cannot drift.
  // MUTATION: type the host by hand in the step with a typo, or change the constant → RED.
  it("the SimpleFIN Bridge address is one exported constant, and the connect screen uses it", () => {
    expect(SIMPLEFIN_BRIDGE_URL).toBe("https://bridge.simplefin.org");
    const sf = providerBySlug("simplefin")!;
    const host = new URL(SIMPLEFIN_BRIDGE_URL).host;
    expect(sf.steps[0].before).toBe(`Create an account at ${host} (a small monthly or yearly fee).`);
    expect(sf.fields[0].placeholder).toContain(`@${host}/`);
  });

  it("flags confidential vs public OAuth clients correctly (drives the secret field)", () => {
    expect(providerBySlug("microsoft")!.confidential).toBe(false); // public/PKCE — no secret
    expect(providerBySlug("google")!.confidential).toBe(true);
    expect(providerBySlug("whoop")!.confidential).toBe(true);
  });

  // An mDNS `.local` name may not resolve where the gateway runs (never inside a container; on the npm install
  // only with an mDNS resolver), and Home Assistant is the read-AND-act sector — the self-hoster's headline
  // reason to try Postern. The card taught the address that does not work (#96 §3).
  it("the Home Assistant instance-URL example is a LAN IP, never an mDNS name", () => {
    const field = providerBySlug("home-assistant")!.fields.find((f) => f.wire === "instanceUrl")!;
    // The negative alone passes for an empty string, so pin the exact value too.
    expect(field.placeholder).toBe("http://192.168.1.50:8123");
    expect(field.placeholder).not.toMatch(/\.local/);
  });

  // The exact pin stays exact. Its string moved with docs/specs/console-first-user-dead-ends.md §3
  // (the hint now also says where Home Assistant lists the address and which one to take); the
  // sentence this cell exists for is pinned on its own as well, so the rewrite cannot drop it.
  // Cut with a Console that says less (4.3): "usually 8123" is the ghost text. Postern is installed with npm
  // now, so the condition no longer names a container the person does not have: on the npm install a .local
  // name resolves only where the machine runs an mDNS resolver. MUTATION: put back "inside the container" → RED.
  it("the Home Assistant instance-URL field explains why mDNS won't resolve", () => {
    const field = providerBySlug("home-assistant")!.fields.find((f) => f.wire === "instanceUrl")!;
    expect(field.hint).toBe(
      "Use the connected adapter’s IPv4 address and port, from Settings → System → Network. A .local name may not resolve where Postern runs.",
    );
    expect(field.hint).toContain("A .local name may not resolve where Postern runs.");
    expect(field.hint).not.toMatch(/container|docker|\.env\b/i);
  });

  /**
   * #106 — the Apple Health screen may not promise a shortcut Postern does not publish.
   *
   * Step 1 read "add the Postern Health shortcut — scan the code or open the link". There is no such
   * shortcut, no endpoint that serves one, and no link: the screen drew three empty squares captioned
   * "not served" where the code would be. A step that tells someone to scan a code that does not exist
   * is not a small copy problem — it is the first instruction on the screen.
   *
   * MUTATION: put "scan the code or open the link" back → RED.
   */
  it("the Apple Health steps promise nothing Postern does not serve — no code to scan, no link to open", () => {
    const ah = providerBySlug("apple-health")!;
    const steps = ah.steps.map((s) => `${s.before} ${s.warn ?? ""}`).join(" ");
    expect(steps).not.toMatch(/scan the code|open the link|Postern Health shortcut/i);
    // What survives is what a person can actually do, and it points at what is on the screen: the
    // endpoint they create, and the app that sends to it.
    expect(steps).toMatch(/ingest endpoint/i);
    expect(steps).toMatch(/REST API automation to that endpoint/);
  });

  /**
   * a Console that says less, false statement 10: "samples stream in" and "state changes stream in
   * live" broke the grammar. A webhook is "Device controlled" and a stream is "Instant — connected",
   * served only while it is connected; neither streams in a caption that is always shown.
   *
   * MUTATION: put "samples stream in from then on" back in an Apple Health step, or "state changes
   * stream in live" back in the Home Assistant footnote → RED.
   */
  it("no connect copy says data streams in, or is live", () => {
    for (const p of PROVIDERS) {
      const text = [p.footnote, p.createsLine, ...p.steps.flatMap((s) => [s.before, s.warn ?? ""])].join(" ");
      expect(text, p.slug).not.toMatch(/stream(s|ing)? in|\blive\b/i);
    }
    // The statements that were there are gone, and what replaced them is on the screen.
    expect(providerBySlug("home-assistant")!.footnote).toMatch(/only what your Home Assistant user can do/);
    expect(providerBySlug("apple-health")!.steps.at(-1)!.before).toBe("Pick your metrics and schedule, then run it once.");
  });

  /**
   * The device screen's ONE primary button reads from the catalog, so the label cannot rot unseen.
   *
   * `cta` was "Add the Postern Health shortcut", used only by a disabled button that #106 removed —
   * which would have left a stale string in the catalog with no render site to falsify it. The create
   * button now uses `def.cta`, so every catalog entry's `cta` is a label something actually draws.
   */
  it("Apple Health's cta is the button the screen actually draws", () => {
    expect(providerBySlug("apple-health")!.cta).toBe("Create your ingest endpoint");
    for (const p of PROVIDERS) expect(p.cta.trim().length).toBeGreaterThan(0);
  });

  /**
   * #106 — a footnote about a credential or a data path may not claim more than is true.
   *
   * "Apple Health is the one irreplaceable store, so Postern backs it up" promised a BACKUP. Postern
   * keeps the metrics your device chooses to send, from the day you start sending them; that is a
   * faithful cache of a push, not a backup of your Health store. The honest fact underneath it — that
   * nothing can read Apple Health from off the phone — is the reason the connector is push-only, and it
   * survives.
   *
   * MUTATION: restore "so Postern backs it up" → RED.
   */
  it("no footnote claims Postern backs a source up, and none abbreviates a provider's name", () => {
    for (const p of PROVIDERS) {
      expect(p.footnote).not.toMatch(/backs? (it|them) up|backup/i);
      // "HA" is this repo's shorthand for Home Assistant; the reader has never met it (#106).
      expect(p.footnote).not.toMatch(/\bHA\b/);
    }
    // The reason the connector is push-only survives, as the folded proof of the footnote's claim.
    expect(providerBySlug("apple-health")!.footnoteWhy?.note).toMatch(/read Apple Health from off your phone/);
    expect(providerBySlug("home-assistant")!.footnote).toMatch(/your Home Assistant user/);
  });

  /**
   * a Console that says less, false statement 10: the footnote said "the shortcut posts straight to
   * your own gateway" while the steps lead with Health Auto Export. What posts is the phone, whatever
   * app does it.
   *
   * MUTATION: restore "the shortcut posts straight to your own gateway" → RED.
   */
  it("the Apple Health footnote names what posts as the phone, not the shortcut the steps no longer lead with", () => {
    const f = providerBySlug("apple-health")!.footnote;
    expect(f).toMatch(/^Your phone posts straight to your own gateway/);
    expect(f).toMatch(/no third party/);
    expect(f).not.toMatch(/shortcut/i);
  });

  it("lays the Add-a-source grid out in four groups, one card per account", () => {
    const headers = ADD_SOURCE_GROUPS.map((g) => g.header);
    expect(headers).toEqual(["Paste a token", "Sign in with the provider", "Hosted link", "On your device"]);
    const gridSlugs = ADD_SOURCE_GROUPS.flatMap((g) => g.providers.map((p) => p.slug));
    expect(new Set(gridSlugs).size).toBe(gridSlugs.length);
    // Eight cards: Google sign-in is the second way into the Google card, not a card of its own.
    expect(gridSlugs.sort()).toEqual(PROVIDERS.map((p) => p.slug).filter((s) => s !== "google").sort());
  });

  /**
   * a Console that says less, Acceptance 8: "Add a source" showed Google twice. Now one card, with the
   * app password as the first way; Google sign-in keeps its screen and its route, reached from it.
   *
   * MUTATION: put GOOGLE back into the "Sign in with the provider" group → RED (two Google cards).
   * MUTATION: drop `otherPath` from the Gmail def → RED (Google sign-in unreachable from any card).
   */
  it("Google is one card, in the app-password group, and every screen is reachable from a card", () => {
    const cards = ADD_SOURCE_GROUPS.flatMap((g) => g.providers);
    const googleCards = cards.filter((c) => c.tile === "google" || c.name === "Google" || c.providerKey === "google");
    expect(googleCards.map((c) => c.slug)).toEqual(["gmail"]);
    const paste = ADD_SOURCE_GROUPS.find((g) => g.header === "Paste a token")!;
    expect(paste.providers.map((p) => p.slug)).toContain("gmail");
    // The card names both ways, so a person whose account cannot make an app password knows it is theirs.
    expect(providerBySlug("gmail")!.cardSub).toMatch(/app password, or Google sign-in/);
    // Every connect screen is a card, or the other way of one.
    const reachable = new Set(cards.flatMap((c) => [c.slug, ...(c.otherPath ? [c.otherPath.slug] : [])]));
    for (const p of PROVIDERS) expect(reachable, p.slug).toContain(p.slug);
  });

  /**
   * The Google card is connected for either way (Unit 2 design note §1): an account connected by
   * Google sign-in only is still a connected Google account. Every other card has one way.
   *
   * MUTATION: make `waysIn` return `[def.providerKey]` → RED.
   */
  it("a card's ways in are its own provider key and its other way's, and only Google has two", () => {
    expect(waysIn(providerBySlug("gmail")!).sort()).toEqual(["gmail", "google"]);
    for (const c of ADD_SOURCE_GROUPS.flatMap((g) => g.providers)) {
      if (c.slug === "gmail") continue;
      expect(waysIn(c), c.slug).toEqual([c.providerKey]);
    }
  });

  // A card's copy is a string something draws. Google sign-in has no card, so it carries none: a dead
  // string in the catalog would have no render site to falsify it.
  it("only a source with a card carries card copy", () => {
    const google = providerBySlug("google")!;
    expect(google.cardSub).toBeUndefined();
    expect(google.cardSectorRun).toBeUndefined();
    for (const c of ADD_SOURCE_GROUPS.flatMap((g) => g.providers)) {
      expect(c.cardSub.trim().length, c.slug).toBeGreaterThan(0);
      expect(c.cardSectorRun.trim().length, c.slug).toBeGreaterThan(0);
    }
  });
});

/**
 * #121 — the cards carry the traps a stranger actually hit, live, on the G1 fresh-install
 * walkthrough (2026-07-29/30; docs/product/onboarding-guide.md §3 is the proven fix list). Each
 * assertion below pins a string that ENCODES a trap — the exact option name, the exact URL, the
 * exact consequence — not the surrounding prose. MUTATION for every cell: delete or soften the
 * named fact in catalog.ts → red.
 */
describe("the connect cards state the live-caught traps (#121)", () => {
  /** All of a card's step copy, warns included — the full always-visible text of the left column. */
  function stepText(slug: string): string {
    const p = providerBySlug(slug)!;
    return p.steps.map((s) => `${s.before} ${s.warn ?? ""}`).join(" ");
  }

  /** EVERY rendered string of a card def — the surface the ADR-0002 guard must cover. Enumerated
   *  from the ProviderDef fields the connect screens draw, so a string planted in ANY lane
   *  (cardSub, cta, a field placeholder, a warn…) is inside the net, not beside it. */
  function allCardText(slug: string): string {
    const p = providerBySlug(slug)!;
    return [
      p.name,
      p.cardSub ?? "",
      p.cardSectorRun ?? "",
      p.mastheadSub,
      p.stepsHeader,
      p.formHeader,
      p.cta,
      p.createsLine,
      p.footnote,
      p.footnoteWhy?.note ?? "",
      ...p.steps.flatMap((s) => [s.before, s.warn ?? ""]),
      ...p.fields.flatMap((f) => [f.label, f.placeholder, f.hint ?? ""]),
      p.formLead ?? "",
      p.otherPath?.when ?? "",
      p.otherPath?.why?.note ?? "",
      p.otherPath?.label ?? "",
    ].join(" ");
  }

  // The 403-after-consent diagnosis and "enabling it does nothing" moved to the field guide, linked at
  // the top of these steps (cut list 4.3; the guide's own troubleshooting table carries both). The
  // decoy itself is still named at the step where it is clicked.
  it("Google: both APIs by name, the legacy-Contacts decoy warned off, in the SAME project", () => {
    const steps = stepText("google");
    expect(steps).toContain('"Google Calendar API"');
    expect(steps).toContain('"People API"');
    // The decoy that caused the live 403 twice: searching "contacts" finds the dead API first.
    expect(steps).toMatch(/Not the legacy "Contacts API"/);
    expect(steps).toMatch(/contacts come through the People API/);
    expect(steps).toMatch(/one project for every step/i);
  });

  it("Google: the consent screen + Test users step exists — External, add your own address", () => {
    const steps = stepText("google");
    expect(steps).toMatch(/consent screen/i);
    expect(steps).toMatch(/External/);
    expect(steps).toMatch(/Test users/);
    expect(steps).toMatch(/add your own address/i);
  });

  // What each wrong click costs (the prominent button ends the sign-in; a consent with no box ticked
  // grants nothing) is the field guide's; the step keeps the right click.
  it("Google: both consent screens are forewarned — Continue is the small link; the checkboxes start empty", () => {
    const steps = stepText("google");
    expect(steps).toMatch(/hasn’t verified this app/);
    expect(steps).toMatch(/click the small Continue link/);
    expect(steps).toMatch(/tick every box: they start empty/);
  });

  it("Google: the 7-day Testing expiry is stated, with the In-production way out", () => {
    const google = providerBySlug("google")!;
    const all = `${stepText("google")} ${google.footnote}`;
    expect(all).toMatch(/7 days/);
    expect(all).toMatch(/In production/);
  });

  it("Google: never suggests a Gmail scope or enabling the Gmail API — on ANY rendered string of the card (ADR 0002)", () => {
    // The adversarial probe: "Gmail API" planted in cardSub or cta stayed green under a guard that
    // read only steps+footnote+createsLine. The guard now walks every lane the screens draw.
    //
    // MUTATION: plant "Gmail API" in ANY GOOGLE field — cardSub, cta, a placeholder, a warn → red.
    expect(allCardText("google")).not.toMatch(/Gmail API/);
    // The honest separation line survives on the creates footer: sign-in never reads mail.
    expect(providerBySlug("google")!.createsLine).toMatch(/Mail connects only by app password/);
  });

  it("Microsoft: both exact option names — account types, and the platform under BOTH of Entra's labels", () => {
    const steps = stepText("microsoft");
    expect(steps).toContain('"Any Entra ID Tenant + Personal Microsoft accounts"');
    expect(steps).toContain('"Public client/native (mobile & desktop)"');
    expect(steps).toContain('"Mobile and desktop applications"');
  });

  it("Microsoft: the SPA wrong-pick is named WITH its consequence, and API permissions are skipped explicitly", () => {
    const steps = stepText("microsoft");
    expect(steps).toMatch(/Single-page application|SPA/);
    expect(steps).toMatch(/24 hours/);
    expect(steps).toMatch(/Skip API permissions/i);
    // No-secret stays on the card and on the screen: the card's sub-line, and the disabled secret
    // field's ghost text (said once per screen, so no longer in the footnote too).
    const ms = providerBySlug("microsoft")!;
    expect(ms.cardSub).toMatch(/no secret/);
    expect(ms.fields.find((f) => f.wire === "clientSecret")!.placeholder).toMatch(/not required — public client \(PKCE\)/);
  });

  // The plan's first-time-user defect (docs/specs/google-by-one-app-password.md): a stranger believed
  // Google makes the app password once 2-Step Verification is on. The steps say the person makes it.
  it("Gmail: 2SV only unlocks the page, the person makes the password, at the direct URL", () => {
    const steps = providerBySlug("gmail")!.steps.map((s) => s.before);
    expect(steps[0]).toMatch(/2-Step Verification at myaccount\.google\.com/);
    // 2SV makes no password: it only makes the page exist. The person makes it, in step 2.
    expect(steps[0]).toMatch(/only unlocks the app-passwords page/);
    expect(steps[1]).toContain("myaccount.google.com/apppasswords");
    expect(steps[1]).toMatch(/make an app password yourself/);
    expect(steps[1]).toMatch(/Google shows it once/);
    expect(steps[2]).toMatch(/Paste your Google address and that app password here/);
    const text = stepText("gmail");
    // The path proven invisible pre-2SV is gone.
    expect(text).not.toMatch(/Security → App passwords/);
    // A work or school account may forbid app passwords: said once, at the other-way line where it
    // decides the path (its fold), not in the steps too.
    expect(text).not.toMatch(/work or school/);
    expect(providerBySlug("gmail")!.otherPath!.why!.note).toMatch(/work or school administrator can turn app passwords off/);
  });

  // The rest of that defect: the form read as a Google sign-in. The label says it is not the Google
  // password, and one ink line at the top of the card says never to enter it.
  it("Gmail: the card cannot be taken for a Google sign-in", () => {
    const gmail = providerBySlug("gmail")!;
    const pw = gmail.fields.find((f) => f.wire === "secret")!;
    expect(pw.label).toBe("App password (not your Google password)");
    expect(pw.secret).toBe(true);
    expect(gmail.formLead).toMatch(/^This is not a Google sign-in\./);
    expect(gmail.formLead).toMatch(/Never enter your Google password/);
  });

  // ADR 0043: an app password has no scopes and can do more than read. "Scoped" was false.
  // What one app password opens is the creates footer (its three sector chips, "from one app
  // password"); the footnote says what it can do and what Postern does with it.
  it("Gmail: the footnote says the app password can do more than read and that Postern only reads, and never 'scoped'", () => {
    const gmail = providerBySlug("gmail")!;
    const f = gmail.footnote;
    expect(f).toMatch(/can do more than read/);
    expect(f).toMatch(/Postern only reads/);
    expect(f).toMatch(/sealed|seals it in the local vault/);
    expect(f).not.toMatch(/scoped/i);
    expect(gmail.createsLine).toBe("— from one app password.");
    expect(gmail.sectors).toEqual(["mail", "calendar", "contacts"]);
  });

  // The plan: the app-password path reads every calendar; sign-in reads the main one. Each Google
  // screen says it once (truth 10 of the cut list).
  it("both Google screens say which calendars each path reads", () => {
    expect(providerBySlug("gmail")!.footnote).toMatch(/every calendar included/);
    expect(providerBySlug("google")!.createsLine).toMatch(/main calendar only/);
    expect(providerBySlug("google")!.otherPath!.when).toMatch(/every calendar/);
  });

  // The coordinator's copy rules for this unit: no em-dash in the short copy, no "real-time", no "all",
  // and nothing the trial did not measure (one personal account, one day). The footer line is the one
  // exception to the dash rule: every card's footer opens with it, after the sector chips.
  it("the Google copy written for ADR 0043 has no em-dash, no 'real-time', no unmeasured claim and never says 'all'", () => {
    const gmail = providerBySlug("gmail")!;
    const google = providerBySlug("google")!;
    const lanes: string[] = [
      gmail.cardSub ?? "",
      gmail.mastheadSub,
      gmail.stepsHeader,
      ...gmail.steps.flatMap((s) => [s.before, s.warn ?? ""]),
      gmail.footnote,
      gmail.formLead ?? "",
      ...gmail.fields.flatMap((f) => [f.label, f.hint ?? ""]),
      gmail.cta,
      gmail.otherPath!.when,
      gmail.otherPath!.why!.note,
      gmail.otherPath!.label,
      google.mastheadSub,
      google.otherPath!.when,
      google.otherPath!.label,
    ];
    for (const line of lanes) expect(line).not.toContain("—");
    for (const line of [...lanes, gmail.createsLine, google.createsLine]) expectNoBannedClaim(line);
  });

  // Every card's footer reads "<sector chips> — <line>"; the two Google cards lost the dash once.
  it("every card's footer line opens with the dash that follows the sector chips", () => {
    for (const p of PROVIDERS) expect(p.createsLine, p.slug).toMatch(/^— /);
  });

  // The plan's "The texts agree": every text says the app-password path for calendar and contacts
  // depends on something Google does not promise, and that Google sign-in is the way when it stops.
  // The trial proved one personal account on one day, so no text claims more than that.
  // The history ("on a personal Google account when this was written") leaves the Console: README,
  // SETUP and setup-with-your-agent.md keep it (the block below pins them). The caveat that decides the
  // path stays, once per screen, on the other-way line.
  //
  // MUTATION: drop "Google does not promise" from either other-way line → RED.
  it("both Google screens say Google does not promise the app password for calendar and contacts, and when to take sign-in", () => {
    const gmail = providerBySlug("gmail")!;
    const google = providerBySlug("google")!;
    expect(gmail.otherPath!.when).toMatch(/^Google does not promise app passwords for calendar and contacts\./);
    expect(google.otherPath!.when).toMatch(/Google does not promise it for calendar and contacts\./);
    expect(gmail.otherPath!.when).toMatch(/If it stops working there, or your account cannot make one, use Google sign-in\./);
    // Said once per screen: not in the footnote as well.
    expect(gmail.footnote).not.toMatch(/promise/);
    // A second Google account is the already-connected notice's case (GoogleAppPasswordForm.test).
  });
  it("Apple Health: Health Auto Export leads, with the exact settings that run in production", () => {
    const steps = stepText("apple-health");
    expect(steps).toMatch(/Health Auto Export/);
    // The v2/JSON/aggregate/day settings (onboarding-guide §2 Apple Health — the prod config).
    expect(steps).toMatch(/JSON/);
    expect(steps).toMatch(/v2/);
    expect(steps).toMatch(/file length day/i);
    expect(steps).toMatch(/Aggregate Data on/i);
    // The hand-built Shortcut stays as the alternative, never the lead.
    const firstTwo = providerBySlug("apple-health")!
      .steps.slice(0, 2)
      .map((s) => `${s.before} ${s.warn ?? ""}`)
      .join(" ");
    expect(firstTwo).not.toMatch(/[Ss]hortcut/);
  });
});

/**
 * docs/specs/console-first-user-dead-ends.md §3 — a first user stalled on the Home Assistant card
 * twice. The steps said to scroll the profile page to Long-Lived Access Tokens, but in current Home
 * Assistant releases those are on the profile's Security tab, and the default tab never reaches them
 * (Home Assistant's own docs: "User profile > Security tab"). Then the instance URL: Home Assistant's
 * network page shows several addresses, and nothing said which one Postern can reach.
 */
describe("the Home Assistant card gets a first user to the token and to a reachable address", () => {
  // MUTATION: restore "Scroll to Long-Lived Access Tokens → Create Token." → RED.
  it("the token step sends the reader to the Security tab first, then to the tokens on it", () => {
    const steps = providerBySlug("home-assistant")!.steps;
    const tokenStep = steps.find((s) => /Long-lived access tokens/i.test(s.before));
    expect(tokenStep).toBeDefined();
    // The same step, in order: open the tab, then find the section on it.
    const text = tokenStep!.before;
    expect(text).toMatch(/Security tab/);
    expect(text.indexOf("Security tab")).toBeLessThan(text.search(/Long-lived access tokens/i));
    // No step starts the reader scrolling the default tab.
    for (const s of steps) expect(s.before).not.toMatch(/^Scroll\b/i);
  });

  // MUTATION: restore the old hint ("Use your Home Assistant machine's LAN IP. …") → RED.
  // "several addresses" and "usually 8123" were cut (4.3): the hint names the one to take, and the
  // ghost text carries the port.
  it("the instance-URL hint says where Home Assistant lists the address, and which of several to take", () => {
    const field = providerBySlug("home-assistant")!.fields.find((f) => f.wire === "instanceUrl")!;
    const hint = field.hint ?? "";
    expect(hint).toMatch(/Settings → System → Network/);
    expect(hint).toMatch(/connected adapter’s IPv4 address and port/);
    expect(field.placeholder).toMatch(/:8123$/);
  });
});

// The same rules for the Google-connect parts of the three documents a person or an agent reads. Each
// part is found by its own heading or first words, and a part that is not found fails loudly (a
// renamed heading must not turn this into a scan of nothing).
const repoFile = (rel: string) => readFileSync(new URL(`../../../../../${rel}`, import.meta.url), "utf8");
function between(text: string, start: string, end: string): string {
  const i = text.indexOf(start);
  expect(i, `start marker: ${start}`).toBeGreaterThanOrEqual(0);
  const j = text.indexOf(end, i + start.length);
  expect(j, `end marker: ${end}`).toBeGreaterThan(i);
  return text.slice(i, j);
}
function expectNoBannedClaim(text: string): void {
  expect(text).not.toMatch(/real-?time/i);
  expect(text).not.toMatch(/\ball\b/i);
  expect(text).not.toMatch(/\beverything\b/i);
  expect(text).not.toMatch(/most (google )?accounts/i);
}

describe("the Google-connect parts of README.md, docs/SETUP.md and setup-with-your-agent.md", () => {
  // Found inside each test, so a part that is gone fails that test (not the file's collection).
  const googleParts = () => {
    const readme = repoFile("README.md");
    const setup = repoFile("docs/SETUP.md");
    const agent = repoFile("setup-with-your-agent.md");
    return {
    "README rows": readme
      .split("\n")
      .filter((l) => l.startsWith("| Gmail |") || l.startsWith("| Google |"))
      .join("\n"),
    "README note": between(readme, "Google calendar and contacts by app password", "\n\n"),
    "SETUP app password": between(setup, "**Gmail (mail + calendar + contacts).**", "> **Gmail is IMAP on purpose"),
    "SETUP sign-in lead": between(setup, "**Google** — Calendar and Contacts, read-only.", "Everything happens inside"),
    "agent app password": between(agent, "### Google mail, calendar and contacts: one app password", "### Google Calendar and Contacts"),
    "agent sign-in lead": between(agent, "Take this path only when", "Driving on the person's answer only"),
    };
  };

  it("claim nothing that was not measured: no 'most Google accounts', 'all', 'everything' or 'real-time'", () => {
    const parts = googleParts();
    for (const [name, text] of Object.entries(parts)) {
      expect(text.length, name).toBeGreaterThan(40);
      expectNoBannedClaim(text);
    }
  });

  // MUTATION: drop the sentence from any one of the three → red.
  it("each document says Google does not promise the app password for calendar and contacts, and that Google sign-in is the way then", () => {
    const parts = googleParts();
    for (const name of ["README note", "SETUP app password", "agent app password"] as const) {
      expect(parts[name], name).toMatch(/does not promise/);
      expect(parts[name], name).toMatch(/personal Google account when this was written/);
      expect(parts[name], name).toMatch(/If Google stops accepting it, connect calendar and contacts with Google sign-in/);
    }
    for (const name of ["README rows", "SETUP sign-in lead", "agent sign-in lead"] as const) {
      expect(parts[name], name).toMatch(/cannot make app passwords/);
      expect(parts[name], name).toMatch(/second Google account/);
      expect(parts[name], name).toMatch(/if Google stops accepting the app password/);
    }
  });
});

// a-brokerage-by-plaid-links-as-empty (the owner's decision, 26 Dec 2026): where the person decides to link a bank by
// Plaid, the screen says what the link reads. Holdings through Plaid are not read in this release, so it must not
// promise them, nor a listing Plaid may not give. MUTATION: put back "— read-only, and each bank you link becomes its
// own connection." → red.
describe("the Plaid connect screen says what a Plaid link reads", () => {
  it("bank and card accounts with their transactions, and no holdings, in one short line", () => {
    const line = providerBySlug("plaid")!.createsLine;
    expect(line).toMatch(/bank and card accounts with their transactions/);
    expect(line).toMatch(/No holdings\./);
    // Only what is certain for every bank: not that investment accounts are listed (Plaid may share none).
    expect(line).not.toMatch(/investment accounts/i);
    for (const sentence of line.replace(/^— /, "").split(/(?<=\.)\s+/)) {
      expect(sentence.split(/\s+/).filter(Boolean).length, sentence).toBeLessThanOrEqual(14);
    }
  });
});
