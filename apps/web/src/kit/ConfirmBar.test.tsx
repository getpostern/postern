// ConfirmBar gates the destructive seal (#70, #74) — the two guards are REAL, not decorative:
// with requireTyped the token must match, and with exportFirst the export must be TAKEN first
// (build-notes §4 "export-first is enforced"; the #17 data-loss lesson). Both must clear together.

import "../api/test-dom"; // jsdom global before React/testing-library load
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmBar, EXPORT_TOO_SLOW, EXPORT_WAIT_MS } from "./ConfirmBar";

afterEach(cleanup);

const seal = () => screen.getByRole("button", { name: /^(Erase everything|Working…)$/ });

describe("ConfirmBar — the destructive gate", () => {
  it("export-first is ENFORCED: the seal stays disabled until the export is taken", () => {
    const onExport = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmBar
        verb="Erase everything"
        consequence="All cached data goes."
        exportFirst={{ label: "Export everything", onExport }}
        onConfirm={onConfirm}
        onCancel={() => {}}
      />,
    );
    // Before export: disabled, and clicking does nothing.
    expect((seal() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(seal());
    expect(onConfirm).not.toHaveBeenCalled();

    // Take the export → the gate clears and the seal enables.
    fireEvent.click(screen.getByRole("button", { name: "Export everything" }));
    expect(onExport).toHaveBeenCalledTimes(1);
    expect((seal() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(seal());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("both guards compose: exportFirst AND requireTyped must clear before the seal enables", () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmBar
        verb="Erase everything"
        consequence="All cached data goes."
        requireTyped="ERASE"
        exportFirst={{ label: "Export everything", onExport: () => {} }}
        onConfirm={onConfirm}
        onCancel={() => {}}
      />,
    );
    // Type the token but don't export yet → still gated.
    fireEvent.change(screen.getByPlaceholderText("ERASE"), { target: { value: "ERASE" } });
    expect((seal() as HTMLButtonElement).disabled).toBe(true);
    // Export → both guards clear.
    fireEvent.click(screen.getByRole("button", { name: "Export everything" }));
    expect((seal() as HTMLButtonElement).disabled).toBe(false);
  });

  it("a wrong typed token keeps the seal disabled even after export", () => {
    render(
      <ConfirmBar
        verb="Erase everything"
        consequence="All cached data goes."
        requireTyped="ERASE"
        exportFirst={{ label: "Export everything", onExport: () => {} }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export everything" }));
    fireEvent.change(screen.getByPlaceholderText("ERASE"), { target: { value: "erase" } }); // wrong case
    expect((seal() as HTMLButtonElement).disabled).toBe(true);
  });
});

// ── "Exported." only once the export has worked (a-console-that-says-less.md, false statement 12) ──
//
// The bar used to flip to "Exported." and unlock the seal the moment Export was clicked — before the
// download had done anything — and a failed export showed only a toast beside an armed erase. The
// caller now hands the bar its promise, and the bar says and gates on what the promise says.

/** A promise the test settles by hand, so each cell can look at the bar while the export runs. */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ConfirmBar — the export seal tells the truth", () => {
  it("says 'Exported.' and unlocks the seal only when the export's promise resolves", async () => {
    // MUTATION: in ConfirmBar.tsx set `{ kind: "done" }` at once on click instead of `running` → the
    // "while it runs" assertions go RED (the old behaviour: success claimed before the download).
    const d = deferred();
    const onExport = vi.fn(() => d.promise);
    render(
      <ConfirmBar
        verb="Erase everything"
        consequence="All cached data goes."
        exportFirst={{ label: "Export first", onExport }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));

    // While it runs: no success claimed, the seal locked, and the export cannot be fired twice.
    expect(document.body.textContent).not.toMatch(/Exported\./);
    expect((seal() as HTMLButtonElement).disabled).toBe(true);
    const running = screen.getByRole("button", { name: "Exporting…" }) as HTMLButtonElement;
    expect(running.disabled).toBe(true);
    fireEvent.click(running);
    expect(onExport).toHaveBeenCalledTimes(1);

    await act(async () => {
      d.resolve();
      await d.promise;
    });
    expect(screen.getByText("Exported. Keep the file safe; it is the only copy.")).toBeTruthy();
    expect((seal() as HTMLButtonElement).disabled).toBe(false);
  });

  it("a failed export keeps the seal locked, says so with its own reason, and can be retried", async () => {
    // MUTATION: treat a rejection like a success (`() => setExportState({ kind: "done" })` in the
    // rejection arm) → RED: the seal unlocks over a download that never happened.
    const first = deferred();
    const second = deferred();
    const onExport = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(
      <ConfirmBar
        verb="Erase everything"
        consequence="All cached data goes."
        exportFirst={{ label: "Export first", onExport }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    await act(async () => {
      first.reject(new Error("the gateway did not answer"));
      await first.promise.catch(() => {});
    });
    expect(screen.getByText("The export failed. Try again.")).toBeTruthy();
    expect(screen.getByText("the gateway did not answer")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Exported\./);
    expect((seal() as HTMLButtonElement).disabled).toBe(true);

    // The same control tries again, and a good second export opens the gate.
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    expect(onExport).toHaveBeenCalledTimes(2);
    expect((seal() as HTMLButtonElement).disabled).toBe(false);
  });

  it("a caller that returns no promise keeps the old gate, but is never told 'Exported.'", () => {
    // The present erase caller returns nothing (it fires its download and toasts on its own). The bar
    // cannot see that download, so it says only that the export started.
    // MUTATION: map the `started` state's line back to "Exported. …" → RED.
    render(
      <ConfirmBar
        verb="Erase everything"
        consequence="All cached data goes."
        exportFirst={{ label: "Export first", onExport: () => {} }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    expect(screen.getByText("Export started. Continue only once the file has arrived.")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Exported\./);
    expect((seal() as HTMLButtonElement).disabled).toBe(false);
  });

  it("an export that throws before it starts is a failure, not a success", () => {
    // MUTATION: drop the try/catch around `exportFirst.onExport()` → the throw escapes the click
    // handler and the bar never says it failed → RED.
    render(
      <ConfirmBar
        verb="Erase everything"
        consequence="All cached data goes."
        exportFirst={{
          label: "Export first",
          onExport: () => {
            throw new Error("no download in this browser");
          },
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    expect(screen.getByText("The export failed. Try again.")).toBeTruthy();
    expect((seal() as HTMLButtonElement).disabled).toBe(true);
  });
});

// ── An export that never settles (fix round F4) ─────────────────────────────────────────────────
//
// A request has no time limit of its own. An export that never answered left the button on
// "Exporting…" and the erase locked, with nothing the person could do. The bar now bounds the wait,
// ends the request, says the export failed, and offers it again — and never unlocks the seal on a
// late answer from the attempt it gave up on.
describe("ConfirmBar — an export that never settles ends in the failed state", () => {
  afterEach(() => vi.useRealTimers());

  function renderStuck() {
    const stuck = deferred();
    const signals: AbortSignal[] = [];
    const onExport = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return stuck.promise;
    });
    render(
      <ConfirmBar
        verb="Erase everything"
        consequence="All cached data goes."
        exportFirst={{ label: "Export first", onExport }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    return { stuck, signals, onExport };
  }

  // MUTATION: delete the `setTimeout` that bounds the wait in `takeExport` → RED: the bar says
  // "Exporting…" for ever and the person has no way forward.
  it("after the bound: failed, with the reason, the request ended, and the button offered again", () => {
    vi.useFakeTimers();
    const { signals, onExport } = renderStuck();
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));

    act(() => {
      vi.advanceTimersByTime(EXPORT_WAIT_MS - 1);
    });
    expect(screen.getByRole("button", { name: "Exporting…" })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByText("The export failed. Try again.")).toBeTruthy();
    expect(screen.getByText(EXPORT_TOO_SLOW)).toBeTruthy();
    expect((seal() as HTMLButtonElement).disabled).toBe(true);
    // MUTATION: drop `a.stop.abort()` from `endAttempt` → RED: the request keeps running.
    expect(signals[0].aborted).toBe(true);

    const again = screen.getByRole("button", { name: "Export first" }) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    fireEvent.click(again);
    expect(onExport).toHaveBeenCalledTimes(2);
    expect(signals[1].aborted).toBe(false);
  });

  // MUTATION: drop the `attempt.current !== mine` guard in `settle` → RED: the late answer unlocks.
  it("a late answer from the attempt it gave up on never unlocks the seal", async () => {
    vi.useFakeTimers();
    const { stuck } = renderStuck();
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    act(() => {
      vi.advanceTimersByTime(EXPORT_WAIT_MS);
    });
    await act(async () => {
      stuck.resolve();
      await stuck.promise;
    });
    expect(document.body.textContent).not.toMatch(/Exported\./);
    expect(screen.getByText("The export failed. Try again.")).toBeTruthy();
    expect((seal() as HTMLButtonElement).disabled).toBe(true);
  });

  // MUTATION: drop the unmount effect (`useEffect(() => endAttempt, [])`) → RED.
  it("the bar going away ends the request it was waiting for", () => {
    const { signals } = renderStuck();
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    cleanup();
    expect(signals[0].aborted).toBe(true);
  });
});

// ── #134: revealing the bar brings it into view ─────────────────────────────────────────────────
//
// Every ConfirmBar mounts in response to an operator act, and several hosts render it as the LAST
// child of a long page — below the fold on a multi-source gateway, the operator clicked Remove and
// saw nothing happen (live, 2026-07-30). The fix lives HERE so both reveal sites (SourcesPage
// remove, ConnectionDetail disconnect/revoke) and every future host inherit it.
describe("ConfirmBar — reveal brings it into view (#134)", () => {
  /** Spy `scrollIntoView` on Element.prototype for the duration of `body` — the SourcesPage #112
   *  pattern: jsdom has no layout, so the method does not exist there; stubbing lets the test
   *  assert the CALL (the bar asked to be seen) without a scroll position jsdom cannot have. */
  function withScrollSpy<T>(body: (calls: Element[]) => T): T {
    const calls: Element[] = [];
    const proto = window.Element.prototype as unknown as { scrollIntoView?: () => void };
    const had = "scrollIntoView" in proto;
    proto.scrollIntoView = function spy(this: Element): void {
      calls.push(this);
    };
    try {
      return body(calls);
    } finally {
      if (!had) delete proto.scrollIntoView;
    }
  }

  it("scrolls itself into view on mount — ONCE, not on every re-render", () => {
    // MUTATION: delete the mount effect in ConfirmBar.tsx → zero calls, red. Move it to run on
    // every render (drop the empty deps) → two-plus calls after typing, red.
    withScrollSpy((calls) => {
      render(
        <ConfirmBar
          verb="Remove it"
          consequence="It goes."
          requireTyped="REMOVE"
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      );
      expect(calls).toHaveLength(1);
      // …and the element that asked is the bar itself (it contains the typed-confirm affordance).
      expect(calls[0].textContent).toContain("Type REMOVE to confirm");
      // A re-render (typing the token) must never yank the viewport again.
      fireEvent.change(screen.getByPlaceholderText("REMOVE"), { target: { value: "REM" } });
      expect(calls).toHaveLength(1);
    });
  });

  it("mounts safely where scrollIntoView does not exist (bare jsdom — the guard itself)", () => {
    // No spy installed: jsdom's Element has no scrollIntoView, so this render IS the guard's test.
    render(<ConfirmBar verb="Remove it" consequence="It goes." onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.getByRole("button", { name: "Remove it" })).toBeTruthy();
  });
});
