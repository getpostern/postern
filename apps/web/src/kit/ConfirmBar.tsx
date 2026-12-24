// ConfirmBar — the typed in-app destructive confirm (#70, law 7). There is NO window.confirm /
// alert / prompt anywhere in this app; this is the replacement. Ported from `640-0`.
//
// The consequence and its blast radius are stated plainly; when `exportFirst` is set the confirm is
// GATED until the operator has taken the export (build-notes §4 — "export-first is enforced"; the
// #17 data-loss lesson: there is no undo and no import, restore is the backup). When `requireTyped`
// is set the operator must also type the exact token. `busy` locks it mid-flight.
//
// "EXPORTED." ONLY ONCE IT HAS WORKED (a-console-that-says-less.md, false statement 12). The bar used
// to set its flag the moment the button was clicked: it said "Exported." and unlocked the seal before
// the download had done anything, and a failed export showed only a toast beside an armed erase. Now
// the caller tells the bar the truth by returning the export's promise: the seal stays locked while it
// runs, unlocks only when it resolves, and stays locked with "The export failed." when it rejects. A
// caller that returns nothing keeps the old gate (the seal unlocks at once), but the bar no longer
// claims a success it cannot see — it says only that the export started.
//
// A BOUNDED WAIT (fix round F4). An export request has no time limit of its own, so one that never
// settled left the button on "Exporting…" and the erase locked with no way forward. The bar now waits
// at most EXPORT_WAIT_MS: then it ends the request through the signal it handed the caller, says the
// export failed, and offers it again. A late answer from that attempt is ignored, so it can never
// unlock the seal. The bound is the longest one-request bound the code already sets (60 s, the Google
// request timeout in `src/connectors/dav-core.ts`); the gateway's own waits for a sync or an action
// stop sooner (30 s, 45 s).
//
// REVEAL = IN VIEW (#134). Every ConfirmBar in the app mounts in response to a deliberate operator
// act (Remove, Disconnect, Revoke, Stop publishing, picking an erase target) and several hosts
// render it as the LAST child of a long page — on a multi-source gateway it sat below the fold, so
// the operator clicked Remove and saw nothing happen (live, 2026-07-30). The bar scrolls itself
// into view on mount, in the kit so BOTH reveal sites (SourcesPage remove, ConnectionDetail
// disconnect/revoke) — and every future host — inherit the fix. `block: "nearest"` is the
// stillness-respecting choice (soul §7): a bar already visible moves nothing at all. jsdom-guarded
// like the #112 arrival effect (jsdom implements no layout, so scrollIntoView is absent there).
// Focus is deliberately NOT taken: the agents' ConfirmOverlay already owns dialog focus (#69), and
// stealing it here would fight that.
//
// HOST OBLIGATION — key a retargetable bar by its TARGET. A host that renders ONE conditional
// ConfirmBar slot for whichever thing is being confirmed (SourcesPage remove, EraseConfirmPage's
// scopes) must set `key` to the target's identity: React then REMOUNTS on retarget, which is what
// re-fires the reveal scroll AND resets the typed/export arming. Without it, switching targets
// re-renders the same instance — the scroll never re-fires and, far worse, a seal armed for target
// A stays armed for target B (live shape: arm an erase for one connection, click "Everything" —
// an armed erase-everything with no re-confirmation). ConnectionDetail's two confirms are separate
// conditional slots, so they remount by position and need no key.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import styles from "./ConfirmBar.module.css";

/** Where the export-first gate stands. `started` is a caller that returned no promise: the export
 *  was asked for, and nothing says whether it worked. */
type ExportState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "done" }
  | { kind: "started" }
  | { kind: "failed"; message: string | null };

/** One line per state. "Exported." belongs to `done` alone. */
const EXPORT_LEAD: Record<ExportState["kind"], string> = {
  idle: "Export a copy first. There is no import.",
  running: "Export a copy first. There is no import.",
  done: "Exported. Keep the file safe; it is the only copy.",
  started: "Export started. Continue only once the file has arrived.",
  failed: "The export failed. Try again.",
};

/** How long the bar waits for an export's promise before it calls the export failed. */
export const EXPORT_WAIT_MS = 60_000;

/** The reason shown when the bound ends an export. */
export const EXPORT_TOO_SLOW = `It did not finish within ${EXPORT_WAIT_MS / 1000} seconds.`;

function isThenable(v: unknown): v is Promise<unknown> {
  return typeof (v as { then?: unknown } | null | undefined)?.then === "function";
}

/** The failure's own words, or null. Never `String(e)`: "[object Object]" is not a reason. */
function messageOf(e: unknown): string | null {
  return e instanceof Error && e.message ? e.message : null;
}

export function ConfirmBar({
  verb,
  consequence,
  blastRadius,
  requireTyped,
  exportFirst,
  onConfirm,
  onCancel,
  busy = false,
}: {
  verb: string;
  consequence: ReactNode;
  blastRadius?: ReactNode;
  requireTyped?: string;
  /** `onExport` should return the export's promise: then "Exported." waits for it to resolve. The
   *  signal fires when the bar stops waiting (the bound, or the bar going away): end the request. */
  exportFirst?: { label: string; onExport: (signal: AbortSignal) => void | Promise<unknown> };
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}): JSX.Element {
  const [typed, setTyped] = useState("");
  const [exportState, setExportState] = useState<ExportState>({ kind: "idle" });
  const inputId = useId();
  const barRef = useRef<HTMLDivElement>(null);
  const typedOk = !requireTyped || typed === requireTyped;
  // Export-first is a real gate, not just an offer: with exportFirst set, the seal stays disabled
  // until the export has actually been taken — and, when the caller hands over its promise, until
  // that promise has resolved.
  const exportOk = !exportFirst || exportState.kind === "done" || exportState.kind === "started";

  // The attempt in flight: only its own answer may move the state, and only while it is current.
  const attempt = useRef<{ stop: AbortController; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  function endAttempt(): void {
    const a = attempt.current;
    attempt.current = null;
    if (!a) return;
    if (a.timer != null) clearTimeout(a.timer);
    a.stop.abort();
  }
  // The bar going away ends the request it is waiting for.
  useEffect(() => endAttempt, []);

  function takeExport(): void {
    if (!exportFirst || exportState.kind === "running") return;
    const mine = { stop: new AbortController(), timer: null as ReturnType<typeof setTimeout> | null };
    attempt.current = mine;
    let result: void | Promise<unknown>;
    try {
      result = exportFirst.onExport(mine.stop.signal);
    } catch (e) {
      attempt.current = null;
      setExportState({ kind: "failed", message: messageOf(e) });
      return;
    }
    if (!isThenable(result)) {
      attempt.current = null;
      setExportState({ kind: "started" });
      return;
    }
    setExportState({ kind: "running" });
    mine.timer = setTimeout(() => {
      if (attempt.current !== mine) return;
      endAttempt();
      setExportState({ kind: "failed", message: EXPORT_TOO_SLOW });
    }, EXPORT_WAIT_MS);
    const settle = (next: ExportState) => {
      if (attempt.current !== mine) return; // stopped by the bound or the unmount: never unlock
      if (mine.timer != null) clearTimeout(mine.timer);
      attempt.current = null;
      setExportState(next);
    };
    result.then(
      () => settle({ kind: "done" }),
      (e: unknown) => settle({ kind: "failed", message: messageOf(e) }),
    );
  }
  const canConfirm = typedOk && exportOk && !busy;

  // The #134 reveal: bring the bar into view ONCE, on mount — see the file header. Empty deps on
  // purpose: a re-render (typing the token, `busy` flipping) must never yank the viewport again.
  useEffect(() => {
    const el = barRef.current;
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }, []);

  return (
    <div className={styles.bar} ref={barRef}>
      <div className={styles.consequence}>
        <div className={styles.consequenceTitle}>{consequence}</div>
        {blastRadius != null ? <div className={styles.blast}>{blastRadius}</div> : null}
      </div>

      {exportFirst ? (
        <div className={styles.exportRow} data-done={exportOk || undefined}>
          <div className={styles.exportLead} role="status">
            {EXPORT_LEAD[exportState.kind]}
            {exportState.kind === "failed" && exportState.message != null ? (
              <span className={styles.exportReason}>{exportState.message}</span>
            ) : null}
          </div>
          <button
            type="button"
            className={styles.exportBtn}
            onClick={takeExport}
            disabled={exportState.kind === "running"}
          >
            {exportState.kind === "running"
              ? "Exporting…"
              : exportOk
                ? "Export again"
                : exportFirst.label}
          </button>
        </div>
      ) : null}

      {requireTyped ? (
        <div className={styles.typedBlock}>
          <label className={styles.typedLabel} htmlFor={inputId}>
            Type {requireTyped} to confirm
          </label>
          <input
            id={inputId}
            className={styles.typedInput}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={requireTyped}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      ) : null}

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.confirm}
          onClick={onConfirm}
          disabled={!canConfirm}
        >
          {busy ? "Working…" : verb}
        </button>
        <button type="button" className={styles.cancel} onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}
