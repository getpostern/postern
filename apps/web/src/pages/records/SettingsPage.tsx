// Settings — one scrolling hub of independent panels (`2YQ-0`). Operator-loopback only.
//
// Several rows are drawn ahead of the API. Where a value is not served, the affordance renders in its
// drawn shape with a "not served" reason beside it (degradation contract clause 2) — never a
// fabricated "On" or "2 days ago". What IS served: the gate's own address and exposure state
// (`/api/exposure`), the provider-app configured status (oauth/plaid app routes), Export, and the
// Erase route. What is NOT served: the Apple Health ingest URL (minted per connection), backup age,
// and whether `tailscale serve` is armed.
//
// **Remote access is the one panel that publishes something to the internet, and three rules bind
// it** (ADR 0035 §D1/§D2/§D9):
//   1. Exposure is never a default, never a nudge and never a side effect. It is a plain row among
//      the others — no badge, no callout, no "improve your setup" affordance, and nothing on the
//      Gatehouse hints at it. If you are about to make this panel more prominent, don't.
//   2. The gateway reads its public address ONCE, at boot, so a save and a stop are both promises
//      about the NEXT restart. `configured` and `serving` are therefore different facts and this
//      page renders the disagreement. The dangerous direction is *cleared but still live*: a user
//      who clicked Stop publishing must never read this page as "you are private now".
//   3. Postern runs no `tailscale` command and holds no tailnet identity — the account, the machine,
//      MagicDNS/HTTPS certs and the Funnel itself stay the user's job. So the row's SUBJECT is the
//      address this gateway answers on, which is the part Postern owns; Funnel is named where the
//      user acts on it (step by step in `RemoteAccessSetup`, which links the remote-access field
//      guide) and where they might otherwise assume it (`NOT_SERVED.funnelReach`, on the row — the
//      ONE statement that Postern runs no Tailscale command). Retitling a row to a mechanism this
//      process cannot touch is how the operator came to ask what the button did (#118).
//
// **It shows less until asked** (a-console-that-says-less, Acceptance 8). Private callback origins
// is a section rule with its state and an "Add an origin" toggle. "What a stranger can reach" is
// OPEN whenever this gateway is serving a public address — then it is the most decision-relevant
// fact on the page, and hiding it is the "suppressed exactly when it was true" defect the U4 cells
// guard — and folded behind a toggle while an address is only saved. The publish warnings stay in
// full in the consent bar, where the person decides.
//   4. **Three claims, three different standings, and the row may never trade one for another**
//      (#120). *This process is answering on this address* is FACT (`mountedBridgeConfig()`).
//      *Something has reached us here* is EVIDENCE (`reachEvidence`), dated by the process and
//      never more than evidence. *The internet can get to this address* is UNKNOWABLE and is
//      asserted nowhere — the row shipped saying "Reachable from the public internet at this
//      address right now" thirty words below its own admission that it cannot tell whether Funnel
//      is open. If you are about to write a confident sentence about reachability here, it belongs
//      in one of the first two forms or not at all.
//
// There is no Appearance section, and its absence is a ruling, not an omission (§17.0). No night
// variant has ever been designed — all 47 artboards are light — so the control was not degraded, it
// was drawn for a mode that does not exist. A live one invites an implementer to invent night by
// inversion, which soul.md forbids; a disabled one advertises the mode to the user. Degrading a row
// is for a value the API does not yet serve; there is nothing here to serve.

import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Masthead, SectionRule } from "../../shell";
import { ConfirmBar, Copyable, FieldError, FoldedNote, Skeleton, useToast } from "../../kit";
import { api, RestError, type OAuthProvider } from "../../api/client";
import { qk, useExposure, useInvalidateExposure, usePrivateOrigins } from "../../api/hooks";
import {
  EXPOSURE_UNANSWERED,
  NO_MCP_ENDPOINT,
  NO_MCP_ENDPOINT_FIX,
  localMcpPort,
  reachEvidence,
  routeSentence,
} from "../../api/exposure";
import { ago } from "../../api/format";
import type { BridgeRouteDescriptor, ThisComputerOrigin, VaultKeyStatus } from "../../api/types";
// The one remote-access guide URL, derived beside the other field guides (#136) — never typed here.
import { REMOTE_ACCESS_GUIDE_URL } from "../connect/catalog";
import { downloadExport } from "./download";
import {
  NOT_SERVED,
  PROVIDER_APPS,
  PUBLIC_ADDRESS_ROW_TITLE,
  PUBLIC_URL_PLACEHOLDER,
  PUBLIC_URL_SHAPE_NOTE,
  PRIVATE_ORIGINS_ADD,
  PRIVATE_ORIGINS_OFF,
  PRIVATE_ORIGINS_ON,
  PRIVATE_ORIGINS_OWN_ABOUT,
  PRIVATE_ORIGINS_OWN_WHY,
  PRIVATE_ORIGINS_TEXT,
  PRIVATE_ORIGINS_UNREAD,
  PRIVATE_ORIGIN_PLACEHOLDER,
  privateOriginAdded,
  privateOriginNotRemoved,
  privateOriginRemoved,
  PRIVATE_ORIGINS_CHANGED,
  THIS_COMPUTER_CANCEL,
  THIS_COMPUTER_CONFIRM,
  thisComputerListed,
  thisComputerWords,
  REACH_NOTE,
  REACH_NOTE_NOTHING_WHY,
  SETUP_COMMAND_LABEL,
  SETUP_COMMAND_NOTE,
  SETUP_HEADING,
  SETUP_HOSTNAME,
  SETUP_HOSTNAME_CODE,
  SETUP_HOSTNAME_LABEL,
  SETUP_SILENT_PAIR,
  SETUP_WHY_443,
  SETUP_WHY_443_LABEL,
  SET_ADDRESS_ACTION,
  STOP_KEY_STILL_ANSWERS,
  TAILSCALE_CONSOLE_MARK,
  TAILSCALE_SETUP_STEPS,
  bridgeLine,
  funnelCommand,
  providerKindLine,
  publishState,
  type ProviderAppId,
} from "./settings";
import styles from "./SettingsPage.module.css";

const BACKUP_IRREPLACEABLE = "Only the key and Apple Health data cannot be re-synced.";

// ── The vault key row (ADR 0033's Console card; after-an-erase-a-bank-is-told-truly.md, Part 2) ──
// The boot banner says "acknowledge in the Console": this row is that place, and it uses the banner's verb.
// It says the state, where the key lives and what destroys it, and how to take the copy. It never shows the
// key: no route serves it. Postern cannot check the copy, and the confirm says so.
const VAULT_KEY_UNACKNOWLEDGED = "Not acknowledged as backed up. Without this key, no stored credential opens.";
const VAULT_KEY_ACKNOWLEDGED = "Acknowledged as backed up. Postern cannot check the copy.";
const VAULT_KEY_SELF_MANAGED =
  "You manage this key yourself, in PCI_MASTER_KEY. Keep that value safe; without it, no stored credential opens.";
const VAULT_KEY_NO_FILE = "No key file at this path yet. Postern writes it when it starts.";
const VAULT_KEY_UNREAD = "The vault key's state could not be read.";
/** The runbook's check that the copy is the key: 32 bytes. */
const VAULT_KEY_COPY_CHECK = "The last command must print 32. Anything else is not the key.";
/** One shell word: the path in single quotes, a quote inside it closed, escaped and reopened. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * What the Vault key and Back up rows say, by the install the gateway reports (GET /api/vault-key `install`).
 * Where the key file sits, what destroys it and how to copy it differ between the two installs, so each set
 * is shown only where it is true. Sentences of at most 14 words (a-console-that-says-less, annex rule 2).
 */
interface KeyWords {
  /** Where the key file is and what destroys it, under the path, for a key Postern keeps in a file. */
  where: string;
  /** The line before the copy command; the whole instruction where no command is known true. */
  copy: string;
  /** A copy that is the key, ending in its size check. The path is one quoted word, so nothing in it can
   *  change the command. Null where no command is known to work. */
  command: ((keyPath: string) => string) | null;
  /** The second way to hold the key, where the install has one. */
  alsoBackup: string | null;
  /** What a backup is on this install (the Back up row). No route makes one, so the button stays disabled. */
  backup: string;
}

const BACKUP_BOTH = "A backup needs both the vault key and the database.";

const KEY_WORDS: Record<"npm" | "image" | "unknown", KeyWords> = {
  // The npm install: one home folder holds the key (<home>/vault/master.key), and `postern backup` writes one
  // file with the key and every table into <home>/backups/ (ADR 0048), which goes with the folder.
  npm: {
    where:
      "The key is this file, in your Postern home folder. Deleting the folder or the file destroys it, and every stored credential with it.",
    copy: "Copy it off this machine. In a terminal:",
    command: (keyPath) => `cp ${shellQuote(keyPath)} master.key && chmod 600 master.key && wc -c < master.key`,
    alsoBackup: "Or run postern backup: one file with the key and all the data. Keep a copy of that file off this machine.",
    backup:
      "Run postern backup: one file with the vault key and all the data. Keep a copy of it off this machine.",
  },
  // The container image (SECURITY.md: the key is in the pci_master_key volume at /app/.pci, and
  // `docker compose down -v` destroys it). The copy is taken from the running container, never off the host disk.
  image: {
    where:
      "In Docker, the master key lives in the pci_master_key volume. docker compose down -v destroys it, and every stored credential with it.",
    copy: "Copy it off this machine. In Docker, from the running container:",
    command: (keyPath) =>
      `docker compose exec -T app cat ${shellQuote(keyPath)} > master.key && chmod 600 master.key && wc -c < master.key`,
    alsoBackup: null,
    backup: BACKUP_BOTH,
  },
  // Neither (a run from a checkout, or a gateway that does not say): only what is true of any key file.
  unknown: {
    where: "Deleting this file destroys the key, and every stored credential with it.",
    copy: "Copy it off this machine.",
    command: null,
    alsoBackup: null,
    backup: BACKUP_BOTH,
  },
};

function keyWords(install: VaultKeyStatus["install"]): KeyWords {
  return install === "npm" || install === "image" ? KEY_WORDS[install] : KEY_WORDS.unknown;
}

function useVaultKeyStatus() {
  return useQuery({ queryKey: ["settings", "vaultKey"], queryFn: () => api.vaultKeyStatus() });
}

function VaultKeyRow(): JSX.Element {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useVaultKeyStatus();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const st = q.data;

  async function onAcknowledge(keyPath: string) {
    setBusy(true);
    try {
      qc.setQueryData(["settings", "vaultKey"], await api.acknowledgeVaultKey(keyPath));
      setConfirming(false);
      toast.show({ message: "Acknowledged. The boot warning stops.", tone: "ok" });
    } catch (e) {
      toast.show({ message: `Not acknowledged — ${(e as Error).message}`, tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  const fileKey = st?.custody === "file" ? st : null;
  const canAcknowledge = fileKey != null && fileKey.keyExists && !fileKey.backupAcknowledged && fileKey.keyPath != null;
  const words = keyWords(st?.install);
  return (
    <div className={styles.row}>
      <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
        <div className={styles.rowTitle}>Vault key</div>
        {q.isLoading ? (
          <div className={styles.rowSub}>Reading…</div>
        ) : !st ? (
          // Unread, the install is not known either: no sentence about where the key lives could be sure.
          <div className={styles.rowSub}>{VAULT_KEY_UNREAD}</div>
        ) : st.custody === "env" ? (
          <div className={styles.rowSub}>{VAULT_KEY_SELF_MANAGED}</div>
        ) : (
          <>
            {/* The warning protects the person: in plain view until they acknowledge, never folded. */}
            <div className={styles.rowSub}>
              {!st.keyExists ? VAULT_KEY_NO_FILE : st.backupAcknowledged ? VAULT_KEY_ACKNOWLEDGED : VAULT_KEY_UNACKNOWLEDGED}
            </div>
            {st.keyPath ? <Copyable value={st.keyPath} label="Key file" mono /> : null}
            <div className={styles.rowSub}>{words.where}</div>
            {canAcknowledge && st.keyPath ? (
              <>
                <div className={styles.rowSub}>{words.copy}</div>
                {words.command ? (
                  <>
                    <Copyable value={words.command(st.keyPath)} mono />
                    <div className={styles.rowSub}>{VAULT_KEY_COPY_CHECK}</div>
                  </>
                ) : null}
                {words.alsoBackup ? <div className={styles.rowSub}>{words.alsoBackup}</div> : null}
              </>
            ) : null}
          </>
        )}
        {confirming && canAcknowledge && fileKey?.keyPath ? (
          <div className={styles.confirmSlot}>
            <ConfirmBar
              verb="I have a copy"
              consequence="Acknowledge that you hold a copy of the vault key?"
              blastRadius="Postern cannot check your copy. The boot warning stops for this key."
              busy={busy}
              onConfirm={() => void onAcknowledge(fileKey.keyPath as string)}
              onCancel={() => setConfirming(false)}
            />
          </div>
        ) : null}
      </div>
      {canAcknowledge && !confirming ? (
        <button type="button" className={styles.btn} onClick={() => setConfirming(true)}>
          Acknowledge…
        </button>
      ) : null}
    </div>
  );
}

/** The Back up row (#17's other half). No route makes a backup or reports its age, so the control stays drawn
 *  and disabled, and the row says what a backup is on this install (KeyWords.backup). Until the vault key's
 *  answer arrives, the install is not known: the words then are the ones true of every install. */
function BackupRow(): JSX.Element {
  const words = keyWords(useVaultKeyStatus().data?.install);
  return (
    <div className={styles.row}>
      <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
        <div className={styles.rowTitle}>Back up now</div>
        <div className={styles.rowSub}>
          {words.backup} {BACKUP_IRREPLACEABLE}
        </div>
      </div>
      <button type="button" className={styles.btn} disabled>
        Back up
      </button>
    </div>
  );
}

/** BYO-app configured status — served today (oauth/plaid app routes). The secret is never returned. */
function useOAuthAppStatus(provider: OAuthProvider) {
  return useQuery({
    queryKey: ["settings", "oauthApp", provider],
    queryFn: () => api.oauthAppStatus(provider),
  });
}
function usePlaidAppStatus() {
  return useQuery({ queryKey: ["settings", "plaidApp"], queryFn: () => api.plaidAppStatus() });
}

/** The status word for a provider app (served): configured / not configured / reading. */
function statusOf(configured: boolean | undefined): { word: string; ok: boolean } {
  if (configured === undefined) return { word: "reading…", ok: false };
  return configured ? { word: "configured", ok: true } : { word: "not configured", ok: false };
}

/**
 * The gate's own MCP address — served, or served as an absence.
 *
 * Never a build-time constant: the MCP edge is a separate server on its own port and the Console is
 * in no position to guess it. A module constant used to live in `api/client.ts` and was wrong the moment the
 * port moved and a flat lie when the MCP edge was not running at all.
 *
 * Three outcomes, not two (§Decision 7): still asking, the gateway did not answer, and the gateway
 * answered. Only the third one may state anything about the box — `NO_MCP_ENDPOINT` ends in "Set
 * MCP_HTTP_PORT on this computer and restart Postern", and issuing that because a fetch failed would tell an
 * operator to go change a machine that is working.
 */
function LocalEndpointCard(): JSX.Element {
  const exposure = useExposure();
  if (exposure.isPending) {
    return (
      <div className={styles.gateCard}>
        <div className={styles.gateCardLabel}>MCP endpoint</div>
        <Skeleton width="80%" />
      </div>
    );
  }
  const failed = exposure.isError || exposure.data == null;
  const endpoint = exposure.data?.localEndpoint ?? null;
  return (
    <div className={styles.gateCard}>
      {!failed && endpoint != null ? (
        <Copyable label="MCP endpoint" value={endpoint} mono />
      ) : (
        <>
          <div className={styles.gateCardLabel}>MCP endpoint</div>
          {/* `EXPOSURE_UNANSWERED` is drawn ONCE per view, here; the Remote access slots that read the
              same failed query show "—" (a-console-that-says-less.design.md §2). */}
          <div className={styles.notServed}>
            {failed ? EXPOSURE_UNANSWERED : `${NO_MCP_ENDPOINT} ${NO_MCP_ENDPOINT_FIX}`}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The setup Postern cannot perform, written so a stranger can follow it (#119).
 *
 * The row shipped with a text field and no path to filling it: the address a user must type does
 * not exist until five things are true in Tailscale, and Postern can see none of them (ADR 0035
 * §D9). This is what the person does: the five in order, then where the hostname comes from, then the
 * one command — with the remote-access field guide linked at the top, for the walkthrough.
 *
 * **Where it is drawn is part of the design.** It appears in exactly two situations: while the user
 * is filling in the field, and when the row has evidence that nothing has arrived — a diagnosis
 * carrying its own remedy, rather than a permanent block of instructions on a row that is working.
 * It is never a badge, a callout or a nudge; remote access is a plain row by law (§D2).
 */
function RemoteAccessSetup({ port }: { port: string | null }): JSX.Element {
  const headingId = useId();
  return (
    <div className={styles.setup}>
      <div className={styles.setupHead} id={headingId}>
        {SETUP_HEADING}
      </div>
      {/* The walkthrough, at the top of the steps rather than after the last one — past the step where
          a person gets stuck (cut list §6.8). `_blank` because the reader is mid-setup; `noopener
          noreferrer` so the tab gets no `window.opener` and no Referer. The URL carries nothing. */}
      <a className={styles.linkAction} href={REMOTE_ACCESS_GUIDE_URL} target="_blank" rel="noopener noreferrer">
        The full remote-access field guide, at docs.getpostern.com →
      </a>
      <ol className={styles.setupSteps} aria-labelledby={headingId}>
        {TAILSCALE_SETUP_STEPS.map((step) => (
          <li key={step.text} className={styles.setupStep}>
            {step.text}
            {step.code != null ? <code className={styles.setupCode}>{step.code}</code> : null}
            {step.inTailscaleConsole ? (
              <span className={styles.stepMark}>{TAILSCALE_CONSOLE_MARK}</span>
            ) : null}
          </li>
        ))}
      </ol>
      <p className={styles.setupNote}>{SETUP_SILENT_PAIR}</p>

      <div className={styles.setupBlock}>
        <div className={styles.setupBlockLabel}>{SETUP_HOSTNAME_LABEL}</div>
        <Copyable value={SETUP_HOSTNAME_CODE} mono />
        <p className={styles.setupNote}>{SETUP_HOSTNAME}</p>
      </div>

      <div className={styles.setupBlock}>
        <div className={styles.setupBlockLabel}>{SETUP_COMMAND_LABEL}</div>
        {/* The port is the SERVED one (`localMcpPort`), never a build-time guess: pointing Funnel at
            the wrong port is not a typo, it is publishing the wrong server. */}
        <Copyable value={funnelCommand(port)} mono />
        <p className={styles.setupNote}>
          {SETUP_COMMAND_NOTE}
          <FoldedNote label={SETUP_WHY_443_LABEL}>{SETUP_WHY_443}</FoldedNote>
        </p>
      </div>
    </div>
  );
}

const ROUTES_HEAD = "What a stranger can reach";

/** The published-route disclosure, rendered FROM THE SERVED ARRAY — never a hardcoded list. A
 *  bridge route that ships without a descriptor must not be able to reach the internet unannounced.
 *  `head` is false when the toggle that opened it already carries the same words. */
function PublishedRoutes({ routes, head = true, id }: { routes: BridgeRouteDescriptor[]; head?: boolean; id?: string }): JSX.Element {
  return (
    <div className={styles.disclosure} id={id}>
      {head ? <div className={styles.disclosureHead}>{ROUTES_HEAD}</div> : null}
      <ul className={styles.doorList}>
        {routes.map((r) => (
          <li key={`${r.methods.join(" ")} ${r.path}`} className={styles.door}>
            <code className={styles.doorPath}>
              {r.methods.join(" ")} {r.path}
            </code>
            <span className={styles.doorWhy}>{routeSentence(r.auth)}</span>
          </li>
        ))}
      </ul>
      <p className={styles.disclosureFoot}>
        Your Console, connections and keys are on another port and never published.
      </p>
    </div>
  );
}

/**
 * Remote access — the tailnet row (still degraded), the public-address row (live), and the bridge row
 * (which reads the SAME status, so the two can never disagree about whether the gate is exposed).
 */
function RemoteAccessSection(): JSX.Element {
  const toast = useToast();
  const exposure = useExposure();
  const invalidateExposure = useInvalidateExposure();
  const urlFieldId = useId();
  const routesId = useId();

  const [enabling, setEnabling] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [routesOpen, setRoutesOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const s = exposure.data;
  const state = s ? publishState(s) : null;
  // The gateway did not ANSWER — a different fact from any answer it could have given, and the one
  // this panel must never turn into a claim about the gate (§Decision 7).
  const failed = exposure.isError || (!exposure.isPending && s == null);

  // What has actually arrived here (#119). Read, never computed: `reachEvidence` is the one
  // derivation and `REACH_NOTE` the one wording, so this row cannot start disagreeing with itself
  // about a fact whose whole value is that it is not a guess. `unknown` draws nothing at all.
  const evidence = reachEvidence(s);
  const reachNote = REACH_NOTE[evidence];
  // Evidence that nothing is arriving is the moment the instructions are worth reading, so the
  // diagnosis carries them. Otherwise they appear only while the field is open (§119) — a working
  // gate does not need a permanent wall of setup on its row.
  const showSetup = enabling || evidence === "nothing_yet" || evidence === "reached_elsewhere";
  // A stranger can reach this gate RIGHT NOW exactly when this process mounted a public edge. Then the
  // table is open without a click; while an address is only saved, it waits behind a toggle.
  const servingNow = s?.serving != null;

  async function onPublish() {
    const publicUrl = draft.trim();
    if (publicUrl.length === 0) {
      setFormError("Enter the https address your gate is published at.");
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      // `acknowledged: true` is the recorded consent. The gateway enforces the literal `true`
      // server-side as well, so a bug on this page can never publish a gate without it.
      await api.setExposure({ publicUrl, acknowledged: true });
      invalidateExposure();
      setEnabling(false);
      setDraft("");
      toast.show({ message: "Saved — restart the gateway to start publishing.", tone: "ok" });
    } catch (e) {
      // The gateway is the ONE validator: its refusal is shown verbatim rather than paraphrased.
      setFormError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function onStop() {
    setBusy(true);
    try {
      await api.clearExposure();
      // Reached ONLY on a 2xx. `api.clearExposure` rejects on every non-2xx, so the success toast
      // below is structurally conditional on the operation having actually succeeded — which is the
      // whole point: it used to fire for a DELETE that removed nothing on an env-published gate.
      invalidateExposure();
      setStopping(false);
      toast.show({ message: "Stopped — it stays reachable until the gateway restarts.", tone: "ok" });
    } catch (e) {
      // The gateway REFUSES this with a named 409 when the effective source is the environment: a
      // delete cannot achieve what the caller asked for, so it is not reported as one. Its own
      // words, verbatim — they name the variable and the box, which a paraphrase would lose. The
      // Console re-reads afterwards so the row redraws with `source: "env"` and a disabled Stop.
      const refused = e instanceof RestError && e.status === 409;
      if (refused) {
        setStopping(false);
        invalidateExposure();
      }
      toast.show({
        message: refused ? (e as Error).message : `Couldn't stop — ${(e as Error).message}`,
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.section}>
      <SectionRule label="Remote access" gloss="tailnet-private by default · public is opt-in" />
      <div className={styles.rows}>
        {/* Row 1 — still genuinely unknowable: Postern issues no `tailscale` command (§D9). */}
        <div className={styles.row}>
          <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
            <div className={styles.rowTitle}>Tailnet · Tailscale serve</div>
            <div className={styles.rowSub}>
              Your own devices reach the gate privately. The admin surface is never on the tailnet.
            </div>
          </div>
          <span className={styles.notServed}>{NOT_SERVED.remoteAccess}</span>
        </div>

        {/* Row 2 — the live control. A plain row among the others, by law (§D2).
            Its subject is the ADDRESS this gateway answers on, which is the only part of remote
            access Postern owns (#118). The mechanism that carries the internet to that address is
            named where the user acts on it: as a step in `RemoteAccessSetup`, and as the
            unknowable below. */}
        <div className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowFlush}`}>
            <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
              <div className={styles.rowTitle}>{PUBLIC_ADDRESS_ROW_TITLE}</div>
              <div className={styles.rowSub}>
                Where hosted clients such as claude.ai and ChatGPT reach this gate, on port 443. It is
                the one path that leaves your tailnet.
              </div>
              {/* The honest unknown, in the drawn shape the row above already uses: a reason in the
                  "not served" register, never a synthesised status. It sits UNDER the sub-line
                  rather than in the right-hand slot only because that slot carries this row's
                  served state — the register is the same one, deliberately. And it is on the ROW,
                  not in an expansion, because a first-run reader decides here, before opening
                  anything. */}
              <div className={`${styles.notServed} ${styles.rowCaption}`}>
                {NOT_SERVED.funnelReach}
              </div>
            </div>

            {exposure.isPending ? (
              <span className={styles.statusChip}>
                <Skeleton width="110px" height={14} />
              </span>
            ) : failed || state == null ? (
              // Said once per view, on the MCP endpoint card above.
              <span className={styles.notServed}>—</span>
            ) : (
              <span className={styles.statusChip}>
                <span
                  className={`${styles.statusDot} ${
                    state.tone === "ok"
                      ? styles.dotOk
                      : state.tone === "attention"
                        ? styles.dotAttention
                        : styles.dotIdle
                  }`}
                  aria-hidden="true"
                />
                <span className={styles.statusWord}>{state.word}</span>
              </span>
            )}

            {/* Stop is drawn whenever stopping is the operation this row is ABOUT — including when
                the gateway would refuse it, in which case it is drawn DISABLED with its reason
                (§Decision 5). An enabled control whose only outcome is a refusal is the defect. */}
            {state != null && (state.canStop || state.stopBlocked != null) ? (
              <button
                type="button"
                className={styles.btn}
                disabled={!state.canStop || busy || stopping}
                title={state.stopBlocked ?? undefined}
                onClick={() => {
                  setEnabling(false);
                  setStopping(true);
                }}
              >
                Stop publishing…
              </button>
            ) : (
              <button
                type="button"
                className={styles.btn}
                disabled={!state?.canEnable || enabling}
                onClick={() => {
                  setStopping(false);
                  setEnabling(true);
                }}
              >
                {SET_ADDRESS_ACTION}
              </button>
            )}
          </div>

          {/* The served truth about this gate: the address, and the one sentence that explains any
              gap between what is saved and what is actually being answered. */}
          {state != null && (state.address != null || state.sentence != null) ? (
            <div className={styles.rowPanel}>
              {state.address != null ? (
                <Copyable label={state.addressLabel} value={state.address} mono />
              ) : null}
              {state.sentence != null ? (
                <p className={styles.publishSentence} data-tone={state.tone}>
                  {state.sentence}
                </p>
              ) : null}
              {/* The other half of the #120 split. The sentence above says what this process is
                  DOING — a fact it holds. This says what has actually ARRIVED — the only evidence
                  it holds about the way in. Neither claims the internet can reach this gate, which
                  is Funnel's business and is disclaimed on the row itself. */}
              {reachNote != null ? (
                <p className={styles.observation} data-evidence={evidence}>
                  {reachNote}
                  {evidence === "nothing_yet" ? (
                    <FoldedNote about="where the break is">{REACH_NOTE_NOTHING_WHY}</FoldedNote>
                  ) : null}
                </p>
              ) : null}
              {/* The recorded consent behind the configured address (§Decision 1 puts it on the
                  wire). Rendered through the ONE clock, never re-derived here. `ago` answers
                  "never" for anything it cannot parse, and "consent recorded never" is a sentence
                  worse than no sentence — so that case renders nothing at all. */}
              {state.consentedAt != null && ago(state.consentedAt) !== "never" ? (
                <p className={styles.notServed}>Consent recorded {ago(state.consentedAt)}.</p>
              ) : null}
            </div>
          ) : null}

          {enabling ? (
            <div className={styles.rowPanel}>
              <label className={styles.publishLabel} htmlFor={urlFieldId}>
                Your gate’s public address
              </label>
              <input
                id={urlFieldId}
                className={styles.publishInput}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={PUBLIC_URL_PLACEHOLDER}
                autoComplete="off"
                spellCheck={false}
              />
              {/* The shape, stated before the paste (#126) — it sits in the slot the gateway's own
                  refusal uses, so "what this wants" and "why that was refused" read as one line of
                  the same conversation. Same register as the row's other plain facts: no new colour,
                  no callout (ADR 0035 §D2). */}
              <p className={styles.publishSentence}>{PUBLIC_URL_SHAPE_NOTE}</p>
              {formError != null ? <FieldError kind="shape" message={formError} /> : null}
              <ConfirmBar
                verb="Publish this gate"
                consequence="Publish this gate to the public internet?"
                blastRadius={
                  <span className={styles.consentBlock}>
                    <span className={styles.consentLine}>
                      Anyone on the internet will be able to reach this address. That is the point,
                      and the whole risk.
                    </span>
                    <span className={styles.consentLine}>
                      Its certificate puts your machine’s name in a public log. Assume strangers find
                      it within hours.
                    </span>
                    <span className={styles.consentLine}>
                      An agent key is then the only thing between a stranger and your data. Give a
                      hosted client a key that expires.
                    </span>
                  </span>
                }
                onConfirm={() => void onPublish()}
                onCancel={() => {
                  setEnabling(false);
                  setFormError(null);
                }}
                busy={busy}
              />
            </div>
          ) : null}

          {/* One instance, two reasons to draw it — see `RemoteAccessSetup`. Rendered outside the
              enable panel so it does not push the consent bar down the page, and so the diagnosis
              case (which has no panel) can reach it without a second copy on screen. */}
          {showSetup ? (
            <div className={styles.rowPanel}>
              <RemoteAccessSetup port={localMcpPort(s)} />
            </div>
          ) : null}

          {stopping ? (
            <div className={styles.rowPanel}>
              <ConfirmBar
                verb="Stop publishing"
                consequence="Stop publishing this gate?"
                blastRadius={
                  <span className={styles.consentBlock}>
                    <span className={styles.consentLine}>
                      The address is removed, and hosted clients that use it stop working.
                    </span>
                    <span className={styles.consentLine}>
                      It stays reachable until you restart the gateway. Then every bridge path answers
                      404.
                    </span>
                    <span className={styles.consentLine}>{STOP_KEY_STILL_ANSWERS}</span>
                  </span>
                }
                onConfirm={() => void onStop()}
                onCancel={() => setStopping(false)}
                busy={busy}
              />
            </div>
          ) : null}

          {state?.showDisclosure && s != null ? (
            servingNow ? (
              <div className={styles.rowPanel}>
                <PublishedRoutes routes={s.publishedRoutes} />
              </div>
            ) : (
              // A section that opens and closes, so a plain toggle — not a FoldedNote (design note §1).
              <div className={styles.rowPanel}>
                {/* The wrapper keeps the button at its own width inside the flex column. */}
                <div>
                  <button
                    type="button"
                    className={styles.linkAction}
                    aria-expanded={routesOpen}
                    // Points at the table only while it is drawn, so it never names a missing element.
                    aria-controls={routesOpen ? routesId : undefined}
                    onClick={() => setRoutesOpen((o) => !o)}
                  >
                    {ROUTES_HEAD}
                  </button>
                </div>
                {routesOpen ? <PublishedRoutes routes={s.publishedRoutes} head={false} id={routesId} /> : null}
              </div>
            )
          ) : null}
        </div>

        {/* Row 3 — the bridge. Reads the SAME status object; it is no longer a second source of
            truth, and it says On only when this process actually mounted the bridge. */}
        <div className={`${styles.row} ${styles.rowLast}`}>
          <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
            <div className={styles.rowTitle}>OAuth bridge</div>
            <div className={styles.rowSub}>
              Wraps agent keys for strict hosted clients. On exactly when this gate is published.
            </div>
          </div>
          {exposure.isPending ? (
            <Skeleton width="180px" height={14} />
          ) : !failed && s != null ? (
            <span className={styles.statusWord}>{bridgeLine(s)}</span>
          ) : (
            // Said once per view, on the MCP endpoint card above.
            <span className={styles.notServed}>—</span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Private callback origins (design note §8, §17) — off until the person lists one, and shown that way:
 * a section rule with its state and an "Add an origin" toggle. Few people need it, so the explanation
 * and the input wait behind the toggle (a-console-that-says-less, Acceptance 8); a listed origin is
 * a plain row with an inline Remove, always visible, because it changes what the gate calls. The gateway
 * is the ONE validator: its refusal is shown verbatim, because it names the entry and why (plain http,
 * a path, loopback, a metadata address…). A new origin that is this computer is stored only once the person
 * confirms it: the gateway answers 409 with the entry and its address, and the section says what listing it
 * means, with List it and Cancel (docs/specs/an-agent-on-the-same-machine-is-told.design.md §5).
 */

/** The 409 of a save that holds a new origin of this computer: its entries, or null for any other failure. */
function thisComputerOf(e: unknown): ThisComputerOrigin[] | null {
  if (!(e instanceof RestError) || e.status !== 409) return null;
  const confirm = (e.body as { confirm?: unknown } | null)?.confirm;
  if (!Array.isArray(confirm)) return null;
  const out = confirm.filter(
    (c): c is ThisComputerOrigin => typeof c === "object" && c !== null && typeof c.origin === "string" && typeof c.address === "string",
  );
  return out.length > 0 ? out : null;
}
function PrivateOriginsSection(): JSX.Element {
  const toast = useToast();
  const qc = useQueryClient();
  const q = usePrivateOrigins();
  const fieldId = useId();
  const addId = useId();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // A refused Remove is said under the list, open or closed the Add section: the origin is still listed,
  // and the gate may still call it (fix round S1). The Add section's field error is for an Add only.
  const [removeError, setRemoveError] = useState<{ origin: string; message: string } | null>(null);
  // A new origin that is this computer, asked about before it is stored: the list to save, and what to confirm.
  const [asking, setAsking] = useState<{ next: string[]; entries: ThisComputerOrigin[] } | null>(null);
  const origins = q.data?.origins ?? [];
  // A listed origin that is this computer now, looked up by the gateway as the list was read. A name is
  // trusted by its text, so one listed while it was another machine is said here when it becomes this one.
  const ownNow = new Map((q.data?.thisComputer ?? []).map((e) => [e.origin, e.address]));

  async function save(next: string[], done: (saved: string[]) => void, fail: (message: string) => void, confirmed?: string[], asks = true) {
    setBusy(true);
    setFormError(null);
    setRemoveError(null);
    setAsking(null);
    try {
      const saved = confirmed ? await api.setPrivateOrigins(next, confirmed) : await api.setPrivateOrigins(next);
      qc.setQueryData(qk.privateOrigins(), saved);
      // The gateway marks the entries that are this computer only as the list is read: read it again.
      void qc.invalidateQueries({ queryKey: qk.privateOrigins() });
      done(saved.origins);
    } catch (e) {
      const entries = thisComputerOf(e);
      if (entries !== null && confirmed === undefined && asks) setAsking({ next, entries });
      else if (entries !== null && !asks) {
        // A Remove sends the list this window holds; a question back means another window changed it. Say so,
        // and show the list as it is now, rather than ask about an origin the person did not touch.
        fail(PRIVATE_ORIGINS_CHANGED);
        void qc.invalidateQueries({ queryKey: qk.privateOrigins() });
      } else fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function added(saved: string[]) {
    setDraft("");
    // The origin as the gateway wrote it (lower case, no default port); an entry already listed adds nothing.
    const one = saved.find((o) => !origins.includes(o));
    toast.show({ message: one ? privateOriginAdded(one) : "That origin is listed already.", tone: "ok" });
  }

  function onAdd() {
    const entry = draft.trim();
    if (entry.length === 0) {
      setFormError("Enter an origin, such as https://hooks.example.com:8443.");
      return;
    }
    void save([...origins, entry], added, setFormError);
  }

  function onConfirm() {
    if (asking === null) return;
    void save(asking.next, added, setFormError, asking.entries.map((e) => e.origin));
  }

  function onRemove(origin: string) {
    void save(
      origins.filter((o) => o !== origin),
      () => toast.show({ message: privateOriginRemoved(origin), tone: "ok" }),
      (message) => setRemoveError({ origin, message }),
      undefined,
      false,
    );
  }

  // The rule carries the state; nothing is claimed while the list is being read or could not be.
  const gloss = q.isPending || q.isError ? undefined : origins.length === 0 ? PRIVATE_ORIGINS_OFF : PRIVATE_ORIGINS_ON;

  return (
    <div className={styles.section}>
      <SectionRule label="Private callback origins" gloss={gloss} />
      {q.isPending ? (
        <Skeleton width="260px" height={14} />
      ) : q.isError ? (
        // Never the "off" state: a list that was not read is not an empty list.
        <span className={styles.notServed}>{PRIVATE_ORIGINS_UNREAD}</span>
      ) : origins.length > 0 ? (
        <div className={styles.rows}>
          {origins.map((o, i) => (
            <div key={o} className={i === origins.length - 1 ? `${styles.row} ${styles.rowLast}` : styles.row}>
              <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
                <code className={styles.doorPath}>{o}</code>
                {ownNow.has(o) ? <span className={styles.publishSentence}>{thisComputerListed(ownNow.get(o) ?? "")}</span> : null}
              </div>
              <span className={styles.rowActions}>
                <button type="button" className={styles.linkAction} disabled={busy} onClick={() => onRemove(o)}>
                  Remove
                </button>
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {removeError != null ? (
        <FieldError
          kind="shape"
          message={
            <>
              {privateOriginNotRemoved(removeError.origin)} {removeError.message}
            </>
          }
        />
      ) : null}
      {/* Nothing can be added blind: with the list unread, there is no toggle and no field. */}
      {!q.isError && !q.isPending ? (
        <div>
          {/* A section that opens and closes: a plain toggle, not a FoldedNote (design note §1). It points
              at the section only while it is drawn. */}
          <button
            type="button"
            className={styles.linkAction}
            aria-expanded={adding}
            aria-controls={adding ? addId : undefined}
            onClick={() => setAdding((a) => !a)}
          >
            {PRIVATE_ORIGINS_ADD}
          </button>
        </div>
      ) : null}
      {adding && !q.isError && !q.isPending ? (
        <div className={styles.rowPanel} id={addId}>
          <p className={styles.publishSentence}>
            {PRIVATE_ORIGINS_TEXT}
            <FoldedNote about={PRIVATE_ORIGINS_OWN_ABOUT}>{PRIVATE_ORIGINS_OWN_WHY}</FoldedNote>
          </p>
          <label className={styles.publishLabel} htmlFor={fieldId}>
            Origin
          </label>
          <input
            id={fieldId}
            className={styles.publishInput}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={PRIVATE_ORIGIN_PLACEHOLDER}
            autoComplete="off"
            spellCheck={false}
          />
          {formError != null ? <FieldError kind="shape" message={formError} /> : null}
          {asking !== null ? (
            // Nothing is stored yet: the person decides, knowing what an origin on this computer allows.
            <div role="alert">
              {asking.entries.map((e) => (
                <p key={e.origin} className={styles.publishSentence}>
                  {thisComputerWords(e.origin, e.address)}
                </p>
              ))}
              <span className={styles.rowRight}>
                <button type="button" className={styles.linkAction} disabled={busy} onClick={() => setAsking(null)}>
                  {THIS_COMPUTER_CANCEL}
                </button>
                <button type="button" className={styles.btn} disabled={busy} onClick={onConfirm}>
                  {busy ? "Saving…" : THIS_COMPUTER_CONFIRM}
                </button>
              </span>
            </div>
          ) : (
            <span className={styles.rowRight}>
              <button type="button" className={styles.btn} disabled={busy} onClick={onAdd}>
                {busy ? "Saving…" : "Add"}
              </button>
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function SettingsPage(): JSX.Element {
  const toast = useToast();
  const qc = useQueryClient();

  const ms = useOAuthAppStatus("microsoft");
  const google = useOAuthAppStatus("google");
  const whoop = useOAuthAppStatus("whoop");
  const plaid = usePlaidAppStatus();

  const statusById: Record<ProviderAppId, { configured: boolean | undefined; env?: "sandbox" | "production" }> = {
    microsoft: { configured: ms.data?.configured },
    google: { configured: google.data?.configured },
    whoop: { configured: whoop.data?.configured },
    plaid: { configured: plaid.data?.configured, env: plaid.data?.env },
  };

  const [clearing, setClearing] = useState<ProviderAppId | null>(null);
  const [clearBusy, setClearBusy] = useState(false);
  const [exporting, setExporting] = useState(false);

  async function onExport() {
    setExporting(true);
    try {
      await downloadExport();
      toast.show({ message: "Export downloaded.", tone: "ok" });
    } catch (e) {
      toast.show({ message: `Export failed — ${(e as Error).message}`, tone: "error" });
    } finally {
      setExporting(false);
    }
  }

  async function onClearConfirm(id: ProviderAppId) {
    setClearBusy(true);
    try {
      if (id === "plaid") {
        await api.deletePlaidApp();
        void qc.invalidateQueries({ queryKey: ["settings", "plaidApp"] });
      } else {
        await api.deleteOauthApp(id);
        void qc.invalidateQueries({ queryKey: ["settings", "oauthApp", id] });
      }
      toast.show({ message: `${PROVIDER_APPS.find((p) => p.id === id)?.name} app cleared.`, tone: "ok" });
      setClearing(null);
    } catch (e) {
      toast.show({ message: `Clear failed — ${(e as Error).message}`, tone: "error" });
    } finally {
      setClearBusy(false);
    }
  }

  const clearingName = clearing ? PROVIDER_APPS.find((p) => p.id === clearing)?.name : undefined;

  return (
    <div className={styles.page}>
      {/* No sub: the section rules below name the parts, and "This gate" says loopback-only. */}
      <Masthead kicker="The gate" verdict="Settings" />

      {/* ── This gate ──────────────────────────────────────────────────── */}
      <div className={styles.section}>
        <SectionRule label="This gate" gloss="single-tenant · loopback-only" />
        <div className={styles.gateCards}>
          <LocalEndpointCard />
          <div className={styles.gateCard}>
            <div className={styles.gateCardLabel}>Apple Health ingest</div>
            <div className={styles.notServed}>
              {NOT_SERVED.appleHealthIngest}{" "}
              <Link to="/sources" className={styles.linkAction}>
                Open Sources →
              </Link>
            </div>
          </div>
        </div>
      </div>

      {/* ── Remote access (served: /api/exposure) ──────────────────────── */}
      <RemoteAccessSection />

      {/* ── Private callback origins (served: /api/private-origins) ────── */}
      <PrivateOriginsSection />

      {/* ── Provider apps (served) ─────────────────────────────────────── */}
      <div className={styles.section}>
        <SectionRule label="Provider apps" gloss="your own clients · secrets sealed in the vault" />
        <div className={styles.rows}>
          {PROVIDER_APPS.map((p, i) => {
            const st = statusOf(statusById[p.id].configured);
            const isLast = i === PROVIDER_APPS.length - 1;
            return (
              <div key={p.id} className={isLast ? `${styles.row} ${styles.rowLast}` : styles.row}>
                <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
                  <div className={styles.rowTitle}>{p.name}</div>
                  <div className={styles.rowMono}>{providerKindLine(p.id, statusById[p.id].env)}</div>
                </div>
                <span className={styles.statusChip}>
                  <span
                    className={`${styles.statusDot} ${st.ok ? styles.dotOk : styles.dotIdle}`}
                    aria-hidden="true"
                  />
                  <span className={styles.statusWord}>{st.word}</span>
                </span>
                <span className={styles.rowActions}>
                  <Link to={`/connect/${p.id}`} className={styles.linkAction}>
                    Edit
                  </Link>
                  <span className={styles.actionSep} aria-hidden="true">
                    ·
                  </span>
                  <button
                    type="button"
                    className={styles.linkAction}
                    disabled={!st.ok}
                    onClick={() => setClearing(p.id)}
                  >
                    Clear
                  </button>
                </span>
              </div>
            );
          })}
        </div>
        {clearing ? (
          <div className={styles.confirmSlot}>
            <ConfirmBar
              verb={`Clear ${clearingName}`}
              consequence={`Clear ${clearingName}'s configured app?`}
              blastRadius={`Removes the client id and the sealed secret. Connections that use ${clearingName} stop refreshing until you configure the app again.`}
              onConfirm={() => onClearConfirm(clearing)}
              onCancel={() => setClearing(null)}
              busy={clearBusy}
            />
          </div>
        ) : null}
      </div>

      {/* ── Your data ──────────────────────────────────────────────────── */}
      <div className={styles.section}>
        <SectionRule label="Your data" />
        <div className={styles.rows}>
          <div className={styles.row}>
            <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
              <div className={styles.rowTitle}>Export everything</div>
              {/* The Console's one bundle export (the per-connection one is gone): raw included,
                  loopback only, and no import — said here, where the person takes it. */}
              <div className={styles.rowSub}>
                One JSON file of every sector, raw included, served on loopback only. There is no import;
                restore uses the backup.
              </div>
            </div>
            <button type="button" className={styles.btn} onClick={onExport} disabled={exporting}>
              {exporting ? "Exporting…" : "Export"}
            </button>
          </div>
          <VaultKeyRow />
          <BackupRow />
          <div className={`${styles.row} ${styles.rowLast}`}>
            <div className={`${styles.rowMain} ${styles.rowMainGrow}`}>
              <div className={styles.rowTitle}>Erase data</div>
              <div className={styles.rowSub}>Hard-delete one connection, a sector, or everything.</div>
            </div>
            <Link to="/settings/erase" className={`${styles.btn} ${styles.btnSeal}`}>
              Erase…
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
