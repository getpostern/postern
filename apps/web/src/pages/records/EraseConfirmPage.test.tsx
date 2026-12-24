// Erase confirm, rendered (#74 + the #17 data-loss lesson). Proves: destruction goes through the
// typed ConfirmBar (never a browser dialog); the seal button is inert until "ERASE" is typed; a
// scope with a target cannot be confirmed until the target is chosen; and the wire body carries the
// right scope + the fat-finger token. Export-first is a real call, and the seal waits for it to WORK:
// the erase unlocks only once the export request succeeded and the browser was handed the file.

import "../../api/test-dom";
import { act, render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { ToastProvider } from "../../kit";
import { EXPORT_TOO_SLOW, EXPORT_WAIT_MS } from "../../kit/ConfirmBar";
import type { ConnectorStatus } from "../../api/types";
import { EraseConfirmPage } from "./EraseConfirmPage";
import { downloadExport } from "./download";
import { ERASE_NO_UNDO, ERASE_PLAID_ALL, ERASE_PLAID_ONE, ERASE_REMOVED_ALL, ERASE_REMOVED_ONE } from "./erase";

const conn: ConnectorStatus = {
  connectionId: "conn_abcdef12",
  provider: "simplefin",
  sector: "finance",
  status: "active",
  last_synced_at: null,
  last_error: null,
  last_error_at: null,
  policy_mode: "poll",
  next_sync_at: null,
  scopes: [],
  credential: { status: "active", expires_at: null },
  credentialId: "cred_fixture",
  webhook_secret_set_at: null,
  sync_window_days: null,
  sync_interval_sec: null,
  min_interval_sec: null,
  default_interval_sec: null,
  cached_count: 10,
};

function renderErase() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/settings/erase"]}>
          <EraseConfirmPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(api, "listConnectors").mockResolvedValue([conn]);
  // downloadExport reaches for URL.createObjectURL — stub it so the path completes under jsdom.
  Object.defineProperty(URL, "createObjectURL", { value: () => "blob:x", configurable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: () => undefined, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("#74 — scope selection and the typed guard", () => {
  it("default (connection) scope withholds the confirm until a connection is chosen", async () => {
    renderErase();
    expect(await screen.findByText("Choose a connection to continue.")).toBeTruthy();
    // No ConfirmBar verb yet.
    expect(screen.queryByRole("button", { name: /^Erase/ })).toBeNull();

    fireEvent.change(await screen.findByLabelText("Which connection to erase"), {
      target: { value: "conn_abcdef12" },
    });
    expect(await screen.findByRole("button", { name: "Erase this connection" })).toBeTruthy();
  });

  // MUTATION: send the typed word ("ERASE") as the wire token again → RED: the server answers it with a 400.
  it("erase-everything: the seal is inert until export IS taken AND ERASE is typed, then sends the right body", async () => {
    const erase = vi.spyOn(api, "erase").mockResolvedValue({ scope: "all", deleted: {}, total: 0, plaid: [] });
    vi.spyOn(api, "exportBundle").mockResolvedValue({ ok: true });
    renderErase();

    fireEvent.click(await screen.findByText("Everything"));
    const btn = (await screen.findByRole("button", { name: "Erase everything" })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true); // both guards open

    // Typing the token alone is NOT enough — export-first is enforced (#17).
    fireEvent.change(screen.getByLabelText("Type ERASE to confirm"), { target: { value: "ERASE" } });
    expect(btn.disabled).toBe(true);

    // Take the export → the last guard clears, once the export has worked.
    fireEvent.click(screen.getByRole("button", { name: /Export/ }));
    await waitFor(() => expect(btn.disabled).toBe(false));

    fireEvent.click(btn);
    await waitFor(() =>
      expect(erase).toHaveBeenCalledWith({ scope: "all", confirm: "ERASE-ALL" }),
    );
  });

  it("a wrong token keeps the button disabled (typed guard is exact)", async () => {
    renderErase();
    fireEvent.click(await screen.findByText("Everything"));
    const btn = (await screen.findByRole("button", { name: "Erase everything" })) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("Type ERASE to confirm"), { target: { value: "erase" } });
    expect(btn.disabled).toBe(true);
  });
});

// ── #134 fix round (F5): an ARMED seal must not survive a retarget ────────────
//
// One ConfirmBar slot serves every scope and requireTyped is the constant "ERASE" — so unkeyed,
// arming the seal for one connection and then clicking the "Everything" scope card yielded an
// ARMED erase-everything with no re-confirmation (the adversarial reviewer's demonstrated worst
// case). The bar is keyed by the erase target, so any retarget is a remount: typed box cleared,
// export gate re-closed.
describe("retargeting the erase disarms the seal (#134/F5)", () => {
  it("armed for connection A + click Everything → disarmed, typed box cleared, export re-required", async () => {
    // MUTATION: drop the `key` off the ConfirmBar in EraseConfirmPage.tsx → every assertion after
    // the retarget goes red (the armed state survives into erase-everything).
    vi.spyOn(api, "exportBundle").mockResolvedValue({ ok: true });
    renderErase();

    // Arm the seal for ONE connection: pick it, export, type the exact token.
    fireEvent.change(await screen.findByLabelText("Which connection to erase"), {
      target: { value: "conn_abcdef12" },
    });
    const sealA = (await screen.findByRole("button", { name: "Erase this connection" })) as HTMLButtonElement;
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    fireEvent.change(screen.getByLabelText("Type ERASE to confirm"), { target: { value: "ERASE" } });
    await waitFor(() => expect(sealA.disabled).toBe(false)); // fully armed

    // Retarget to Everything — the scariest scope must re-earn BOTH guards.
    fireEvent.click(screen.getByText("Everything"));
    const sealAll = (await screen.findByRole("button", { name: "Erase everything" })) as HTMLButtonElement;
    expect(sealAll.disabled).toBe(true);
    expect((screen.getByLabelText("Type ERASE to confirm") as HTMLInputElement).value).toBe("");
    // The export gate re-closed too: typing the token alone must not arm erase-everything.
    fireEvent.change(screen.getByLabelText("Type ERASE to confirm"), { target: { value: "ERASE" } });
    expect(sealAll.disabled).toBe(true);
  });
});

describe("the #17 lesson is unmissable, and export-first is a real call", () => {
  it("says 'no undo' once in the consequence, 'no import' at the export, and the export calls the route", async () => {
    const exp = vi.spyOn(api, "exportBundle").mockResolvedValue({ ok: true });
    renderErase();
    fireEvent.click(await screen.findByText("Everything"));
    // Each fact once on the screen, where it changes the decision: the consequence carries "no undo",
    // the export gate carries "no import".
    expect(document.body.textContent?.split(ERASE_NO_UNDO)).toHaveLength(2);
    expect(screen.getByText(/There is no import\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    await waitFor(() => expect(exp).toHaveBeenCalled());
  });
});

// ── The export seal (a-console-that-says-less, false statement 12) ───────────────────────────────
//
// The bar used to unlock the erase the moment Export was clicked, before the download had done
// anything; a failed export showed only a passing toast beside an armed seal. The page now hands the
// bar the download's promise.
// MUTATION (the first two cells): restore the old caller — `onExport: () => { void
// downloadExport().then(…) }`, which returns nothing — and the bar falls back to unlocking at once:
// both go RED. The last two cells name their own mutations.
describe("the export seal unlocks only once the export has worked", () => {
  async function armEverything() {
    renderErase();
    fireEvent.click(await screen.findByText("Everything"));
    const seal = (await screen.findByRole("button", { name: "Erase everything" })) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("Type ERASE to confirm"), { target: { value: "ERASE" } });
    return seal;
  }

  it("a failing export says so in the bar and leaves the seal locked", async () => {
    vi.spyOn(api, "exportBundle").mockRejectedValue(new Error("The gate answered 500."));
    const erase = vi.spyOn(api, "erase").mockResolvedValue({ scope: "all", deleted: {}, total: 0, plaid: [] });
    const seal = await armEverything();

    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    expect(await screen.findByText(/The export failed\. Try again\./)).toBeTruthy();
    // The failure's own words, in the bar — not a toast that fades.
    expect(screen.getByText("The gate answered 500.")).toBeTruthy();
    expect(seal.disabled).toBe(true);
    fireEvent.click(seal);
    expect(erase).not.toHaveBeenCalled();
    // No "Exported." and no check line: nothing was handed over.
    expect(screen.queryByText(/^Exported\./)).toBeNull();
    expect(screen.queryByText(/Check that the file arrived/)).toBeNull();
  });

  it("while the export runs the seal stays locked; it unlocks when the file is handed over", async () => {
    let finish: (v: unknown) => void = () => undefined;
    vi.spyOn(api, "exportBundle").mockReturnValue(new Promise((r) => (finish = r)));
    const seal = await armEverything();

    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    expect(await screen.findByRole("button", { name: "Exporting…" })).toBeTruthy();
    expect(seal.disabled).toBe(true);

    finish({ ok: true });
    await waitFor(() => expect(seal.disabled).toBe(false));
    expect(screen.getByText(/^Exported\./)).toBeTruthy();
  });

  // Fix round F4. MUTATION: in EraseConfirmPage.tsx call `downloadExport()` without the signal →
  // RED on the `aborted` line: the request runs on after the bar gave up, and its file would arrive
  // after the page said the export failed.
  it("an export that never answers ends failed after the bound, stops the request, keeps the seal", async () => {
    const exp = vi.spyOn(api, "exportBundle").mockReturnValue(new Promise(() => undefined));
    const erase = vi.spyOn(api, "erase").mockResolvedValue({ scope: "all", deleted: {}, total: 0, plaid: [] });
    const seal = await armEverything();
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("button", { name: "Export first" }));
      act(() => {
        vi.advanceTimersByTime(EXPORT_WAIT_MS);
      });
      expect(screen.getByText(/The export failed\. Try again\./)).toBeTruthy();
      expect(screen.getByText(EXPORT_TOO_SLOW)).toBeTruthy();
      expect((exp.mock.calls[0][0] as AbortSignal | undefined)?.aborted).toBe(true);
      expect(seal.disabled).toBe(true);
      fireEvent.click(seal);
      expect(erase).not.toHaveBeenCalled();
      expect((screen.getByRole("button", { name: "Export first" }) as HTMLButtonElement).disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // MUTATION: drop the `signal?.aborted` check in download.ts → RED: a bundle that lands after the
  // bar gave up is still handed to the browser.
  it("a bundle that lands after the wait was ended is not handed to the browser", async () => {
    const stop = new AbortController();
    vi.spyOn(api, "exportBundle").mockImplementation(async () => {
      stop.abort();
      return { ok: true };
    });
    const made = vi.fn(() => "blob:x");
    Object.defineProperty(URL, "createObjectURL", { value: made, configurable: true });
    await expect(downloadExport(stop.signal)).rejects.toThrow();
    expect(made).not.toHaveBeenCalled();
  });

  // What no code can see: whether the browser saved the file. The page says so once the bar says
  // "Exported.", and the line goes with the bar on a retarget.
  // MUTATION: render the check line unconditionally → RED on the first assertion; drop it → RED on
  // the second.
  it("after the export the page asks the person to check the file arrived, and a retarget clears it", async () => {
    vi.spyOn(api, "exportBundle").mockResolvedValue({ ok: true });
    const seal = await armEverything();
    expect(screen.queryByText(/Check that the file arrived/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    await waitFor(() => expect(seal.disabled).toBe(false));
    expect(screen.getByText(/Check that the file arrived before you erase\./)).toBeTruthy();
    // The reason folds under the line, closed until the person opens it.
    const why = screen.getByRole("button", { name: "Why? checking the file" });
    expect(why.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(screen.getByText("A sector"));
    expect(screen.queryByText(/Check that the file arrived/)).toBeNull();
  });

  // MUTATION: put `toast.show({ message: "Export downloaded." … })` back in the page → RED.
  it("the bar reports the export; no toast says it a second time", async () => {
    vi.spyOn(api, "exportBundle").mockResolvedValue({ ok: true });
    const seal = await armEverything();
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    await waitFor(() => expect(seal.disabled).toBe(false));
    expect(screen.queryByText(/Export downloaded/)).toBeNull();
  });
});

// ── What an erase says about a Plaid bank (false statement 13) ───────────────────────────────────
describe("the erase names what happens to a Plaid bank, for the scope chosen", () => {
  const bank: ConnectorStatus = { ...conn, connectionId: "conn_plaid0001", provider: "plaid" };

  // MUTATION: call `eraseConsequence(scope, labels)` without the reach in the page → RED: the bank is
  // then told it stays connected and its next sync reads it again.
  it("a Plaid bank is told Postern asks Plaid to unlink it, never that it stays connected", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([conn, bank]);
    renderErase();
    fireEvent.change(await screen.findByLabelText("Which connection to erase"), {
      target: { value: "conn_plaid0001" },
    });
    await screen.findByRole("button", { name: "Erase this connection" });
    const body = document.body.textContent ?? "";
    expect(body).toContain(ERASE_PLAID_ONE);
    expect(body).not.toMatch(/stays connected/);
  });

  it("everything, with a bank on the gate, says every Plaid bank is asked; without one, nothing", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([conn, bank]);
    renderErase();
    await screen.findByLabelText("Which connection to erase");
    fireEvent.click(screen.getByText("Everything"));
    await screen.findByRole("button", { name: "Erase everything" });
    expect(document.body.textContent ?? "").toContain(ERASE_PLAID_ALL);
    cleanup();

    vi.mocked(api.listConnectors).mockResolvedValue([conn]);
    renderErase();
    await screen.findByLabelText("Which connection to erase");
    fireEvent.click(screen.getByText("Everything"));
    await screen.findByRole("button", { name: "Erase everything" });
    expect(document.body.textContent ?? "").not.toMatch(/Plaid/);
  });
});

// ── One name per thing (fix round F6) ─────────────────────────────────────────────────────────────
// The picker said "Gmail" while the connect screens said "Google". It names each connection as Sources
// does, and the two Google ways stay apart. MUTATION: put `gmail: "Gmail"` back in api/format.ts → RED.
describe("the erase picker names a Google connection as Sources does", () => {
  it("Google (app password) and Google (sign-in), never Gmail", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([
      { ...conn, connectionId: "conn_gmail001", provider: "gmail", sector: "calendar" },
      { ...conn, connectionId: "conn_google01", provider: "google", sector: "calendar" },
    ]);
    renderErase();
    const picker = (await screen.findByLabelText("Which connection to erase")) as HTMLSelectElement;
    const labels = [...picker.options].map((o) => o.textContent);
    expect(labels).toContain("Google (app password) — Calendar · conn_gma");
    expect(labels).toContain("Google (sign-in) — Calendar · conn_goo");
    expect(picker.textContent).not.toMatch(/Gmail/);
  });
});

// ── A removed connection (fix round F1) ──────────────────────────────────────────────────────────
//
// The picker lists revoked connections (their rows stay until erased). A revoke nulls the
// credential's secrets, so nothing syncs it again and the server has no token to send Plaid. The
// page used to tell such a bank that Postern asks Plaid to unlink it, and any other removed source
// that it stays connected and its next sync reads it again.
describe("the erase tells a removed connection only what is true for it", () => {
  const goneBank: ConnectorStatus = { ...conn, connectionId: "conn_gone0001", provider: "plaid", status: "revoked" };

  // MUTATION: in erase.ts drop the `isRemoved` line from `kindOf` → RED: the removed bank is told
  // Postern asks Plaid to unlink it.
  it("one removed bank: nothing reads it again, and Plaid is not asked", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([conn, goneBank]);
    renderErase();
    fireEvent.change(await screen.findByLabelText("Which connection to erase"), {
      target: { value: "conn_gone0001" },
    });
    await screen.findByRole("button", { name: "Erase this connection" });
    const body = document.body.textContent ?? "";
    expect(body).toContain(ERASE_REMOVED_ONE);
    expect(body).not.toMatch(/asks Plaid|stays connected|next sync/);
  });

  // after-an-erase-a-bank-is-told-truly.md: a bank whose link is already gone is not asked again.
  // MUTATION: drop the `link_gone` half of `isRemoved` → RED: the page promises an unlink it will not ask for.
  it("one bank whose link is already gone: Plaid is not promised to be asked", async () => {
    const linkGone: ConnectorStatus = {
      ...conn, connectionId: "conn_lgone001", provider: "plaid", status: "active",
      freshness: { state: "error", last_heard_at: null, next_expected_at: null, stream_state: null, alarm: true,
        error: { message: "gone", since: null, retrying: false, needs_person: true, link_gone: true } },
    };
    vi.mocked(api.listConnectors).mockResolvedValue([conn, linkGone]);
    renderErase();
    fireEvent.change(await screen.findByLabelText("Which connection to erase"), { target: { value: "conn_lgone001" } });
    await screen.findByRole("button", { name: "Erase this connection" });
    const body = document.body.textContent ?? "";
    expect(body).toContain(ERASE_REMOVED_ONE);
    expect(body).not.toMatch(/asks Plaid/);
  });

  it("everything, with only a removed bank: no Plaid sentence, and the removed one is named", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([conn, goneBank]);
    renderErase();
    await screen.findByLabelText("Which connection to erase");
    fireEvent.click(screen.getByText("Everything"));
    await screen.findByRole("button", { name: "Erase everything" });
    const body = document.body.textContent ?? "";
    expect(body).not.toContain(ERASE_PLAID_ALL);
    expect(body).toContain(ERASE_REMOVED_ALL);
  });
});

// ── After the act: what Plaid answered, bank by bank (after-an-erase-a-bank-is-told-truly.md, 3 and 6) ──
describe("after an erase that reached Plaid banks, each bank is told whether it was unlinked", () => {
  const A = "11111111-aaaa-4bbb-8ccc-000000000001";
  const B = "22222222-aaaa-4bbb-8ccc-000000000002";
  const banks: ConnectorStatus[] = [
    { ...conn, connectionId: A, provider: "plaid" },
    { ...conn, connectionId: B, provider: "plaid" },
  ];

  async function eraseEverything() {
    vi.spyOn(api, "exportBundle").mockResolvedValue({ ok: true });
    vi.mocked(api.listConnectors).mockResolvedValue(banks);
    renderErase();
    await screen.findByLabelText("Which connection to erase");
    fireEvent.click(screen.getByText("Everything"));
    const seal = (await screen.findByRole("button", { name: "Erase everything" })) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("Type ERASE to confirm"), { target: { value: "ERASE" } });
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    await waitFor(() => expect(seal.disabled).toBe(false));
    fireEvent.click(seal);
  }

  // MUTATION: the page keeps its old `toast("Erased.") + navigate` for every answer → RED: the outcome of
  // each bank, and the warning of the one still linked, are never shown.
  it("one unlinked, one not: both named, the warning in plain view, and Try again asks Plaid again for that bank", async () => {
    const erase = vi
      .spyOn(api, "erase")
      .mockResolvedValueOnce({
        scope: "all",
        deleted: { finance_transactions: 12 },
        total: 12,
        plaid: [
          { connectionId: A, institution: "Example Bank", unlinked: true },
          { connectionId: B, institution: "Sample Credit Union", unlinked: false },
        ],
      })
      .mockResolvedValueOnce({
        scope: "connection",
        deleted: {},
        total: 0,
        plaid: [{ connectionId: B, institution: null, unlinked: true }],
      });
    await eraseEverything();

    expect(await screen.findByText("Erased. 12 cached rows are gone.")).toBeTruthy();
    expect(screen.getByText("Example Bank: unlinked at Plaid.")).toBeTruthy();
    expect(screen.getByText("Sample Credit Union: Plaid did not confirm the unlink.")).toBeTruthy();
    // The cost of a live link protects the person: it is on the page, not behind the fold.
    const warn = screen.getByText(/It may still be linked and billed\./);
    expect(warn.closest("[hidden]")).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Try again/ })).toHaveLength(1);

    // MUTATION: Try again sends the typed word, or another scope → RED.
    fireEvent.click(screen.getByRole("button", { name: "Try again: Sample Credit Union" }));
    await waitFor(() => expect(erase).toHaveBeenLastCalledWith({ scope: "connection", confirm: B, connectionId: B }));
    // The bank's line follows the new answer, and keeps its name: the retry's answer has none, the rows are gone.
    // MUTATION: replace the whole outcome with the retry's (review S1) → the name is lost → RED.
    expect(await screen.findByText("Sample Credit Union: unlinked at Plaid.")).toBeTruthy();
    expect(screen.queryByText(/It may still be linked and billed\./)).toBeNull();
  });

  // Review N3. MUTATION: put role="status" back on the panel around the buttons → RED.
  it("the live regions hold the outcome's words only, never a control", async () => {
    vi.spyOn(api, "erase").mockResolvedValue({
      scope: "all", deleted: {}, total: 2,
      plaid: [{ connectionId: B, institution: "Sample Credit Union", unlinked: false }],
    });
    await eraseEverything();
    await screen.findByText("Sample Credit Union: Plaid did not confirm the unlink.");
    const regions = screen.getAllByRole("status").filter((r) => /Erased|Plaid/.test(r.textContent ?? ""));
    expect(regions.length).toBeGreaterThan(0);
    for (const r of regions) expect(r.querySelector("button, a")).toBeNull();
  });

  // Review N4. MUTATION: give a paused bank the "next sync" line → RED: nothing syncs it until it is resumed.
  it("a paused bank still linked is told it fills again once resumed, not at its next sync", async () => {
    vi.spyOn(api, "exportBundle").mockResolvedValue({ ok: true });
    vi.mocked(api.listConnectors).mockResolvedValue([banks[0], { ...banks[1], status: "paused" }]);
    vi.spyOn(api, "erase").mockResolvedValue({
      scope: "all", deleted: {}, total: 2,
      plaid: [{ connectionId: B, institution: "Sample Credit Union", unlinked: false }],
    });
    renderErase();
    await screen.findByLabelText("Which connection to erase");
    fireEvent.click(screen.getByText("Everything"));
    const seal = (await screen.findByRole("button", { name: "Erase everything" })) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("Type ERASE to confirm"), { target: { value: "ERASE" } });
    fireEvent.click(screen.getByRole("button", { name: "Export first" }));
    await waitFor(() => expect(seal.disabled).toBe(false));
    fireEvent.click(seal);
    expect(await screen.findByText(/If so, it fills again once you resume it\./)).toBeTruthy();
    expect(screen.queryByText(/fills again at its next sync/)).toBeNull();
  });

  it("an erase that reached no Plaid bank leaves as before, with no bank line", async () => {
    vi.spyOn(api, "erase").mockResolvedValue({ scope: "all", deleted: {}, total: 3, plaid: [] });
    await eraseEverything();
    expect(await screen.findByText("Erased.")).toBeTruthy();
    expect(screen.queryByText(/at Plaid\.|did not confirm/)).toBeNull();
  });
});
