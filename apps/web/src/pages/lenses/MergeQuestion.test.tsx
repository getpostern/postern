// Confirm-a-merge (build-notes §12.3): do NOT ask a question without showing the evidence to answer
// it. Both candidate rows must render with their served fields; the confirm is an offer that fires a
// handler; a missing pair shows "nothing to confirm", never a fabricated question.

import "../../api/test-dom";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { MERGE_NO_UNDO, MergeQuestion } from "./MergeQuestion";

afterEach(cleanup);

const sides = [
  { providerLabel: "via Plaid", name: "Chase Sapphire Checking", detail: "USD · ••••8830" },
  { providerLabel: "via SimpleFIN", name: "CHASE CHECKING", detail: "USD · no last-4 published" },
] as const;

describe("MergeQuestion — the evidence and the answer", () => {
  it("shows BOTH candidate rows with their served detail (the evidence)", () => {
    render(<MergeQuestion sides={[sides[0], sides[1]]} onConfirm={vi.fn()} onKeepSeparate={vi.fn()} />);
    expect(screen.getByText("via Plaid")).not.toBeNull();
    expect(screen.getByText("via SimpleFIN")).not.toBeNull();
    expect(screen.getByText("Chase Sapphire Checking")).not.toBeNull();
    expect(screen.getByText("USD · no last-4 published")).not.toBeNull();
    expect(screen.getByText(/Is this the same account/)).not.toBeNull();
  });

  it("confirm and decide-later fire their handlers", () => {
    const onConfirm = vi.fn();
    const onKeep = vi.fn();
    render(<MergeQuestion sides={[sides[0], sides[1]]} onConfirm={onConfirm} onKeepSeparate={onKeep} />);
    fireEvent.click(screen.getByRole("button", { name: /the same account/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Decide later" }));
    expect(onKeep).toHaveBeenCalledTimes(1);
  });

  it("a busy confirm is disabled (no double-submit of an irreversible-feeling action)", () => {
    render(<MergeQuestion sides={[sides[0], sides[1]]} onConfirm={vi.fn()} onKeepSeparate={vi.fn()} busy />);
    const btn = screen.getByRole("button", { name: /Merging/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it("no matching pair asks nothing — it says there is nothing to confirm", () => {
    render(<MergeQuestion sides={null} onConfirm={vi.fn()} onKeepSeparate={vi.fn()} />);
    expect(screen.getByText(/Nothing to confirm/)).not.toBeNull();
    expect(screen.queryByText(/Is this the same account/)).toBeNull();
  });
});

// ── a-console-that-says-less, false statements 1 and 2 ──────────────────────────────────────────
//
// The block promised two things the code does not do. No page reverses a merge (the client has only
// `confirmDedupMerge`; the server's DELETE of a confirmation has no caller), and the second button
// only navigates away, so nothing stores a "keep them separate" answer and the question comes back.
describe("MergeQuestion — it promises nothing the code does not do", () => {
  it("says neither 'reversible' nor 'stays answered', and its second button is 'Decide later'", () => {
    // MUTATION: restore "Either answer is reversible, from the account's own page." or "Answer once
    // and it stays answered." or the "Keep them separate" label → RED.
    const { container } = render(
      <MergeQuestion sides={[sides[0], sides[1]]} onConfirm={vi.fn()} onKeepSeparate={vi.fn()} />,
    );
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/reversible|can be undone|own page/i);
    expect(text).not.toMatch(/stays answered|answer once/i);
    expect(screen.queryByRole("button", { name: /keep them separate/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Decide later" })).toBeTruthy();
  });

  // Fix round F5: the question confirmed with no consequence line, and nothing in the Console reverses
  // a merge. MUTATION: drop the MERGE_NO_UNDO line from MergeQuestion.tsx → RED; or say it can be
  // undone → RED on the words.
  it("says, at the buttons, that the Console cannot undo a merge", () => {
    const { container } = render(
      <MergeQuestion sides={[sides[0], sides[1]]} onConfirm={vi.fn()} onKeepSeparate={vi.fn()} />,
    );
    const line = screen.getByText(MERGE_NO_UNDO);
    expect(MERGE_NO_UNDO).toBe("The Console cannot undo a merge.");
    // It follows the answer row, so it is read at the point of decision.
    const answer = screen.getByRole("button", { name: "Decide later" }).parentElement as HTMLElement;
    expect(answer.nextElementSibling).toBe(line);
    expect(container.textContent).toContain(MERGE_NO_UNDO);
  });

  it("keeps the one rule that protects the person: Postern will not merge on its own (truth 33)", () => {
    // MUTATION: delete the explain line → RED.
    render(<MergeQuestion sides={[sides[0], sides[1]]} onConfirm={vi.fn()} onKeepSeparate={vi.fn()} />);
    expect(
      screen.getByText(
        "The institution and currency agree. One provider gives no last-4, so Postern will not merge on its own.",
      ),
    ).toBeTruthy();
  });

  it("a pair that no longer waits gives no guess about why", () => {
    // MUTATION: restore "— it may already be merged, or the flag cleared on its own." → RED.
    const { container } = render(<MergeQuestion sides={null} onConfirm={vi.fn()} onKeepSeparate={vi.fn()} />);
    expect(screen.getByText("This pair no longer waits for a decision.")).toBeTruthy();
    expect(container.textContent).not.toMatch(/may already|cleared on its own/);
  });
});
