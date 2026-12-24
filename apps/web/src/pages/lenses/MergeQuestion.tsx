// Finance — confirm a merge (G14-0). The confirm-a-merge flow is the finance lens with THIS block
// inserted into THE SOURCES band; the route is /sectors/finance/merges/:bankKey.
//
// The principle (build-notes §12.3): do NOT ask a question without showing the evidence to answer it.
// Both candidate rows are shown side by side under VIA PLAID / VIA SIMPLEFIN with the fields the
// dedup engine actually served (name · institution · currency · last-4-or-"no last-4 published"). The
// engine never merges on a resemblance; the operator settles it. "They're the same" is an ink outline
// (an offer, not a seal). Balance/class are NOT on the candidate wire, so they are not shown.
//
// TWO SENTENCES THIS BLOCK USED TO SAY WERE FALSE (a-console-that-says-less, false statements 1 and
// 2), and both are gone until the code makes them true:
//   · "Either answer is reversible, from the account's own page." No page reverses a merge: the
//     client has only `confirmDedupMerge`, and the server's DELETE of a confirmation has no caller.
//   · "Answer once and it stays answered." The second button only navigates away. Nothing stores a
//     "keep them separate" answer (no route does), so the question comes back. The button is
//     therefore "Decide later", which is what it does.
//
// What IS true is said where the person decides (fix round F5): the Console cannot undo a merge.

import type { ReactNode } from "react";
import styles from "./MergeQuestion.module.css";

/** The consequence of "They're the same account", at the buttons: no page or call here reverses it. */
export const MERGE_NO_UNDO = "The Console cannot undo a merge.";

/** One side of the candidate pair, with only the served fields rendered. */
export interface MergeSideVM {
  /** "via Plaid" / "via SimpleFIN". */
  providerLabel: string;
  name: string;
  /** The served detail line: currency + last-4, or "no last-4 published". */
  detail: string;
}

export function MergeQuestion({
  sides,
  onConfirm,
  onKeepSeparate,
  busy = false,
}: {
  /** The two candidate sides (a, b). When null, there is nothing to confirm for this key. */
  sides: [MergeSideVM, MergeSideVM] | null;
  onConfirm: () => void;
  onKeepSeparate: () => void;
  busy?: boolean;
}): JSX.Element {
  if (sides === null) {
    return (
      <div className={styles.block}>
        <div className={styles.question}>Nothing to confirm here.</div>
        {/* The page does not know WHY the pair no longer waits, so it gives no guess. */}
        <p className={styles.explain}>This pair no longer waits for a decision.</p>
        <div className={styles.answer}>
          <button type="button" className={styles.keepBtn} onClick={onKeepSeparate}>
            Back to the sources
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.block}>
      <div className={styles.question}>Is this the same account, seen twice?</div>
      {/* Truth 33: Postern never merges two accounts without a last-4 that proves it; the person
          decides (the buttons below). */}
      <p className={styles.explain}>
        The institution and currency agree. One provider gives no last-4, so Postern will not merge on
        its own.
      </p>

      <div className={styles.candidates}>
        <Candidate side={sides[0]} />
        <Candidate side={sides[1]} />
      </div>

      <div className={styles.answer}>
        <button type="button" className={styles.confirmBtn} onClick={onConfirm} disabled={busy}>
          {busy ? "Merging…" : "They’re the same account"}
        </button>
        <button type="button" className={styles.keepBtn} onClick={onKeepSeparate} disabled={busy}>
          Decide later
        </button>
      </div>
      <p className={styles.explain}>{MERGE_NO_UNDO}</p>
    </div>
  );
}

function Candidate({ side }: { side: MergeSideVM }): JSX.Element {
  return (
    <div className={styles.candidate}>
      <div className={styles.candLabel}>{side.providerLabel}</div>
      <div className={styles.candName}>{side.name}</div>
      <div className={styles.candDetail}>{side.detail as ReactNode}</div>
    </div>
  );
}
