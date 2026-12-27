// Settings → Private callback origins (design note §8, §17), rendered on the real Settings page with the REST
// client stubbed at its edge. One property per block, with the mutation that turns it red beside it. The
// origins are invented. The section shows less until asked (a-console-that-says-less, Acceptance 8): a rule
// with its state, a listed origin with Remove, and an "Add an origin" toggle that holds the text and the field.

import "../../api/test-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, RestError } from "../../api/client";
import { ToastProvider } from "../../kit";
import type { ExposureStatus } from "../../api/types";
import { SettingsPage } from "./SettingsPage";
import {
  PRIVATE_ORIGINS_ADD,
  PRIVATE_ORIGINS_OFF,
  PRIVATE_ORIGINS_ON,
  PRIVATE_ORIGINS_OWN_ABOUT,
  PRIVATE_ORIGINS_OWN_WHY,
  PRIVATE_ORIGINS_TEXT,
  PRIVATE_ORIGINS_UNREAD,
  privateOriginAdded,
  privateOriginNotRemoved,
  privateOriginRemoved,
  PRIVATE_ORIGINS_CHANGED,
  THIS_COMPUTER_CANCEL,
  THIS_COMPUTER_CONFIRM,
  thisComputerListed,
  thisComputerWords,
} from "./settings";

const OFF: ExposureStatus = { configured: null, serving: null, restartRequired: false, localEndpoint: "http://localhost:9191/mcp", publishedRoutes: [], problem: null };

function renderSettings() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <SettingsPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

/** The section, found by its rule's label. */
function section(): HTMLElement {
  const label = screen.getByText("Private callback origins");
  return label.closest("div")!.parentElement as HTMLElement;
}

const input = () => screen.getByLabelText("Origin") as HTMLInputElement;
const toggle = () => screen.getByRole("button", { name: PRIVATE_ORIGINS_ADD });

/** Open the Add an origin section, once the list has been read. */
async function openAdd() {
  fireEvent.click(await screen.findByRole("button", { name: PRIVATE_ORIGINS_ADD }));
}

beforeEach(() => {
  vi.spyOn(api, "oauthAppStatus").mockResolvedValue({ configured: false, clientId: null, confidential: true });
  vi.spyOn(api, "plaidAppStatus").mockResolvedValue({ configured: false, clientId: null, env: "sandbox" });
  vi.spyOn(api, "getExposure").mockResolvedValue(OFF);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Settings — private callback origins", () => {
  // Mutation: open the section on load (`useState(true)` for `adding`) → RED on the closed-state lines; drop
  // the text, or say it allows more than one thing → RED on the opened half.
  it("off by default: the rule says so, and what it allows and never does waits behind Add an origin", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: [] });
    renderSettings();
    expect(await screen.findByText(PRIVATE_ORIGINS_OFF)).toBeTruthy();
    // Closed on load: a toggle, no text, no field.
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(toggle().getAttribute("aria-controls")).toBeNull();
    expect(screen.queryByText(PRIVATE_ORIGINS_TEXT)).toBeNull();
    expect(screen.queryByLabelText("Origin")).toBeNull();

    await openAdd();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(PRIVATE_ORIGINS_TEXT)).toBeTruthy();
    // Fix round F8: open, the toggle names the section it opened; closed, it named nothing (above).
    // MUTATION: drop `aria-controls` or the section's `id` → RED.
    expect(document.getElementById(toggle().getAttribute("aria-controls") ?? "")?.contains(input())).toBe(true);
    expect(PRIVATE_ORIGINS_TEXT).toMatch(/Never allowed: plain http, loopback, link-local or cloud metadata\./);
    // What "its own ports" means, in a person's words: the gate listens only on loopback, which is never called.
    expect(PRIVATE_ORIGINS_OWN_WHY).toMatch(/listens only on loopback, which is never called/);
    expect(PRIVATE_ORIGINS_TEXT).not.toMatch(/\b(simply|just|seamless)\b/i);
    expect(PRIVATE_ORIGINS_TEXT).not.toMatch(/own addresses/); // this computer is allowed now, after a confirmation
    // What an origin on this computer means is folded under the text.
    const why = screen.getByRole("button", { name: `Why? ${PRIVATE_ORIGINS_OWN_ABOUT}` });
    expect(why.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(PRIVATE_ORIGINS_OWN_WHY).hidden).toBe(true);
    expect(input()).toBeTruthy();
  });

  // Mutation: hide listed origins behind the toggle too, or keep the "off" gloss when one is listed.
  it("a listed origin shows on first view with Remove, and the rule says it is on", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: ["https://a.hooks.example.com"] });
    renderSettings();
    const row = (await screen.findByText("https://a.hooks.example.com")).closest("div")!.parentElement as HTMLElement;
    expect(within(row).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(screen.getByText(PRIVATE_ORIGINS_ON)).toBeTruthy();
    expect(screen.queryByText(PRIVATE_ORIGINS_OFF)).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  // The words keep the two clauses the owner needs: that any agent with a key can then have that origin called,
  // at any path, and never to list one that leads back to Postern. MUTATION: drop either clause → RED.
  it("the words for an origin on this computer say any agent, any path, and never back to Postern", () => {
    for (const words of [thisComputerWords("https://x.example", "192.168.77.5"), PRIVATE_ORIGINS_OWN_WHY]) {
      expect(words).toMatch(/any agent with a key/i);
      expect(words).toMatch(/at any path/);
      expect(words).toMatch(/leads back to Postern/);
      for (const sentence of words.split(/(?<=\.) /)) expect(sentence.split(/\s+/).length, sentence).toBeLessThanOrEqual(14);
    }
  });

  // A name is trusted by its text: an entry listed while it was another machine is called once it is this
  // computer. The gateway marks it as the list is read. MUTATION: drop the mark, or show it on every row → RED;
  // drop "any agent with a key", "at any path" or "back to Postern" from the words → RED.
  it("a listed origin that is this computer now is marked so, with what that means; the others are not", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({
      origins: ["https://agent.hooks.example.com", "https://nas.hooks.example.com:8443"],
      thisComputer: [{ origin: "https://agent.hooks.example.com", address: "192.168.77.5" }],
    });
    renderSettings();
    const mark = await screen.findByText(thisComputerListed("192.168.77.5"));
    expect(mark.closest("div")?.textContent).toContain("https://agent.hooks.example.com");
    expect(screen.getAllByText(/^This computer/)).toHaveLength(1);
    expect(thisComputerListed("192.168.77.5")).toMatch(/any agent with a key.*at any path/i);
  });

  // Mutation: send only the new entry (replacing the list), or forget to show the saved list.
  it("Add sends the whole list with the new entry, and shows what the gateway stored", async () => {
    // The first read, then every read after the save: what the gateway stored.
    vi.spyOn(api, "privateOrigins")
      .mockResolvedValueOnce({ origins: ["https://a.hooks.example.com"] })
      .mockResolvedValue({ origins: ["https://a.hooks.example.com", "https://nas.hooks.example.com:8443"] });
    const set = vi.spyOn(api, "setPrivateOrigins").mockResolvedValue({ origins: ["https://a.hooks.example.com", "https://nas.hooks.example.com:8443"] });
    renderSettings();
    expect(await screen.findByText("https://a.hooks.example.com")).toBeTruthy();
    await openAdd();
    fireEvent.change(input(), { target: { value: "  https://NAS.hooks.example.com:8443/ " } });
    fireEvent.click(within(section()).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith(["https://a.hooks.example.com", "https://NAS.hooks.example.com:8443/"]));
    expect(await screen.findByText("https://nas.hooks.example.com:8443")).toBeTruthy();
    expect(screen.getByText(privateOriginAdded("https://nas.hooks.example.com:8443"))).toBeTruthy();
    expect(input().value).toBe("");
  });

  // A new origin that is this computer is stored only once the person confirms it (the gateway answers 409
  // until `confirmed` names it). MUTATION: send the confirmation with the first save, or store on the 409 →
  // RED; drop the words → RED; Cancel that still saves → RED.
  it("an origin on this computer: the words come first, nothing is stored until List it, and Cancel stores nothing", async () => {
    const entry = "https://agent.hooks.example.com:8443";
    vi.spyOn(api, "privateOrigins")
      .mockResolvedValueOnce({ origins: [] })
      .mockResolvedValue({ origins: [entry], thisComputer: [{ origin: entry, address: "192.168.77.5" }] });
    const set = vi.spyOn(api, "setPrivateOrigins").mockImplementation(async (origins, confirmed) => {
      if (!confirmed?.includes(entry)) {
        throw new RestError(409, "needs a confirmation", { error: "needs a confirmation", confirm: [{ origin: entry, address: "192.168.77.5" }] });
      }
      return { origins };
    });
    renderSettings();
    await screen.findByText(PRIVATE_ORIGINS_OFF);
    await openAdd();
    fireEvent.change(input(), { target: { value: entry } });
    fireEvent.click(within(section()).getByRole("button", { name: "Add" }));
    const words = thisComputerWords(entry, "192.168.77.5");
    expect(await screen.findByText(words)).toBeTruthy();
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenLastCalledWith([entry]);
    // Nothing is listed yet, and the gateway's own 409 sentence is not what the person reads.
    expect(screen.getByText(PRIVATE_ORIGINS_OFF)).toBeTruthy();
    expect(screen.queryByText("needs a confirmation")).toBeNull();
    // Cancel: nothing is sent, the words go, the field keeps the entry.
    fireEvent.click(within(section()).getByRole("button", { name: THIS_COMPUTER_CANCEL }));
    expect(screen.queryByText(words)).toBeNull();
    expect(set).toHaveBeenCalledTimes(1);
    expect(input().value).toBe(entry);
    // Ask again, then List it: the same list, now with the confirmation.
    fireEvent.click(within(section()).getByRole("button", { name: "Add" }));
    expect(await screen.findByText(words)).toBeTruthy();
    fireEvent.click(within(section()).getByRole("button", { name: THIS_COMPUTER_CONFIRM }));
    await waitFor(() => expect(set).toHaveBeenLastCalledWith([entry], [entry]));
    expect(await screen.findByText(privateOriginAdded(entry))).toBeTruthy();
    expect(screen.getByText(PRIVATE_ORIGINS_ON)).toBeTruthy();
    // The list is read again after the save, and the gateway's mark for this computer shows on the new row.
    // MUTATION: do not read the list again after a save → RED.
    expect(await screen.findByText(thisComputerListed("192.168.77.5"))).toBeTruthy();
    // The words are short: no sentence longer than 14 words (a-console-that-says-less).
    for (const sentence of words.split(/(?<=\.) /)) expect(sentence.split(/\s+/).length, sentence).toBeLessThanOrEqual(14);
    for (const sentence of PRIVATE_ORIGINS_OWN_WHY.split(/(?<=\.) /)) expect(sentence.split(/\s+/).length, sentence).toBeLessThanOrEqual(14);
  });

  // Mutation: paraphrase the gateway's refusal, or clear the field on a refusal.
  it("a refused entry shows the gateway's own sentence and keeps the list and the field", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: [] });
    const words = "https://127.0.0.1:8443 is this machine (loopback). Postern never calls one, listed or not.";
    vi.spyOn(api, "setPrivateOrigins").mockRejectedValue(new RestError(400, words, { error: words }));
    renderSettings();
    await screen.findByText(PRIVATE_ORIGINS_OFF);
    await openAdd();
    fireEvent.change(input(), { target: { value: "https://127.0.0.1:8443" } });
    fireEvent.click(within(section()).getByRole("button", { name: "Add" }));
    expect(await screen.findByText(words)).toBeTruthy();
    // Nothing was listed: the rule still says off, and the field keeps what was typed.
    expect(screen.getByText(PRIVATE_ORIGINS_OFF)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(input().value).toBe("https://127.0.0.1:8443");
  });

  // Mutation: send an empty entry to the gateway.
  it("an empty field is said here and sends nothing", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: [] });
    const set = vi.spyOn(api, "setPrivateOrigins");
    renderSettings();
    await screen.findByText(PRIVATE_ORIGINS_OFF);
    await openAdd();
    fireEvent.click(within(section()).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Enter an origin, such as https://hooks.example.com:8443.")).toBeTruthy();
    expect(set).not.toHaveBeenCalled();
  });

  // Mutation: remove the wrong entry, or remove all of them.
  it("Remove sends the list without that origin, and says calls to it stop", async () => {
    vi.spyOn(api, "privateOrigins")
      .mockResolvedValueOnce({ origins: ["https://a.hooks.example.com", "https://b.hooks.example.com"] })
      .mockResolvedValue({ origins: ["https://a.hooks.example.com"] });
    const set = vi.spyOn(api, "setPrivateOrigins").mockResolvedValue({ origins: ["https://a.hooks.example.com"] });
    renderSettings();
    const row = (await screen.findByText("https://b.hooks.example.com")).closest("div")!.parentElement as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith(["https://a.hooks.example.com"]));
    expect(await screen.findByText(privateOriginRemoved("https://b.hooks.example.com"))).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("https://b.hooks.example.com")).toBeNull());
    expect(screen.getByText("https://a.hooks.example.com")).toBeTruthy();
  });

  // Fix round S1: a refused Remove put its error where only the open Add section draws it, so with the
  // section closed the person was told nothing, while the origin stayed listed and callable.
  // MUTATION: route the Remove's failure back to the Add section's field error → RED.
  it("a Remove the gateway refuses says so with the Add section closed: still listed, may still be called", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: ["https://a.hooks.example.com"] });
    const set = vi.spyOn(api, "setPrivateOrigins").mockRejectedValue(new RestError(500, "the store did not answer", null));
    renderSettings();
    const remove = await screen.findByRole("button", { name: "Remove" });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(remove);
    await waitFor(() => expect(set).toHaveBeenCalledWith([]));
    const said = await screen.findByText((_, el) => el?.textContent === `${privateOriginNotRemoved("https://a.hooks.example.com")} the store did not answer`);
    expect(said).toBeTruthy();
    expect(screen.getByText("https://a.hooks.example.com")).toBeTruthy();
    expect(screen.getByText(PRIVATE_ORIGINS_ON)).toBeTruthy();
    // The Add section stays closed, and no success toast was shown.
    expect(screen.queryByLabelText("Origin")).toBeNull();
    expect(screen.queryByText(privateOriginRemoved("https://a.hooks.example.com"))).toBeNull();
  });

  // Two windows: this one's list is stale, so its Remove sends an origin the gateway now asks about. The Remove
  // must say so where the person looks, with the Add section closed, and show the list again; it must never ask
  // about an origin the person did not touch. MUTATION: route a Remove's 409 into the question → RED.
  it("a Remove answered with a question says the list changed, with Add closed, and reads the list again", async () => {
    const read = vi
      .spyOn(api, "privateOrigins")
      .mockResolvedValueOnce({ origins: ["https://a.hooks.example.com", "https://b.hooks.example.com"] })
      .mockResolvedValue({ origins: ["https://b.hooks.example.com"] });
    vi.spyOn(api, "setPrivateOrigins").mockRejectedValue(
      new RestError(409, "needs a confirmation", { error: "needs a confirmation", confirm: [{ origin: "https://a.hooks.example.com", address: "192.168.77.5" }] }),
    );
    renderSettings();
    const row = (await screen.findByText("https://b.hooks.example.com")).closest("div")!.parentElement as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
    const said = await screen.findByText((_, el) => el?.textContent === `${privateOriginNotRemoved("https://b.hooks.example.com")} ${PRIVATE_ORIGINS_CHANGED}`);
    expect(said).toBeTruthy();
    expect(screen.queryByLabelText("Origin")).toBeNull(); // Add stays closed
    expect(screen.queryByRole("button", { name: THIS_COMPUTER_CONFIRM })).toBeNull(); // and nothing asks
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });

  // Mutation: draw the "off" gloss when the read failed (that would claim the list is empty), or draw the
  // toggle (that would let an origin be added blind).
  it("a list that could not be read is said, and nothing can be added blind", async () => {
    vi.spyOn(api, "privateOrigins").mockRejectedValue(new Error("Failed to fetch"));
    renderSettings();
    expect(await screen.findByText(PRIVATE_ORIGINS_UNREAD)).toBeTruthy();
    expect(screen.queryByText(PRIVATE_ORIGINS_OFF)).toBeNull();
    expect(screen.queryByRole("button", { name: PRIVATE_ORIGINS_ADD })).toBeNull();
    expect(screen.queryByLabelText("Origin")).toBeNull();
  });
});
