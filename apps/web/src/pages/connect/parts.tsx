// Shared building blocks for the connect group — the provider tile box, the numbered "at the source"
// steps, and the "creates {sectors}" footer. Marks come from the frozen vault (never redrawn); the
// sector chips in the footer are `<SectorChip>` specimens with the design's lowercase italic label.

import { useRef } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Sector } from "../../marks";
import { ProviderTile, SectorChip } from "../../marks";
import { Copyable, FieldError, FoldedNote } from "../../kit";
import { guideUrl, type ConnectField, type ProviderDef } from "./catalog";
import type { RedirectUri } from "./connectApi";
import styles from "./connect.module.css";

const cx = (...c: (string | false | undefined)[]) => c.filter(Boolean).join(" ");

/** The bordered tile box: the ported ProviderTile centred in a hairline square (the card + masthead). */
export function ProviderTileBox({
  def,
  variant,
}: {
  def: ProviderDef;
  variant: "card" | "masthead";
}): JSX.Element {
  const box = variant === "card" ? styles.cardTile : styles.cxTile;
  const size = variant === "card" ? 24 : 26;
  return (
    <div className={box}>
      <ProviderTile provider={def.tile} size={size} />
    </div>
  );
}

/** The left column: the section header, the field guide, the numbered steps, and the reassurance
 *  footnote. The OAuth redirect URI is spliced in where a step declares it — the value the GATEWAY
 *  reports about itself, passed in as a prop so this stays purely presentational and computes no
 *  address of its own. */
export function StepsColumn({
  def,
  redirectUri,
}: {
  def: ProviderDef;
  redirectUri: RedirectUri;
}): JSX.Element {
  return (
    <div className={styles.steps}>
      <div className={styles.stepsHeader}>{def.stepsHeader}</div>
      {/* The provider's field guide on the public site (#136), AT THE TOP of the steps (a Console that
          says less, Acceptance 8): the person stuck on step 2 is who it is for, and at the foot it sat
          past the step where they got stuck. The steps below are the short path; the guide is every
          console screen, the traps, and what each wrong turn costs — which is why the steps can keep
          one line per wrong turn. Rendered here, in the shared column, so it exists on ALL nine
          screens — including Apple Health, whose right card is an ingest flow rather than a form.

          THE FIRST LIVE EXTERNAL ANCHOR IN THE CONNECT FLOW. Every other address on these screens
          (appleid.apple.com, entra.microsoft.com, myaccount.google.com/apppasswords…) stays TEXT:
          those are the providers' own consoles, and a link is a promise about where it goes that only
          our own site lets us keep. (The one other anchor is our own remote-access guide, on the
          minted Apple Health card.)

          `_blank` because the reader is mid-connect — following this in place throws away a
          half-filled form and, for a paste screen, a token they cannot get back. `noopener
          noreferrer` because a `_blank` tab is handed `window.opener` and a Referer otherwise; the
          URL itself carries no parameters (guideUrl). */}
      <a className={styles.guideLink} href={guideUrl(def)} target="_blank" rel="noopener noreferrer">
        The full {def.name} field guide, at docs.getpostern.com →
      </a>
      {def.steps.map((step, i) => (
        <div key={i} className={styles.step}>
          <div className={styles.stepNum} aria-hidden="true">
            {i + 1}
          </div>
          {/* The design fades the even steps across every connect screen — an emphasis rhythm, not
              an accident (steps 1 & 3 ink, step 2 receding). Faithful, and --color-faded is AA. */}
          <div className={i % 2 === 1 ? `${styles.stepText} ${styles.stepTextFaded}` : styles.stepText}>
            {step.before}
            {/* PENDING renders nothing in the code slot: on loopback it resolves in milliseconds,
                and a placeholder literal would be an invented address — the whole bug class.
                UNAVAILABLE renders the gateway-degradation sentence verbatim in the text lane.
                READY renders the kit Copyable: the guide's rule is "pasted, never hand-typed"
                (#121) — the providers exact-match this string, and one mistyped character is a
                dead consent. Still the ONE gateway-served source; this only adds the Copy. */}
            {step.redirect ? (
              redirectUri.status === "ready" ? (
                <div className={styles.stepRedirectBox}>
                  <Copyable value={redirectUri.uri} mono />
                </div>
              ) : redirectUri.status === "unavailable" ? (
                <> {redirectUri.message}</>
              ) : null
            ) : null}
            {/* The step-grain caution for a wrong turn proven live (G1, #121) — always visible,
                never an error. The `hint` idea (#96 §3), at the step's grain. */}
            {step.warn ? <div className={styles.stepWarn}>{step.warn}</div> : null}
          </div>
        </div>
      ))}
      {/* The provider's custody sentence, once per screen. A proof that would make it long folds. */}
      <p className={styles.footnote}>
        {def.footnote}
        {def.footnoteWhy ? <FoldedNote about={def.footnoteWhy.about}>{def.footnoteWhy.note}</FoldedNote> : null}
      </p>
    </div>
  );
}

/** The "creates {sectors} — …" footer: one specimen chip per sector the credential fans out to, then
 *  the design's tail sentence. The chip is the ported mark; the lowercase italic label is the page's. */
export function CreatesFooter({ sectors, line }: { sectors: Sector[]; line: string }): JSX.Element {
  return (
    <div className={styles.creates}>
      {sectors.map((s) => (
        <span key={s} className={styles.chipGroup}>
          <SectorChip sector={s} size={15} />
          <span className={styles.chipLabel}>{s}</span>
        </span>
      ))}
      <span className={styles.createsLine}>{line}</span>
    </div>
  );
}

// ── Shared form pieces (the paste, OAuth and Google app-password cards) ──

let fieldSeq = 0;

export function FieldInput({
  field,
  value,
  onChange,
  errorMessage: err,
  disabled,
}: {
  field: ConnectField;
  value: string;
  onChange: (v: string) => void;
  errorMessage?: string;
  disabled?: boolean;
}): JSX.Element {
  const idRef = useRef<string>();
  if (!idRef.current) idRef.current = `connect-field-${fieldSeq++}`;
  const id = idRef.current;
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {field.label}
      </label>
      <input
        id={id}
        className={cx(styles.input, field.mono && styles.inputMono, err && styles.inputError)}
        type={field.secret ? "password" : "text"}
        value={value}
        placeholder={field.placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={err ? true : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {/* An always-visible constraint the placeholder can't carry (#96 §3) — before the error, so a
          sealed field still shows what right looks like. Not an error: never sealed, never red. */}
      {field.hint ? <div className={styles.fieldHint}>{field.hint}</div> : null}
      {err ? <FieldError kind="shape" message={err} /> : null}
    </div>
  );
}

/** The nobody's-failure banner (#55/#14.1d): already-connected, stated plainly with a route to
 *  manage — no seal, no red. */
export function AlreadyNotice({
  message,
  connectionId,
}: {
  message: ReactNode;
  connectionId?: string;
}): JSX.Element {
  return (
    <FieldError
      kind="already"
      message={
        <>
          {message}
          {connectionId ? (
            <>
              {" "}
              <Link className={styles.manageLink} to={`/sources/${connectionId}`}>
                Manage this connection →
              </Link>
            </>
          ) : null}
        </>
      }
    />
  );
}

/** The explicit-intent checkbox a reconnect requires (#55). */
export function IntentCheckbox({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}): JSX.Element {
  return (
    <label className={styles.intentRow}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

/**
 * The other way to connect the same account, with WHEN to take it (`ProviderDef.otherPath`). A Google
 * account connects by one app password first and by Google sign-in second (ADR 0043), and each of the
 * two screens names the other: one block and a link (rule 7, "an alternative is one line and a link").
 * The proof of the block's claim folds at its end. An in-app route, never an external link.
 */
export function OtherPath({ def }: { def: ProviderDef }): JSX.Element | null {
  if (!def.otherPath) return null;
  const { when, why, label, slug } = def.otherPath;
  return (
    <>
      <p className={styles.secretNote}>
        {when}
        {why ? <FoldedNote about={why.about}>{why.note}</FoldedNote> : null}
      </p>
      <Link className={styles.manageLink} to={`/connect/${encodeURIComponent(slug)}`}>
        {label}
      </Link>
    </>
  );
}
