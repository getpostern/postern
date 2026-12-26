// Connection detail — ONE template, a mode-adaptive middle (build-notes §1). The middle is switched
// on the SERVED sync mode + transport, never on custody (which is not on the wire): poll+unbounded →
// cadence + recency window; poll+Plaid → read-only cadence + consent; push+stream → stream controls
// (no cadence, no Sync now); push+webhook → ingest endpoint + Rotate (no Sync now). Freshness is rendered
// from `freshnessDisplay`, never recomputed. The broken state (§1.5) raises the kit AttentionBanner
// and suppresses the section's own reconnect affordance.

import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { Masthead, SectionRule } from "../../shell";
import { AttentionBanner, ConfirmBar, CoverageStrip, Copyable, FoldedNote, Skeleton, useToast } from "../../kit";
import { InstitutionMark, ProviderTile } from "../../marks";
import {
  useConnector,
  useConnectors,
  useFinanceBanks,
  useInvalidateConnectors,
  useInvalidateData,
} from "../../api/hooks";
import { RestError, api } from "../../api/client";
import { sectorsReadBy } from "../../api/googleAccounts";
import { freshnessDisplay, type FreshnessDisplay, type Tone } from "../../api/freshness";
import { ago, hence } from "../../api/format";
import { PLAID_NOT_UNLINKED, type ConnectorDetail, type ConnectorStatus, type Sector } from "../../api/types";
import {
  cadencePresets,
  coverageNoun,
  effectiveIntervalSec,
  formatInterval,
  isUnhealthy,
  providerDisplay,
  providerTileId,
  SECTOR_LABEL,
  SYNC_STILL_RUNNING,
} from "./model";
import { liveConnectors } from "./grain";
import { useConnectorCredentials } from "./credentials";
// The ONE source of guide URLs (the connect catalog derives every field-guide address from its slug and
// says so); this page reads it rather than typing an address of its own.
import { PROVIDERS, REMOTE_ACCESS_GUIDE_URL, guideUrl } from "../connect/catalog";
import styles from "./ConnectionDetail.module.css";

/** The reachable ingest host (#27). The Console runs on loopback :8787 and does NOT know the
 *  operator's tailnet serve address (:8443, ADR 0024) — it is deployment config, not served on the
 *  wire — so we take it from a build-time var when present and otherwise degrade to the path + an
 *  honest note that the host is the tailnet address, never the loopback console. */
const INGEST_BASE: string | undefined = import.meta.env.VITE_INGEST_URL;

/** The Home Assistant connector's SERVED provider value (`src/connectors/homeassistant.ts`, passed
 *  through unmodified by `core/lifecycle.ts`). Exported so a test can pin it against the connector
 *  source rather than against a fixture — the fixtures said `homeassistant` too, which is how four
 *  Console branches keyed on the wrong string stayed green while the HA revoke row was invisible on
 *  the real box. */
export const HOME_ASSISTANT_PROVIDER = "home_assistant";

/** True for a Home Assistant connection. Accepts the legacy unhyphenated spelling as well — the
 *  same alias `sources/model.ts` already carries — so no surface can go dark on a near-miss again. */
function isHomeAssistant(provider: string): boolean {
  return provider === HOME_ASSISTANT_PROVIDER || provider === "homeassistant";
}

/** The provider's field guide, from the connect catalog's one derivation (`guideUrl`), keyed on the
 *  SERVED provider value the catalog's `providerKey` names. Null for a provider the catalog does not
 *  carry: no link rather than a guessed one. */
function fieldGuideUrl(provider: string): string | null {
  const key = isHomeAssistant(provider) ? HOME_ASSISTANT_PROVIDER : provider;
  const def = PROVIDERS.find((p) => p.providerKey === key);
  return def ? guideUrl(def) : null;
}

type MiddleMode = "poll" | "plaid" | "stream" | "webhook";

function middleMode(c: ConnectorDetail): MiddleMode {
  if (c.policy_mode === "push") return c.push_kind === "webhook" ? "webhook" : "stream";
  if (c.provider === "plaid") return "plaid";
  return "poll";
}

// ── the freshness status pill (dot + word + caption), from the ONE derivation ──

const TONE_CLASS: Record<Tone, string> = {
  ok: styles.toneOk,
  attention: styles.toneAttention,
  error: styles.toneError,
  idle: styles.toneIdle,
};

function StatusPill({ d }: { d: FreshnessDisplay }): JSX.Element {
  // Grammar (ADR 0023): there is NO healthy word-badge. `ok` renders the dot + the "Last synced …"
  // caption inline; an exception renders the served word + its caption. The design draws bespoke
  // words (Flowing/Streaming/Receiving) here — reported as a design/grammar conflict; we render the
  // served vocabulary, never a healthy badge.
  const alarm = d.tone === "error" || d.tone === "attention";
  return (
    <div className={styles.status}>
      <div className={styles.statusLine}>
        <span className={`${styles.statusDot} ${TONE_CLASS[d.tone]}`} aria-hidden="true" />
        <span className={`${styles.statusWord} ${alarm ? styles.statusWordAlarm : ""}`}>
          {/* `caption` is "" and never null, so a third fallback ("Idle") could never render. */}
          {d.label ?? d.caption}
        </span>
      </div>
      {d.label && d.caption ? (
        <div className={`${styles.statusCaption} ${alarm ? styles.statusCaptionAlarm : ""}`}>
          {d.caption}
        </div>
      ) : null}
      {/* Entries the source holds that this connection could not read: the gateway's own sentence. It
          changes no state word, so it is said in the caption's voice, not as an alarm. */}
      {d.unreadable ? <div className={styles.statusCaption}>{d.unreadable}</div> : null}
    </div>
  );
}

// ── chips ──

function Chip({
  label,
  selected,
  disabled,
  onSelect,
}: {
  label: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      className={`${styles.chip} ${selected ? styles.chipOn : ""}`}
      disabled={disabled}
      aria-pressed={selected}
      onClick={onSelect}
    >
      {label}
    </button>
  );
}

// ── the recency-window presets (the cadence ladder lives in model.ts — #96 §8) ──

const WINDOW_PRESETS = [
  { days: 90, label: "3 months" },
  { days: 180, label: "6 months" },
  { days: 365, label: "12 months" },
];

// ── the page ──

export function ConnectionDetail(): JSX.Element {
  const { connectionId = "" } = useParams();
  const detailQ = useConnector(connectionId);
  const allQ = useConnectors();
  const banksQ = useFinanceBanks();
  // Siblings are "connections sharing THIS credential" — proven from the detail wire, not the
  // provider string (BLOCK 1). The list wire has no credentialId, so we resolve each connection's
  // credentialId and match. Called before the early returns so it is unconditional (hooks rule).
  const creds = useConnectorCredentials(allQ.data);

  if (detailQ.isError) {
    return (
      <div className={styles.notice}>
        This connection could not be read.{" "}
        {detailQ.error instanceof Error ? detailQ.error.message : ""}
      </div>
    );
  }
  if (detailQ.isLoading || !detailQ.data) {
    return (
      <div className={styles.page}>
        <Skeleton lines={3} height={22} />
        <Skeleton lines={4} height={18} />
      </div>
    );
  }

  const c = detailQ.data;
  // A credential is "shared" only when ANOTHER connector resolves to the SAME credentialId. Plaid
  // Items each have their own credential (§12.1), so a Plaid connection never has siblings here —
  // matching on the id, not the provider, is exactly what makes that true. `creds.credentialIdOf`
  // returns undefined for Plaid and for unresolved details; neither equals a real credentialId.
  // `liveConnectors` first (#96 §5): a REVOKED sibling would overstate the shared-credential blast
  // radius in `sharedCredText` / `revokeDesc` — a false claim on a destructive confirm.
  const siblings = liveConnectors(allQ.data ?? []).filter(
    (x) =>
      x.connectionId !== c.connectionId &&
      creds.credentialIdOf(x.connectionId) === c.credentialId,
  );
  const bank = c.provider === "plaid"
    ? (banksQ.data ?? []).find((b) => b.providers.some((p) => p.connectionId === c.connectionId))
    : undefined;

  // The same-account question, on the side that waits for it (ADR 0043 §4). A Google connection that
  // is paused while the OTHER Google path reads its sector resumes only with the person's answer: a
  // sign-in sector starts paused on consent when an app password reads it, and the toast that said so
  // is gone in seconds. This page is where the person answers (Resume as another account, or
  // Disconnect), so it is where the reason stays. Either direction: the gateway asks in both.
  const otherPath = c.provider === "google" ? "gmail" : c.provider === "gmail" ? "google" : null;
  const heldBy =
    otherPath != null && c.status === "paused" && sectorsReadBy(allQ.data, otherPath, [c.sector]).length > 0
      ? otherPath
      : null;
  // Until the connection list is in, it is not known whether the question applies, so Resume waits for
  // it rather than send a resume the gateway may refuse with words meant for an agent.
  const heldUnknown = otherPath != null && c.status === "paused" && allQ.data === undefined && !allQ.isError;

  return (
    <DetailBody
      c={c}
      siblings={siblings}
      heldBy={heldBy}
      heldUnknown={heldUnknown}
      siblingsResolved={creds.resolved}
      institution={bank?.institution ?? null}
      // AS SERVED, verbatim: `undefined` where no card matched or the gateway predates the field,
      // which the mark treats as "no domain" — never as a domain (api/types.ts).
      orgDomain={bank?.orgDomain}
      mask={bank?.mask ?? null}
    />
  );
}

function DetailBody({
  c,
  siblings,
  heldBy,
  heldUnknown,
  siblingsResolved,
  institution,
  orgDomain,
  mask,
}: {
  c: ConnectorDetail;
  siblings: ConnectorStatus[];
  /** The OTHER Google path ("gmail" app password, or "google" sign-in) when this is a paused Google
   *  connection whose sector that path also reads, so resuming needs the person's answer (ADR 0043 §4). */
  heldBy: "gmail" | "google" | null;
  /** A paused Google connection whose answer is not known yet (the connection list is still loading). */
  heldUnknown: boolean;
  siblingsResolved: boolean;
  institution: string | null;
  /** The matched bank card's `orgDomain` as served — the mark's stable key (institutions.ts rule 1). */
  orgDomain: string | null | undefined;
  mask: string | null;
}): JSX.Element {
  const navigate = useNavigate();
  const toast = useToast();
  const invalidateConnectors = useInvalidateConnectors();
  const invalidateData = useInvalidateData();
  const d = freshnessDisplay(c);
  // `disconnected` is the SERVED state of a REVOKED connector (core/freshness.ts) — the credential is
  // gone from the vault. It is broken, but it is not "broken and will recover": nothing here resumes
  // on its own, ever. Splitting it out is what stops the banner and the controls contradicting each
  // other (#96 §6).
  const disconnected = d.state === "disconnected";
  // Two facts, each with its own sentences and cells. `broken`: the connection is not syncing (the tuple says so,
  // or it was removed). `needsPerson`: only the person can bring it back (the served word says so: a refused
  // sign-in, a bank link to renew or relink). The banner shows for either; what it says of syncing follows
  // `broken` only, so a dead bank link whose syncs run on time is asked for, and is never called late.
  const needsPerson = d.needsPerson;
  // The served `link_gone`: the bank link was removed at Plaid. Nothing renews it, so the page leads to adding
  // the bank again and offers no Reconnect, no Sync now and no "on hold" (after-an-erase-a-bank-is-told-truly).
  const linkGone = d.linkGone === true;
  // The served `shares_no_accounts`: a Plaid link that shares no account at all. Plaid's reference does not show
  // that its update mode shares an account such a link left out, so the page offers only what works for certain:
  // disconnect it (it still carries Plaid's fee), and SimpleFIN for a brokerage.
  const sharesNone = c.shares_no_accounts === true && needsPerson && !linkGone;
  const broken = isUnhealthy(d) || disconnected;
  // The served `error` state: the last run failed. Its Sync now stays live (see StateControls): when the
  // source refused the sign-in, Postern stops polling, and that click is the way back.
  const failed = d.state === "error";
  const mode = middleMode(c);
  // "Shared" is a claim about the blast radius, so it must be PROVEN, never assumed while the sibling
  // credentialIds are still resolving. An unresolved sibling set could understate what a revoke
  // removes, so the revoke path stays disabled until every sibling detail has settled.
  const shared = siblingsResolved && siblings.length > 0;
  const sectorLabel = SECTOR_LABEL[c.sector as Sector] ?? c.sector;
  const providerName = providerDisplay(c.provider);
  const title = mode === "plaid" && institution ? `${institution} · ${sectorLabel}` : `${providerName} · ${sectorLabel}`;
  const crumbMid = mode === "plaid" ? "Plaid" : providerName;
  const crumbLast = mode === "plaid" && institution ? institution : sectorLabel;

  const [confirm, setConfirm] = useState<null | "disconnect" | "revoke">(null);
  // A Plaid disconnect that Plaid did not confirm: nothing was removed, and the person chooses what next.
  const [plaidRefused, setPlaidRefused] = useState(false);
  const [revealSecret, setRevealSecret] = useState<string | null>(null);

  const refresh = (touchData = false) => {
    invalidateConnectors(c.connectionId);
    if (touchData) invalidateData(c.sector);
  };

  const syncMutation = useMutation({
    mutationFn: () => api.syncNow(c.connectionId),
    onSuccess: (r) => {
      refresh(true);
      toast.show(
        r.ok === false || r.error
          ? { tone: "error", message: r.error ?? "Sync could not complete." }
          : r.timed_out
            ? // The gateway stops waiting after a bound and the sync goes on (core/lifecycle.ts): it has
              // not finished, so it is not "Synced — 0 updated."
              { tone: "ok", message: SYNC_STILL_RUNNING }
            : { tone: "ok", message: `Synced — ${r.upserted ?? 0} updated.` },
      );
    },
    onError: (e) => toast.show({ tone: "error", message: e instanceof Error ? e.message : "Sync failed." }),
  });

  const pauseMutation = useMutation({
    mutationFn: async () => {
      // Beside the question, Resume IS the answer "another account": the button says so, and the
      // gateway refuses a resume without it.
      if (c.status === "paused") await api.resume(c.connectionId, heldBy != null ? { anotherAccount: true } : undefined);
      else await api.pause(c.connectionId);
    },
    onSuccess: () => refresh(),
    onError: (e) => {
      // The gateway's refusal names the field an agent sends; a person answers the question on this
      // page instead, which the refreshed list now shows.
      if (e instanceof RestError && codeOf(e) === "read_by_both_paths") {
        refresh();
        const other = providerDisplay(c.provider === "google" ? "gmail" : "google");
        toast.show({ tone: "error", message: `${other} also reads ${sectorLabel} here. Answer the question on this page first.` });
        return;
      }
      toast.show({ tone: "error", message: e instanceof Error ? e.message : "Failed." });
    },
  });

  const intervalMutation = useMutation({
    mutationFn: (sec: number | null) => api.setSyncInterval(c.connectionId, sec),
    onSuccess: () => refresh(),
    onError: (e) => toast.show({ tone: "error", message: e instanceof Error ? e.message : "Cadence rejected." }),
  });

  const windowMutation = useMutation({
    mutationFn: (days: number | null) => api.setSyncWindow(c.connectionId, days),
    onSuccess: () => refresh(true),
    onError: (e) => toast.show({ tone: "error", message: e instanceof Error ? e.message : "Window rejected." }),
  });

  // The re-approval in flight: its link token, polled until Plaid says it is finished. Its completion is
  // what ends the bank's hold (a login Plaid refused is not polled again until then; small-debts item 1).
  const [relinkToken, setRelinkToken] = useState<string | null>(null);
  useEffect(() => {
    if (!relinkToken) return;
    const id = setInterval(async () => {
      try {
        const res = await api.plaidRelinkPoll(relinkToken);
        if (!res.complete) return;
        setRelinkToken(null);
        refresh();
        toast.show({ tone: "ok", message: "Plaid re-approval finished. Postern syncs this bank within a minute or two." });
      } catch {
        setRelinkToken(null); // expired or unknown: the bank still gets its daily attempt
      }
    }, 2500);
    return () => clearInterval(id);
  }, [relinkToken]); // the token alone restarts the poll

  const relinkMutation = useMutation({
    mutationFn: () => api.plaidRelink(c.connectionId),
    onSuccess: (r) => {
      window.open(r.hostedLinkUrl, "_blank", "noopener,noreferrer");
      setRelinkToken(r.linkToken);
      toast.show({ tone: "ok", message: "Opened Plaid's re-approval page in a new tab." });
    },
    onError: (e) => toast.show({ tone: "error", message: e instanceof Error ? e.message : "Could not start Plaid re-approval." }),
  });

  const rotateMutation = useMutation({
    mutationFn: () => api.mintIngestSecret(c.connectionId),
    onSuccess: (r) => {
      setRevealSecret(r.secret);
      refresh();
      toast.show({ tone: "ok", message: "New ingest secret minted — copy it now; it is shown once." });
    },
    onError: (e) => toast.show({ tone: "error", message: e instanceof Error ? e.message : "Rotate failed." }),
  });

  const disconnectMutation = useMutation({
    // `anyway`: the person's choice to remove a bank from Postern although Plaid did not confirm the unlink.
    mutationFn: (anyway: boolean) =>
      api.disconnectConnection(c.connectionId, c.connectionId, anyway ? { removeEvenIfStillLinked: true } : undefined),
    onSuccess: (r) => {
      setConfirm(null);
      setPlaidRefused(false);
      invalidateConnectors();
      invalidateData(c.sector);
      toast.show({
        tone: "ok",
        message: r?.plaid == null ? "Disconnected." : r.plaid.unlinked ? "Disconnected. Plaid unlinked the bank." : "Removed here. Plaid did not confirm the unlink.",
      });
      navigate("/sources");
    },
    onError: (e) => {
      if (e instanceof RestError && codeOf(e) === PLAID_NOT_UNLINKED) {
        setConfirm(null);
        setPlaidRefused(true);
        return;
      }
      toast.show({ tone: "error", message: e instanceof Error ? e.message : "Disconnect failed." });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: () => api.revokeCredential(c.credentialId),
    onSuccess: () => {
      setConfirm(null);
      invalidateConnectors();
      invalidateData();
      toast.show({ tone: "ok", message: `Revoked the ${providerName} credential.` });
      navigate("/sources");
    },
    onError: (e) => toast.show({ tone: "error", message: e instanceof Error ? e.message : "Revoke failed." }),
  });

  // Third lifecycle row (§1.3): shown when the credential is shared, OR for Home Assistant's
  // re-pasteable token. Plaid / SimpleFIN / Whoop / Apple Health single-sector connections rely on
  // Disconnect (which removes the last credential too).
  // Never for an ALREADY-revoked credential: offering "Revoke" for a credential that is gone is the
  // same no-op-that-looks-like-a-failure as painting the row healthy (#96 §5/§6).
  const showRevokeRow = !disconnected && (shared || isHomeAssistant(c.provider));
  const guide = fieldGuideUrl(c.provider);

  return (
    <div className={styles.page}>
      {/* breadcrumb */}
      <nav className={styles.breadcrumb} aria-label="Breadcrumb">
        <Link to="/sources" className={styles.crumbLink}>
          Sources
        </Link>
        <span className={styles.crumbSep} aria-hidden="true">→</span>
        <span className={styles.crumbMid}>{crumbMid}</span>
        <span className={styles.crumbSep} aria-hidden="true">→</span>
        <span className={styles.crumbLast}>{crumbLast}</span>
      </nav>

      {/* masthead — the frozen shell primitive, with a mark-led title as its verdict node */}
      <Masthead
        kicker="Connection"
        verdict={
          <span className={styles.titleRow}>
            <span className={styles.markBox}>
              {mode === "plaid" && institution ? (
                <InstitutionMark institution={institution} orgDomain={orgDomain} size={24} />
              ) : (
                <ProviderMark provider={c.provider} />
              )}
            </span>
            <span className={styles.title}>{title}</span>
          </span>
        }
        sub={
          <>
            {detailSub(c, mask)}
            {/* The provider's field guide, where the help that left this page lives (cut list 6.8). */}
            {guide ? (
              <>
                {" · "}
                <a className={styles.crumbLink} href={guide} target="_blank" rel="noopener noreferrer">
                  Field guide →
                </a>
              </>
            ) : null}
          </>
        }
        right={<StatusPill d={d} />}
      />

      {/* the broken banner (§1.5) — the banner owns the action; the section's copy is suppressed */}
      {broken || needsPerson ? (
        <AttentionBanner
          cause={sharesNone ? "This bank link shares no accounts with Postern." : brokenCause(c, providerName, sectorLabel, disconnected, needsPerson, linkGone)}
          detail={d.caption || null}
          action={
            // A removed connection's credential is gone from the vault, so Plaid's hosted update
            // flow has nothing to update — offering it would be an action that cannot work. And a
            // failure Postern tries again is not the person's to fix: no reconnect is offered for it.
            // A link that is gone cannot be renewed: the one action that works is a new link.
            linkGone
              ? { label: "Add the bank again", onAct: () => navigate("/connect/plaid") }
              : sharesNone
                ? { label: "Disconnect", onAct: () => setConfirm("disconnect") }
                : c.provider === "plaid" && !disconnected && needsPerson
                ? { label: "Reconnect at Plaid", onAct: () => relinkMutation.mutate() }
                : null
          }
          note={
            disconnected ? (
              // "Nothing will sync here again" is what "gone" already says.
              <>
                Its credential is gone. Re-add {providerName} from <Link to="/connect">Add a source</Link> to
                start a new connection.
              </>
            ) : linkGone ? (
              // The served complaint (the banner's detail) says why; this says what follows the new link.
              <>Then disconnect this entry. It cannot sync again.</>
            ) : sharesNone ? (
              <>
                For a brokerage, connect it through SimpleFIN instead.{" "}
                <Link to="/connect/simplefin">Connect SimpleFIN →</Link>
              </>
            ) : !needsPerson ? (
              // when-a-source-goes-quiet.md, review B2: Postern does not know that the person must act,
              // and never claims there is nothing for them to do. What is true: it is not syncing, since
              // when, Postern does not know why and tries again, and a sign-in changed at the source is
              // a possible cause, for which connecting again is offered as an option.
              <NotTheirsNote d={d} providerName={providerName} plaid={c.provider === "plaid"} />
            ) : c.provider === "plaid" ? null : (
              // #106: the reason survives — Postern cannot tell which sign-in this source used, so it
              // cannot start the right one — but folded, and the remedy leads. "It can't clear this by
              // trying again" is the reason line's ("This does not clear until the cause is fixed"), said once.
              <>
                Do what the message says. If the sign-in changed, re-add {providerName} from{" "}
                <Link to="/connect">Add a source</Link>.
                <FoldedNote about="why Postern cannot reconnect it">
                  Postern cannot tell which sign-in this source used, so it cannot start one.
                </FoldedNote>
              </>
            )
          }
        />
      ) : shared ? (
        <div className={styles.sharedCred}>
          <div className={styles.sharedCredBody}>
            <div className={styles.sharedCredLabel}>Shared credential</div>
            <div className={styles.sharedCredText}>{sharedCredText(c, siblings)}</div>
          </div>
        </div>
      ) : null}

      {heldBy != null ? (
        <div className={styles.sharedCred}>
          <div className={styles.sharedCredBody}>
            <div className={styles.sharedCredLabel}>
              Also read by {providerDisplay(heldBy)}
            </div>
            {/* One text for both sides. "Paused" and "also reads" are the label above and the pill; that
                nothing syncs until the answer is the pill's caption. What stays is the question, its
                two answers, and the cost of the wrong one (ADR 0043 §4). */}
            <div className={styles.sharedCredText}>
              Another Google account: press Resume as another account. Same account: disconnect one, or
              an agent sees each item twice.
            </div>
          </div>
        </div>
      ) : null}

      {/* the mode-adaptive middle */}
      {mode === "poll" ? (
        <PollMiddle
          c={c}
          broken={broken}
          failed={failed}
          needsPerson={needsPerson}
          retrying={d.retrying}
          disconnected={disconnected}
          onInterval={(sec) => intervalMutation.mutate(sec)}
          onWindow={(days) => windowMutation.mutate(days)}
          onSync={() => syncMutation.mutate()}
          onPause={() => pauseMutation.mutate()}
          held={heldBy != null}
          heldUnknown={heldUnknown}
          busy={syncMutation.isPending || pauseMutation.isPending}
        />
      ) : mode === "plaid" ? (
        <PlaidMiddle
          c={c}
          broken={broken}
          failed={failed}
          needsPerson={needsPerson}
          retrying={d.retrying}
          // A link that is gone has nothing to run or pause, as a removed connection has not.
          disconnected={disconnected || linkGone}
          onReconnect={() => relinkMutation.mutate()}
          onSync={() => syncMutation.mutate()}
          onPause={() => pauseMutation.mutate()}
          busy={syncMutation.isPending || pauseMutation.isPending}
        />
      ) : mode === "stream" ? (
        <StreamMiddle c={c} d={d} onPause={() => pauseMutation.mutate()} busy={pauseMutation.isPending} />
      ) : (
        <DeliveryMiddle
          c={c}
          onRotate={() => rotateMutation.mutate()}
          onPause={() => pauseMutation.mutate()}
          revealSecret={revealSecret}
          busy={rotateMutation.isPending || pauseMutation.isPending}
        />
      )}

      {/* coverage strip */}
      <CoverageStrip items={coverageItems(c, d, broken, disconnected || linkGone)} />

      {/* lifecycle */}
      <div>
        <SectionRule label="Lifecycle" />
        <div className={styles.lifecycle}>
          {/* No "Export this connection": it exported the whole gate, so its title was false and its
              body corrected it. Settings → "Export everything" is the one place for that act, with its
              raw and loopback facts. */}
          <div className={styles.lifeRow}>
            <div className={styles.lifeText}>
              <div className={styles.lifeTitle}>Disconnect {sectorLabel}</div>
              <div className={styles.lifeDesc}>{disconnectDesc(c, siblings, disconnected, linkGone)}</div>
            </div>
            <button type="button" className={styles.btnDanger} onClick={() => setConfirm("disconnect")}>
              Disconnect
            </button>
          </div>
          {plaidRefused ? (
            // Plaid did not confirm the unlink, so nothing was removed: the token is the one handle on a link
            // that may be live and billed. Its cost is said beside the act that accepts it.
            <div className={styles.sharedCred} role="status">
              <div className={styles.sharedCredBody}>
                <div className={styles.sharedCredLabel}>Plaid did not confirm the unlink</div>
                <div className={styles.sharedCredText}>
                  Nothing was removed. If you remove it here only, Plaid may keep the link, and bill it.
                </div>
                <div className={styles.buttons}>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    disabled={disconnectMutation.isPending}
                    onClick={() => disconnectMutation.mutate(false)}
                  >
                    Try again
                  </button>
                  <button
                    type="button"
                    className={styles.btnDanger}
                    disabled={disconnectMutation.isPending}
                    onClick={() => disconnectMutation.mutate(true)}
                  >
                    Remove here only
                  </button>
                </div>
              </div>
            </div>
          ) : null}
          {showRevokeRow ? (
            <>
              <div className={styles.lifeDivider} aria-hidden="true" />
              <div className={styles.lifeRow}>
                <div className={styles.lifeText}>
                  <div className={styles.lifeTitle}>{revokeTitle(c, shared)}</div>
                  <div className={styles.lifeDesc}>{revokeDesc(c, siblings)}</div>
                </div>
                <button
                  type="button"
                  className={styles.btnDangerFilled}
                  onClick={() => setConfirm("revoke")}
                  disabled={!siblingsResolved}
                  aria-disabled={siblingsResolved ? undefined : true}
                >
                  {revokeButton(c, siblings)}
                </button>
              </div>
            </>
          ) : null}
        </div>
      </div>

      {confirm === "disconnect" ? (
        <div className={styles.confirmHost}>
          <ConfirmBar
            verb={`Disconnect ${sectorLabel}`}
            consequence={`Disconnect ${title}`}
            blastRadius={disconnectDesc(c, siblings, disconnected, linkGone)}
            requireTyped="disconnect"
            busy={disconnectMutation.isPending}
            onConfirm={() => disconnectMutation.mutate(false)}
            onCancel={() => setConfirm(null)}
          />
        </div>
      ) : null}
      {confirm === "revoke" ? (
        <div className={styles.confirmHost}>
          <ConfirmBar
            verb={revokeButton(c, siblings)}
            consequence={revokeTitle(c, shared)}
            blastRadius={revokeDesc(c, siblings)}
            requireTyped={providerName}
            busy={revokeMutation.isPending}
            onConfirm={() => revokeMutation.mutate()}
            onCancel={() => setConfirm(null)}
          />
        </div>
      ) : null}
    </div>
  );
}

// ── the middles ──

function PollMiddle({
  c,
  broken,
  failed,
  needsPerson,
  retrying,
  disconnected,
  onInterval,
  onWindow,
  onSync,
  onPause,
  held,
  heldUnknown,
  busy,
}: {
  c: ConnectorDetail;
  broken: boolean;
  failed: boolean;
  needsPerson: boolean;
  retrying: boolean;
  disconnected: boolean;
  onInterval: (sec: number) => void;
  onWindow: (days: number) => void;
  onSync: () => void;
  onPause: () => void;
  /** Paused until the person answers the same-account question (ADR 0043 §4). */
  held: boolean;
  heldUnknown: boolean;
  busy: boolean;
}): JSX.Element {
  const eff = effectiveIntervalSec(c);
  const presets = cadencePresets(c);
  const isMail = c.sector === "mail";
  return (
    <div>
      <SectionRule label="Controls" />
      <div className={styles.middle}>
        <div className={styles.field}>
          {/* The label says how often; the first chip is the floor (`cadencePresets` never offers less),
              so the gloss that said both is gone. */}
          <div className={styles.fieldLabel}>Sync every</div>
          <div className={styles.chips}>
            {presets.map((p) => (
              <Chip
                key={p.sec}
                label={p.label}
                selected={eff === p.sec}
                onSelect={() => onInterval(p.sec)}
              />
            ))}
          </div>
        </div>

        {isMail ? (
          <div className={styles.field}>
            <div className={styles.fieldLabel}>Recency window</div>
            <div className={styles.chips}>
              {WINDOW_PRESETS.map((w) => (
                <Chip
                  key={w.days}
                  label={w.label}
                  selected={c.sync_window_days === w.days}
                  onSelect={() => onWindow(w.days)}
                />
              ))}
            </div>
            {/* The two clocks of mail: what the cache holds, and what is fetched live (truth 31). */}
            <div className={styles.gloss}>
              Envelopes newer than this are cached. Older mail is fetched live.
            </div>
          </div>
        ) : null}

        <StateControls
          broken={broken}
          failed={failed}
          needsPerson={needsPerson}
          retrying={retrying}
          disconnected={disconnected}
          paused={c.status === "paused"}
          held={held}
          heldUnknown={heldUnknown}
          onSync={onSync}
          onPause={onPause}
          busy={busy}
        />
      </div>
    </div>
  );
}

function PlaidMiddle({
  c,
  broken,
  failed,
  needsPerson,
  retrying,
  disconnected,
  onReconnect,
  onSync,
  onPause,
  busy,
}: {
  c: ConnectorDetail;
  broken: boolean;
  failed: boolean;
  needsPerson: boolean;
  retrying: boolean;
  disconnected: boolean;
  onReconnect: () => void;
  onSync: () => void;
  onPause: () => void;
  busy: boolean;
}): JSX.Element {
  const iv = formatInterval(effectiveIntervalSec(c));
  return (
    <div>
      <SectionRule label="Controls" />
      <div className={styles.middle}>
        {/* The bank's own served cadence, read-only. "Set once, for all Plaid banks" and "Change it on
            the Plaid group →" are gone: the server keeps a cadence per connection, nothing sets one for
            all banks, and the Plaid group has no cadence control (the link led to a dead end). "{k}
            cadences" on the group header is the same fact. */}
        <div className={styles.field}>
          <div className={styles.fieldLabel}>Sync every</div>
          <div className={styles.readonlyCadence}>
            <span className={styles.readonlyValue}>{iv ?? "—"}</span>
          </div>
        </div>

        <div className={styles.field}>
          <div className={styles.fieldLabel}>Consent</div>
          <div className={styles.gloss}>
            Renews about once a year. If it lapses, Reconnect at Plaid renews it in place.
          </div>
          {/* Never on a healthy bank: only the served word asks the person to re-approve, and then the
              banner owns the action (§1.5 rule 1). A loud bank that does not need the person keeps it
              HERE, as the option the banner's sentence names ("Reconnect at Plaid below"): connecting
              again is a sentence, never the banner's action (freshness-grammar.md). A removed bank has
              no credential left for the hosted flow to update. */}
          {broken && !needsPerson && !disconnected ? (
            <div className={styles.buttons}>
              <button type="button" className={styles.btnSecondary} onClick={onReconnect}>
                Reconnect at Plaid
              </button>
            </div>
          ) : null}
        </div>

        {/* A listed investment account whose holdings are not read: a fact about the link, said calmly, with what
            reads them (served `holdings`, src/connectors/plaid.ts plaidHoldingsFacts). Not served: nothing said. */}
        {c.holdings != null && !c.holdings.read ? (
          <div className={styles.field}>
            <div className={styles.fieldLabel}>Holdings</div>
            <div className={styles.gloss}>
              Investment accounts are listed without their holdings.{" "}
              <Link className={styles.crumbLink} to="/connect/simplefin">
                SimpleFIN reads the holdings it sends →
              </Link>
              <FoldedNote about="why holdings are not read here">
                Postern does not read holdings through Plaid. Through SimpleFIN, it reads the holdings its Bridge
                sends for an account.
              </FoldedNote>
            </div>
          </div>
        ) : null}

        <StateControls
          broken={broken}
          failed={failed}
          needsPerson={needsPerson}
          retrying={retrying}
          disconnected={disconnected}
          paused={c.status === "paused"}
          onSync={onSync}
          onPause={onPause}
          busy={busy}
        />
      </div>
    </div>
  );
}

function StreamMiddle({
  c,
  d,
  onPause,
  busy,
}: {
  c: ConnectorDetail;
  d: FreshnessDisplay;
  onPause: () => void;
  busy: boolean;
}): JSX.Element {
  // "Stream down" is the SERVED stream_state, word for word: retrying or down. Never a clock comparison,
  // and never inferred from the state word (a stream not yet stamped is not "down").
  const streamState = c.freshness?.stream_state ?? null;
  const down = streamState === "retrying" || streamState === "down";
  // The clock line shows only where the header does not already say it: the pill's caption is "Last
  // synced {t}" for a healthy stream, so this field draws nothing then (no healthy word, grammar ban 2).
  const clock = d.lastHeardAt ? `Last synced ${ago(d.lastHeardAt)}` : "no events yet";
  const showClock = down || !d.lastHeardAt;
  return (
    <div>
      {/* "Stream", not "Live stream": "live" is the healthy word that printed over a dead socket (#39/#40,
          grammar hard ban 2), and this label shows in every state. */}
      <SectionRule label="Stream" />
      <div className={styles.middle}>
        <div className={styles.field}>
          {showClock ? (
            <div className={styles.bigState}>
              {down ? <span className={styles.bigStateWord}>Stream down</span> : null}
              <span className={`${styles.bigStateSub} ${isUnhealthy(d) ? styles.bigStateSubAlarm : ""}`}>
                {clock}
              </span>
            </div>
          ) : null}
          {/* True in every state, so it can show in every state: while the stream is down nothing arrives. */}
          <div className={styles.gloss}>While connected, each change arrives the moment it happens.</div>
        </div>

        <div className={styles.field}>
          <div className={styles.fieldLabel}>State</div>
          <div className={styles.buttons}>
            {/* No Reconnect: it was drawn disabled with an excuse, because which sign-in this source
                used is not served (#89); when the stream is down the banner already says to connect
                Home Assistant again from Add a source. No "Re-sync snapshot" either: the gateway runs
                no pull for a push connection (core/lifecycle.ts syncNowConnection, `ran: false`), so
                the button synced nothing and its toast said "Synced". Show a control when it can act. */}
            <button type="button" className={styles.btnSecondary} onClick={onPause} disabled={busy}>
              {c.status === "paused" ? "Resume" : "Pause"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function DeliveryMiddle({
  c,
  onRotate,
  onPause,
  revealSecret,
  busy,
}: {
  c: ConnectorDetail;
  onRotate: () => void;
  onPause: () => void;
  revealSecret: string | null;
  busy: boolean;
}): JSX.Element {
  const ingestUrl = INGEST_BASE
    ? `${INGEST_BASE.replace(/\/$/, "")}/api/ingest/${c.connectionId}`
    : `/api/ingest/${c.connectionId}`;
  const hasSecret = c.webhook_secret_set_at != null;
  return (
    <div>
      <SectionRule label="Delivery" />
      <div className={styles.middle}>
        <div className={styles.field}>
          {/* "the Shortcut" used to be the pusher named here; the connect card now leads with the
              Health Auto Export automation (#121), so the sentence names the device's automation —
              whichever app runs it. */}
          {/* Device controlled: no promise of a time. "Postern can't pull" is what the missing Sync now
              shows; the rest is the Apple Health field guide's (the masthead link). */}
          <div className={styles.gloss}>
            Your phone&rsquo;s automation sends data when it runs. To send now, run it on your phone.
          </div>
        </div>

        <div className={styles.ingestCard}>
          <div>
            <div className={styles.ingestLabel}>Ingest endpoint</div>
            <Copyable value={ingestUrl} mono />
            {!INGEST_BASE ? (
              /* #106: this named an ADR, two of the operator's own port numbers and the word
                 loopback. Worse for a product built for the world, `:8443` and `:8787` are THIS
                 box's ports, not anyone else's. Same sentence the connect screen uses for the same
                 fact, with the plate's placeholder host — so the two ingest surfaces agree. */
              <div className={styles.ingestHostNote}>
                Add your remote-access address in front, e.g.{" "}
                <code>https://your-mac.tailnet.ts.net:8443{ingestUrl}</code>.
                <FoldedNote about="why Postern does not fill in the address">
                  Postern is not told your remote-access address. The Console&rsquo;s own address does
                  not work from your phone.
                </FoldedNote>{" "}
                <a className={styles.crumbLink} href={REMOTE_ACCESS_GUIDE_URL} target="_blank" rel="noopener noreferrer">
                  Remote access guide →
                </a>
              </div>
            ) : null}
          </div>
          <div className={styles.ingestDivider} aria-hidden="true" />
          <div>
            <div className={styles.ingestLabel}>Shared secret</div>
            <div className={styles.ingestSecretRow}>
              <span className={styles.ingestSecret}>
                {hasSecret
                  ? `•••••••••••• set ${ago(c.webhook_secret_set_at)}`
                  : "no secret minted yet"}
              </span>
            </div>
            {revealSecret ? (
              <div className={styles.revealBox}>
                <Copyable value={revealSecret} label="New secret — shown once" mono />
              </div>
            ) : null}
          </div>
          <div className={styles.ingestButtons}>
            <button type="button" className={styles.btnPrimary} onClick={onRotate} disabled={busy}>
              {hasSecret ? "Rotate secret" : "Mint secret"}
            </button>
          </div>
        </div>

        <div className={styles.field}>
          <div className={styles.fieldLabel}>State</div>
          <div className={styles.buttons}>
            {/* No "Sync now" — Postern cannot pull a device push (build-notes §1.1). */}
            <button type="button" className={styles.btnSecondary} onClick={onPause} disabled={busy}>
              {c.status === "paused" ? "Resume receiving" : "Pause receiving"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function StateControls({
  broken,
  failed = false,
  needsPerson = false,
  retrying = false,
  disconnected,
  paused,
  held = false,
  heldUnknown = false,
  onSync,
  onPause,
  busy,
}: {
  broken: boolean;
  /** The served state is `error`: the last run failed and needs the person. When the source refused the
   *  sign-in, Postern tries on its own only once a day (src/sync/scheduler.ts), so Sync now is the way back
   *  and stays live. Read off the served state word, never derived here. */
  failed?: boolean;
  /** Served: only the person can bring it back (the source refused the sign-in). */
  needsPerson?: boolean;
  /** Served: an attempt failed and Postern tries again by itself at the next sync. */
  retrying?: boolean;
  /** The credential is GONE from the vault (a revoked connection). Nothing here resumes on its own,
   *  and pausing a revoked connector is a no-op — so both claims have to change (#96 §6). */
  disconnected: boolean;
  paused: boolean;
  /** Paused until the same-account question is answered: the gateway refuses a manual sync, and
   *  Resume is the answer "another account" (ADR 0043 §4). */
  held?: boolean;
  /** Paused, and whether the question applies is not known yet: Resume waits. */
  heldUnknown?: boolean;
  onSync: () => void;
  onPause: () => void;
  busy: boolean;
}): JSX.Element {
  // These controls are drawn only for a source Postern pulls (poll, Plaid): a run can always be asked for, a late
  // one included. Only a revoked connection (its credential is gone) has nothing to run.
  const noRun = disconnected;
  return (
    <div className={styles.field}>
      <div className={styles.fieldLabel}>State</div>
      <div className={styles.buttons}>
        <button
          type="button"
          className={styles.btnPrimary}
          onClick={onSync}
          disabled={busy || noRun || held}
          aria-disabled={noRun || held || undefined}
        >
          Sync now
        </button>
        {/* Both controls stay RENDERED and disabled with their reason beside them (§1.5) — never
            removed. */}
        <button
          type="button"
          className={styles.btnSecondary}
          onClick={onPause}
          disabled={busy || disconnected || (paused && heldUnknown)}
          aria-disabled={disconnected || (paused && heldUnknown) || undefined}
        >
          {paused ? (held ? "Resume as another account" : "Resume") : "Pause syncing"}
        </button>
      </div>
      {/* A removed connection says nothing here: the banner says it was removed and how to start again.
          A loud one is said once: "tries again" and "late" are the banner's and the caption's, so the line
          under the buttons keeps only what the buttons do. */}
      {disconnected ? null : failed && needsPerson && retrying ? (
        <div className={styles.disabledReason}>
          This does not clear until the cause is fixed. After you fix it, Sync now tries right away.
        </div>
      ) : failed && needsPerson ? (
        // Waiting can cost a day: a refused sign-in is not polled again until then (src/sync/scheduler.ts).
        <div className={styles.disabledReason}>
          A refused sign-in is retried once a day. After you fix it, Sync now tries right away.
        </div>
      ) : failed || broken ? (
        <div className={styles.disabledReason}>Sync now tries once, right away.</div>
      ) : paused && heldUnknown ? (
        <div className={styles.disabledReason}>Checking which Google connections read this sector.</div>
      ) : held ? (
        <div className={styles.disabledReason}>Sync now waits for your answer above.</div>
      ) : null}
    </div>
  );
}

/** The gateway's `code` on a refusal, when it sent one. */
function codeOf(err: RestError): string | null {
  const b = err.body;
  return b && typeof b === "object" && typeof (b as { code?: unknown }).code === "string" ? (b as { code: string }).code : null;
}

// ── the provider mark in the masthead box ──

function ProviderMark({ provider }: { provider: string }): JSX.Element | null {
  const id = providerTileId(provider);
  return id ? <ProviderTile provider={id} size={26} /> : null;
}

// ── copy helpers ──

function detailSub(c: ConnectorDetail, mask: string | null): string {
  if (c.policy_mode === "push") {
    // "WebSocket" is the transport's name, not the reader's — the sub-line's job is to say how this
    // connection behaves (#106). "Push stream", not "Live stream": this line shows on a dead socket too,
    // and "live" there is the healthy word grammar hard ban 2 forbids. "on-device" repeated "Device".
    return c.push_kind === "webhook" ? "Device push" : "Push stream";
  }
  // "read-only" is the one fact the deleted cadence gloss kept; "Postern never writes to your bank" is
  // the Plaid field guide's, linked beside this line.
  if (c.provider === "plaid") return mask ? `via Plaid · ••••${mask} · read-only` : "via Plaid · read-only";
  if (c.sector === "mail") return "IMAP envelope sync";
  return `${SECTOR_LABEL[c.sector as Sector] ?? c.sector} sync`;
}

/**
 * The banner's note for a loud connection that Postern does not know to be the person's (review B2): the
 * grammar's four facts (freshness-grammar.md, when `needs_person` is false), in short sentences — the one
 * banner where "one sentence" bends. The cause line says it is not syncing; this says since when (the one
 * clock, "Last synced {t}"), that Postern does not know why and (when served `retrying`) tries again, and
 * what can cause it, with connecting again as an option in a sentence, never the banner's action.
 */
function NotTheirsNote({
  d,
  providerName,
  plaid,
}: {
  d: FreshnessDisplay;
  providerName: string;
  plaid: boolean;
}): JSX.Element {
  const clock = d.lastHeardAt ? `Last synced ${ago(d.lastHeardAt)}.` : "It has not synced yet.";
  const why = d.retrying ? "Postern does not know why and tries again." : "Postern does not know why.";
  return (
    <>
      {clock} {why} A changed password or withdrawn consent can cause this.{" "}
      {plaid ? (
        <>If so, re-approve the bank with Reconnect at Plaid below.</>
      ) : (
        <>
          If so, connect {providerName} again from <Link to="/connect">Add a source</Link>.
        </>
      )}
    </>
  );
}

function brokenCause(
  c: ConnectorDetail,
  providerName: string,
  sectorLabel: string,
  disconnected: boolean,
  needsPerson: boolean,
  linkGone: boolean,
): string {
  // Checked BEFORE the plaid branch: a removed Plaid item is removed, not lapsed — "needs
  // re-approving" would point at a flow whose credential no longer exists.
  if (disconnected) {
    // That the credential is gone is the note's first sentence.
    return `${providerName} · ${sectorLabel} was removed.`;
  }
  // The served `link_gone`: the bank link was removed at Plaid. Not "needs re-approving": nothing renews it.
  if (linkGone) return "This bank's link is gone.";
  // Re-approving is the person's act, so it is named only when the served health says it is theirs; a
  // connection that Postern does not know to be theirs is said to be what it is, not to need them.
  if (c.provider === "plaid" && needsPerson) return "This bank needs re-approving.";
  if (!needsPerson) return `${providerName} · ${sectorLabel} is not syncing.`;
  // "needs you", the Sources page's word for the same served state.
  return `${providerName} · ${sectorLabel} needs you.`;
}

function sharedCredText(c: ConnectorDetail, siblings: ConnectorStatus[]): string {
  const others = siblings.map((s) => SECTOR_LABEL[s.sector as Sector] ?? s.sector);
  const provider = providerDisplay(c.provider);
  const list = joinList(others);
  // The two consequences are said at the buttons, once each: the Disconnect row ("{others} keep flowing")
  // and the Revoke row ("Disconnects {all} …").
  return `This ${provider} credential also feeds ${list}.`;
}

function disconnectDesc(
  c: ConnectorDetail,
  siblings: ConnectorStatus[],
  disconnected: boolean,
  linkGone = false,
): string {
  const sectorLabel = SECTOR_LABEL[c.sector as Sector] ?? c.sector;
  // The row STAYS enabled for a removed connection — purging the cached rows and the connector row
  // is still a real effect. Only the promise about the credential changes.
  if (disconnected) {
    // "The credential is already gone": the banner says it.
    return `Removes ${sectorLabel}'s cached data and this connection row.`;
  }
  // The link is already gone at Plaid, so Postern does not ask Plaid again (src/core/lifecycle.ts).
  if (c.provider === "plaid" && linkGone) return "Removes this entry. Its link at Plaid is already gone.";
  if (c.provider === "plaid") {
    // `/item/remove` is Plaid's route name, which nobody managing their own bank link recognises —
    // the fact that matters is that the link is revoked AT Plaid, not just forgotten here (#106).
    // "this bank's", not "{sector}'s": the sector label rendered "Finance's accounts".
    return "Removes this bank’s accounts and asks Plaid to revoke the link. Other Plaid banks stay connected.";
  }
  if (siblings.length > 0) {
    const others = joinList(siblings.map((s) => SECTOR_LABEL[s.sector as Sector] ?? s.sector));
    return `Removes ${sectorLabel}'s cached data and this connection. ${others} keep flowing.`;
  }
  return `Removes ${sectorLabel}'s cached data and this connection. Re-add it anytime.`;
}

function revokeTitle(c: ConnectorDetail, shared: boolean): string {
  if (shared) return `Revoke the ${providerDisplay(c.provider)} credential`;
  if (isHomeAssistant(c.provider)) return "Remove the token";
  return `Remove the ${providerDisplay(c.provider)} credential`;
}

function revokeButton(c: ConnectorDetail, siblings: ConnectorStatus[]): string {
  if (siblings.length > 0) return `Revoke all ${siblings.length + 1}`;
  if (isHomeAssistant(c.provider)) return "Remove token";
  return "Revoke";
}

function revokeDesc(c: ConnectorDetail, siblings: ConnectorStatus[]): string {
  if (siblings.length > 0) {
    const all = joinList(
      [c, ...siblings].map((x) => SECTOR_LABEL[x.sector as Sector] ?? x.sector),
    );
    return `Disconnects ${all} and deletes the shared credential from the vault.`;
  }
  if (isHomeAssistant(c.provider)) {
    return "Deletes the long-lived token from the vault. Home stops immediately.";
  }
  return `Deletes the ${providerDisplay(c.provider)} credential from the vault. This connection stops immediately.`;
}

function joinList(items: string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function coverageItems(
  c: ConnectorDetail,
  d: FreshnessDisplay,
  broken: boolean,
  disconnected: boolean,
): { label: string; value?: number | string; sub?: string }[] {
  const primary = c.cached_count;
  const nounLabel = coverageNoun(c.sector, primary).replace(/^[\d,]+\s/, "");
  if (c.policy_mode === "push" && c.push_kind === "stream") {
    // No "Stream · live": it printed for every stream, a down one too (#39/#40, grammar hard ban 2). The
    // pill, the "Stream down" word and the caption carry the stream's state from the served tuple.
    return [{ label: `${cap(nounLabel)} cached`, value: primary }];
  }
  if (c.policy_mode === "push" && c.push_kind === "webhook") {
    return [
      { label: `${cap(nounLabel)} cached`, value: primary },
      { label: "Delivery", value: "push" },
    ];
  }
  // "on hold" promises a resumption; a removed connection has none, so it claims nothing. A connection
  // Postern is retrying is not on hold: it is tried again at the next sync.
  const nextText = disconnected ? "—" : d.retrying ? "retrying" : broken ? "on hold" : (() => {
    const h = hence(c.freshness?.next_expected_at ?? c.next_sync_at ?? null);
    return h ? `~${h}` : "—";
  })();
  return [
    { label: `${cap(nounLabel)} cached`, value: primary },
    { label: "Last synced", value: ago(d.lastHeardAt) },
    // The grammar's word for the poll's next line ("Next check ~{t}").
    { label: "Next check", value: nextText },
  ];
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
