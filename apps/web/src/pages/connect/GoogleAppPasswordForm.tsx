// The Google app-password card (ADR 0043, plan docs/specs/google-by-one-app-password.md): one Google
// address and one app password, once, for mail, calendar and contacts. For a Gmail connection made
// before that, calendar and contacts come from the app password Postern already holds: one action, no
// new password.
//
// What this card must get right, each pinned in GoogleAppPasswordForm.test.tsx:
//   1. THE PASSWORD. It is in state only while the person types and until the request settles; then
//      the field is empty, whatever the answer. It is sent without its spaces, and never travels in a
//      URL or an error text. A value that is not shaped like an app password may be the normal Google
//      password, so it is cleared at once and never sent.
//   2. THE WORDS. Each refusal shows the gateway's own sentence, which names the cause and the way
//      round it, with the gateway's code under it to search for. Nothing here paraphrases one.
//   3. THE SAME ACCOUNT. When Google sign-in already reads calendar or contacts here, the person says
//      whether it is the same Google account BEFORE anything is sent, and nothing can be sent until
//      they do. The gateway asks too (409 `signed_in_overlap`): the backstop for a list this screen
//      read before sign-in changed it. Then the question shows with the sectors the gateway named.
//   4. THE OTHER PATH. Google sign-in stays one click away, with when to take it.

import { useState } from "react";
import type { FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { FieldError, useToast } from "../../kit";
import { useConnectors, useInvalidateConnectors } from "../../api/hooks";
import { RestError, api } from "../../api/client";
import { sectorsReadBy } from "../../api/googleAccounts";
import type {
  ConnectorStatus,
  GoogleOnboardBody,
  GoogleOnboardResult,
  GoogleOtherSignIn,
  Sector,
} from "../../api/types";
import { SECTOR_LABEL, providerDisplay } from "../sources/model";
import type { ConnectField, ProviderDef } from "./catalog";
import { errorMessage, googleOnboardBody, validateShape } from "./connectApi";
import { AlreadyNotice, CreatesFooter, FieldInput, IntentCheckbox, OtherPath } from "./parts";
import styles from "./connect.module.css";

/** The sectors one app password can add to a stored one: mail is already its first sector. */
const DAV_SECTORS = ["calendar", "contacts"] as const;

const label = (sector: string): string => SECTOR_LABEL[sector as Sector] ?? sector;

/** 1 → `Calendar`; 2 → `Calendar and Contacts`; 3+ → `Mail, Calendar and Contacts`. */
function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
const labels = (sectors: readonly string[]): string => joinList(sectors.map(label));

/** The gateway's `code` on a refusal, when it sent one. */
function codeOf(err: RestError): string | null {
  const b = err.body;
  return b && typeof b === "object" && typeof (b as { code?: unknown }).code === "string"
    ? (b as { code: string }).code
    : null;
}

/** The sectors a `signed_in_overlap` refusal names (served), or null when it named none. */
function overlapOf(err: RestError): string[] | null {
  const s = (err.body as { sectors?: unknown } | undefined)?.sectors;
  return Array.isArray(s) && s.every((x) => typeof x === "string") && s.length > 0 ? (s as string[]) : null;
}

type Action = "new" | "stored";
type Failure = { our: string; their: string };

/** A refusal in the gateway's own words: its sentence, and its code (or its status) to search for. */
function refusal(err: unknown): Failure {
  if (err instanceof RestError) {
    const code = codeOf(err);
    return code ? { our: err.message, their: code } : { our: "Postern could not connect it.", their: err.message };
  }
  return { our: "Couldn’t reach the gateway.", their: errorMessage(err) };
}

export function GoogleAppPasswordForm({
  def,
  existing,
}: {
  def: ProviderDef;
  /** The live (non-revoked) Gmail connections: the stored app password, and what it already reads. */
  existing: ConnectorStatus[];
}): JSX.Element {
  const navigate = useNavigate();
  const toast = useToast();
  const invalidateConnectors = useInvalidateConnectors();
  const all = useConnectors().data;

  const [address, setAddress] = useState("");
  const [password, setPassword] = useState("");
  const [shape, setShape] = useState<{ field: "username" | "secret"; message: string } | null>(null);
  // The answer, with the sectors the question named when it was given: it covers those only. When the
  // list grows (a background refresh, or the gateway naming more), the question is asked again.
  const [given, setGiven] = useState<{ answer: GoogleOtherSignIn; sectors: string } | null>(null);
  // The sectors the GATEWAY said sign-in reads, when it refused for that reason. It wins over the list
  // this screen read, which was older.
  const [servedOverlap, setServedOverlap] = useState<string[] | null>(null);
  const [pasteAgain, setPasteAgain] = useState(false);
  const [failure, setFailure] = useState<{ action: Action; f: Failure } | null>(null);
  const [result, setResult] = useState<GoogleOnboardResult | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [intent, setIntent] = useState(false);

  const addressField = def.fields.find((f) => f.wire === "username") as ConnectField;
  const passwordField = def.fields.find((f) => f.wire === "secret") as ConnectField;

  // A Gmail connection made before ADR 0043 reads mail only; its stored password can add the rest.
  const hasStored = existing.length > 0;
  const missing = DAV_SECTORS.filter((s) => !existing.some((c) => c.sector === s));
  const offerStored = hasStored && missing.length > 0;

  const overlap = servedOverlap ?? sectorsReadBy(all, "google", DAV_SECTORS);
  const answer = given != null && given.sectors === overlap.join(",") ? given.answer : null;
  const setAnswer = (a: GoogleOtherSignIn | null) => setGiven(a === null ? null : { answer: a, sectors: overlap.join(",") });
  const mustAnswer = overlap.length > 0 && answer === null;
  const otherSignIn = overlap.length > 0 ? answer : null;
  const storedAdds = answer === "leave-out" ? missing.filter((s) => !overlap.includes(s)) : missing;

  async function send(action: Action, body: GoogleOnboardBody): Promise<void> {
    setFailure(null);
    setPasteAgain(false);
    setBusy(action);
    try {
      const res = await api.googleOnboard(body);
      invalidateConnectors();
      setServedOverlap(null);
      // A sector that came back anything but running (a calendar the person paused stays paused) is
      // shown as served, never folded into "connected".
      const allRunning = res.connectors.every((c) => c.status === "active");
      if (res.refused.length === 0 && res.leftOut.length === 0 && allRunning) {
        // The toast is read on Sources, so it names the connection as Sources does (fix round F6).
        toast.show({ message: `${providerDisplay(def.providerKey)} connected: ${labels(res.connectors.map((c) => c.sector))}.` });
        navigate("/sources");
        return;
      }
      // Something was refused, left out or is not running: that has to be READ, so it stays on this
      // screen rather than in a toast that is gone in seconds.
      setResult(res);
    } catch (err) {
      if (err instanceof RestError && codeOf(err) === "signed_in_overlap") {
        setServedOverlap(overlapOf(err) ?? [...DAV_SECTORS]);
        setAnswer(null);
        setPasteAgain(action === "new");
        return;
      }
      if (err instanceof RestError && codeOf(err) === "not_an_app_password") {
        setShape({ field: "secret", message: err.message });
        return;
      }
      setFailure({ action, f: refusal(err) });
    } finally {
      // THE PASSWORD IS NOT KEPT. Once the request settles the field is empty, whatever the answer: on a
      // success it is sealed in the vault, on a refusal it was wrong, and either way it is the person's
      // to paste again, never this screen's to hold.
      setPassword("");
      setBusy(null);
    }
  }

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy !== null || mustAnswer || (hasStored && !intent)) return;
    setFailure(null);
    const s = validateShape(def, { username: address, secret: password });
    if (s) {
      setShape({ field: s.field === "secret" ? "secret" : "username", message: s.message });
      // Not shaped like an app password: it may be the normal Google password. Never keep it.
      if (s.field === "secret") setPassword("");
      return;
    }
    const body = googleOnboardBody(address, password, otherSignIn);
    if (body === null) return; // validateShape applies the same rule; kept so no other value is sent
    setShape(null);
    await send("new", body);
  };

  const onStored = () => {
    if (busy !== null || mustAnswer || storedAdds.length === 0) return;
    void send("stored", { useStoredPassword: true, ...(otherSignIn ? { otherSignIn } : {}) });
  };

  if (result) return <ConnectResult def={def} res={result} />;

  const question =
    overlap.length > 0 ? (
      <SameAccountQuestion
        overlap={overlap}
        answer={answer}
        onAnswer={setAnswer}
        signIn={(all ?? []).filter((c) => c.provider === "google" && overlap.includes(c.sector))}
        pasteAgain={pasteAgain}
      />
    ) : null;
  // A disabled control carries its reason beside it (build-notes §1.5).
  const answerFirst = mustAnswer ? <div className={styles.disabledReason}>Answer the question above first.</div> : null;

  return (
    <form className={styles.form} onSubmit={onSubmit} noValidate>
      {offerStored ? (
        <>
          <div className={styles.formHeader}>Add {labels(missing).toLowerCase()}</div>
          {/* Named as Sources names that connection, so the person can find it there (fix round F6). */}
          <p className={styles.secretNote}>
            Your {providerDisplay(def.providerKey)} connection can also read {labels(missing).toLowerCase()}. No
            new password needed.
          </p>
          {question}
          {storedAdds.length === 0 ? (
            // Nothing this action could add: the state, and no button that cannot act (a Console that
            // says less, Acceptance 8). Another answer above brings the button back.
            <div className={styles.disabledReason}>
              Google sign-in already reads {labels(missing).toLowerCase()}, so there is nothing to add.
            </div>
          ) : (
            <>
              <button
                type="button"
                className={styles.submit}
                onClick={onStored}
                disabled={busy !== null || mustAnswer}
              >
                {busy === "stored" ? "Checking with Google…" : `Add ${labels(storedAdds).toLowerCase()}`}
              </button>
              {answerFirst}
            </>
          )}
          {failure?.action === "stored" ? (
            <FieldError kind="provider" ourSentence={failure.f.our} theirString={failure.f.their} />
          ) : null}
          <div className={styles.divider} aria-hidden="true" />
        </>
      ) : null}

      <div className={styles.formHeader}>{offerStored ? "Or use a new app password" : def.formHeader}</div>
      {def.formLead ? <p className={styles.formLead}>{def.formLead}</p> : null}
      {hasStored ? (
        // One Google account by app password at a time (ADR 0043): said HERE, where a person with one
        // connected would otherwise paste a second account's password and expect two.
        // That a new password for the same account replaces the stored one is the intent box below.
        <AlreadyNotice
          message="One Google account at a time connects by app password. For another account, disconnect this one first, or use Google sign-in."
          connectionId={existing[0]?.connectionId}
        />
      ) : null}
      {offerStored ? null : question}

      <FieldInput
        field={addressField}
        value={address}
        onChange={setAddress}
        errorMessage={shape?.field === "username" ? shape.message : undefined}
      />
      <FieldInput
        field={passwordField}
        value={password}
        onChange={setPassword}
        errorMessage={shape?.field === "secret" ? shape.message : undefined}
      />

      {hasStored ? (
        <IntentCheckbox label="Yes, replace the stored app password." checked={intent} onChange={setIntent} />
      ) : null}

      <button
        className={styles.submit}
        type="submit"
        disabled={busy !== null || mustAnswer || (hasStored && !intent)}
      >
        {busy === "new" ? "Checking with Google…" : hasStored ? "Connect with a new app password" : def.cta}
      </button>
      {answerFirst}

      {failure?.action === "new" ? (
        <FieldError kind="provider" ourSentence={failure.f.our} theirString={failure.f.their} />
      ) : null}

      <div className={styles.divider} aria-hidden="true" />
      <OtherPath def={def} />
      <CreatesFooter sectors={def.sectors} line={def.createsLine} />
    </form>
  );
}

/**
 * The same-account question (ADR 0043 §4). Postern cannot tell whether a sign-in connection is the
 * same Google account as this app password, so it asks; the answer travels as `otherSignIn`. The third
 * way out (move the sectors to the app password) is a disconnect on the sign-in side, so this links
 * to those connections, by the ids the gateway served.
 */
function SameAccountQuestion({
  overlap,
  answer,
  onAnswer,
  signIn,
  pasteAgain,
}: {
  overlap: string[];
  answer: GoogleOtherSignIn | null;
  onAnswer: (a: GoogleOtherSignIn) => void;
  signIn: ConnectorStatus[];
  pasteAgain: boolean;
}): JSX.Element {
  const list = labels(overlap);
  const them = overlap.length === 1 ? "it" : "them";
  return (
    <div className={styles.field} role="radiogroup" aria-labelledby="google-same-account">
      <div className={styles.fieldLabel} id="google-same-account">
        Google sign-in already reads {list} here
      </div>
      <p className={styles.formLead}>
        Is this app password for the same Google account? If both read {list}, an agent gets every item
        twice.
      </p>
      <label className={styles.intentRow}>
        <input
          type="radio"
          name="google-same-account"
          checked={answer === "another-account"}
          onChange={() => onAnswer("another-account")}
        />
        <span>No, another Google account. Read {list} with this app password too.</span>
      </label>
      <label className={styles.intentRow}>
        <input
          type="radio"
          name="google-same-account"
          checked={answer === "leave-out"}
          onChange={() => onAnswer("leave-out")}
        />
        <span>Yes, the same account. Leave {list} to Google sign-in.</span>
      </label>
      <p className={styles.secretNote}>
        To read {list} with the app password instead, disconnect {them} from Google sign-in first.
      </p>
      {signIn.map((c) => (
        <Link key={c.connectionId} className={styles.manageLink} to={`/sources/${encodeURIComponent(c.connectionId)}`}>
          Manage Google sign-in · {label(c.sector)} →
        </Link>
      ))}
      {pasteAgain ? (
        <p className={styles.secretNote}>Postern did not keep the app password. Answer, then paste it again.</p>
      ) : null}
    </div>
  );
}

/** A connect where Google refused a sector, or the person left one to sign-in: every sector's outcome,
 *  as served, and the gateway's words for each refusal with the way round it. */
function ConnectResult({ def, res }: { def: ProviderDef; res: GoogleOnboardResult }): JSX.Element {
  return (
    <div className={styles.form}>
      <div className={styles.formHeader}>What {def.name} connected</div>
      <div>
        {res.connectors.map((c) => (
          <div key={c.connectionId} className={styles.bankRow}>
            <span className={styles.bankName}>{label(c.sector)}</span>
            <span className={styles.bankMeta}>{c.status}</span>
          </div>
        ))}
        {res.refused.map((r) => (
          <div key={r.sector} className={styles.bankRow}>
            <span className={styles.bankName}>{label(r.sector)}</span>
            <span className={styles.bankMeta}>not connected</span>
          </div>
        ))}
        {res.leftOut.map((s) => (
          <div key={s} className={styles.bankRow}>
            <span className={styles.bankName}>{label(s)}</span>
            <span className={styles.bankMeta}>left to Google sign-in</span>
          </div>
        ))}
      </div>
      {res.refused.map((r) => (
        <p key={r.sector} className={styles.formLead}>
          {r.message}
        </p>
      ))}
      {res.refused.length > 0 ? (
        <Link className={styles.manageLink} to="/connect/google">
          Connect {labels(res.refused.map((r) => r.sector)).toLowerCase()} with Google sign-in →
        </Link>
      ) : null}
      <Link className={styles.submit} to="/sources">
        Go to Sources
      </Link>
    </div>
  );
}
