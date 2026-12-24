// Erase data (confirm) — the highest-blast-radius operation in the app, on its OWN page (`640-0`).
// Owns #74 (scope connection|sector|all through <ConfirmBar>, never window.confirm) and makes the
// #17 data-loss lesson unmissable: export-first is enforced by ConfirmBar, the token is a fat-finger
// guard (not auth — loopback is the authz), and there is no undo and no import.
//
// Safety default: the LEAST-destructive scope (one connection) is selected first; the operator
// escalates to "all" deliberately. The artboard depicts the erase-everything scenario to show the
// scariest copy — it is not a mandate to default there.
//
// THE EXPORT SEAL (a-console-that-says-less, false statement 12). The page hands ConfirmBar the
// download's PROMISE, so the seal unlocks only once the export request succeeded and the browser was
// handed the file; a failed export says so in the bar and leaves the seal locked. The two toasts that
// used to report the export are gone: the bar says both outcomes, once. What no code can see is
// whether the person kept the file (a cancelled Save dialog still "exported"), so once the bar says
// "Exported." the page asks the person to check — it does not pretend to know, and it does not
// weaken the gate either.

import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Masthead } from "../../shell";
import { ConfirmBar, FoldedNote, useToast } from "../../kit";
import { SECTORS, type EraseScope, type PlaidUnlinkOutcome } from "../../api/types";
import { useConnectors, useInvalidateConnectors, useInvalidateData } from "../../api/hooks";
import { api } from "../../api/client";
import { humanize } from "../../api/format";
import {
  ERASE_FINISH_LATER,
  ERASE_SCOPES,
  ERASE_STILL_LINKED,
  ERASE_STILL_LINKED_PAUSED,
  bankName,
  bankOutcomeLine,
  eraseBodyFrom,
  eraseConsequence,
  eraseReach,
  eraseTargetReady,
  erasedLine,
} from "./erase";
import { downloadExport } from "./download";
import styles from "./EraseConfirmPage.module.css";

function TargetSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}): JSX.Element {
  return (
    <span className={styles.selectWrap}>
      <select
        className={styles.select}
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Choose…</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <span className={styles.caret} aria-hidden="true">
        ▾
      </span>
    </span>
  );
}

/**
 * The seal for ONE erase target. Keyed by that target in the page (the #134/F5 rule), so a retarget
 * remounts it: the typed box clears, the export gate closes again, and the check line below goes with
 * them — it can never say "the file arrived" for an export taken for another target.
 */
function EraseSeal({
  verb,
  title,
  blast,
  onConfirm,
  onCancel,
  busy,
}: {
  verb: string;
  title: string;
  blast: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy: boolean;
}): JSX.Element {
  // Set by the same resolution that unlocks the bar's seal, so the two can never disagree.
  const [handedOver, setHandedOver] = useState(false);
  return (
    <>
      <ConfirmBar
        verb={verb}
        consequence={title}
        blastRadius={blast}
        requireTyped="ERASE"
        exportFirst={{
          label: "Export first",
          // The promise IS the seal: ConfirmBar keeps the erase locked until it resolves and says
          // "The export failed." when it rejects. Returning nothing here would unlock it at once.
          onExport: (signal) => downloadExport(signal).then(() => setHandedOver(true)),
        }}
        onConfirm={onConfirm}
        onCancel={onCancel}
        busy={busy}
      />
      {handedOver ? (
        <p className={styles.pending}>
          Check that the file arrived before you erase.
          <FoldedNote about="checking the file">
            Your browser was handed the file. This page cannot see whether it was saved.
          </FoldedNote>
        </p>
      ) : null}
    </>
  );
}

/**
 * After an erase that reached a Plaid bank: what Plaid answered, bank by bank (after-an-erase-a-bank-is-told-
 * truly.md, Acceptance 6). The page stays, so a bank Plaid did not unlink stays in view with its cost, and
 * "Try again" repeats the erase for that one bank, which asks Plaid again.
 */
function EraseResultPanel({
  total,
  banks,
  paused,
  retrying,
  onRetry,
}: {
  total: number;
  banks: PlaidUnlinkOutcome[];
  /** The banks the person paused: one that is still linked fills again only once it is resumed. */
  paused: ReadonlySet<string>;
  retrying: string | null;
  onRetry: (connectionId: string) => void;
}): JSX.Element {
  // The live regions hold text only: a region that wraps a control is read out whole each time it changes.
  return (
    <div className={styles.result}>
      <p className={styles.resultLine} role="status">
        {erasedLine(total)}
      </p>
      <ul className={styles.bankList}>
        {banks.map((b) => (
          <li key={b.connectionId} className={styles.bankItem}>
            <div className={styles.bankRow}>
              <span className={styles.resultLine} role="status">
                {bankOutcomeLine(b)}
              </span>
              {b.unlinked ? null : (
                <button
                  type="button"
                  className={styles.btn}
                  disabled={retrying !== null}
                  aria-label={`Try again: ${bankName(b)}`}
                  onClick={() => onRetry(b.connectionId)}
                >
                  {retrying === b.connectionId ? "Trying…" : "Try again"}
                </button>
              )}
            </div>
            {b.unlinked ? null : (
              <p className={styles.bankWarn}>
                {paused.has(b.connectionId) ? ERASE_STILL_LINKED_PAUSED : ERASE_STILL_LINKED}
                <FoldedNote about="finishing later">{ERASE_FINISH_LATER}</FoldedNote>
              </p>
            )}
          </li>
        ))}
      </ul>
      <Link to="/settings" className={styles.back}>
        ← Settings
      </Link>
    </div>
  );
}

export function EraseConfirmPage(): JSX.Element {
  const navigate = useNavigate();
  const toast = useToast();
  const invalidateData = useInvalidateData();
  const invalidateConnectors = useInvalidateConnectors();
  const { data: connectors, isLoading: connsLoading } = useConnectors();

  const [scope, setScope] = useState<EraseScope>("connection");
  const scopeRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [connectionId, setConnectionId] = useState("");
  const [sector, setSector] = useState("");
  const [busy, setBusy] = useState(false);
  // An erase that reached a Plaid bank: its answer, kept in view (null: no erase yet, or none reached Plaid).
  const [result, setResult] = useState<{ total: number; banks: PlaidUnlinkOutcome[] } | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);

  const connectionOptions = useMemo(
    () =>
      (connectors ?? []).map((c) => ({
        value: c.connectionId,
        label: `${humanize(c.provider)} — ${humanize(c.sector)} · ${c.connectionId.slice(0, 8)}`,
      })),
    [connectors],
  );
  const sectorOptions = useMemo(
    () => SECTORS.map((s) => ({ value: s, label: humanize(s) })),
    [],
  );

  const connectionLabel = connectionOptions.find((o) => o.value === connectionId)?.label;
  const sectorLabel = sector ? humanize(sector) : undefined;

  const ready = eraseTargetReady(scope, { connectionId, sector });
  const reach = eraseReach(scope, { connectionId, sector }, connectors);
  const { title, blast, verb } = eraseConsequence(scope, { sectorLabel, connectionLabel }, reach);

  function pickScope(next: EraseScope) {
    setScope(next);
    // Clear the other scope's target so a stale value never rides into the erase body.
    if (next !== "connection") setConnectionId("");
    if (next !== "sector") setSector("");
  }

  // Roving tabindex over the scope radios. `role="radiogroup"` promises exactly one tab stop and
  // arrow-key traversal; without it the group announced itself as a radiogroup and then behaved
  // like three separate buttons, which is a lie AT cannot recover from. Radios select on arrow
  // (ARIA APG) — picking a scope is local state, and the destructive step is ConfirmBar's token.
  function onScopeKeyDown(e: KeyboardEvent<HTMLButtonElement>, i: number): void {
    const last = ERASE_SCOPES.length - 1;
    let next: number;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = i === last ? 0 : i + 1;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = i === 0 ? last : i - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    else return;
    e.preventDefault();
    pickScope(ERASE_SCOPES[next].scope);
    scopeRefs.current[next]?.focus();
  }

  async function onConfirm() {
    setBusy(true);
    try {
      const r = await api.erase(eraseBodyFrom(scope, { connectionId, sector }));
      invalidateData(scope === "sector" ? sector : undefined);
      invalidateConnectors();
      const banks = r?.plaid ?? [];
      if (banks.length > 0) {
        // Each bank's outcome is the answer; it stays on the page (a toast would fade with a live link in it).
        setResult({ total: r.total, banks });
        setBusy(false);
        return;
      }
      toast.show({ message: "Erased.", tone: "ok" });
      navigate("/settings");
    } catch (e) {
      toast.show({ message: `Erase failed — ${(e as Error).message}`, tone: "error" });
      setBusy(false);
    }
  }

  /** Erase one bank again: the same act on part of what the person confirmed, which asks Plaid again. */
  async function onRetry(id: string) {
    setRetrying(id);
    try {
      const r = await api.erase(eraseBodyFrom("connection", { connectionId: id }));
      const again = r?.plaid?.find((b) => b.connectionId === id);
      invalidateData("finance");
      invalidateConnectors();
      // The rows are gone, so the new answer has no name for the bank: keep the one the first answer gave.
      if (again) {
        setResult((cur) =>
          cur
            ? { ...cur, banks: cur.banks.map((b) => (b.connectionId === id ? { ...again, institution: again.institution ?? b.institution } : b)) }
            : cur,
        );
      }
    } catch (e) {
      toast.show({ message: `Erase failed — ${(e as Error).message}`, tone: "error" });
    } finally {
      setRetrying(null);
    }
  }

  if (result) {
    return (
      <div className={styles.page}>
        <Masthead kicker="Your data" verdict="Erase data" sub="Hard-delete by scope." />
        <EraseResultPanel
          total={result.total}
          banks={result.banks}
          paused={new Set((connectors ?? []).filter((c) => c.status === "paused").map((c) => c.connectionId))}
          retrying={retrying}
          onRetry={(id) => void onRetry(id)}
        />
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <Link to="/settings" className={styles.back}>
        ← Settings
      </Link>

      <Masthead
        kicker="Your data"
        verdict="Erase data"
        sub="Hard-delete by scope."
      />

      <div className={styles.scopeBlock}>
        <div className={styles.fieldLabel}>What to erase</div>
        <div className={styles.scopeGrid} role="radiogroup" aria-label="What to erase">
          {ERASE_SCOPES.map((s, i) => (
            <button
              key={s.scope}
              ref={(el) => {
                scopeRefs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={scope === s.scope}
              tabIndex={scope === s.scope ? 0 : -1}
              className={scope === s.scope ? `${styles.scopeCard} ${styles.scopeCardActive}` : styles.scopeCard}
              onClick={() => pickScope(s.scope)}
              onKeyDown={(e) => onScopeKeyDown(e, i)}
            >
              <span className={styles.scopeTitle}>{s.title}</span>
              <span className={styles.scopeBlurb}>{s.blurb}</span>
            </button>
          ))}
        </div>
      </div>

      {scope === "connection" ? (
        <div className={styles.target}>
          <div className={styles.fieldLabel}>Which connection</div>
          {connsLoading ? (
            <span className={styles.pending}>Reading your connections…</span>
          ) : connectionOptions.length === 0 ? (
            <span className={styles.pending}>No connections to erase.</span>
          ) : (
            <TargetSelect
              label="Which connection to erase"
              value={connectionId}
              onChange={setConnectionId}
              options={connectionOptions}
            />
          )}
        </div>
      ) : null}

      {scope === "sector" ? (
        <div className={styles.target}>
          <div className={styles.fieldLabel}>Which sector</div>
          <TargetSelect
            label="Which sector to erase"
            value={sector}
            onChange={setSector}
            options={sectorOptions}
          />
        </div>
      ) : null}

      {ready ? (
        // KEYED BY THE ERASE TARGET (#134 fix round, F5): one slot serves every scope, and
        // requireTyped is the constant "ERASE" — so without the key, arming the seal for one
        // connection and then clicking the "Everything" scope card left an ARMED erase-everything
        // with no re-confirmation. The key makes any retarget (scope flip OR a different
        // connection/sector) a REMOUNT: typed box cleared, export gate re-closed, scrolled into
        // view again. Re-taking the export on escalation is deliberate, not incidental — the
        // scarier target re-earns both guards.
        <EraseSeal
          key={`${scope}:${connectionId}:${sector}`}
          verb={verb}
          title={title}
          blast={blast}
          onConfirm={() => void onConfirm()}
          onCancel={() => navigate("/settings")}
          busy={busy}
        />
      ) : (
        <span className={styles.pending}>
          {scope === "connection" ? "Choose a connection to continue." : "Choose a sector to continue."}
        </span>
      )}
    </div>
  );
}
