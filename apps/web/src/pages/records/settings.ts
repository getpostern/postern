// Settings' pure logic — the provider-app row descriptors and the not-served captions. Kept out of
// the component so the degradation contract (what is served vs. what the design draws ahead of the
// API) is stated in one honest place and unit-testable.

import type { PlaidEnv } from "../../api/client";
import { restartCell, type ReachEvidence } from "../../api/exposure";
import type { BridgeProblem, ExposureStatus } from "../../api/types";

/** The four BYO provider apps, in the order `33V-0` lists them. `microsoft`/`google`/`whoop` use the
 *  OAuth-app routes; `plaid` uses the Plaid-app routes — both served today. */
export type ProviderAppId = "microsoft" | "google" | "whoop" | "plaid";

export const PROVIDER_APPS: { id: ProviderAppId; name: string }[] = [
  { id: "microsoft", name: "Microsoft" },
  { id: "google", name: "Google" },
  { id: "whoop", name: "Whoop" },
  { id: "plaid", name: "Plaid" },
];

/**
 * The mono client-type sub-line under each provider name. For the three OAuth providers it is fixed
 * by the provider's client type (Microsoft public/PKCE, Google/Whoop confidential); Plaid's carries
 * the served `env`. These are facts about the provider's OAuth model, not invented data.
 */
export function providerKindLine(id: ProviderAppId, plaidEnv?: PlaidEnv): string {
  switch (id) {
    case "microsoft":
      return "public client · PKCE · no secret";
    case "google":
      return "confidential · client id + secret";
    case "whoop":
      return "confidential · offline scope";
    case "plaid":
      return `${plaidEnv ?? "production"} · client id + secret`;
  }
}

/**
 * The Settings rows the DESIGN draws but the operator-loopback API does NOT serve. Each renders in
 * its drawn shape with this reason beside it (degradation contract clause 2) — never a fabricated
 * "On"/"2 days ago". Listed here so the honesty is auditable in one place and the surface flips by
 * deleting a branch when the wire lands.
 */
export const NOT_SERVED = {
  /** Apple Health ingest URL is minted PER Apple-Health connection (`mintIngestSecret`), not a gate
   *  setting — showing one here would require re-minting (rotating the secret). */
  appleHealthIngest: "Lives on its Apple Health connection.",
  /** TAILNET-SERVE state ONLY — and the scope of this caption shrank when `/api/exposure` landed.
   *  It used to cover "whether MCP_PUBLIC_URL is set" as well; that half is now SERVED (the public
   *  address row and the OAuth-bridge row both read `useExposure()` and state the truth). What
   *  remains genuinely unknowable is whether `tailscale serve` is armed: Postern issues no
   *  `tailscale` command and holds no tailnet identity (ADR 0035 §D9), so it cannot see that flag.
   *  Do not re-widen this caption onto a row whose state the gateway now reports. */
  remoteAccess: "Set on this computer — not visible here.",
  /**
   * FUNNEL REACHABILITY — the other half of the same unknowable, on the row below (#118).
   *
   * This is NOT a re-widening of `remoteAccess`. The public row's own state — configured, serving,
   * the address, the restart gap — is fully served and stated by `publishState()`. What is not
   * served, and cannot be, is whether anything on the internet can actually get to that address:
   * Tailscale Funnel is armed on the box with a `tailscale` command Postern never runs, holding a
   * tailnet identity it does not have (ADR 0035 §D9). The row therefore says so, in the same
   * degraded register as the tailnet row above it, rather than letting an operator read a saved
   * address as an open door. **Never turn this into a status word** — "open"/"closed" would be a
   * synthesised claim about a subsystem Postern cannot see, which is the exact defect the caption
   * exists to prevent.
   */
  funnelReach:
    "Tailscale Funnel, set up on this computer, opens it to the internet. Postern runs no Tailscale command, so it can’t see whether Funnel is open.",
  // There is no `appearanceNight` key. Night is not an unserved VALUE, which is what this object is
  // for — it is an undesigned MODE (§17.0), so Settings draws no appearance control at all rather
  // than degrading one. Adding a caption here again would be the first step back to a disabled
  // toggle advertising a world that does not exist.
} as const;

// ── Remote access · the public-exposure row (ADR 0035 §D1/§D2) ──────────────────────────────────
//
// This state is SERVED, so none of it belongs in NOT_SERVED above. It lives here — pure, out of the
// component — because two rows in the same panel read it (the public address row and OAuth bridge)
// and a second derivation is how those two start disagreeing about whether the gate is on the
// internet.

/**
 * **The row's subject is the address, not the mechanism** (#118).
 *
 * It shipped as *"Public · Tailscale Funnel"* with an **"Enable"** button, and the operator's first
 * question reading a fresh deploy was *"what does the enable button do?"* — because it does nothing
 * to Tailscale. It validates a URL, records consent, writes a row and asks for a restart. Postern
 * issues no `tailscale` command and holds no tailnet identity (ADR 0035 §D9), so Funnel is a
 * prerequisite the user satisfies elsewhere — it belongs beside MagicDNS and the certificates in the
 * setup steps (`TAILSCALE_SETUP_STEPS`), not in the title of a row that claims to control it.
 *
 * What the row DOES control is where this gateway answers, and the title now says that.
 */
export const PUBLIC_ADDRESS_ROW_TITLE = "Public · the address this gate answers on";

/**
 * The row's primary control, and **the label its own success message may not retract** (#118).
 *
 * "Enable…" promised a state change that the very next toast — *"Saved — restart the gateway to
 * start publishing."* — admitted had not happened. Setting the address is what the click actually
 * achieves, so that is what it says; the toast then reports exactly that, and the two agree.
 *
 * Exported because the tests LOCATE the control by it. `SettingsPage.test.tsx` carries a cell that
 * asserts this control is ABSENT on an env-published gate; with the label duplicated as a literal
 * there, the next rename would leave that assertion passing against a button that no longer exists
 * under that name — a guard that cannot fail, on the exposure surface of all places.
 */
export const SET_ADDRESS_ACTION = "Set the address…";

/**
 * Why the exposure setting cannot be used right now — **the CAUSE, and nothing about what the
 * internet can currently reach.**
 *
 * These strings each used to end in "…so it is publishing nothing" / "Nothing of yours is on the
 * internet". That was a lie in exactly the state where the truth matters most. `problem` is a
 * REQUEST-TIME fact about the store (`resolveBridgeConfig()`); `serving` is a BOOT-TIME fact about
 * the edge (`mountedBridgeConfig()`), and the two are INDEPENDENT (spec §Decision 6): a Postgres
 * restart under a gateway that mounted a DB-sourced bridge at boot yields `db_unreadable` **with a
 * live public edge still answering strangers**.
 *
 * So the Record says only why the setting is stuck; `publishState` composes the state sentence in
 * front of it, and there are two of those because there are two states.
 */
export const EXPOSURE_PROBLEM: Record<BridgeProblem, string> = {
  db_unreadable: "Can’t change this until the database answers again.",
  db_invalid: "This build can’t use the saved address; stop publishing to clear it.",
  env_invalid: "The MCP_PUBLIC_URL set on this computer is refused here; unset it to use this setting.",
};

/** The state half of a problem sentence when this process mounted NOTHING. Only that is said: Postern
 *  cannot see the tunnel, or anything else on the box, so "nothing of yours is on the internet" claims
 *  more than the code checks (fix round S3). What it knows is its own boot. */
export const EXPOSURE_PROBLEM_NOT_SERVING = "This gateway mounted no public edge when it started.";

/**
 * The state half when the edge IS serving. Stated FIRST, because it is the fact a reader needs
 * before any explanation of why the setting is stuck.
 *
 * It read *"answering **the internet** at this address"* until #120. That phrasing asserted routing
 * — that a stranger can get here — which is Funnel's business and unknowable to Postern (§Decision
 * 5); the same over-claim `EXPOSURE_SERVING_HERE` was written to end. What survives is the stronger
 * half and the one Postern can prove: it is answering, and it keeps answering **strangers** until it
 * restarts. Nothing about the danger of this state is softened — the U4 cells that pin it assert
 * this constant by reference, so its wording moves without their assertions going deaf.
 */
export const EXPOSURE_PROBLEM_WHILE_SERVING = "Still answering strangers on this address until the gateway restarts.";

/**
 * The published state's sentence — **what this gateway KNOWS, and nothing past it** (#120).
 *
 * It shipped as *"Reachable from the public internet at this address right now."* — an assertion
 * about ROUTING, sitting roughly thirty words below this row's own admission that Postern cannot
 * tell whether Funnel is open. Both cannot be true, and the confident one was the wrong one:
 * Postern issues no `tailscale` command (ADR 0035 §D9), so whether a stranger can *get* here is
 * simply not a fact it holds. Two subsystems, two facts, and the row was borrowing the authority of
 * the one it owns to make a claim about the one it does not.
 *
 * So the split, which is the same `serving`-vs-`problem` split U4 already landed:
 *   · **this process is answering on this address** — fact, from `mountedBridgeConfig()`. Here.
 *   · **the internet can get to it** — asserted NOWHERE. The nearest honest thing is evidence that
 *     something already did, and that is `REACH_NOTE`, one line below, stated only as far as the
 *     evidence goes.
 *
 * The restart rule ("it keeps answering until it restarts") is said once, where it changes the
 * decision: in the Stop confirm and its toast (a-console-that-says-less, cut list 4.5).
 */
export const EXPOSURE_SERVING_HERE = "This gateway is answering on this address.";

/**
 * The gate is published by the BOX, not by this setting (spec §Decision 5).
 *
 * Exposure has two storage states (row / no row) and the product needs three, so on a box whose
 * `MCP_PUBLIC_URL` is set there is no way to express *off* — which is what production runs. What
 * shipped drew **Stop publishing** enabled there; the DELETE removed a row that did not exist, env
 * still won, and the Console reported "Stopped". Nothing stopped. So the control is drawn DISABLED
 * with this reason, never enabled-then-failing, and the reason NAMES the variable: a control that
 * is unavailable without saying why is indistinguishable from a broken one.
 */
export const EXPOSURE_ENV_SOURCED = "MCP_PUBLIC_URL on this computer sets this address; unset it and restart Postern to change it here.";

/** The disabled Stop control's own short reason. The full one is the sentence beside it. */
export const EXPOSURE_ENV_SOURCED_SHORT = "Set by MCP_PUBLIC_URL on this computer.";

/** The status-dot tone for the public-address row. `attention` is reserved for the one state that
 *  is neither on nor off: the gate is answering the internet and the operator has asked it to stop. */
export type PublishTone = "ok" | "idle" | "attention";

export interface PublishState {
  /** The status-chip word. **Never a live word unless the edge is actually serving.** */
  word: string;
  tone: PublishTone;
  /** The PUBLIC address to show — `serving` first, then `configured`. Deliberately never falls back
   *  to the local endpoint: a loopback address rendered under the public-address row would read as a
   *  published one. null = there is no public address to show. */
  address: string | null;
  /** What that address IS. A saved-but-not-yet-live address labelled "Published at" would be the
   *  whole defect in two words, so the label moves with the state instead of being a constant. */
  addressLabel: string;
  /** The one sentence explaining any gap between what is saved and what is served. */
  sentence: string | null;
  canEnable: boolean;
  canStop: boolean;
  /**
   * Non-null ⇒ **draw the Stop control, DISABLED, and show this reason.** Set only for a gate
   * published by the box's `MCP_PUBLIC_URL` (§Decision 5), where a delete cannot achieve what the
   * caller asked for. It is a separate field from `canStop` on purpose: `canStop === false` also
   * covers "there is nothing to stop", which draws Enable instead, and collapsing the two is how
   * the row came to offer an operation the gateway refuses.
   */
  stopBlocked: string | null;
  /** When the consent behind `configured` was recorded, ISO, as served. null when unknown or when
   *  nothing is configured. Rendered through the one clock (`api/format.ts`), never re-derived. */
  consentedAt: string | null;
  /** Show the published-routes disclosure — i.e. there is something a stranger can reach, or is
   *  about to be able to. */
  showDisclosure: boolean;
}

/**
 * The public-address row, from one served status.
 *
 * The rule that decides every branch: **`serving` is what the internet can reach; `configured` is
 * only an intention.** The gateway reads its address once at boot, so a save and a stop are both
 * promises about the next restart — and of the two, "stopped but still reachable" is the one that
 * can hurt someone. It gets its own word, its own tone and its own sentence, and it keeps the
 * address on screen: hiding it the moment `configured` goes null would be the Console telling a
 * user they are private while a stranger is still being answered.
 *
 * Two corollaries, each the subject of a review finding, and each an ordering rule in the body:
 *   1. **`problem` may never be answered before `serving`** (§Decision 6). They are a request-time
 *      fact and a boot-time fact about different subsystems, so `problem != null` says nothing
 *      whatever about what the internet can reach.
 *   2. **An env-sourced gate can be described but not changed** (§Decision 5), so Stop is drawn
 *      disabled with its reason rather than enabled and refused.
 */
export function publishState(s: ExposureStatus): PublishState {
  const serving = s.serving?.publicUrl ?? null;
  const configured = s.configured?.publicUrl ?? null;
  const consentedAt = s.configured?.consentedAt ?? null;

  // ── §Decision 6: `serving` wins the safety question, and it is answered FIRST ─────────────────
  //
  // What shipped tested `s.problem` before it had looked at `s.serving`, and returned
  // `address: null, showDisclosure: false` — so a gateway that mounted a DB-sourced bridge at boot
  // and then lost its store rendered "so it is publishing nothing. Nothing of yours is on the
  // internet" two lines above the bridge row's "On — published at …", with "what a stranger can
  // reach" SUPPRESSED exactly when it was true. `problem` is request-time, `serving` is boot-time;
  // one cannot speak for the other. While the edge is mounted this row says the gateway IS
  // reachable and shows the disclosure, and the problem is reported as *the setting is stuck*.
  if (s.problem != null) {
    return serving != null
      ? {
          word: "still reachable",
          tone: "attention",
          address: serving,
          addressLabel: "Still serving",
          sentence: `${EXPOSURE_PROBLEM_WHILE_SERVING} ${EXPOSURE_PROBLEM[s.problem]}`,
          canEnable: false,
          // DELETE is the documented way out of a stored address this build cannot parse; the other
          // two problems leave nothing this setting can act on.
          canStop: s.problem === "db_invalid",
          stopBlocked: null,
          consentedAt,
          showDisclosure: true,
        }
      : {
          word: "unavailable",
          tone: "idle",
          address: null,
          addressLabel: "Published at",
          sentence: `${EXPOSURE_PROBLEM_NOT_SERVING} ${EXPOSURE_PROBLEM[s.problem]}`,
          canEnable: false,
          canStop: s.problem === "db_invalid",
          stopBlocked: null,
          consentedAt,
          showDisclosure: false,
        };
  }

  const cell = restartCell(s);

  const base: PublishState = ((): PublishState => {
    switch (cell) {
      case "none":
        return configured == null
          ? {
              word: "off",
              tone: "idle",
              address: null,
              addressLabel: "Published at",
              sentence: null,
              canEnable: true,
              canStop: false,
              stopBlocked: null,
              consentedAt,
              showDisclosure: false,
            }
          : {
              word: "published",
              tone: "ok",
              address: serving,
              addressLabel: "Published at",
              sentence: EXPOSURE_SERVING_HERE,
              canEnable: false,
              canStop: true,
              stopBlocked: null,
              consentedAt,
              showDisclosure: true,
            };
      case "saved_not_live":
        return {
          word: "restart to apply",
          tone: "idle",
          address: configured,
          addressLabel: "Saved address",
          // What the gateway knows (fix round S3): it mounted no public edge, and reads the address at boot.
          sentence: "Saved, not live yet. This gateway serves it after its next restart.",
          canEnable: false,
          canStop: true,
          stopBlocked: null,
          consentedAt,
          showDisclosure: true,
        };
      case "cleared_still_live":
        return {
          word: "still reachable",
          tone: "attention",
          address: serving,
          addressLabel: "Still serving",
          sentence: "Stopped, not private yet. It keeps answering strangers here until you restart the gateway.",
          // Nothing left to stop; publishing again is the only move from here.
          canEnable: true,
          canStop: false,
          stopBlocked: null,
          consentedAt,
          showDisclosure: true,
        };
      case "changed_not_live":
        return {
          word: "restart to apply",
          tone: "attention",
          address: serving,
          addressLabel: "Still serving",
          sentence: `Still serving this address. ${configured} takes over at the next restart.`,
          canEnable: false,
          canStop: true,
          stopBlocked: null,
          consentedAt,
          showDisclosure: true,
        };
    }
  })();

  // ── §Decision 5: an ENV-SOURCED gate is published by the box, and this setting cannot change it ─
  //
  // Applied as an overlay rather than a fifth cell, because it is orthogonal to all four: whatever
  // the restart situation, if the effective source is the environment then Stop cannot achieve what
  // it claims. Drawn disabled with the reason, never enabled-then-failing — the gateway now refuses
  // that DELETE with a named 409, and an enabled button whose only outcome is a refusal is the
  // defect, not the refusal.
  if (s.configured?.source !== "env") return base;
  return {
    ...base,
    canEnable: false,
    canStop: false,
    stopBlocked: EXPOSURE_ENV_SOURCED_SHORT,
    sentence: base.sentence == null ? EXPOSURE_ENV_SOURCED : `${base.sentence} ${EXPOSURE_ENV_SOURCED}`,
  };
}

/**
 * Stopping removes the bridge, not the agent endpoint (fix round S2: `main` said "bearer-only again").
 * After the stop the MCP endpoint keeps answering a request that carries a live key; a person who stops
 * publishing must not read the confirm as "nothing answers any more".
 */
export const STOP_KEY_STILL_ANSWERS = "The MCP endpoint still answers a request that carries a live agent key.";

/** The OAuth-bridge row's line. Reads `serving` and nothing else, from the SAME status object the
 *  row above reads — the bridge is on when this process mounted it, not when a row was saved. */
export function bridgeLine(s: ExposureStatus): string {
  return s.serving != null
    ? `On — published at ${s.serving.publicUrl}`
    : "Off — this edge is bearer-only.";
}

// ── What has actually reached this address (#119) ───────────────────────────────────────────────
//
// The other half of the #120 split. `EXPOSURE_SERVING_HERE` states what this process is doing;
// these state what has arrived — the only evidence Postern holds about the way in, and never more
// than evidence. `reachEvidence()` in `api/exposure.ts` decides WHICH; this decides how it reads.

/**
 * One sentence per evidence class. `unknown` is null on purpose: **there is no sentence for "we
 * cannot say"**, because a row that fills silence with a hedge teaches a reader to skim the line
 * that matters. It simply is not drawn.
 *
 * The negative is written as a DIAGNOSIS, not a failure (spec §Decision 4) — it names where the
 * break is (upstream of Postern) and what to look at, because a user reading it has a hosted client
 * telling them "couldn't reach" and nothing else to go on. And it admits its own blind spot in the
 * last clause: an in-memory record on a freshly restarted gateway is empty for an innocent reason,
 * and a diagnosis that cannot be wrong is not a diagnosis.
 */
export const REACH_NOTE: Record<ReachEvidence, string | null> = {
  unknown: null,
  reached_here: "Requests have reached this address since the gateway last started. The way in is open.",
  reached_elsewhere:
    "Requests have reached this gateway since it last started, but never at this address. Check that this is the hostname your Funnel publishes.",
  nothing_yet:
    "Nothing has reached this address since the gateway last started. If a hosted client can’t connect, check the Funnel, the hostname and the port.",
};

/**
 * The proof behind the negative, folded under its own line: why the break is upstream of Postern, and
 * the blind spot the diagnosis admits (a gateway that has just restarted has recorded nothing yet).
 */
export const REACH_NOTE_NOTHING_WHY =
  "Nothing arrived for this gate to refuse, so the break is upstream of it. The record starts empty at each restart, so a fresh start shows this too.";

// ── The setup Postern cannot perform, written so a stranger can follow it (#119) ─────────────────
//
// A first-time user met a text field and no path to filling it: the address they must type does not
// exist until five things are true elsewhere, and Postern can see none of them. This says what to do,
// in order: the five steps and the two commands the person runs. The walkthrough behind them is the
// remote-access field guide, linked at the top of the steps — the Console links the docs site now,
// so the page no longer copies the runbook's prose. What Postern does NOT do (it runs no Tailscale
// command) is said once, on the row (`NOT_SERVED.funnelReach`).
//
// It is reference matter beside a plain row, never a callout and never a nudge (ADR 0035 §D2).

/** The placeholder hostname family the plates use — a SHAPE, never anyone's real machine. */
export const PUBLIC_HOST_PLACEHOLDER = "your-mac.tailnet.ts.net";
export const PUBLIC_URL_PLACEHOLDER = `https://${PUBLIC_HOST_PLACEHOLDER}`;

/**
 * What this field wants, said BEFORE the paste rather than only in the refusal afterwards (#126).
 *
 * The most natural thing to type here is the `/mcp` URL — it is what the connect-an-agent surfaces
 * hand out and what a user hands an agent, and it is the wrong value: every endpoint this gateway publishes is
 * served at the root, so a path was carried into the discovery documents and advertised endpoints
 * that answered nothing, with every indicator on this page still green. The gateway now refuses it,
 * and the refusal names the origin to save — but a field that only corrects you after the fact is a
 * worse field than one that says what it wants.
 *
 * It names the trap rather than only the rule: "a bare origin" is not a phrase a first-time user
 * matches against the URL in their clipboard.
 */
export const PUBLIC_URL_SHAPE_NOTE = "Scheme and hostname only, no path. Not the /mcp address; the gateway adds /mcp itself.";

export const SETUP_HEADING = "Before this address answers";

/**
 * The mark on the two prerequisites that live somewhere Postern cannot see or reach.
 *
 * Typographic, not pictorial: the icon source of truth is the locked-assets plate, and a mark that
 * is not on it is not approved. Small caps in the register the panel's own labels already use.
 */
export const TAILSCALE_CONSOLE_MARK = "in Tailscale’s admin console";

export interface SetupStep {
  /** The instruction, in plain words. */
  text: string;
  /** The command this step is, if it is one. null when the step is a switch rather than a command. */
  code: string | null;
  /** Draw `TAILSCALE_CONSOLE_MARK` beside it — see `SETUP_SILENT_PAIR` for why exactly two carry it. */
  inTailscaleConsole: boolean;
}

/**
 * The five, in the order they must happen (runbook `remote-access.md` § *The irreducible setup*).
 *
 * **Two of them are marked and three are not, and the asymmetry is the point.** MagicDNS and the
 * HTTPS certificates are tailnet-wide switches: invisible to the gateway, required by Funnel, and —
 * the part that costs people an evening — silent when missing. The port simply never answers and no
 * log anywhere names the cause. The `funnel` node attribute is the kind one: the CLI refuses out
 * loud and hands you the link. Marking all five would flatten exactly the distinction a first-time
 * user needs, so the mark means *"nothing will tell you if this is wrong"*, not *"Tailscale owns it"*.
 */
export const TAILSCALE_SETUP_STEPS: readonly SetupStep[] = [
  { text: "A Tailscale account — the free personal plan covers a household.", code: null, inTailscaleConsole: false },
  { text: "This computer signed into it:", code: "tailscale up", inTailscaleConsole: false },
  { text: "MagicDNS, on.", code: null, inTailscaleConsole: true },
  { text: "HTTPS certificates, on.", code: null, inTailscaleConsole: true },
  { text: "The funnel attribute in your tailnet policy, scoped to this machine’s tag.", code: null, inTailscaleConsole: false },
];

/** Why two of the five are marked — the sentence that earns the mark rather than decorating it. That
 *  the switches are tailnet-wide, and that the funnel attribute's command refuses out loud, is the
 *  field guide's to tell (cut list 4.5). */
export const SETUP_SILENT_PAIR = "Marked steps fail silently: the port never answers and no log says why.";

export const SETUP_HOSTNAME_LABEL = "Where the hostname comes from";
export const SETUP_HOSTNAME_CODE = "tailscale status";
export const SETUP_HOSTNAME = `Run it on this computer, or look in Tailscale’s admin console. Your address looks like ${PUBLIC_URL_PLACEHOLDER}, nothing after.`;

export const SETUP_COMMAND_LABEL = "Then publish the port";

/**
 * The one Funnel command, pointed at the port this gateway's MCP edge is actually on.
 *
 * The port is SERVED (`localMcpPort()` reads it off `localEndpoint`), never a build-time guess —
 * getting it wrong is not a typo here, it is publishing the wrong server. When it is unknown the
 * command prints a named placeholder rather than a plausible number: a command a user pastes must
 * be right or visibly incomplete, never confidently approximate.
 */
export function funnelCommand(port: string | null): string {
  return `tailscale funnel --bg --https=443 http://127.0.0.1:${port ?? "<your MCP edge’s port>"}`;
}

/** `--bg` is not decoration — the runbook's own warning, at the place the command is copied. What a
 *  Ctrl-C does to a foreground Funnel is the field guide's. */
export const SETUP_COMMAND_NOTE = "Run it once on this computer. Keep --bg, or the command holds your terminal.";

/**
 * Why 443 and not one of the other two Funnel ports — the lesson that cost this project a debugging
 * session (#47) and the only reason there is one right answer instead of three. Folded under the
 * command it explains, behind `SETUP_WHY_443_LABEL`.
 */
export const SETUP_WHY_443_LABEL = "Why 443?";
export const SETUP_WHY_443 =
  "Funnel can open 443, 8443 or 10000. Hosted clients connect on 443 only. On the other two they fail, and your logs show nothing.";

// ── Private callback origins (design note §8, §17) ─────────────────────────────────────────────────

/**
 * What the setting allows and what it never does, in one short text addressed to you, shown where an
 * origin is added. The second half is the part a reader must not miss: the list widens one thing only,
 * and the gateway refuses the never-classes at every call whatever the list holds (`src/wake/address.ts`).
 */
export const PRIVATE_ORIGINS_TEXT =
  "Let your gate wake an agent at home: list its https origin. Never allowed: plain http, loopback, link-local or cloud metadata.";
/** Folded behind "an origin on this computer" (docs/specs/an-agent-on-the-same-machine-is-told.design.md §5). */
export const PRIVATE_ORIGINS_OWN_WHY =
  "An origin on this computer needs your confirmation. Then any agent with a key can have it called, at any path. Never list one that leads back to Postern. Your gate itself listens only on loopback, which is never called. In a container, its own ports are refused too.";
/** The fold's name, for a screen reader. */
export const PRIVATE_ORIGINS_OWN_ABOUT = "an origin on this computer";

/**
 * Asked before a new origin that is this computer is stored: the gateway stores it only once you confirm.
 * What it means is said in two short sentences, then the two choices.
 */
export const thisComputerWords = (origin: string, address: string): string =>
  `${origin} is this computer (${address}). Any agent with a key can then have it called, at any path. Never list an origin that leads back to Postern itself.`;
/** Under a listed origin that is this computer now: the same meaning, as short. */
export const thisComputerListed = (address: string): string => `This computer (${address}): any agent with a key can have it called, at any path.`;
export const THIS_COMPUTER_CONFIRM = "List it";
/** A Remove that the gateway answered with a question: the list changed in another window, so this one was stale. */
export const PRIVATE_ORIGINS_CHANGED = "The list changed in another window. It is shown again: try once more.";
export const THIS_COMPUTER_CANCEL = "Cancel";

/** The section rule's state, beside its label. Off is the default: the gate calls public addresses only. */
export const PRIVATE_ORIGINS_OFF = "off until you list one";
export const PRIVATE_ORIGINS_ON = "on for the origins below";
export const PRIVATE_ORIGINS_UNREAD = "The list of origins could not be read. Reload to try again.";
export const PRIVATE_ORIGINS_ADD = "Add an origin";
export const PRIVATE_ORIGIN_PLACEHOLDER = "https://hooks.example.com:8443";
export const privateOriginAdded = (origin: string): string => `Added. Your gate may now call ${origin}.`;
export const privateOriginRemoved = (origin: string): string => `Removed. Calls to ${origin} stop from the next one.`;
/** A refused Remove: the gateway's own words follow it. The origin is still listed, so it may still be called. */
export const privateOriginNotRemoved = (origin: string): string => `Not removed. ${origin} is still listed, and your gate may still call it.`;

