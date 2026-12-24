// MintKeyPage — the reveal-once screen hands over the COMPLETE connect config (#139).
//
// What these cells are for: the mint-success screen used to render the key, the sectors and the
// endpoint as three separate copyables and then point away — "Connect an agent, on the register,
// has the config to paste" — at a recipe that is keyless BY DESIGN. So the person holding a
// shown-once secret had to stash it, navigate elsewhere, copy a block with a `<your-agent-key>`
// placeholder in it, and splice the key in by hand, at the moment of highest intent.
//
// Every assertion below is against a key and an address that are only knowable at RUNTIME:
//
//   · `MINTED_KEY` comes back from the mocked mint call, so a block built with any literal bearer —
//     the placeholder included — fails the deep-equal.
//   · `SERVED_ENDPOINT` is on a deliberately non-default port, so no build-time constant can
//     accidentally agree with it. This is the same guard `ConnectRecipes.test.tsx` uses, for the
//     same reason: the MCP edge is a separate server with no fixed offset from the REST origin.
//
// Mutation-verified against the real component (transcript in the unit's merge report): swapping the
// key for a literal → RED on the bearer; swapping the endpoint for a hardcoded URL → RED on the url.

import "../../api/test-dom"; // installs a jsdom global BEFORE React/testing-library load

import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExposureStatus } from "../../api/types";

// `exposure` undefined = the query is still pending; `exposureFailed` is the THIRD state and is a
// separate flag rather than "data is undefined", because that collapse is exactly what §Decision 7
// forbids: `useQuery` reports `data: undefined` while pending AND on error.
const H = vi.hoisted(() => ({
  exposure: undefined as ExposureStatus | undefined,
  exposureFailed: false,
}));
vi.mock("../../api/hooks", () => ({
  useInvalidateAgents: () => () => {},
  useExposure: () => ({
    data: H.exposureFailed ? undefined : H.exposure,
    isPending: !H.exposureFailed && H.exposure === undefined,
    isLoading: !H.exposureFailed && H.exposure === undefined,
    isError: H.exposureFailed,
    error: H.exposureFailed ? new Error("Failed to fetch") : null,
  }),
}));

const M = vi.hoisted(() => ({ createAgent: vi.fn(), listActions: vi.fn() }));
vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, api: { ...actual.api, ...M } };
});

import { NotServedError } from "../../api/client";
import { EXPOSURE_UNANSWERED, NO_MCP_ENDPOINT } from "../../api/exposure";
import { ToastProvider } from "../../kit";
import { MintKeyPage } from "./MintKeyPage";
import { AGENT_KEY_PLACEHOLDER, remoteConfigJson } from "./ConnectRecipes";

/** What the GATEWAY reports as its own MCP address — a non-default port on purpose. */
const SERVED_ENDPOINT = "http://localhost:9191/mcp";
/** What the mint call hands back. Only the running component can know it. */
const MINTED_KEY = "key_live_7Qx2f9Zr";

function exposure(over: Partial<ExposureStatus> = {}): ExposureStatus {
  return {
    configured: null,
    serving: null,
    restartRequired: false,
    localEndpoint: SERVED_ENDPOINT,
    publishedRoutes: [],
    problem: null,
    ...over,
  };
}

const writeText = vi.fn((_text: string) => Promise.resolve());

function ui(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/agents/new"]}>
          <Routes>
            <Route path="/agents/new" element={node} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

/** Mint a key and land on the reveal-once state. */
async function mintAndReveal() {
  ui(<MintKeyPage />);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "postern-qm" } });
  fireEvent.click(screen.getByRole("button", { name: "Mint the key" }));
  await screen.findByText(MINTED_KEY);
}

/** Click a Copy button and let the clipboard promise's toast settle — otherwise React logs an
 *  un-acted state update from a microtask that lands after the test body has finished. */
async function clickCopy(btn: HTMLElement) {
  await act(async () => {
    fireEvent.click(btn);
  });
}

/** The block as it appears on screen — the `<pre><code>` inside the endpoint card. */
function renderedConfig(): string | null {
  const block = document.querySelector("pre code");
  return block ? (block.textContent ?? "") : null;
}

beforeEach(() => {
  H.exposure = exposure();
  H.exposureFailed = false;
  writeText.mockClear();
  M.createAgent.mockReset();
  M.createAgent.mockResolvedValue({
    agentId: "postern-qm",
    sectors: ["finance"],
    key: MINTED_KEY,
    expires_at: null,
  });
  M.listActions.mockReset();
  // ReadActNote calls listActions("home") from the mint FORM; not served here, and irrelevant to
  // the reveal state — but an unmocked rejection would noise the run.
  M.listActions.mockRejectedValue(new NotServedError("no_route", "not served"));
  // jsdom ships no clipboard; the component's optional chain would otherwise no-op silently and
  // every "what did Copy write" assertion below would be vacuous.
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MintKeyPage reveal-once — the complete connect config (#139)", () => {
  /**
   * THE WITNESS. Deep-equal against a config assembled from the two runtime values, so it fails on
   * either substitution independently:
   *
   *   MUTATION A — `remoteConfigJson(localEndpoint, minted.key)` → a literal bearer (the
   *   `<your-agent-key>` placeholder, or any string): RED on `headers.Authorization`.
   *   MUTATION B — the endpoint argument → a hardcoded URL: RED on `url`.
   *
   * A `toContain` here would be a test that cannot fail — an extra key, a resurrected
   * `transport: "streamable-http"`, or a dropped `headers` would all sail through it.
   */
  it("the copied block is the complete mcpServers object, carrying THIS key and the SERVED address", async () => {
    await mintAndReveal();

    await clickCopy(screen.getByRole("button", { name: /Copy config/i }));

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0];
    const cfg = JSON.parse(copied);

    expect(Object.keys(cfg)).toEqual(["mcpServers"]);
    expect(Object.keys(cfg.mcpServers)).toEqual(["postern"]);
    expect(cfg.mcpServers.postern).toEqual({
      type: "http",
      url: SERVED_ENDPOINT,
      headers: { Authorization: `Bearer ${MINTED_KEY}` },
    });
    // Nothing left to splice in: the placeholder must be nowhere on this screen.
    expect(copied).not.toContain(AGENT_KEY_PLACEHOLDER);
    expect(document.body.textContent ?? "").not.toContain(AGENT_KEY_PLACEHOLDER);
  });

  /** The classic split — the tested value is not the rendered one, so the Copy button lies.
   *  MUTATION: stringify a second time for the clipboard → RED. */
  it("what the screen shows is exactly what Copy writes", async () => {
    await mintAndReveal();

    const shown = renderedConfig();
    expect(shown).toBe(remoteConfigJson(SERVED_ENDPOINT, MINTED_KEY));

    await clickCopy(screen.getByRole("button", { name: /Copy config/i }));
    expect(writeText).toHaveBeenCalledWith(shown);
  });

  /** One derivation, two surfaces: this block IS the register's block with the bearer filled in.
   *  MUTATION: hand-roll a second JSON shape in MintKeyPage (the #111 defect) → RED the moment the
   *  two shapes differ by so much as a key order or an indent. */
  it("is the register's block with the key filled in — not a second, drifting shape", async () => {
    await mintAndReveal();

    const keyless = remoteConfigJson(SERVED_ENDPOINT);
    const mine = renderedConfig() ?? "";
    expect(mine).toBe(keyless.replace(AGENT_KEY_PLACEHOLDER, MINTED_KEY));
    // …and the register's own output is untouched by the parameterization.
    expect(keyless).toContain(`Bearer ${AGENT_KEY_PLACEHOLDER}`);
  });

  /** The endpoint on screen is the gateway's, and the address is still separately copyable — the
   *  hosted-client path pastes a bare URL, not a config file.
   *  MUTATION: re-introduce a module constant for the endpoint → RED (:9191 is served, and no
   *  build-time guess can know it). */
  it("still hands over the served address on its own, for the paths that take a URL", async () => {
    await mintAndReveal();

    expect(screen.getByText(SERVED_ENDPOINT)).toBeTruthy();
    // Two bare "Copy" buttons in DOM order: the key card's, then the endpoint's. The length
    // assertion is the point — it fails loudly if a third appears rather than silently clicking the
    // wrong one, which is how an index-addressed test starts asserting nothing.
    const copies = screen.getAllByRole("button", { name: "Copy" });
    expect(copies).toHaveLength(2);
    await clickCopy(copies[1]);
    expect(writeText).toHaveBeenCalledWith(SERVED_ENDPOINT);
  });

  /** The pointing-away caption is gone, and nothing replaced it with another errand.
   *  MUTATION: restore the caption → RED. */
  it("does not send the holder of a shown-once key somewhere else for the config", async () => {
    await mintAndReveal();
    const body = document.body.textContent ?? "";

    expect(body).not.toMatch(/Connect an agent, on the register, has the config to paste/);
    expect(body).not.toMatch(/Add this URL and this key to your agent/);
    // What it says instead is where to put the block, not where to go find one.
    expect(body).toMatch(/Paste it into your agent's MCP config file/);
  });

  /** A gateway with no MCP edge offers no block rather than a guessed one: a pasteable config with
   *  an invented URL in it is worse than none, because it looks right and silently does not work.
   *  MUTATION: fall back to a literal address when `localEndpoint` is null → RED. */
  it("a gateway serving no MCP edge offers no config at all", async () => {
    H.exposure = exposure({ localEndpoint: null });
    await mintAndReveal();

    expect(screen.getByText(NO_MCP_ENDPOINT)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Copy config/i })).toBeNull();
    expect(renderedConfig()).toBeNull();
    // The key is still shown — the mint succeeded; only the address is missing.
    expect(screen.getByText(MINTED_KEY)).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(/localhost/);
  });

  /**
   * §Decision 7, on the screen where it matters most: the key has just been shown ONCE and cannot be
   * shown again, so telling its holder "this gateway isn't serving MCP" — an instruction to go change
   * a box — when the Console merely failed to ask is the worst claim in the app to get wrong.
   * MUTATION: collapse the two absences (`exposure.data?.localEndpoint ?? null`) → RED.
   */
  it("a gateway that did not answer is not reported as a gateway with no MCP edge", async () => {
    H.exposureFailed = true;
    await mintAndReveal();

    expect(screen.getByText(EXPOSURE_UNANSWERED)).toBeTruthy();
    const body = document.body.textContent ?? "";
    expect(body).not.toContain(NO_MCP_ENDPOINT);
    expect(body).not.toMatch(/MCP_HTTP_PORT/);
    expect(screen.queryByRole("button", { name: /Copy config/i })).toBeNull();
    expect(renderedConfig()).toBeNull();
  });

  /** Pending is neither absence: a <Skeleton>, never a fallback address and never a block built on
   *  one. MUTATION: treat pending as "no endpoint" → RED on the sentence appearing while loading. */
  it("says nothing about the gate while the exposure read is still in flight", async () => {
    H.exposure = undefined;
    await mintAndReveal();

    const body = document.body.textContent ?? "";
    expect(body).not.toContain(NO_MCP_ENDPOINT);
    expect(body).not.toContain(EXPOSURE_UNANSWERED);
    expect(renderedConfig()).toBeNull();
    expect(screen.queryByRole("button", { name: /Copy config/i })).toBeNull();
  });
});

describe("the shown-once key has to survive the trip to a hosted client", () => {
  /**
   * THE KEEP-THE-KEY WITNESS, on the screen where the key exists.
   *
   * "Copy the key now" was never enough. The hosted sign-in asks for this key at a LATER step, in
   * another app, after the connect page's own Copy button has replaced it on the clipboard — the
   * operator hit exactly that on 2026-08-01, pasted the URL into the key box, and was told "That
   * agent key was not accepted". The key cannot be re-shown, so the fix is a sentence, here.
   *
   * MUTATION: revert the sub to "Copy the key now." alone → RED on the first two assertions; drop the
   * card's "shown once" label → RED on the third.
   */
  it("says to KEEP the key, not just to copy it, and says who will ask for it", async () => {
    await mintAndReveal();
    const body = document.body.textContent ?? "";

    // Somewhere to put it, not just an action to take…
    expect(body).toMatch(/Keep the key somewhere safe\./);
    // …the reason, so it is followable rather than superstition…
    expect(body).toMatch(/claude\.ai or ChatGPT asks for it later, at sign-in\./);
    // …and the screen's shown-once register is the key card's own label.
    expect(within(screen.getByText(MINTED_KEY).parentElement!).getByText("Agent key — shown once")).toBeTruthy();
  });

  /**
   * The pointer off this screen is the OTHER claude.ai-only site the spec names: a ChatGPT user
   * holding a fresh key was told the hosted path belonged to someone else.
   *
   * MUTATION: revert the link to "Connect a hosted client (claude.ai) →" → RED.
   */
  it("points at the hosted walkthrough for BOTH clients", async () => {
    await mintAndReveal();
    const link = screen.getByRole("link", { name: /Connect a hosted client/ });

    expect(link.getAttribute("href")).toBe("/agents/connect/hosted");
    expect(link.textContent).toContain("claude.ai");
    expect(link.textContent).toContain("ChatGPT");
  });
});

// ── The config that carries the key did not look like a secret (docs/specs/console-first-user-dead-ends.md §2)
//
// "Copy config · key included" sat on the plain endpoint card, in the same quiet small caps as the
// keyless recipe on the register, and the only warning came AFTER the click, in a toast. A first user
// copied the block and pasted it, key and all, into the chat with their agent; the key had to be
// replaced. Every cell below reads the page BEFORE any click, because that is when the warning has to
// be there.
describe("the connect config is marked as carrying the key before anyone copies it", () => {
  /** The card the key itself sits in — the treatment this screen uses to mark a secret. */
  function keyCard(): HTMLElement {
    return screen.getByText(MINTED_KEY).parentElement!;
  }

  /** The nearest ancestor of `el` that wears exactly the key card's treatment, or null. */
  function secretCardOf(el: HTMLElement): HTMLElement | null {
    const mark = keyCard().className;
    for (let n: HTMLElement | null = el.parentElement; n; n = n.parentElement) {
      if (n.className === mark) return n;
    }
    return null;
  }

  /** A module stylesheet with its comments stripped: prose ABOUT a rule is not the rule. */
  const cssRules = (path: string): string =>
    readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

  // MUTATION: put the config back on the endpoint card (or give it a card of its own look) → RED:
  // no ancestor of the control wears the key's treatment.
  it("the Copy config control sits in the same seal-ruled card as the key, with a label that says so", async () => {
    await mintAndReveal();
    expect(writeText).not.toHaveBeenCalled(); // nothing clicked: this is the page before the copy

    const control = screen.getByRole("button", { name: /Copy config/i });
    const card = secretCardOf(control);
    expect(card).not.toBeNull();
    // A card of its own: the same treatment as the key's, not the key's card itself.
    expect(card).not.toBe(keyCard());
    expect(card!.contains(screen.getByText(MINTED_KEY))).toBe(false);
    // The block it copies is in the card with it.
    expect(card!.querySelector("pre code")?.textContent).toBe(renderedConfig());

    // The label is set the way the key's label is, and it names the key.
    const keyLabel = within(keyCard()).getByText("Agent key — shown once");
    const cfgLabel = within(card!).getByText("Connect config — carries this key");
    expect(cfgLabel.className).toBe(keyLabel.className);
    // …and the control is the key's own Copy button, not the register's quiet small-caps link.
    const keyCopy = within(keyCard()).getByRole("button", { name: "Copy" });
    expect(control.className).toBe(keyCopy.className);
    expect(control.textContent).toMatch(/key included/);

    // What that treatment IS: the seal rule down the left edge. Checked where it is decided — jsdom
    // applies no stylesheet.
    expect(card!.className).toMatch(/secretCard/);
    expect(cssRules("./MintKeyPage.module.css")).toMatch(
      /\.secretCard\s*\{[^}]*border-left:\s*3px solid var\(--color-seal\)/,
    );
  });

  // MUTATION (each → RED): drop the "Never paste it…" sentence or any one place in it; drop the
  // never-commit sentence or the rule that whoever reads it holds the key; name a project's `.mcp.json`
  // as where the block goes.
  it("says, beside the control, where the block goes and the places it must never go", async () => {
    await mintAndReveal();
    expect(writeText).not.toHaveBeenCalled();

    const card = secretCardOf(screen.getByRole("button", { name: /Copy config/i }))!;
    const text = (card.textContent ?? "").replace(/\s+/g, " ");
    // Where it goes — the agent's own config file — and that the file is never committed or pushed.
    expect(text).toMatch(/Paste it into your agent's MCP config file, then restart the agent\./);
    expect(text).toMatch(/Whoever reads it holds this key: never commit or push that file\./);
    // No project-scoped file is offered as the destination: Claude Code's `.mcp.json` is made to be
    // committed, so every mention of it must be the "not" one, beside the command that keeps the key
    // on this machine.
    const mentions = text.split(".mcp.json").length - 1;
    expect(mentions).toBe(text.split("not a project's .mcp.json").length - 1);
    expect(text).toMatch(/For Claude Code, use claude mcp add, not a project's \.mcp\.json\./);
    // Where it never goes: the chat with the agent itself, which is exactly where the first user pasted
    // it, and an issue. The rest of the old list (a repository, a support request, a feedback report) is
    // covered by the rule before it: whoever reads it holds this key.
    const never = /Never paste it into ([^.]*)\./.exec(text)?.[1] ?? "";
    for (const place of ["a chat", "an issue", "even with your agent"]) {
      expect(never).toContain(place);
    }
  });

  // MUTATION: drop the one-shape sentence, or harden it back to a promise → RED.
  it("is honest, beside the control, that the block is one config shape that may not work elsewhere", async () => {
    await mintAndReveal();

    const card = secretCardOf(screen.getByRole("button", { name: /Copy config/i }))!;
    const text = (card.textContent ?? "").replace(/\s+/g, " ");
    expect(text).toMatch(/Cursor reads this block; another agent may fail on it without a clear error\./);
    // Hedged on purpose: nobody has checked how every agent fails (one with a TOML config gives a
    // parse error), so the card claims no single way it always fails.
    expect(text).not.toMatch(/fails without an error|fails silently/);
    // …and what to do instead, using what is already on this screen.
    expect(text).toMatch(/For any other agent, enter the endpoint and key above by hand\./);
  });

  /**
   * The screen writes the key to two places only: the screen and the clipboard. Visible text alone
   * is not enough to show that — a `title`, a `data-` or `aria-` attribute, a console line, or a web
   * storage would all carry it without changing a single visible character. So this reads every
   * attribute in the document, every console method, both storages, the URL and the history entry,
   * after the mint and again after both Copy buttons that carry the key have been pressed.
   *
   * MUTATION (each → RED): put the key in a `title`, a `data-` or an `aria-` attribute; log it with a
   * console method; write it to sessionStorage or to localStorage.
   */
  it("writes the key nowhere but the screen and the clipboard, after the mint and after both Copies", async () => {
    // Node has no web storage globals, so a bare `sessionStorage` in the component would throw before
    // it could leak. Install jsdom's under those names for this cell, emptied, so a write lands where
    // this cell reads it.
    const storages = { sessionStorage: window.sessionStorage, localStorage: window.localStorage };
    for (const [name, store] of Object.entries(storages)) {
      store.clear();
      Object.defineProperty(globalThis, name, { value: store, configurable: true, writable: true });
    }
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const spies = methods.map((m) => vi.spyOn(console, m));

    const show = (v: unknown): string => {
      if (typeof v === "string") return v;
      if (v instanceof Error) return `${v.message} ${v.stack ?? ""}`;
      try {
        return JSON.stringify(v) ?? String(v);
      } catch {
        return String(v);
      }
    };

    const leaks = (): string[] => {
      const found: string[] = [];
      // Visible text: the key's own card and the block, and no third place.
      const shown = (document.body.textContent ?? "").split(MINTED_KEY).length - 1;
      if (shown !== 2) found.push(`visible text ×${shown}`);
      // Every attribute of every element, head included.
      for (const el of Array.from(document.querySelectorAll("*"))) {
        for (const a of Array.from(el.attributes)) {
          if (a.name.includes(MINTED_KEY) || a.value.includes(MINTED_KEY)) {
            found.push(`<${el.tagName.toLowerCase()} ${a.name}>`);
          }
        }
      }
      // Every console method.
      spies.forEach((spy, i) => {
        if (spy.mock.calls.some((args) => args.some((arg) => show(arg).includes(MINTED_KEY)))) {
          found.push(`console.${methods[i]}`);
        }
      });
      // Both storages, keys and values.
      for (const [name, store] of Object.entries(storages)) {
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i) ?? "";
          if (k.includes(MINTED_KEY) || (store.getItem(k) ?? "").includes(MINTED_KEY)) {
            found.push(`${name}[${k}]`);
          }
        }
      }
      // The address bar and the history entry.
      if (window.location.href.includes(MINTED_KEY)) found.push("location");
      if (show(window.history.state).includes(MINTED_KEY)) found.push("history.state");
      return found;
    };

    try {
      await mintAndReveal();
      expect(leaks()).toEqual([]);

      await clickCopy(within(keyCard()).getByRole("button", { name: "Copy" }));
      await clickCopy(screen.getByRole("button", { name: /Copy config/i }));
      // Both presses reached the clipboard — the one sanctioned place off the screen — so the
      // second read below is after real copies, not after two no-ops.
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(writeText.mock.calls.every(([t]) => t.includes(MINTED_KEY))).toBe(true);
      expect(leaks()).toEqual([]);
    } finally {
      for (const name of Object.keys(storages)) delete (globalThis as Record<string, unknown>)[name];
    }
  });
});

// ── a-console-that-says-less, Acceptance 1: the first view says the state and the next step ─────────────────
//
// Both states of this route — the form and the reveal — were measured as screens of their own. On the reveal
// the config card held one paragraph of five sentences and 73 words; a warning that long is skimmed, and this
// one is about a key that cannot be shown again.
describe("every block on the mint form and the reveal is short enough to be read", () => {
  /** Every block of prose the screen shows: its paragraphs and its one-line notes. */
  function blocks(): string[] {
    const els = document.querySelectorAll("p, [class*='fieldHint'], [class*='submitNote'], [class*='opensNote'], [class*='endpointNote']");
    return Array.from(els)
      .map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
      .filter((t) => t.length > 0);
  }
  const words = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

  function check(): void {
    const seen = blocks();
    expect(seen.length).toBeGreaterThan(2); // vacuity guard: the selector found the screen's prose
    for (const b of seen) {
      const sentences = b.split(/(?<=[.!?])\s+/);
      expect(sentences.length, b).toBeLessThanOrEqual(2);
      for (const s of sentences) expect(words(s), s).toBeLessThanOrEqual(14);
    }
  }

  // MUTATION: restore the five-sentence "Paste the whole object…" paragraph, or the 37-word form sub → RED.
  it("the form, a published gate's form, a rotate, and the reveal: at most two sentences a block, 14 words a sentence", async () => {
    H.exposure = exposure({ configured: { publicUrl: "https://gate.example.ts.net", source: "db", consentedAt: null } });
    ui(<MintKeyPage />);
    check();
    cleanup();
    // A rotate arrives with its preset in router state, never in the URL.
    const preset = { agentId: "postern-qm", sectors: ["finance"], expiresInDays: null, lock: true, rotate: true };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <MemoryRouter initialEntries={[{ pathname: "/agents/new", state: { preset } }]}>
            <Routes>
              <Route path="/agents/new" element={<MintKeyPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Rotate postern-qm")).toBeTruthy();
    check();
    cleanup();
    H.exposure = exposure();
    await mintAndReveal();
    check();
  });
});
