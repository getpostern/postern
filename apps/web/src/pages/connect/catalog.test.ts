// Catalog invariants — the taxonomy honesty #55 turns on (Gmail ≠ Google, Apple ≠ Apple Health), and
// the provider keys that must match the backend `readonly provider` exactly or a live connect 404s.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROVIDERS, ADD_SOURCE_GROUPS, providerBySlug } from "./catalog";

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
    // Each Google path names the other, as an in-app route to that card.
    expect(gmail.otherPath?.slug).toBe("google");
    expect(google.otherPath?.slug).toBe("gmail");
  });

  it("flags confidential vs public OAuth clients correctly (drives the secret field)", () => {
    expect(providerBySlug("microsoft")!.confidential).toBe(false); // public/PKCE — no secret
    expect(providerBySlug("google")!.confidential).toBe(true);
    expect(providerBySlug("whoop")!.confidential).toBe(true);
  });

  // Our own packaging says an mDNS `.local` name will not resolve from inside the container
  // (docker-compose.yml: "LAN IP, NOT mDNS .local"; .env.example: HA_URL=http://192.168.1.50:8123),
  // and Home Assistant is the read-AND-act sector — the self-hoster's headline reason to try
  // Postern. The card taught the address that does not work (#96 §3).
  it("the Home Assistant instance-URL example is a LAN IP, never an mDNS name", () => {
    const field = providerBySlug("home-assistant")!.fields.find((f) => f.wire === "instanceUrl")!;
    // The negative alone passes for an empty string, so pin the exact value too.
    expect(field.placeholder).toBe("http://192.168.1.50:8123");
    expect(field.placeholder).not.toMatch(/\.local/);
  });

  // The exact pin stays exact. Its string moved with docs/specs/console-first-user-dead-ends.md §3
  // (the hint now also says where Home Assistant lists the address and which one to take); the
  // sentence this cell exists for is pinned on its own as well, so the rewrite cannot drop it.
  it("the Home Assistant instance-URL field explains why mDNS won't resolve", () => {
    const field = providerBySlug("home-assistant")!.fields.find((f) => f.wire === "instanceUrl")!;
    expect(field.hint).toBe(
      "Home Assistant lists several addresses under Settings → System → Network. Use the IPv4 address of the connected adapter, with its port (usually 8123). A .local (mDNS) address won't resolve from inside Postern's container.",
    );
    expect(field.hint).toContain("A .local (mDNS) address won't resolve from inside Postern's container.");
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
    // What survives is what a person can actually do, and it points at the two things on the screen.
    expect(steps).toMatch(/POST/);
    expect(steps).toMatch(/ingest endpoint/i);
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
    expect(providerBySlug("apple-health")!.footnote).toMatch(/read Apple Health from off your phone/);
    expect(providerBySlug("home-assistant")!.footnote).toMatch(/your Home Assistant user/);
  });

  it("lays the Add-a-source grid out in four groups, covering every source once", () => {
    const headers = ADD_SOURCE_GROUPS.map((g) => g.header);
    expect(headers).toEqual(["Paste a token", "Sign in with the provider", "Hosted link", "On your device"]);
    const gridSlugs = ADD_SOURCE_GROUPS.flatMap((g) => g.providers.map((p) => p.slug)).sort();
    expect(gridSlugs).toEqual(PROVIDERS.map((p) => p.slug).sort());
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
      p.cardSub,
      p.cardSectorRun,
      p.mastheadSub,
      p.stepsHeader,
      p.formHeader,
      p.cta,
      p.createsLine,
      p.footnote,
      ...p.steps.flatMap((s) => [s.before, s.warn ?? ""]),
      ...p.fields.flatMap((f) => [f.label, f.placeholder, f.hint ?? ""]),
      p.formLead ?? "",
      p.otherPath?.when ?? "",
      p.otherPath?.label ?? "",
    ].join(" ");
  }

  it("Google: both APIs by name, the legacy-Contacts decoy warned off, in the SAME project", () => {
    const steps = stepText("google");
    expect(steps).toContain('"Google Calendar API"');
    expect(steps).toContain('"People API"');
    // The decoy that caused the live 403 twice: searching "contacts" finds the dead API first.
    expect(steps).toMatch(/legacy Contacts API/);
    expect(steps).toMatch(/enabling it does nothing/i);
    expect(steps).toMatch(/same project/i);
    // …and the 403-after-consent is pre-explained where the person is standing.
    expect(steps).toMatch(/403/);
  });

  it("Google: the consent screen + Test users step exists — External, add your own address", () => {
    const steps = stepText("google");
    expect(steps).toMatch(/consent screen/i);
    expect(steps).toMatch(/External/);
    expect(steps).toMatch(/Test users/);
    expect(steps).toMatch(/add your own address/i);
  });

  it("Google: both consent screens are forewarned — Continue is the small link; the checkboxes start empty", () => {
    const steps = stepText("google");
    expect(steps).toMatch(/hasn't verified this app/);
    expect(steps).toMatch(/Continue is the small link/);
    expect(steps).toMatch(/checkboxes start EMPTY/);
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
    expect(steps).toMatch(/no API-enabling step/i);
    // No-secret stays loud on the card (public client, PKCE).
    expect(providerBySlug("microsoft")!.footnote).toMatch(/no secret is stored/);
  });

  // The plan's first-time-user defect (docs/specs/google-by-one-app-password.md): a stranger believed
  // Google makes the app password once 2-Step Verification is on. The steps say the person makes it.
  it("Gmail: 2SV only makes the page appear, the person makes the password, at the direct URL", () => {
    const steps = providerBySlug("gmail")!.steps.map((s) => s.before);
    expect(steps[0]).toMatch(/2-Step Verification/);
    // Where it is turned on, in the words the walkthrough recorded (Google Account), with its address.
    expect(steps[0]).toMatch(/in your Google Account, at myaccount\.google\.com/);
    expect(steps[0]).toMatch(/only makes the app-passwords page appear/);
    expect(steps[0]).toMatch(/does not make a password/);
    expect(steps[1]).toContain("myaccount.google.com/apppasswords");
    expect(steps[1]).toMatch(/make an app password yourself/);
    expect(steps[1]).toMatch(/shows the password once/);
    expect(steps[2]).toMatch(/Paste your Google address and that app password here/);
    const text = stepText("gmail");
    // A work or school account may forbid app passwords: the way round it is named.
    expect(text).toMatch(/work or school account may not allow app passwords/);
    expect(text).toMatch(/Google sign-in/);
    // The path proven invisible pre-2SV is gone.
    expect(text).not.toMatch(/Security → App passwords/);
  });

  // The rest of that defect: the form read as a Google sign-in. The label says it is not the Google
  // password, and one ink line at the top of the card says never to enter it.
  it("Gmail: the card cannot be taken for a Google sign-in", () => {
    const gmail = providerBySlug("gmail")!;
    const pw = gmail.fields.find((f) => f.wire === "secret")!;
    expect(pw.label).toBe("App password (not your Google password)");
    expect(pw.secret).toBe(true);
    expect(gmail.formLead).toMatch(/^This is not a Google sign-in\./);
    expect(gmail.formLead).toMatch(/Never enter your normal Google password/);
  });

  // ADR 0043: an app password has no scopes and can do more than read. "Scoped" was false.
  it("Gmail: the footnote says what one app password opens and that Postern only reads, and never 'scoped'", () => {
    const f = providerBySlug("gmail")!.footnote;
    expect(f).toMatch(/opens your mail, calendar and contacts/);
    expect(f).toMatch(/can do more than read/);
    expect(f).toMatch(/Postern only reads/);
    expect(f).toMatch(/does not promise/);
    expect(f).not.toMatch(/scoped/i);
  });

  // The plan: the app-password path reads every calendar; sign-in reads the main one. Both cards say it.
  it("both Google cards say which calendars each path reads", () => {
    expect(providerBySlug("gmail")!.footnote).toMatch(/every calendar the account lists/);
    expect(providerBySlug("gmail")!.otherPath!.when).toMatch(/only your main calendar/);
    expect(providerBySlug("google")!.otherPath!.when).toMatch(/every calendar the account lists/);
    expect(providerBySlug("google")!.otherPath!.when).toMatch(/only your main calendar/);
  });

  // The coordinator's copy rules for this unit: no em-dash in the short copy, no "real-time", no "all",
  // and nothing the trial did not measure (one personal account, one day). The footer line is the one
  // exception to the dash rule: every card's footer opens with it, after the sector chips.
  it("the Google copy written for ADR 0043 has no em-dash, no 'real-time', no unmeasured claim and never says 'all'", () => {
    const gmail = providerBySlug("gmail")!;
    const google = providerBySlug("google")!;
    const lanes = [
      gmail.cardSub,
      gmail.mastheadSub,
      gmail.stepsHeader,
      ...gmail.steps.flatMap((s) => [s.before, s.warn ?? ""]),
      gmail.footnote,
      gmail.formLead ?? "",
      ...gmail.fields.flatMap((f) => [f.label, f.hint ?? ""]),
      gmail.cta,
      gmail.otherPath!.when,
      gmail.otherPath!.label,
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
  it("both Google cards say Google does not promise the app password for calendar and contacts, and what was seen", () => {
    const gmail = providerBySlug("gmail")!;
    const google = providerBySlug("google")!;
    for (const t of [gmail.footnote, google.otherPath!.when]) {
      expect(t).toMatch(/does not promise/);
      expect(t).toMatch(/personal Google account when this was written/);
    }
    expect(gmail.otherPath!.when).toMatch(/if Google stops accepting the app password/);
    expect(gmail.otherPath!.when).toMatch(/second Google account/);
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
  it("the instance-URL hint says where Home Assistant lists the address, and which of several to take", () => {
    const hint = providerBySlug("home-assistant")!.fields.find((f) => f.wire === "instanceUrl")!.hint ?? "";
    expect(hint).toMatch(/Settings → System → Network/);
    expect(hint).toMatch(/several addresses/);
    expect(hint).toMatch(/IPv4 address of the connected adapter/);
    expect(hint).toMatch(/\b8123\b/);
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
