// FoldedNote — the Console's one place for an explanation (docs/specs/a-console-that-says-less.md,
// Acceptance 2; the contract is a-console-that-says-less.design.md §1). The claim stays on its line;
// only its proof folds. Before this part the Console had no footnote and no disclosure, so every
// proof sat inline at full length, and a text asked to be exactly true grew long.
//
// It is soul §5's apparatus ("claims carry footnote markers; footnotes point at the source"), built
// as the ARIA disclosure pattern: a native <button> with aria-expanded and aria-controls, and a note
// that is always in the DOM and `hidden` while closed, so the IDREF never dangles (the inspector's
// review lesson). Closed on load; only the person opens it. Never a tooltip: a tooltip hides from
// touch and from a keyboard.
//
// ONLY <span> and <button>, so the part sits inside a <p>, a <td> or a caption at the end of the
// claim's own line. A <details> cannot: it is flow content, and its summary takes a line of its own.
// The note is therefore phrasing content only — text, links, code — and at most 60 words (the cut
// list's rule 4). A section that opens and closes is a layout toggle, not a note: not this part.

import { useId, useState, type ReactNode } from "react";
import styles from "./FoldedNote.module.css";

/** The default mark. */
const WHY = "Why?";

/**
 * Either the default "Why?" mark with `about` — a few words naming the claim, so ten "Why?" buttons
 * on one screen are ten different names to a screen reader — or a `label` that names itself
 * ("How wake-ups work"). Never neither: `<FoldedNote>proof</FoldedNote>` does not compile.
 */
export type FoldedNoteProps = {
  /** The proof. Phrasing content only (text, <a>, <Link>, <code>), at most 60 words. */
  children: ReactNode;
} & (
  | { label?: undefined; about: string }
  | { label: string; about?: undefined }
);

export function FoldedNote({ children, label, about }: FoldedNoteProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const noteId = useId();
  // The visible word stays at the start of the accessible name (WCAG 2.5.3, label in name).
  const name = label ?? `${WHY} ${about}`;
  return (
    <span>
      {" "}
      <button
        type="button"
        className={styles.mark}
        aria-expanded={open}
        aria-controls={noteId}
        aria-label={label == null ? name : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        {label ?? WHY}
      </button>
      <span id={noteId} className={styles.note} hidden={!open}>
        {children}
      </span>
    </span>
  );
}
