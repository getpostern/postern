import "../../api/test-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ToastProvider } from "../../kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotServedError, RestError, api } from "../../api/client";
import { ConnectProvider } from "./ConnectProvider";
import { HEALTH_PUSH_TEMPLATE } from "./ingestPayload";
import { conn, renderAt } from "./testutil";

const routes = [
  { pattern: "/connect/:provider", element: <ConnectProvider /> },
  { pattern: "/connect", element: <div>Add a source page</div> },
  { pattern: "/sources", element: <div>Sources page</div> },
];

/** renderAt, with a handle on the query client, so a test can make the polled list answer again. */
function renderWithClient(path: string): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            {routes.map((r) => (
              <Route key={r.pattern} path={r.pattern} element={r.element} />
            ))}
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return qc;
}

beforeEach(() => {
  vi.spyOn(api, "healthz").mockResolvedValue({ ok: true });
  vi.spyOn(api, "listConnectors").mockResolvedValue([]);
  // The gateway is asked what redirect_uri it will send (ADR 0035 §D4). Standing in for a gateway
  // running on its own default; the cases below that care override this with their own answer.
  vi.spyOn(api, "oauthRedirectUri").mockImplementation(
    async (provider: string) => `http://localhost:8787/api/oauth/${provider}/callback`,
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ConnectProvider — the shared template", () => {
  it("renders the masthead, steps and creates footer for a paste screen", () => {
    renderAt("/connect/simplefin", routes);
    expect(screen.getByText("SimpleFIN")).toBeTruthy();
    expect(screen.getByText("Get your access URL")).toBeTruthy();
    // The creates footer names the sector the credential fans out to.
    expect(screen.getByText("— read-only.")).toBeTruthy();
    // Where the banks are linked is said once, by the custody footnote.
    expect(screen.getByText(/SimpleFIN's Bridge holds those/)).toBeTruthy();
  });

  it("splices the OAuth redirect URI into step 2 (not a mock literal)", async () => {
    renderAt("/connect/microsoft", routes);
    // The value now ARRIVES from the gateway, so it is asserted asynchronously.
    expect(await screen.findByText(/\/api\/oauth\/microsoft\/callback$/)).toBeTruthy();
    // Microsoft is public — the secret field is disabled with its reason as the ghost text.
    const secret = screen.getByLabelText("Client secret") as HTMLInputElement;
    expect(secret.disabled).toBe(true);
    expect(secret.placeholder).toMatch(/not required/i);
  });

  it("an unknown slug degrades to a zero-state, never a blank screen", () => {
    renderAt("/connect/nonsense", routes);
    expect(screen.getByText("No such source")).toBeTruthy();
    expect(screen.getByText(/Postern has no connector called/).textContent).toMatch(/called nonsense\.$/);
    expect(screen.getByRole("button", { name: "Back to Add a source" })).toBeTruthy();
  });
});

// The registration steps used to render a redirect URI the CONSOLE composed from its own origin —
// a second source for a string only the gateway knows, silently disagreeing with the one actually
// sent to the provider. The gateway now reports it and this screen renders that, verbatim.
// (ADR 0035 §D4.)
describe("the redirect URI in the registration steps has ONE source: the gateway", () => {
  it("the redirect URI in the registration steps is the one the gateway reports, not one the Console derived", async () => {
    // A host the Console could never derive from its own origin, so a re-grown local derivation
    // cannot produce it.
    vi.spyOn(api, "oauthRedirectUri").mockResolvedValue(
      "https://gw.example.com/api/oauth/google/callback",
    );
    renderAt("/connect/google", routes);
    expect(await screen.findByText("https://gw.example.com/api/oauth/google/callback")).toBeTruthy();
  });

  it("the displayed redirect URI moves when the gateway's own setting moves", async () => {
    // The end-to-end proof of the single source: two gateways, two answers, two displays. A cached
    // or hardcoded value cannot satisfy both.
    const a = "https://a.example/api/oauth/google/callback";
    const b = "https://b.example/api/oauth/google/callback";
    expect(a).not.toBe(b);

    const spy = vi.spyOn(api, "oauthRedirectUri").mockResolvedValue(a);
    renderAt("/connect/google", routes);
    expect(await screen.findByText(a)).toBeTruthy();
    cleanup();

    spy.mockResolvedValue(b);
    renderAt("/connect/google", routes);
    expect(await screen.findByText(b)).toBeTruthy();
    expect(screen.queryByText(a)).toBeNull();
  });

  it("a gateway that cannot report its redirect URI says so instead of showing a guess", async () => {
    const sentence = "Not served — this gateway did not answer with the redirect URI it uses.";
    vi.spyOn(api, "oauthRedirectUri").mockRejectedValue(new NotServedError("no_route", sentence));
    renderAt("/connect/whoop", routes);

    expect(await screen.findByText(/did not answer with the redirect URI it uses/)).toBeTruthy();
    // Nothing anywhere on screen looks like a callback URL — a stated absence, never an invented one.
    expect(document.body.textContent).not.toMatch(/\/api\/oauth\/\w+\/callback/);
  });

  it("a non-OAuth connect screen asks the gateway for no redirect URI at all", async () => {
    const spy = vi.spyOn(api, "oauthRedirectUri");
    renderAt("/connect/simplefin", routes);
    expect(await screen.findByText("Get your access URL")).toBeTruthy();
    expect(spy).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/\/api\/oauth\//);
  });

  it("the redirect URI is COPYABLE via the kit primitive — pasted, never hand-typed (#121)", async () => {
    // The providers exact-match this string, and one mistyped character is a dead consent that
    // Google reports only as redirect_uri_mismatch. The kit Copyable is the affordance; the value
    // is still the one gateway-served source asserted above.
    //
    // MUTATION: revert parts.tsx to the plain inline <code> run → no Copy button, red.
    renderAt("/connect/microsoft", routes);
    expect(await screen.findByText(/\/api\/oauth\/microsoft\/callback$/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
  });
});

describe("the three connect-failure kinds (§14.1d)", () => {
  it("OURS — a mis-shaped input seals the field BEFORE any round-trip", async () => {
    const add = vi.spyOn(api, "addCredential");
    renderAt("/connect/simplefin", routes);

    fireEvent.change(screen.getByLabelText("Access URL"), {
      target: { value: "https://bridge.simplefin.org" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect SimpleFIN" }));

    expect(await screen.findByText(/bridge address/i)).toBeTruthy();
    expect(add).not.toHaveBeenCalled(); // never spent a round-trip
  });

  // On Home Assistant since ADR 0043: Gmail no longer takes the credential + connector pair (its card is
  // GoogleAppPasswordForm, tested on its own), and this cell is about the generic paste card.
  it("THEIRS — a provider refusal renders the provider's string VERBATIM in mono", async () => {
    vi.spyOn(api, "addCredential").mockRejectedValue(
      new RestError(401, "AUTHENTICATIONFAILED · invalid credentials", { error: "AUTHENTICATIONFAILED · invalid credentials" }),
    );
    renderAt("/connect/home-assistant", routes);

    fireEvent.change(screen.getByLabelText("Instance URL"), { target: { value: "http://192.168.1.50:8123" } });
    fireEvent.change(screen.getByLabelText("Long-lived token"), { target: { value: "a-made-up-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Home Assistant" }));

    // Our plain sentence, and their literal string untouched (never paraphrased).
    expect(await screen.findByText("Home Assistant refused it.")).toBeTruthy();
    const verbatim = await screen.findByText("AUTHENTICATIONFAILED · invalid credentials");
    expect(verbatim.tagName.toLowerCase()).toBe("code");
  });

  it("NOBODY'S — an already-connected source warns and REQUIRES intent (#55), never a silent re-run", async () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([
      conn({ provider: "apple", status: "active", connectionId: "apple_1" }),
    ]);
    const onboard = vi.spyOn(api, "appleOnboard");
    renderAt("/connect/icloud", routes);

    // The nobody's-failure notice appears once the connectors query resolves.
    expect(await screen.findByText(/already connected/i)).toBeTruthy();

    const submit = (await screen.findByRole("button", { name: "Reconnect iCloud" })) as HTMLButtonElement;
    expect(submit.disabled).toBe(true); // gated on explicit intent
    fireEvent.click(submit);
    expect(onboard).not.toHaveBeenCalled(); // no silent Apple fan-out of three

    // Ticking the acknowledgement enables the reconnect.
    fireEvent.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(submit.disabled).toBe(false));
  });
});

// A FAILED consent used to 302 onto a deleted `/connections` route — the Console's `*` "— not
// found" placeholder — with the provider's own code in the query string and nothing reading it. It
// now lands on the provider's OWN connect screen: the registration steps and the client-id/secret
// form ARE the repair for access_denied / invalid_client / redirect_uri_mismatch. (#96 §1.6.)
describe("returning from a refused OAuth consent", () => {
  it("returning from a refused consent shows the provider's own code, verbatim", async () => {
    renderAt("/connect/google?oauth_error=access_denied&provider=google", routes);
    expect(await screen.findByText("Google did not complete the sign-in.")).toBeTruthy();
    const verbatim = screen.getByText("access_denied");
    // rendered in <code>, untouched — never paraphrased into our own voice (§14.1d, law 10)
    expect(verbatim.tagName.toLowerCase()).toBe("code");
  });

  it("returning from a refused consent leaves the configure form usable", async () => {
    // The screen is the REPAIR, not a report of the break: the form must still be there and enabled.
    renderAt("/connect/whoop?oauth_error=invalid_client&provider=whoop", routes);
    // `def.name` — the connect catalog's own word for the provider ("Whoop"), which is what every
    // other sentence on this screen already uses.
    expect(await screen.findByText("Whoop did not complete the sign-in.")).toBeTruthy();
    const clientId = screen.getByLabelText("Client ID") as HTMLInputElement;
    expect(clientId.disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Save & sign in with Whoop" })).toBeTruthy();
    expect(screen.getByText("Register your app")).toBeTruthy();
  });

  it("a clean arrival at a connect screen shows no failure at all", () => {
    renderAt("/connect/google", routes);
    expect(screen.queryByText(/did not complete the sign-in/)).toBeNull();
  });
});

// `connectApi` wrapped the first sync in a bare `try {} catch {}`, so this screen toasted success
// and navigated away over a source that never answered (#96 §4).
describe("a connect whose first sync fails (#96 §4)", () => {
  function mockCreate() {
    vi.spyOn(api, "addCredential").mockResolvedValue({
      credentialId: "cred1",
      provider: "home_assistant",
      status: "active",
    });
    vi.spyOn(api, "createConnector").mockResolvedValue({
      connectionId: "ha-conn-1",
      sector: "home",
      provider: "home_assistant",
      status: "active",
    });
  }

  function fillHomeAssistant() {
    fireEvent.change(screen.getByLabelText("Instance URL"), {
      target: { value: "http://192.168.1.50:8123" },
    });
    fireEvent.change(screen.getByLabelText("Long-lived token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Home Assistant" }));
  }

  it("does not toast success and does not navigate away", async () => {
    mockCreate();
    vi.spyOn(api, "syncNow").mockResolvedValue({
      connectionId: "ha-conn-1",
      provider: "home_assistant",
      mode: "poll",
      ran: true,
      ok: false,
      error: "401 unauthorized from Home Assistant",
    });
    renderAt("/connect/home-assistant", routes);
    fillHomeAssistant();

    expect(
      await screen.findByText("Home Assistant is connected, but its first sync failed."),
    ).toBeTruthy();
    // the provider's own string, verbatim
    expect(screen.getByText("401 unauthorized from Home Assistant")).toBeTruthy();
    // stayed put, and never claimed success
    expect(screen.queryByText("Sources page")).toBeNull();
    expect(screen.queryByText("Home Assistant connected.")).toBeNull();
  });

  it("offers the connection it did create", async () => {
    mockCreate();
    vi.spyOn(api, "syncNow").mockRejectedValue(new Error("connect ECONNREFUSED"));
    renderAt("/connect/home-assistant", routes);
    fillHomeAssistant();

    const manage = await screen.findByRole("link", { name: /Manage this connection/ });
    expect(manage.getAttribute("href")).toBe("/sources/ha-conn-1");
  });

  it("a clean connect still toasts and lands on Sources", async () => {
    // The regression guard for the fix: the failure branch must not be over-applied.
    mockCreate();
    vi.spyOn(api, "syncNow").mockResolvedValue({
      connectionId: "ha-conn-1",
      provider: "home_assistant",
      mode: "poll",
      ran: true,
      ok: true,
      upserted: 1847,
    });
    renderAt("/connect/home-assistant", routes);
    fillHomeAssistant();

    expect(await screen.findByText("Sources page")).toBeTruthy();
    expect(screen.getByText("Home Assistant connected.")).toBeTruthy();
    expect(screen.queryByText(/its first sync failed/)).toBeNull();
  });
});

// a Console that says less, false statement N5: "A device is already pushing Health data here." The
// code checks only that a live connection exists (`useExisting`), and one that never received a push
// meets that too. What is true is that an endpoint exists.
// MUTATION: restore "A device is already pushing Health data here. …" in alreadyText → RED.
describe("the already-connected notices say the state the code checks", () => {
  it("Apple Health: an endpoint exists, whether or not anything was pushed to it", async () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([
      conn({ provider: "apple_health", sector: "health", connectionId: "hc0", policy_mode: "push", last_synced_at: null }),
    ]);
    renderAt("/connect/apple-health", routes);
    expect(
      await screen.findByText("Apple Health already has an endpoint here. Create another only for a second device."),
    ).toBeTruthy();
    expect(screen.queryByText(/pushing/)).toBeNull();
    // Creating a second one still takes an explicit yes (#55).
    const create = screen.getByRole("button", { name: "Create another endpoint" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
  });

  // The consequence is the intent box; the notice says the state (rule 5).
  // MUTATION: restore "Connecting again replaces the stored credential — it won’t create a second copy." → RED.
  it("a paste source says it is connected, and the intent box says what connecting again does", async () => {
    vi.spyOn(api, "listConnectors").mockResolvedValue([conn({ provider: "simplefin", sector: "finance", connectionId: "sf1" })]);
    renderAt("/connect/simplefin", routes);
    expect(await screen.findByText(/^SimpleFIN is already connected\.$/)).toBeTruthy();
    expect(screen.getByLabelText("Yes — replace the stored credential.")).toBeTruthy();
  });
});

// Truth 29: Postern never sees a bank login. Once per screen: the footnote, which stays in view while
// Plaid Link is open in its own tab.
// MUTATION: restore "…; Postern never sees your bank login." in the linking lead → RED (said twice).
describe("Plaid's custody sentence is said once, also while linking", () => {
  it("the linking state says where to choose banks, and the footnote alone says what Postern never sees", async () => {
    vi.spyOn(api, "plaidAppStatus").mockResolvedValue({ configured: false, clientId: null, env: "production" });
    vi.spyOn(api, "setPlaidApp").mockResolvedValue(undefined as never);
    vi.spyOn(api, "plaidHostedLink").mockResolvedValue({ linkToken: "lt-1", hostedLinkUrl: "https://example.invalid/link" } as never);
    vi.spyOn(api, "plaidPoll").mockResolvedValue({ connections: [], complete: false } as never);
    vi.spyOn(window, "open").mockReturnValue(null);
    renderAt("/connect/plaid", routes);
    fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "cid" } });
    fireEvent.change(screen.getByLabelText("Secret"), { target: { value: "sec" } });
    fireEvent.click(screen.getByRole("button", { name: "Save & add a bank" }));
    expect(await screen.findByText("Plaid Link opened in a new tab. Choose your banks there; each appears below when done.")).toBeTruthy();
    expect(document.body.textContent!.match(/never sees your bank login/g)).toHaveLength(1);
  });
});

describe("Apple Health device walkthrough (#27)", () => {
  it("shows the SERVED relative ingest path honestly and never dresses loopback as the reachable endpoint", async () => {
    vi.spyOn(api, "addCredential").mockResolvedValue({ credentialId: "cred1", provider: "apple_health", status: "active" });
    vi.spyOn(api, "createConnector").mockResolvedValue({
      connectionId: "hc1",
      sector: "health",
      provider: "apple_health",
      status: "active",
    });
    vi.spyOn(api, "mintIngestSecret").mockResolvedValue({
      // What the backend ACTUALLY returns: a RELATIVE path (admin.ts; asserted relative in
      // ingest.db.test.ts) — never an absolute reachable URL. The reachable host is the operator's
      // remote-access address, which the Console cannot derive and must not synthesize (#27).
      ingestUrl: "/api/ingest/abc123",
      secret: "whsec_test_0001",
    });
    renderAt("/connect/apple-health", routes);

    fireEvent.click(screen.getByRole("button", { name: "Create your ingest endpoint" }));

    // The served relative path is shown verbatim (as the copyable value), not absolutised.
    expect(await screen.findByText("/api/ingest/abc123")).toBeTruthy();
    expect(screen.getByText("whsec_test_0001")).toBeTruthy();
    // #106: the COPYABLE's label names the value being copied ("Device secret"), not the HTTP header
    // it goes in. The header is a wire literal the person has to type, so it survives — in the
    // sentence that tells them where to put it, which is the assertion below.
    expect(screen.getByText("Device secret — shown once")).toBeTruthy();
    expect(screen.getByText(/Send it on every push as the/).textContent).toMatch(
      /X-PCI-Webhook-Secret/,
    );
    expect(screen.getByText(/waiting for the first push/i)).toBeTruthy();
    // The other half of the old "To build it by hand" note was a second copy of the Shortcuts route;
    // it is said once now, inside "Build the request yourself".
    expect(screen.queryByText(/To build it by hand/)).toBeNull();
    // #27: no origin is dressed up as the reachable endpoint. What PINS that is the exact-text
    // assertion above — the copyable value is the served `/api/ingest/abc123` and nothing else.
    //
    // The two checks below are a HISTORICAL-LITERAL guard, and their reach shrank in this unit.
    // They were written when GATEWAY_URL was the baked `http://localhost:8787` and the bug was
    // absolutising the served path against it; **this unit moved that default to `""`**
    // (same-origin, ADR 0035 §D4), so the same mistake made today would yield the relative path
    // again and these two could not see it. They still catch a hardcoded loopback literal, which is
    // the other way this regresses — so they stay, correctly described.
    //
    // A whole-body scan for `scheme://…/api/ingest` is NOT the guard to add: the prose deliberately
    // shows `https://your-mac.tailnet.ts.net:8443/api/ingest/abc123` as the worked example of the
    // host the operator must supply, and that sentence is the honesty this cell is protecting.
    expect(screen.queryByText(/localhost:8787\/api\/ingest/)).toBeNull();
    expect(screen.queryByText("http://localhost:8787/api/ingest/abc123")).toBeNull();
    // The operator is told the reachable host is their configured remote-access address, not the Console.
    expect(screen.getByText(/remote-access host/i)).toBeTruthy();
    expect(screen.getByText(/your phone cannot reach that/)).toBeTruthy();
  });

  // Found by a Console that says less (Unit 2 design note §4): "waiting for the first push" stayed on
  // screen after the phone had pushed, because nothing checked it. It now reads the minted connection
  // from the list the screen already polls.
  //
  // MUTATION: render the waiting line whatever `lastPush` is → RED (it stays after the push).
  it("says it is waiting only until the served clock shows the first push", async () => {
    vi.spyOn(api, "addCredential").mockResolvedValue({ credentialId: "cred1", provider: "apple_health", status: "active" });
    vi.spyOn(api, "createConnector").mockResolvedValue({
      connectionId: "hc1",
      sector: "health",
      provider: "apple_health",
      status: "active",
    });
    vi.spyOn(api, "mintIngestSecret").mockResolvedValue({ ingestUrl: "/api/ingest/hc1", secret: "whsec_test_0002" });
    const served = (lastHeardAt: string | null) =>
      conn({
        connectionId: "hc1",
        provider: "apple_health",
        sector: "health",
        policy_mode: "push",
        push_kind: "webhook",
        last_synced_at: lastHeardAt,
        freshness: {
          state: lastHeardAt ? "ok" : "never_synced",
          last_heard_at: lastHeardAt,
          next_expected_at: null,
          stream_state: null,
          error: null,
        },
      });
    const list = vi.mocked(api.listConnectors);
    list.mockResolvedValue([]);
    const qc = renderWithClient("/connect/apple-health");
    fireEvent.click(screen.getByRole("button", { name: "Create your ingest endpoint" }));
    expect(await screen.findByText("/api/ingest/hc1")).toBeTruthy();

    // Listed, never pushed: the served clock is empty, so the screen is still waiting.
    list.mockResolvedValue([served(null)]);
    await act(async () => {
      await qc.invalidateQueries();
    });
    expect(screen.getByText(/waiting for the first push/)).toBeTruthy();

    // The phone pushes; the gateway's next answer carries the clock (the screen polls this list).
    list.mockResolvedValue([served(new Date(Date.now() - 120_000).toISOString())]);
    await act(async () => {
      await qc.invalidateQueries();
    });
    await waitFor(() => expect(screen.queryByText(/waiting for the first push/)).toBeNull());
    expect(screen.getByText(/^Last synced /)).toBeTruthy();
    // No healthy word stands in for the time (freshness grammar, hard ban 2).
    expect(screen.queryByText(/received|live|streaming/i)).toBeNull();
  });
});

// #27's LAST named acceptance item, and the reason the issue could not be closed: *"show the exact
// JSON body the connector expects"*, acceptance *"no source-diving for the payload"*. Four of the five
// walkthrough steps already shipped; the screen said only that the Shortcut should post "your Health
// export", so the shape had to be read out of `src/connectors/apple-health.ts`.
//
// What the template CONTAINS is pinned by `ingestPayload.test.ts`, which runs the real connector over
// it. This block pins that it is on the screen, in both states, without the two things the issue
// forbids: a reachable host it cannot know, and a second airing of the one-time secret.
describe("the Apple Health payload template (#27, step 4)", () => {
  const writeText = vi.fn(async () => undefined);

  beforeEach(() => {
    writeText.mockClear();
    // jsdom ships no clipboard; the component's optional chain would otherwise no-op silently and the
    // copy assertion below would pass against a button that does nothing.
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
      writable: true,
    });
  });

  /** The rendered block, read as one exact string — testing-library's text matcher normalises
   *  whitespace, which would silently accept a reflowed or truncated template. */
  function renderedTemplate(container: HTMLElement): string {
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    return pre!.textContent ?? "";
  }

  /** Stub the three calls "Create your ingest endpoint" makes, so the minted branch can be reached. */
  function stubMint(): void {
    vi.spyOn(api, "addCredential").mockResolvedValue({ credentialId: "cred1", provider: "apple_health", status: "active" });
    vi.spyOn(api, "createConnector").mockResolvedValue({
      connectionId: "hc1",
      sector: "health",
      provider: "apple_health",
      status: "active",
    });
    vi.spyOn(api, "mintIngestSecret").mockResolvedValue({
      ingestUrl: "/api/ingest/abc123",
      secret: "whsec_test_0001",
    });
  }

  /** "Build the request yourself": the one section toggle on these screens. */
  const toggle = () => screen.getByRole("button", { name: "Build the request yourself" });
  /** The section it controls, found through its own aria-controls, so a dangling IDREF fails here. */
  function section(): HTMLElement {
    const id = toggle().getAttribute("aria-controls");
    expect(id).toBeTruthy();
    const el = document.getElementById(id!);
    expect(el).not.toBeNull();
    return el!;
  }

  it("names Health Auto Export — the app the issue names — as the lead, and keeps the Shortcuts route", async () => {
    stubMint();
    renderAt("/connect/apple-health", routes);
    // The lead path is a step, visible on load.
    expect(screen.getByText("In the Health Auto Export app, add a REST API automation to that endpoint.")).toBeTruthy();

    // NOT a replacement: #27 asks for the app OR a Shortcuts automation, and the hand-built route may
    // not be removed to make room for this one. It is said once, inside the section, in BOTH states.
    //
    // #106 §2b removed the AFFORDANCE and kept the ROUTE: there is no Postern-published shortcut and
    // no endpoint that serves one, so a disabled "Add the Postern Health shortcut" button beside a
    // fake QR captioned "not served" was a dead control plus a build-status label.
    fireEvent.click(toggle());
    expect(within(section()).getByText(/In Shortcuts, POST it with “Get Contents of URL”/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create your ingest endpoint" }));
    expect(await screen.findByText("/api/ingest/abc123")).toBeTruthy();
    expect(within(section()).getByText(/Get Contents of URL/)).toBeTruthy();
    // No dead control, and no caption narrating what we have not built.
    expect(screen.queryByRole("button", { name: /Add the Postern Health shortcut/ })).toBeNull();
    expect(screen.queryByText("not served")).toBeNull();
  });

  /**
   * a Console that says less, structural finding 7: the full payload contract rendered on first view,
   * though the lead path, Health Auto Export, never needs it. It sits behind a section toggle: a plain
   * button with aria-expanded and aria-controls, closed on load, the section in the DOM and `hidden`.
   *
   * MUTATION: start the toggle open (`useState(true)`) → RED. Drop `hidden={!open}` → RED.
   */
  it("keeps the payload contract behind a section toggle, closed on load", () => {
    const { container } = renderAt("/connect/apple-health", routes);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(section().hidden).toBe(true);
    expect(section().contains(container.querySelector("pre"))).toBe(true);
    // The template, its copy button and the body rules are all inside it.
    expect(screen.queryByRole("button", { name: "Copy the template" })).toBeNull();

    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(section().hidden).toBe(false);
    expect(screen.getByRole("button", { name: "Copy the template" })).toBeTruthy();
    // The date rule is in view once open: a point Postern cannot date is skipped in silence.
    expect(within(section()).getByText(/Postern skips a point it cannot date\./)).toBeTruthy();

    fireEvent.click(toggle());
    expect(section().hidden).toBe(true);
  });

  // The body's key rules are a mechanism, folded under a self-naming mark inside the section.
  // MUTATION: render the five rules as plain text in the section → RED (visible once the section opens).
  it("folds the body's key rules under “How Postern reads this body”", () => {
    renderAt("/connect/apple-health", routes);
    fireEvent.click(toggle());
    const mark = screen.getByRole("button", { name: "How Postern reads this body" });
    expect(mark.getAttribute("aria-expanded")).toBe("false");
    const note = document.getElementById(mark.getAttribute("aria-controls")!)!;
    expect(note.hidden).toBe(true);
    expect(note.textContent).toMatch(/sleep_analysis becomes a sleep session/);
    expect(note.textContent).toMatch(/never duplicates them/);
    fireEvent.click(mark);
    expect(note.hidden).toBe(false);
  });

  it("renders the template verbatim, character for character", () => {
    const { container } = renderAt("/connect/apple-health", routes);
    fireEvent.click(toggle());
    expect(renderedTemplate(container)).toBe(HEALTH_PUSH_TEMPLATE);
    // The three keys a reader is here for, so a template gutted to `{}` cannot pass on identity alone.
    for (const key of ["metrics", "sleep_analysis", "workouts"]) {
      expect(renderedTemplate(container)).toContain(key);
    }
  });

  it("no longer tells the reader to post an unspecified “Health export”", async () => {
    // The exact copy that made source-diving necessary. Rendering the template while ALSO still
    // saying "your Health export" would leave the vague instruction as the thing a user follows.
    //
    // The Shortcuts sentence now lives in the section, in both states; this mints first so the
    // minted branch is in the scan too.
    stubMint();
    renderAt("/connect/apple-health", routes);
    fireEvent.click(screen.getByRole("button", { name: "Create your ingest endpoint" }));
    expect(await screen.findByText("/api/ingest/abc123")).toBeTruthy();
    fireEvent.click(toggle());
    // The positive half proves the sentence is on screen at all, so the negative half is a claim about
    // its WORDING rather than about its absence.
    expect(screen.getByText(/POST it with “Get Contents of URL”/)).toBeTruthy();
    expect(screen.queryByText(/Health export/)).toBeNull();
  });

  it("is reachable BEFORE a mint and AFTER one — a returning operator never lands on the mint branch", async () => {
    stubMint();
    const { container } = renderAt("/connect/apple-health", routes);

    // Pre-mint: the payload is a static fact about our ingest contract, not a property of an endpoint.
    expect(renderedTemplate(container)).toBe(HEALTH_PUSH_TEMPLATE);

    fireEvent.click(screen.getByRole("button", { name: "Create your ingest endpoint" }));
    expect(await screen.findByText("/api/ingest/abc123")).toBeTruthy();

    // Post-mint: exactly one block, not a second copy stamped out by the minted branch.
    expect(container.querySelectorAll("pre")).toHaveLength(1);
    expect(renderedTemplate(container)).toBe(HEALTH_PUSH_TEMPLATE);
  });

  it("copies the same string it displays", () => {
    // One stringify, rendered and copied. Two would drift, and the one a user pastes is the one they
    // never proofread.
    const { container } = renderAt("/connect/apple-health", routes);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole("button", { name: "Copy the template" }));
    expect(writeText).toHaveBeenCalledWith(renderedTemplate(container));
    expect(writeText).toHaveBeenCalledWith(HEALTH_PUSH_TEMPLATE);
  });

  it("puts no reachable host and no secret inside the block", async () => {
    // The two traps #27 and coverage.md both record. (a) The ingest HOST cannot be derived from this
    // origin and the MCP public URL is a DIFFERENT edge with no fixed offset — filling it in would be
    // inventing a value. (b) The one-time secret is already handled above; the template must not air
    // it a second time. Scoped to the <pre>, because the prose around it legitimately shows a
    // placeholder host and legitimately names the header.
    stubMint();
    const { container } = renderAt("/connect/apple-health", routes);
    fireEvent.click(screen.getByRole("button", { name: "Create your ingest endpoint" }));
    expect(await screen.findByText("whsec_test_0001")).toBeTruthy();

    const block = renderedTemplate(container);
    expect(block).not.toMatch(/https?:\/\//);
    expect(block).not.toContain("localhost");
    expect(block).not.toContain("tailnet");
    expect(block).not.toContain("/api/ingest");
    expect(block).not.toContain("whsec_test_0001");
    // And the secret is still shown exactly once, in its own Copyable — not twice.
    expect(screen.getAllByText("whsec_test_0001")).toHaveLength(1);
  });
});

// docs/specs/console-first-user-dead-ends.md §3 — the two fixes have to reach the screen, not just
// the catalog: the Security-tab step in the steps column, and the where-to-look hint UNDER the
// Instance URL input (the field a person is typing into when they need it).
describe("the Home Assistant screen gets a first user to the token and a reachable address", () => {
  // MUTATION: restore the old step and hint in catalog.ts → RED.
  it("shows the Security-tab step, and the address hint inside the Instance URL field", () => {
    renderAt("/connect/home-assistant", routes);

    expect(
      screen.getByText("Open the Security tab, then scroll to Long-lived access tokens → Create token."),
    ).toBeTruthy();

    const field = screen.getByLabelText("Instance URL").parentElement!;
    expect(field.textContent).toMatch(/Settings → System → Network/);
    expect(field.textContent).toMatch(/connected adapter’s IPv4 address/);
    // Still the one field it belongs to — the token field does not carry it.
    expect(screen.getByLabelText("Long-lived token").parentElement!.textContent).not.toMatch(/IPv4/);
  });
});
