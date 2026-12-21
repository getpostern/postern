// Settings → Private callback origins (design note §8, §17), rendered on the real Settings page with the REST
// client stubbed at its edge. One property per block, with the mutation that turns it red beside it. The
// origins are invented.

import "../../api/test-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, RestError } from "../../api/client";
import { ToastProvider } from "../../kit";
import type { ExposureStatus } from "../../api/types";
import { SettingsPage } from "./SettingsPage";
import { PRIVATE_ORIGINS_EMPTY, PRIVATE_ORIGINS_TEXT, privateOriginAdded, privateOriginRemoved } from "./settings";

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

const input = () => screen.getByLabelText("Add an origin") as HTMLInputElement;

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
  // Mutation: drop the text, or say it allows more than one thing.
  it("off by default: the sentence of what it allows and never does, and that nothing is listed", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: [] });
    renderSettings();
    expect(await screen.findByText(PRIVATE_ORIGINS_EMPTY)).toBeTruthy();
    expect(screen.getByText(PRIVATE_ORIGINS_TEXT)).toBeTruthy();
    expect(PRIVATE_ORIGINS_TEXT).toMatch(/never allows plain http, loopback, this gateway’s own addresses \(in a container, the container’s own\), or a link-local or cloud metadata address/);
    expect(PRIVATE_ORIGINS_TEXT).not.toMatch(/\b(simply|just|seamless)\b/i);
    expect(screen.getByText("off until you list one")).toBeTruthy();
  });

  // Mutation: send only the new entry (replacing the list), or forget to show the saved list.
  it("Add sends the whole list with the new entry, and shows what the gateway stored", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: ["https://a.hooks.example.com"] });
    const set = vi.spyOn(api, "setPrivateOrigins").mockResolvedValue({ origins: ["https://a.hooks.example.com", "https://nas.hooks.example.com:8443"] });
    renderSettings();
    expect(await screen.findByText("https://a.hooks.example.com")).toBeTruthy();
    fireEvent.change(input(), { target: { value: "  https://NAS.hooks.example.com:8443/ " } });
    fireEvent.click(within(section()).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith(["https://a.hooks.example.com", "https://NAS.hooks.example.com:8443/"]));
    expect(await screen.findByText("https://nas.hooks.example.com:8443")).toBeTruthy();
    expect(screen.getByText(privateOriginAdded("https://nas.hooks.example.com:8443"))).toBeTruthy();
    expect(input().value).toBe("");
  });

  // Mutation: paraphrase the gateway's refusal, or clear the field on a refusal.
  it("a refused entry shows the gateway's own sentence and keeps the list and the field", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: [] });
    const words = "https://127.0.0.1:8443 is this machine (loopback). Postern never calls one, listed or not.";
    vi.spyOn(api, "setPrivateOrigins").mockRejectedValue(new RestError(400, words, { error: words }));
    renderSettings();
    await screen.findByText(PRIVATE_ORIGINS_EMPTY);
    fireEvent.change(input(), { target: { value: "https://127.0.0.1:8443" } });
    fireEvent.click(within(section()).getByRole("button", { name: "Add" }));
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.getByText(PRIVATE_ORIGINS_EMPTY)).toBeTruthy();
    expect(input().value).toBe("https://127.0.0.1:8443");
  });

  // Mutation: send an empty entry to the gateway.
  it("an empty field is said here and sends nothing", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: [] });
    const set = vi.spyOn(api, "setPrivateOrigins");
    renderSettings();
    await screen.findByText(PRIVATE_ORIGINS_EMPTY);
    fireEvent.click(within(section()).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Enter an origin, such as https://hooks.example.com:8443.")).toBeTruthy();
    expect(set).not.toHaveBeenCalled();
  });

  // Mutation: remove the wrong entry, or remove all of them.
  it("Remove sends the list without that origin, and says calls to it stop", async () => {
    vi.spyOn(api, "privateOrigins").mockResolvedValue({ origins: ["https://a.hooks.example.com", "https://b.hooks.example.com"] });
    const set = vi.spyOn(api, "setPrivateOrigins").mockResolvedValue({ origins: ["https://a.hooks.example.com"] });
    renderSettings();
    const row = (await screen.findByText("https://b.hooks.example.com")).closest("div")!.parentElement as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith(["https://a.hooks.example.com"]));
    expect(await screen.findByText(privateOriginRemoved("https://b.hooks.example.com"))).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("https://b.hooks.example.com")).toBeNull());
    expect(screen.getByText("https://a.hooks.example.com")).toBeTruthy();
  });

  // Mutation: draw the empty sentence when the read failed (that would claim the list is empty).
  it("a list the gateway did not answer with is said, and nothing can be added blind", async () => {
    vi.spyOn(api, "privateOrigins").mockRejectedValue(new Error("Failed to fetch"));
    renderSettings();
    expect(await screen.findByText("The gateway did not answer with its list of origins.")).toBeTruthy();
    expect(screen.queryByText(PRIVATE_ORIGINS_EMPTY)).toBeNull();
    expect(screen.queryByLabelText("Add an origin")).toBeNull();
  });
});
