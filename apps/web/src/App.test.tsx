// The route table's DELIVERY failure modes — what happens when a page's chunk does not arrive.
//
// Route-level code splitting (perf wave 2026-08, finding console-1) turned every page group into a
// separate network request, and it introduced a failure this app had never had: a deploy replaces the
// hashed filenames while a tab is open, the next rail click asks for a chunk that is gone, React.lazy
// propagates the rejection as a render error, and react-router's DEFAULT error element replaces the
// WHOLE Console — rail, masthead, everything — with "Unexpected Application Error!" over a raw stack
// (not dev-gated in a production bundle). Security review reproduced exactly that end to end.
//
// apps/web has no ErrorBoundary anywhere, on purpose: pages are written never to throw. That makes
// these cells the only thing standing between a routine deploy and a Console that looks destroyed.
// They render the REAL ROUTE_TABLE through a memory router with one page module rigged to fail, and
// assert the frame is still there.
//
// Each cell re-imports App after `vi.doMock`, because the rigging has to be in place before App's
// dynamic import runs — hence `vi.resetModules()` and the fresh `api` handle inside `loadTable`.

import { dom } from "./api/test-dom"; // a DOM before React, and before App's createBrowserRouter
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryRouter } from "react-router-dom";
import type { RouteObject } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CHUNK_GONE = "Failed to fetch dynamically imported module: /assets/page-gatehouse-BJ0hDHta.js";
const RELOAD_MARK = "postern.chunk-reload";

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetModules();
  vi.doUnmock("./pages/gatehouse");
  window.sessionStorage.clear();
});

/** Load App fresh (so a `vi.doMock` above it takes) and keep the rail's health probe off the wire. */
async function loadTable(): Promise<RouteObject[]> {
  const { api } = await import("./api/client");
  vi.spyOn(api, "healthz").mockResolvedValue({ ok: true });
  const { ROUTE_TABLE } = await import("./App");
  return ROUTE_TABLE;
}

function renderAt(table: RouteObject[], path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(table, { initialEntries: [path] });
  return render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

/** The frame: if the rail is on screen, the Console was not replaced. */
function shellIsIntact(): boolean {
  return screen.queryAllByRole("link", { name: /Gatehouse/ }).length > 0;
}

/** react-router's default error screen, and the stack it prints with it. */
function frameworkErrorScreen(): boolean {
  const text = document.body.textContent ?? "";
  return /Unexpected Application Error/i.test(text) || /\bat [\w$.]+ \(/.test(text);
}

describe("a page chunk that fails to arrive", () => {
  it("never takes the Console with it — the shell survives and says what happened", async () => {
    // The reload is pre-spent, so this cell sees the state a person reaches when reloading did not
    // help (offline, or a chunk that is genuinely gone) — the one that has to RENDER something.
    window.sessionStorage.setItem(RELOAD_MARK, String(Date.now()));
    vi.doMock("./pages/gatehouse", () => {
      throw new Error(CHUNK_GONE);
    });

    renderAt(await loadTable(), "/");

    expect(await screen.findByText(/This page did not load/i)).toBeTruthy();
    expect(shellIsIntact()).toBe(true);
    expect(frameworkErrorScreen()).toBe(false);
    // Never the underlying failure: a module URL and a stack are for the log, not the screen.
    expect(document.body.textContent ?? "").not.toContain("Failed to fetch dynamically imported");
    // …and the way back is a control, not an instruction to the user to know what a chunk is.
    expect(screen.getByRole("button", { name: /Try again/i })).toBeTruthy();
    // The likely cause, for this cause only — and not the mechanism ("Its code did not arrive").
    // MUTATION: drop the detail for a chunk failure (`detail={undefined}`) → RED.
    expect(screen.getByText("The gate may have been updated since this tab opened.")).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(/did not arrive/i);
  });

  it("reloads once to pick up the new build, and cannot loop", async () => {
    const { attemptStaleBuildReload } = await import("./App");
    const reload = vi.fn();

    // First failure after a deploy: index.html is the one no-cache file, so a reload lands on the
    // new shell with the new filenames and the person sees a flicker instead of an error.
    expect(attemptStaleBuildReload(reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(RELOAD_MARK)).not.toBeNull();

    // A chunk that is REALLY gone would otherwise reload forever, which is worse than an error.
    expect(attemptStaleBuildReload(reload)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload when it cannot record that it did", async () => {
    // No storage means no way to bound the loop, so the answer is a rendered message, never a reload.
    // The whole accessor is replaced rather than one method: jsdom's Storage is a proxy that ignores
    // a spy on setItem (probed), and a spy that does nothing would make this cell a lie.
    const { attemptStaleBuildReload } = await import("./App");
    const reload = vi.fn();
    const real = Object.getOwnPropertyDescriptor(dom.window, "sessionStorage");
    Object.defineProperty(dom.window, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("storage disabled by the browser");
      },
    });
    try {
      expect(attemptStaleBuildReload(reload)).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    } finally {
      if (real !== undefined) Object.defineProperty(dom.window, "sessionStorage", real);
    }
  });

  it("attempts the reload from the failing page itself", async () => {
    // The wiring cell: the component reached on a failed import is the one that spends the reload.
    // Without it the two cells above could both pass with nothing ever calling the helper.
    vi.doMock("./pages/gatehouse", () => {
      throw new Error(CHUNK_GONE);
    });
    const table = await loadTable();
    expect(window.sessionStorage.getItem(RELOAD_MARK)).toBeNull();
    // jsdom cannot navigate; it logs "Not implemented: navigation" and carries on, which is enough
    // to prove the attempt was made — the MARK is the durable evidence.
    vi.spyOn(dom.window.console, "error").mockImplementation(() => {});
    renderAt(table, "/");
    await waitFor(() => expect(window.sessionStorage.getItem(RELOAD_MARK)).not.toBeNull());
    expect(shellIsIntact()).toBe(true);
  });
});

describe("a page that throws", () => {
  it("loses the body, never the Console", async () => {
    // The framework default replaces the whole tree for ANY render error, not just a missing chunk,
    // and prints the stack with it. The route-level error element is what keeps the shell.
    vi.spyOn(console, "error").mockImplementation(() => {}); // React logs the caught error
    vi.doMock("./pages/gatehouse", () => ({
      Gatehouse: () => {
        throw new Error("kaboom: a page bug, not a network failure");
      },
    }));

    renderAt(await loadTable(), "/");

    expect(await screen.findByText(/This page did not load/i)).toBeTruthy();
    expect(shellIsIntact()).toBe(true);
    expect(frameworkErrorScreen()).toBe(false);
    expect(document.body.textContent ?? "").not.toContain("kaboom");
    // A page that threw had its code arrive; "the gate may have been updated" is a guess about a
    // missing chunk and false here. MUTATION: show the update line for every cause → RED.
    expect(document.body.textContent ?? "").not.toMatch(/may have been updated|did not arrive/i);
  });
});

describe("a page chunk that is slow", () => {
  it("shows a pending body inside the shell rather than a blank frame", async () => {
    // A tailnet fetch of a cold chunk is not instant, and `fallback={null}` left the body empty with
    // no signal at all. The kit's load placeholder is the Console's existing way to say "pending".
    vi.doMock("./pages/gatehouse", () => new Promise(() => {})); // never resolves: a chunk in flight

    const { container } = renderAt(await loadTable(), "/");

    expect(shellIsIntact()).toBe(true);
    // Nothing for the first breath: a cached chunk beats the eye, and flashing at it is noise.
    expect(container.querySelector('[class*="stack"]')).toBeNull();
    await waitFor(() => expect(container.querySelector('[class*="stack"]')).not.toBeNull());
    // …and a pending body is not an error message.
    expect(document.body.textContent ?? "").not.toMatch(/This page did not load/i);
    expect(frameworkErrorScreen()).toBe(false);
  });
});

// a-console-that-says-less, false statement 14: a mistyped address rendered the build-time
// placeholder — "The Console · in progress / This page is being ported." — telling anyone who
// mistyped a URL that the product is unfinished. It has its own page now.
describe("an address no route owns", () => {
  it("says there is no page there, and offers the way home — never that the Console is unfinished", async () => {
    // MUTATION: route `*` back to the old placeholder (or any body that says "being ported") → RED.
    renderAt(await loadTable(), "/no/such/place");
    expect(await screen.findByRole("heading", { name: "No page at this address." })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to the Gatehouse" }).getAttribute("href")).toBe("/");
    expect(shellIsIntact()).toBe(true);
    const body = document.body.textContent ?? "";
    expect(body).not.toMatch(/being ported|in progress|page group/i);
  });
});
