// a Console that says less, Acceptance 1: on every screen, in its common state, no sentence that shows
// without an action has more than 14 words, and no block of prose that shows without an action has more
// than two sentences. This walks what a person sees on load, on Add a source and on every connect
// screen, so a long caveat that comes back fails here whatever lane of the catalog it is planted in.
//
// "What a person sees" is read off the DOM: text under `hidden` (a closed fold, a closed section) or
// `aria-hidden` (the step numbers) is not shown, a <pre> is data (the JSON body), and a fold's own mark
// ("Why?") is a control on the claim's line, not a sentence of it.

import "../../api/test-dom";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { AddASource } from "./AddASource";
import { ConnectProvider } from "./ConnectProvider";
import { PROVIDERS } from "./catalog";
import { renderAt } from "./testutil";

const routes = [
  { pattern: "/connect", element: <AddASource /> },
  { pattern: "/connect/:provider", element: <ConnectProvider /> },
];

const BLOCKS = new Set(["P", "DIV", "LABEL", "LI", "A", "BUTTON", "H1", "H2", "H3", "OUTPUT"]);
const isWord = (t: string) => /[\p{L}\p{N}]/u.test(t);
export const wordsOf = (s: string): string[] => s.split(/\s+/).filter(isWord);

function notShown(el: Element | null): boolean {
  for (let e = el; e; e = e.parentElement) {
    if (e.hasAttribute("hidden") || e.getAttribute("aria-hidden") === "true" || e.tagName === "PRE") return true;
    // A fold's mark: a button that controls a note, inside the claim's line.
    if (e.tagName === "BUTTON" && e.hasAttribute("aria-controls") && e.parentElement?.tagName === "SPAN") return true;
  }
  return false;
}

/** The visible prose of the page, one string per block (a <p>, a step, a label, a link). */
function shownBlocks(root: HTMLElement): string[] {
  const byBlock = new Map<Element, string>();
  const walker = document.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const parent = n.parentElement!;
    if (notShown(parent)) continue;
    let block: Element = parent;
    while (!BLOCKS.has(block.tagName) && block.parentElement) block = block.parentElement;
    byBlock.set(block, (byBlock.get(block) ?? "") + (n.textContent ?? ""));
  }
  return [...byBlock.values()].map((t) => t.replace(/\s+/g, " ").trim()).filter((t) => wordsOf(t).length > 0);
}

/** Sentences end at . ? ! before a capital or an opening quote ("e.g." is followed by a lower-case word). */
export const sentencesOf = (block: string): string[] => block.split(/(?<=[.?!])\s+(?=[A-Z“"'(])/u);

beforeEach(() => {
  vi.spyOn(api, "healthz").mockResolvedValue({ ok: true });
  vi.spyOn(api, "listConnectors").mockResolvedValue([]);
  vi.spyOn(api, "oauthRedirectUri").mockImplementation(async (p: string) => `http://localhost:8787/api/oauth/${p}/callback`);
  vi.spyOn(api, "plaidAppStatus").mockResolvedValue({ configured: false, clientId: null, env: "production" });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SCREENS = ["/connect", ...PROVIDERS.map((p) => `/connect/${p.slug}`), "/connect/no-such-source"];

describe("the first view says the state and the next step (Acceptance 1)", () => {
  // MUTATION: restore any pre-cut text (the 71-word Gmail footnote, the 52-word other-way line, the
  // 76-word payload note shown on load) → RED with the sentence named.
  it.each(SCREENS)("%s: no shown sentence over 14 words, no shown block over two sentences", async (path) => {
    const { container } = renderAt(path, routes);
    await new Promise((r) => setTimeout(r, 0));
    const blocks = shownBlocks(container);
    // Vacuity guard: the screen rendered real prose.
    expect(blocks.join(" ").length, path).toBeGreaterThan(40);
    for (const block of blocks) {
      const sentences = sentencesOf(block);
      expect(sentences.length, `${path}: "${block}"`).toBeLessThanOrEqual(2);
      for (const s of sentences) expect(wordsOf(s).length, `${path}: "${s}"`).toBeLessThanOrEqual(14);
    }
  });

  // The rule above must be able to fail: the measure finds a long sentence and a long block.
  it("the measure itself catches a long sentence and a three-sentence block", () => {
    const long = "One app password opens your mail, calendar and contacts, and it can do more than read.";
    expect(wordsOf(long).length).toBeGreaterThan(14);
    expect(sentencesOf("One. Two. Three.")).toHaveLength(3);
    expect(sentencesOf("Start with http:// or https://, e.g. http://192.168.1.50:8123.")).toHaveLength(1);
  });
});
