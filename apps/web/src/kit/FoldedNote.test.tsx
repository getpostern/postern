// FoldedNote — the one place an explanation goes (a-console-that-says-less.md, Acceptance 2). Each
// cell names the break it guards and was run against that break (the MUTATION line) before it was
// trusted: a disclosure that looks right and does not open, or opens on load, is the defect this
// repository is known for.

import "../api/test-dom"; // jsdom global before React/testing-library load
import { readFileSync } from "node:fs";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FoldedNote } from "./FoldedNote";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PROOF = "A stdio stream has no key. It ends when its process stops.";

/** The note the button controls, found through aria-controls — the relationship under test. */
function noteOf(button: HTMLElement): HTMLElement {
  const id = button.getAttribute("aria-controls");
  expect(id).toBeTruthy();
  const note = document.getElementById(id as string);
  expect(note).not.toBeNull();
  return note as HTMLElement;
}

describe("FoldedNote — closed on load, opened by the person", () => {
  it("is closed on load: collapsed, and its proof hidden", () => {
    // MUTATION: start `open` as true in FoldedNote.tsx → RED on both assertions.
    render(<FoldedNote about="which streams are listed">{PROOF}</FoldedNote>);
    const button = screen.getByRole("button", { name: "Why? which streams are listed" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(noteOf(button).hidden).toBe(true);
    // A hidden note is out of the accessibility tree: no accessible element carries the proof.
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("opens on a click and closes on the next one", () => {
    // MUTATION: make the handler `setOpen(true)` (opens, never closes) → RED on the last two
    // assertions; make it a no-op → RED on the first pair.
    render(<FoldedNote about="which streams are listed">{PROOF}</FoldedNote>);
    const button = screen.getByRole("button", { name: /^Why\?/ });
    const note = noteOf(button);

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe(PROOF);

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(note.hidden).toBe(true);
  });

  it("restates the closed state in CSS, because an author display beats the UA's [hidden] rule", () => {
    // jsdom applies no stylesheet, so the class rule `.note { display: block }` cannot be seen
    // overriding `hidden` here; the guard is that the module carries its own `[hidden]` rule.
    // MUTATION: delete `.note[hidden] { display: none; }` from FoldedNote.module.css → RED.
    const css = readFileSync(new URL("./FoldedNote.module.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.note\[hidden\]\s*\{\s*display:\s*none;?\s*\}/);
  });
});

describe("FoldedNote — keyboard and screen reader", () => {
  it("is a native button in the tab order, so Tab reaches it and Enter or Space toggles it", () => {
    // jsdom has no keyboard default actions (Enter on a button fires no click there), so the
    // keyboard contract is asserted as what a browser keys off: a real, enabled <button type=button>
    // with no negative tabindex, that takes focus and keeps it after it toggles.
    // MUTATION: render the mark as `<span role="button" onClick=…>` → RED (tag, tabIndex, focus).
    render(
      <p>
        A claim.
        <FoldedNote about="the claim">{PROOF}</FoldedNote>
      </p>,
    );
    const button = screen.getByRole("button", { name: "Why? the claim" }) as HTMLButtonElement;
    expect(button.tagName).toBe("BUTTON");
    expect(button.type).toBe("button");
    expect(button.disabled).toBe(false);
    expect(button.tabIndex).toBe(0);
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(document.activeElement).toBe(button);
  });

  it("names each mark by its claim, with the visible word first (label in name)", () => {
    // Ten "Why?" buttons on one screen must be ten names, and the name must START with the word a
    // speech-input user sees and says (WCAG 2.5.3).
    // MUTATION: drop `aria-label` from the button → the name is just "Why?" → RED.
    render(
      <>
        <FoldedNote about="the stream list">{PROOF}</FoldedNote>
        <FoldedNote about="the five seconds">{PROOF}</FoldedNote>
      </>,
    );
    const a = screen.getByRole("button", { name: "Why? the stream list" });
    const b = screen.getByRole("button", { name: "Why? the five seconds" });
    expect(a.textContent).toBe("Why?");
    expect(b.textContent).toBe("Why?");
  });

  it("a label that names itself is both the visible word and the whole name", () => {
    // MUTATION: always render the visible text as "Why?" → RED on the text; always set the
    // aria-label to `Why? {about}` → the name becomes "Why? undefined" → RED on the name.
    render(<FoldedNote label="How wake-ups work">{PROOF}</FoldedNote>);
    const button = screen.getByRole("button", { name: "How wake-ups work" });
    expect(button.textContent).toBe("How wake-ups work");
    expect(button.getAttribute("aria-label")).toBeNull();
  });

  it("two notes on one screen control two different notes", () => {
    // MUTATION: give the note a fixed id (e.g. id="fold-note") → both buttons control the first
    // note, and opening the second shows the wrong proof → RED.
    render(
      <>
        <FoldedNote about="one">First proof.</FoldedNote>
        <FoldedNote about="two">Second proof.</FoldedNote>
      </>,
    );
    const one = screen.getByRole("button", { name: "Why? one" });
    const two = screen.getByRole("button", { name: "Why? two" });
    expect(one.getAttribute("aria-controls")).not.toBe(two.getAttribute("aria-controls"));
    fireEvent.click(two);
    expect(noteOf(two).textContent).toBe("Second proof.");
    expect(noteOf(two).hidden).toBe(false);
    expect(noteOf(one).hidden).toBe(true);
  });
});

describe("FoldedNote — it sits on the claim's own line", () => {
  it("renders only phrasing elements, so it is valid inside a <p>", () => {
    // A block element inside a <p> is invalid HTML (React warns; a parser closes the paragraph).
    // MUTATION: make the note a <div> → React's DOM-nesting warning fires and the tag check fails.
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(
      <p>
        Lists only streams this gateway process holds.
        <FoldedNote about="the stream list">{PROOF}</FoldedNote>
      </p>,
    );
    const p = container.querySelector("p") as HTMLParagraphElement;
    const tags = [...p.querySelectorAll("*")].map((el) => el.tagName);
    expect(tags.every((t) => t === "SPAN" || t === "BUTTON")).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    // The claim and the mark share the line: the mark is inside the claim's own element.
    expect(p.textContent).toContain("Lists only streams this gateway process holds. Why?");
  });
});
