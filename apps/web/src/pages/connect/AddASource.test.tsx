import "../../api/test-dom";
import { readFileSync } from "node:fs";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { ProviderTile } from "../../marks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { AddASource } from "./AddASource";
import { ADD_SOURCE_GROUPS } from "./catalog";
import { conn, renderAt } from "./testutil";

const routes = [{ pattern: "/connect", element: <AddASource /> }];

beforeEach(() => {
  vi.spyOn(api, "healthz").mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Add a source (1WR-0)", () => {
  it("renders every group header and all eight cards", async () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([]);
    const { container } = renderAt("/connect", routes);

    for (const header of ["Paste a token", "Sign in with the provider", "Hosted link", "On your device"]) {
      expect(screen.getByText(header)).toBeTruthy();
    }
    for (const name of ["iCloud", "Google", "SimpleFIN", "Home Assistant", "Microsoft", "Whoop", "Plaid", "Apple Health"]) {
      expect(screen.getByText(name)).toBeTruthy();
    }
    expect(container.querySelectorAll("a")).toHaveLength(8);
    // No card should claim "connected" when nothing is connected.
    expect(screen.queryByText("connected")).toBeNull();
  });

  it("is CONNECTION-AWARE (#55): a source with a live connection shows a connected marker", async () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([conn({ provider: "apple", status: "active" })]);
    renderAt("/connect", routes);

    // The marker is data-driven, so it appears only after the connectors query resolves.
    await waitFor(() => expect(screen.getByText("connected")).toBeTruthy());
  });

  it("does not mark a REVOKED connection as connected", async () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([conn({ provider: "apple", status: "revoked" })]);
    renderAt("/connect", routes);
    // Let the query settle, then assert no card shows connected.
    await waitFor(() => expect(api.listConnectors).toHaveBeenCalled());
    expect(screen.queryByText("connected")).toBeNull();
  });
});

// a Console that says less, Acceptance 8 (Unit 2 design note §1): Google was two cards, one named for
// mail that also opened calendar and contacts, and one for Google sign-in. One card now, opening the
// app password; Google sign-in is the other way on that screen.
describe("Google is one card on Add a source", () => {
  function googleCard(): HTMLAnchorElement {
    const card = screen.getByText("Google").closest("a");
    expect(card).not.toBeNull();
    return card as HTMLAnchorElement;
  }

  // MUTATION: put the GOOGLE def back into the "Sign in with the provider" group → RED (getByText
  // finds two "Google" titles, and a card links /connect/google).
  it("one card, named Google, opens the app password, and names Google sign-in as its other way", () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([]);
    const { container } = renderAt("/connect", routes);
    const card = googleCard();
    expect(card.getAttribute("href")).toBe("/connect/gmail");
    expect(card.textContent).toContain("one app password, or Google sign-in");
    // The card draws the Google mark the Console already has, so its name and its mark agree. Both
    // glyphs are NAMED "Google" (fix round F6), so the drawing itself is compared, not its label.
    const glyph = (p: "google" | "gmail"): string => {
      const { container: c, unmount } = render(<ProviderTile provider={p} />);
      const inner = c.querySelector("svg")!.innerHTML;
      unmount();
      return inner;
    };
    const drawn = card.querySelector('svg[role="img"]')!.innerHTML;
    expect(glyph("google")).not.toBe(glyph("gmail"));
    expect(drawn).toBe(glyph("google"));
    expect(card.querySelector('svg[aria-label="Google"]')).not.toBeNull();
    const hrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).not.toContain("/connect/google");
    expect(screen.queryByText("Gmail")).toBeNull();
  });

  // Either way connects the Google account, so either way marks the card.
  // MUTATION: in AddASource, test `connected.has(def.providerKey)` alone → RED on the sign-in-only case.
  it.each([
    ["Google sign-in only", [conn({ provider: "google", sector: "calendar", connectionId: "g-cal" })]],
    ["the app password only", [conn({ provider: "gmail", sector: "mail", connectionId: "gm-mail" })]],
  ])("is connected with %s", async (_, connectors) => {
    vi.spyOn(api, "listConnectors").mockResolvedValue(connectors);
    renderAt("/connect", routes);
    await waitFor(() => expect(googleCard().textContent).toContain("connected"));
    // Only the Google card: no other card borrows the state.
    expect(screen.getAllByText("connected")).toHaveLength(1);
  });

  it("is not connected when both ways are revoked", async () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([
      conn({ provider: "google", sector: "calendar", status: "revoked" }),
      conn({ provider: "gmail", sector: "mail", status: "revoked", connectionId: "gm" }),
    ]);
    renderAt("/connect", routes);
    await waitFor(() => expect(api.listConnectors).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(googleCard().textContent).not.toContain("connected");
  });
});

// #95 §1 / build-notes §17.2 — the last surface in the Console that drew a sector as an anonymous
// colour square. A user learns "sector = specimen + name" on every other surface, then meets a
// legend-less 6px dot at the moment they are choosing what to connect.
//
// TWO DIRECTIONS, deliberately. "A <SectorChip> renders" and "the dots are gone" are different
// claims: the defect that shipped was ADDITIVE-compatible — a card could carry both — and a test that
// only looks for the chip would bless that. So each `it` below pins one direction, and the CSS scan
// pins the third way it regresses (the rules coming back without the markup, or with the markup under
// a new class name).
describe("the Add-a-source card names each sector with its specimen, never a bare colour dot", () => {
  /** The chip's native box. `ProviderTile` uses 24/26-unit boxes, so this matches chips only. */
  const CHIP_BOX = 'svg[viewBox="0 0 14 14"]';

  function cardFor(name: string): HTMLElement {
    const card = screen.getByText(name).closest("a");
    expect(card).not.toBeNull();
    return card as HTMLElement;
  }

  it("draws exactly one specimen per sector on every card, beside the mono name-run", () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([]);
    renderAt("/connect", routes);

    // Eight cards, twelve sector fan-outs — a real population, so an empty scan cannot pass.
    const cards = ADD_SOURCE_GROUPS.flatMap((g) => g.providers);
    expect(cards).toHaveLength(8);
    let total = 0;
    for (const def of cards) {
      const card = cardFor(def.name);
      expect(card.querySelectorAll(CHIP_BOX)).toHaveLength(def.sectors.length);
      // The name-run stays: the specimens are the identity, the words are the legend.
      expect(card.textContent).toContain(def.cardSectorRun);
      total += def.sectors.length;
    }
    expect(total).toBeGreaterThan(10);
  });

  it("renders NO [data-sector] colour swatch anywhere on the page", () => {
    // The exact old markup: `<span className={styles.dot} data-sector={s} aria-hidden />`. Asserting
    // the chip appeared would not have caught a card that kept the dot as well.
    vi.spyOn(api, "listConnectors").mockResolvedValue([]);
    const { container } = renderAt("/connect", routes);
    expect(container.querySelectorAll("[data-sector]")).toHaveLength(0);
  });

  it("the sector inks no longer reach connect.module.css at all", () => {
    // The `--sector-*` tokens entered this stylesheet for one reason: painting those dots. The
    // specimens carry their own literal hexes inside the vector (SectorChip.tsx header), so a
    // `--sector-` reference reappearing here means a bare-ink swatch has come back — under whatever
    // class name. Read from disk because a CSS Module gives the test only mangled class names.
    const css = readFileSync(new URL("./connect.module.css", import.meta.url), "utf8");
    expect(css.length).toBeGreaterThan(1000); // not an empty read scoring a free pass
    expect(css).not.toMatch(/--sector-/);
    expect(css).not.toMatch(/\[data-sector/);
  });

  it("uses the SHARED SectorChip, at a size its own union allows", () => {
    // Not a new local mark, and not the compile-error size. §17.2 rules the compact 13px variant;
    // `SectorChipSize` is `15 | 16 | … | 20` and lives in src/marks/, so this surface renders 15 and
    // the residual is reported rather than closed by widening someone else's guard.
    const src = readFileSync(new URL("./AddASource.tsx", import.meta.url), "utf8");
    expect(src).toContain(`<${"SectorChip"} key={s} sector={s} size={15} />`);
  });
});
