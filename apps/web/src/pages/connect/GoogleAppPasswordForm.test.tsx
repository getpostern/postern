// The Google app-password card (ADR 0043) — one property per block, each with the mutation that turns
// it red written beside it. Every address, password and message below is invented.

import "../../api/test-dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { ToastProvider } from "../../kit";
import { RestError, api } from "../../api/client";
import type { GoogleOnboardResult } from "../../api/types";
import { ConnectProvider } from "./ConnectProvider";
import { conn, renderAt } from "./testutil";

/** Renders where the router is, so a password that reached the URL would be in the page text. */
function LocationProbe(): JSX.Element {
  const l = useLocation();
  return <output data-testid="location">{`${l.pathname}${l.search}${l.hash}`}</output>;
}

const routes = [
  {
    pattern: "/connect/:provider",
    element: (
      <>
        <ConnectProvider />
        <LocationProbe />
      </>
    ),
  },
  { pattern: "/sources", element: <div>Sources page</div> },
  { pattern: "/sources/:id", element: <div>Connection page</div> },
];

const ADDRESS = "someone@example.com";
/** As Google shows an app password: four groups of four letters. */
const SPACED = "abcd efgh ijkl mnop";
const COMPACT = "abcdefghijklmnop";

const PW_LABEL = "App password (not your Google password)";
const CTA = "Connect with app password";

const pwInput = () => screen.getByLabelText(PW_LABEL) as HTMLInputElement;

function fill(address = ADDRESS, password = SPACED) {
  fireEvent.change(screen.getByLabelText("Google address"), { target: { value: address } });
  fireEvent.change(pwInput(), { target: { value: password } });
}

function refused(status: number, code: string, message: string, extra: object = {}): RestError {
  return new RestError(status, message, { error: message, code, ...extra });
}

function created(over: Partial<GoogleOnboardResult> = {}): GoogleOnboardResult {
  return {
    credentialId: "cred-gm",
    provider: "gmail",
    connectors: [
      { connectionId: "gm-mail", sector: "mail", status: "active" },
      { connectionId: "gm-cal", sector: "calendar", status: "active" },
      { connectionId: "gm-con", sector: "contacts", status: "active" },
    ],
    refused: [],
    leftOut: [],
    ...over,
  };
}

/** Everything a value could hide in after the request: the page (text, attributes, input values,
 *  the router location via the probe), the window URL, and both browser stores. */
function everywhere(): string {
  const stores = [window.localStorage, window.sessionStorage].flatMap((st) =>
    Array.from({ length: st.length }, (_, i) => {
      const k = st.key(i) ?? "";
      return `${k}=${st.getItem(k) ?? ""}`;
    }),
  );
  const inputs = Array.from(document.querySelectorAll("input")).map((i) => i.value);
  return [document.documentElement.outerHTML, window.location.href, ...stores, ...inputs].join("\n");
}

/** renderAt, with a handle on the query client: a test can make the connection list refresh, as the
 *  background poll does. */
function renderWithClient(path = "/connect/gmail"): QueryClient {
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

/** A gateway answer through the REAL client: `fetch` answers, `api.googleOnboard` is not mocked. */
function gatewayAnswers(status: number, body: unknown): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/api/onboard/google")) {
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }
    throw new Error(`test: unexpected request ${url}`);
  });
}

const signInCal = conn({ connectionId: "g-cal", provider: "google", sector: "calendar", credentialId: "cred-g" });
const signInCon = conn({ connectionId: "g-con", provider: "google", sector: "contacts", credentialId: "cred-g" });

beforeEach(() => {
  vi.spyOn(api, "healthz").mockResolvedValue({ ok: true });
  vi.spyOn(api, "listConnectors").mockResolvedValue([]);
  vi.spyOn(api, "oauthRedirectUri").mockResolvedValue("http://localhost:8787/api/oauth/google/callback");
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the password is not kept", () => {
  // MUTATION: drop `setPassword("")` from the `finally` in send() → red (the field still holds it).
  it("after a refused request it is in no rendered text, URL, input or browser store", async () => {
    const words = "Google did not accept this address and app password, and nothing was saved. (invented)";
    vi.spyOn(api, "googleOnboard").mockRejectedValue(refused(422, "app_password_refused", words));
    renderAt("/connect/gmail", routes);
    fill();
    // The check below can fail: before the request the field holds it, as the person typed it.
    expect(everywhere()).toContain(SPACED);

    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await screen.findByText(words);

    expect(pwInput().value).toBe("");
    expect(everywhere()).not.toContain(SPACED);
    expect(everywhere()).not.toContain(COMPACT);
  });

  it("after a connect that stays on the screen (a sector refused) it is gone too", async () => {
    vi.spyOn(api, "googleOnboard").mockResolvedValue(
      created({
        connectors: [{ connectionId: "gm-mail", sector: "mail", status: "active" }],
        refused: [
          { sector: "calendar", message: "Calendar refused, in the gateway's words (invented)." },
          { sector: "contacts", message: "Contacts refused, in the gateway's words (invented)." },
        ],
      }),
    );
    renderAt("/connect/gmail", routes);
    fill();
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await screen.findByText("Calendar refused, in the gateway's words (invented).");
    expect(everywhere()).not.toContain(SPACED);
    expect(everywhere()).not.toContain(COMPACT);
  });

  // MUTATION: drop `if (s.field === "secret") setPassword("")` in onSubmit → red.
  it("a value not shaped like an app password (maybe the normal Google password) is never sent, and is cleared", async () => {
    const send = vi.spyOn(api, "googleOnboard");
    renderAt("/connect/gmail", routes);
    const normal = "Correct-Horse-Battery-9";
    fill(ADDRESS, normal);
    fireEvent.click(screen.getByRole("button", { name: CTA }));

    expect(await screen.findByText(/That is not a Google app password:/)).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
    expect(pwInput().value).toBe("");
    expect(everywhere()).not.toContain(normal);
  });

  // a Console that says less, rule 5: a fact once per screen. The seal used to repeat "Never enter
  // your normal Google password here" under a form lead that already says it.
  // MUTATION: put "Never enter your normal Google password here." back in the gmail seal → RED.
  it("with the seal showing, the screen says once never to enter the Google password", async () => {
    renderAt("/connect/gmail", routes);
    fill(ADDRESS, "Correct-Horse-Battery-9");
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await screen.findByText(/That is not a Google app password:/);
    const said = document.body.textContent!.match(/Never enter your (normal )?Google password/g) ?? [];
    expect(said).toHaveLength(1);
  });

  it("the request carries it in the JSON body of a POST, never in the URL", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify(created()), { status: 201 }));
    await api.googleOnboard({ address: ADDRESS, appPassword: COMPACT });
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/onboard/google");
    expect(url).not.toContain(COMPACT);
    expect(init.method).toBe("POST");
    expect(init.referrerPolicy).toBe("no-referrer");
    expect(JSON.parse(String(init.body))).toEqual({ address: ADDRESS, appPassword: COMPACT });
  });
});

describe("a pasted password with spaces is sent without them", () => {
  // MUTATION: in googleOnboardBody send the raw `appPassword` instead of `compact` → red.
  it("four groups of four, pasted as Google shows them, arrive as sixteen letters", async () => {
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(created());
    renderAt("/connect/gmail", routes);
    fill(`  ${ADDRESS} `, " abcd efgh\tijkl\nmnop ");
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await screen.findByText("Sources page");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ address: ADDRESS, appPassword: COMPACT });
  });

  it("a full connect lands on Sources and names the sectors the gateway created", async () => {
    vi.spyOn(api, "googleOnboard").mockResolvedValue(created());
    renderAt("/connect/gmail", routes);
    fill();
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    expect(await screen.findByText("Google (app password) connected: Mail, Calendar and Contacts.")).toBeTruthy();
    expect(screen.getByText("Sources page")).toBeTruthy();
  });
});

describe("each refusal shows its own words", () => {
  // Distinct invented sentences per answer: the property is that each one's OWN words are drawn,
  // verbatim, and no other's. MUTATION: in refusal() replace `our: err.message` with a fixed sentence
  // → red on every row.
  const answers: [number, string, string][] = [
    [422, "app_password_refused", "Refused: five causes, most likely first (invented words A)."],
    [409, "another_address", "Another Google address is connected already (invented words B)."],
    [502, "google_unreachable", "Google's calendar server did not answer (invented words C)."],
    [502, "google_unreadable", "Google's contacts server answered unreadably (invented words D)."],
  ];
  for (const [status, code, words] of answers) {
    it(`${status} ${code}: the gateway's sentence, and its code to search for`, async () => {
      vi.spyOn(api, "googleOnboard").mockRejectedValue(refused(status, code, words));
      renderAt("/connect/gmail", routes);
      fill();
      fireEvent.click(screen.getByRole("button", { name: CTA }));
      expect(await screen.findByText(words)).toBeTruthy();
      const literal = screen.getByText(code);
      expect(literal.tagName.toLowerCase()).toBe("code");
      for (const [, , other] of answers) if (other !== words) expect(screen.queryByText(other)).toBeNull();
    });
  }

  it("the gateway's own shape refusal seals the password field with its words", async () => {
    const words = "This is not a Google app password, so Postern did not send it anywhere (invented).";
    vi.spyOn(api, "googleOnboard").mockRejectedValue(refused(422, "not_an_app_password", words));
    renderAt("/connect/gmail", routes);
    fill();
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    expect(await screen.findByText(words)).toBeTruthy();
    expect(pwInput().getAttribute("aria-invalid")).toBe("true");
  });

  // MUTATION: render a fixed "Google refused it." instead of `r.message` in ConnectResult → red.
  it("each sector Google refused is named with its own words, and the way round it is one click", async () => {
    const cal = "Google refused the app password for calendar (invented words E).";
    const con = "Google refused the app password for contacts (invented words F).";
    vi.spyOn(api, "googleOnboard").mockResolvedValue(
      created({
        connectors: [{ connectionId: "gm-mail", sector: "mail", status: "active" }],
        refused: [
          { sector: "calendar", message: cal },
          { sector: "contacts", message: con },
        ],
      }),
    );
    renderAt("/connect/gmail", routes);
    fill();
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    expect(await screen.findByText(cal)).toBeTruthy();
    expect(screen.getByText(con)).toBeTruthy();
    // Not a toast that is gone in seconds: the screen stays, and says which sector is not connected.
    expect(screen.queryByText("Sources page")).toBeNull();
    expect(screen.getAllByText("not connected")).toHaveLength(2);
    const way = screen.getByRole("link", { name: "Connect calendar and contacts with Google sign-in →" });
    expect(way.getAttribute("href")).toBe("/connect/google");
  });
});

describe("the same-account question blocks until it is answered", () => {
  const signInCalendar = conn({
    connectionId: "g-cal",
    provider: "google",
    sector: "calendar",
    credentialId: "cred-g",
  });

  // MUTATION: drop `mustAnswer` from the submit button's `disabled` AND from onSubmit's guard → red.
  it("nothing is sent until the person says whether it is the same Google account", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([signInCalendar]);
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(created());
    const { container } = renderAt("/connect/gmail", routes);
    expect(await screen.findByText("Google sign-in already reads Calendar here")).toBeTruthy();
    fill();

    const button = screen.getByRole("button", { name: CTA }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText("Answer the question above first.")).toBeTruthy();
    // Enter in a field submits the form whatever the button says: the guard must hold there too.
    fireEvent.submit(container.querySelector("form")!);
    await new Promise((r) => setTimeout(r, 0));
    expect(send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText(/No, another Google account/));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({ address: ADDRESS, appPassword: COMPACT, otherSignIn: "another-account" });
  });

  it("'the same account' sends leave-out, and the way to move the sector links the sign-in connection", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([signInCalendar]);
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(created({ leftOut: ["calendar"] }));
    renderAt("/connect/gmail", routes);
    await screen.findByText("Google sign-in already reads Calendar here");
    const move = screen.getByRole("link", { name: "Manage Google sign-in · Calendar →" });
    expect(move.getAttribute("href")).toBe("/sources/g-cal");
    fill();
    fireEvent.click(screen.getByLabelText(/Yes, the same account/));
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({ address: ADDRESS, appPassword: COMPACT, otherSignIn: "leave-out" });
    expect(await screen.findByText("left to Google sign-in")).toBeTruthy();
  });

  // The backstop: the list this screen read was older than the gateway's answer.
  it("when the gateway asks (409), the question appears with ITS sectors and blocks the next send", async () => {
    const send = vi
      .spyOn(api, "googleOnboard")
      .mockRejectedValueOnce(
        refused(409, "signed_in_overlap", "Google sign-in already reads contacts here (invented).", {
          sectors: ["contacts"],
        }),
      )
      .mockResolvedValueOnce(created());
    const { container } = renderAt("/connect/gmail", routes);
    fill();
    fireEvent.click(screen.getByRole("button", { name: CTA }));

    expect(await screen.findByText("Google sign-in already reads Contacts here")).toBeTruthy();
    expect(screen.getByText(/Postern did not keep the app password/)).toBeTruthy();
    expect(pwInput().value).toBe("");
    fill();
    expect((screen.getByRole("button", { name: CTA }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(container.querySelector("form")!);
    await new Promise((r) => setTimeout(r, 0));
    expect(send).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText(/No, another Google account/));
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1][0]).toEqual({ address: ADDRESS, appPassword: COMPACT, otherSignIn: "another-account" });
  });
});

describe("'use the stored password' sends no password", () => {
  const gmailMail = conn({ connectionId: "gm-mail", provider: "gmail", sector: "mail", credentialId: "cred-gm" });

  // MUTATION: add `appPassword: password` (or the address) to the body onStored sends → red.
  it("a Gmail connection from before adds calendar and contacts in one action, with no password field touched", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([gmailMail]);
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(
      created({
        connectors: [
          { connectionId: "gm-cal", sector: "calendar", status: "active" },
          { connectionId: "gm-con", sector: "contacts", status: "active" },
        ],
      }),
    );
    renderAt("/connect/gmail", routes);
    const add = await screen.findByRole("button", { name: "Add calendar and contacts" });
    // Fix round F6: the connection is named as Sources names it, never "Gmail". MUTATION: restore
    // "Your Gmail connection’s app password…" → RED.
    expect(screen.getByText(/^Your Google \(app password\) connection can also read calendar and contacts\. No new password needed\.$/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Gmail/);
    // Something typed in the other form must still not travel with this action.
    fill();
    fireEvent.click(add);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({ useStoredPassword: true });
    const sent = JSON.stringify(send.mock.calls);
    expect(sent).not.toContain(COMPACT);
    expect(sent).not.toContain("appPassword");
    expect(sent).not.toContain(ADDRESS);
    expect(await screen.findByText("Google (app password) connected: Calendar and Contacts.")).toBeTruthy();
  });

  it("offers only what the stored password does not read yet, and nothing once it reads all three", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([
      gmailMail,
      conn({ connectionId: "gm-cal", provider: "gmail", sector: "calendar", credentialId: "cred-gm" }),
    ]);
    renderAt("/connect/gmail", routes);
    expect(await screen.findByRole("button", { name: "Add contacts" })).toBeTruthy();
    cleanup();

    vi.mocked(api.listConnectors).mockResolvedValue([
      gmailMail,
      conn({ connectionId: "gm-cal", provider: "gmail", sector: "calendar", credentialId: "cred-gm" }),
      conn({ connectionId: "gm-con", provider: "gmail", sector: "contacts", credentialId: "cred-gm" }),
    ]);
    renderAt("/connect/gmail", routes);
    expect(await screen.findByRole("button", { name: "Connect with a new app password" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Add / })).toBeNull();
  });

  it("the stored path asks the same-account question too, and sends the answer", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([
      gmailMail,
      conn({ connectionId: "g-con", provider: "google", sector: "contacts", credentialId: "cred-g" }),
    ]);
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(created({ leftOut: ["contacts"] }));
    renderAt("/connect/gmail", routes);
    await screen.findByText("Google sign-in already reads Contacts here");
    expect((screen.getByRole("button", { name: "Add calendar and contacts" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Yes, the same account/));
    const add = screen.getByRole("button", { name: "Add calendar" });
    fireEvent.click(add);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({ useStoredPassword: true, otherSignIn: "leave-out" });
  });

  it("a stored-path refusal shows the gateway's words under that action", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([gmailMail]);
    const words = "Google no longer accepts the stored app password (invented words G).";
    vi.spyOn(api, "googleOnboard").mockRejectedValue(refused(422, "app_password_refused", words));
    renderAt("/connect/gmail", routes);
    fireEvent.click(await screen.findByRole("button", { name: "Add calendar and contacts" }));
    expect(await screen.findByText(words)).toBeTruthy();
  });
});

describe("one Google account by app password at a time", () => {
  it("is said where a second would be tried, and replacing needs an explicit yes", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([
      conn({ connectionId: "gm-mail", provider: "gmail", sector: "mail", credentialId: "cred-gm" }),
    ]);
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(created());
    renderAt("/connect/gmail", routes);
    expect(await screen.findByText(/^One Google account at a time connects by app password\./)).toBeTruthy();
    // The case a second account would hit, and the way round it.
    expect(screen.getByText(/For another account, disconnect this one first, or use Google sign-in\./)).toBeTruthy();
    fill();
    const replace = screen.getByRole("button", { name: "Connect with a new app password" }) as HTMLButtonElement;
    expect(replace.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Yes, replace the stored app password."));
    fireEvent.click(replace);
    await waitFor(() => expect(send).toHaveBeenCalledWith({ address: ADDRESS, appPassword: COMPACT }));
  });
});

describe("Google sign-in stays reachable", () => {
  // MUTATION: drop `<OtherPath def={def} />` from GoogleAppPasswordForm → red.
  it("the app-password screen links Google sign-in, says when to take it, and the link lands there", async () => {
    renderAt("/connect/gmail", routes);
    expect(
      screen.getByText(
        /^Google does not promise app passwords for calendar and contacts\. If it stops working there, or your account cannot make one, use Google sign-in\./,
      ),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "Connect with Google sign-in →" });
    expect(link.getAttribute("href")).toBe("/connect/google");
    fireEvent.click(link);
    expect(await screen.findByText("Register your app")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save & sign in with Google" })).toBeTruthy();
  });

  it("and the sign-in screen links back to the app password, the first path", () => {
    renderAt("/connect/google", routes);
    const back = screen.getByRole("link", { name: "Connect with an app password →" });
    expect(back.getAttribute("href")).toBe("/connect/gmail");
  });
});

describe("the screen cannot be taken for a Google sign-in", () => {
  it("the steps come first, the label and one ink line warn off the Google password", () => {
    const { container } = renderAt("/connect/gmail", routes);
    const steps = container.querySelector('[class*="steps"]')!;
    const form = container.querySelector("form")!;
    // Steps before the form, in document order.
    expect(steps.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByLabelText(PW_LABEL).getAttribute("type")).toBe("password");
    expect(screen.getByText(/^This is not a Google sign-in\. Never enter your Google password here\.$/)).toBeTruthy();
  });
});

// Truth 10 of the cut list: a work or school account may not be able to make an app password. The
// claim "your account cannot make one" stays on its line; which accounts, is its folded proof.
// MUTATION: drop `why` from the gmail otherPath → RED (no mark). Render the note inline → RED (it shows
// on load).
describe("the other way's proof is folded under its claim", () => {
  it("names work or school accounts in a fold that is closed on load and opens by the person", () => {
    renderAt("/connect/gmail", routes);
    const mark = screen.getByRole("button", { name: "Why? which accounts cannot make one" });
    expect(mark.textContent).toBe("Why?");
    expect(mark.getAttribute("aria-expanded")).toBe("false");
    const note = document.getElementById(mark.getAttribute("aria-controls")!)!;
    expect(note.hidden).toBe(true);
    expect(note.textContent).toMatch(/A work or school administrator can turn app passwords off/);
    expect(note.textContent).toMatch(/Advanced Protection/);
    // The mark sits on the claim's own line.
    expect(mark.closest("p")!.textContent).toMatch(/your account cannot make one/);
    fireEvent.click(mark);
    expect(note.hidden).toBe(false);
  });
});

// Acceptance 8, "no control that cannot act": when Google sign-in reads every sector the stored
// password could add, "Add …" was drawn disabled for good, beside its excuse.
// MUTATION: render the Add button (disabled) when `storedAdds` is empty → RED.
describe("the stored-password action is drawn only when it can add something", () => {
  it("leaves only the state when sign-in reads everything it could add, and brings the button back on another answer", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([
      conn({ connectionId: "gm-mail", provider: "gmail", sector: "mail", credentialId: "cred-gm" }),
      signInCal,
      signInCon,
    ]);
    renderAt("/connect/gmail", routes);
    await screen.findByText("Google sign-in already reads Calendar and Contacts here");
    fireEvent.click(screen.getByLabelText(/Yes, the same account/));
    expect(screen.getByText(/so there is nothing to add\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Add / })).toBeNull();
    fireEvent.click(screen.getByLabelText(/No, another Google account/));
    expect(screen.getByRole("button", { name: "Add calendar and contacts" })).toBeTruthy();
    expect(screen.queryByText(/so there is nothing to add\./)).toBeNull();
  });
});

// The sign-in side of the same question: said before the consent, so the paused rows are no surprise.
describe("the Google sign-in screen forewarns what it will start paused", () => {
  // MUTATION: make useSignInWouldHold return [] → red.
  it("names the sectors an app password already reads", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([
      conn({ connectionId: "gm-cal", provider: "gmail", sector: "calendar", credentialId: "cred-gm" }),
      conn({ connectionId: "gm-con", provider: "gmail", sector: "contacts", credentialId: "cred-gm" }),
    ]);
    renderAt("/connect/google", routes);
    expect(
      await screen.findByText(/^An app password already reads Calendar and Contacts here, so sign-in starts them paused\./),
    ).toBeTruthy();
    expect(screen.getByText(/Resume them for another account; for the same account, disconnect one\./)).toBeTruthy();
  });

  // Truth 12: the same account by both ways gives every item twice. On this screen it is the folded
  // reason of "starts them paused". MUTATION: drop the FoldedNote from heldText → RED.
  it("folds why sign-in starts paused, under that claim", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([
      conn({ connectionId: "gm-cal", provider: "gmail", sector: "calendar", credentialId: "cred-gm" }),
    ]);
    renderAt("/connect/google", routes);
    const mark = await screen.findByRole("button", { name: "Why? sign-in starts paused" });
    const note = document.getElementById(mark.getAttribute("aria-controls")!)!;
    expect(note.hidden).toBe(true);
    expect(note.textContent).toMatch(/gives an agent every item twice/);
    fireEvent.click(mark);
    expect(note.hidden).toBe(false);
  });

  it("leaves out a sector sign-in already runs (the person answered before), and says nothing with no app password", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([
      conn({ connectionId: "gm-cal", provider: "gmail", sector: "calendar", credentialId: "cred-gm" }),
      conn({ connectionId: "gm-con", provider: "gmail", sector: "contacts", credentialId: "cred-gm" }),
      conn({ connectionId: "g-cal", provider: "google", sector: "calendar", credentialId: "cred-g", status: "active" }),
    ]);
    renderAt("/connect/google", routes);
    expect(await screen.findByText(/already reads Contacts here, so sign-in starts it paused/)).toBeTruthy();
    cleanup();

    vi.mocked(api.listConnectors).mockResolvedValue([]);
    renderAt("/connect/google", routes);
    await screen.findByText("Register your app");
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/already reads/)).toBeNull();
  });
});

describe("a refusal keeps the gateway's words, whatever answered", () => {
  // An answer with no code (the loopback guard, the cross-site guard, a crash) has only its sentence.
  // MUTATION: in refusal() set the uncoded `their` to "" → red on every row.
  for (const [status, words] of [
    [403, "This route answers on loopback only (invented words H)."],
    [415, "A request body must be declared application/json (invented words I)."],
    [500, "Something broke inside the gateway (invented words J)."],
  ] as const) {
    it(`${status} with no code: the gateway's sentence is on the screen, through the real client`, async () => {
      gatewayAnswers(status, { error: words });
      renderAt("/connect/gmail", routes);
      fill();
      fireEvent.click(screen.getByRole("button", { name: CTA }));
      expect(await screen.findByText(words)).toBeTruthy();
      expect(screen.getByText("Postern could not connect it.")).toBeTruthy();
    });
  }

  // MUTATION: in refusal() return `{ our: "", their: "" }` for a failure that is not a RestError → red.
  it("a network failure says the gateway did not answer, with the cause", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("NetworkError when attempting to fetch (invented)"));
    renderAt("/connect/gmail", routes);
    fill();
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    expect(await screen.findByText("Couldn’t reach the gateway.")).toBeTruthy();
    expect(screen.getByText("NetworkError when attempting to fetch (invented)")).toBeTruthy();
    expect(pwInput().value).toBe("");
  });
});

describe("the shape rule takes what a paste really carries", () => {
  // A copy from a web page can carry non-breaking spaces between the groups.
  // MUTATION: narrow `\s` in the shape rule to `[ \t\r\n]` → red.
  it("non-breaking spaces between the groups are accepted and sent as sixteen letters", async () => {
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(created());
    renderAt("/connect/gmail", routes);
    fill(ADDRESS, "abcd\u00a0efgh\u00a0ijkl\u00a0mnop");
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({ address: ADDRESS, appPassword: COMPACT });
  });
});

describe("one request at a time", () => {
  // The button is disabled while busy, but Enter in a field submits the form whatever the button says.
  // MUTATION: drop `busy !== null ||` from onSubmit's guard → red (two requests).
  it("Enter pressed twice while Google is checking sends one request", async () => {
    let settle!: (r: GoogleOnboardResult) => void;
    const send = vi.spyOn(api, "googleOnboard").mockImplementation(
      () => new Promise<GoogleOnboardResult>((r) => (settle = r)),
    );
    const { container } = renderAt("/connect/gmail", routes);
    fill();
    const form = container.querySelector("form")!;
    fireEvent.submit(form);
    await screen.findByText("Checking with Google…");
    fireEvent.submit(form);
    await new Promise((r) => setTimeout(r, 0));
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => settle(created()));
    await screen.findByText("Sources page");
  });
});

describe("after a connect", () => {
  // MUTATION: drop `invalidateConnectors()` after the answer → red (the list is not asked again).
  it("the connection list is asked again, so the screen shows what the gateway now holds", async () => {
    vi.spyOn(api, "googleOnboard").mockResolvedValue(
      created({ connectors: [{ connectionId: "gm-mail", sector: "mail", status: "active" }], leftOut: ["calendar"] }),
    );
    vi.mocked(api.listConnectors).mockResolvedValue([signInCal]);
    renderAt("/connect/gmail", routes);
    await screen.findByText("Google sign-in already reads Calendar here");
    const before = vi.mocked(api.listConnectors).mock.calls.length;
    fill();
    fireEvent.click(screen.getByLabelText(/Yes, the same account/));
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await screen.findByText("left to Google sign-in");
    await waitFor(() => expect(vi.mocked(api.listConnectors).mock.calls.length).toBeGreaterThan(before));
  });

  // MUTATION: remove the "Go to Sources" link from ConnectResult → red.
  it("a connect that stays on the screen still has the way on to Sources", async () => {
    vi.spyOn(api, "googleOnboard").mockResolvedValue(
      created({
        connectors: [{ connectionId: "gm-mail", sector: "mail", status: "active" }],
        refused: [{ sector: "calendar", message: "Calendar refused (invented words K)." }],
      }),
    );
    renderAt("/connect/gmail", routes);
    fill();
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await screen.findByText("Calendar refused (invented words K).");
    const on = screen.getByRole("link", { name: "Go to Sources" });
    expect(on.getAttribute("href")).toBe("/sources");
    fireEvent.click(on);
    expect(await screen.findByText("Sources page")).toBeTruthy();
  });
});

describe("an answer covers only the sectors the question named when it was given", () => {
  // MUTATION: drop `setAnswer(null)` where the gateway asks again → red: the old answer stays checked.
  it("when the gateway asks again about the same sectors, the answer is asked again", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([signInCal]);
    const send = vi
      .spyOn(api, "googleOnboard")
      .mockRejectedValueOnce(
        refused(409, "signed_in_overlap", "Google sign-in already reads calendar here (invented).", {
          sectors: ["calendar"],
        }),
      );
    renderAt("/connect/gmail", routes);
    await screen.findByText("Google sign-in already reads Calendar here");
    fill();
    fireEvent.click(screen.getByLabelText(/No, another Google account/));
    fireEvent.click(screen.getByRole("button", { name: CTA }));
    await screen.findByText(/Postern did not keep the app password/);
    expect((screen.getByLabelText(/No, another Google account/) as HTMLInputElement).checked).toBe(false);
    fill();
    expect((screen.getByRole("button", { name: CTA }) as HTMLButtonElement).disabled).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  // The background refresh can add a sector between the answer and the send. The answer was given for
  // Calendar; it must not travel for Contacts too.
  // MUTATION: keep the answer whatever the sectors (`answer = given?.answer ?? null`) → red.
  it("when the refreshed list adds a sector, the question is asked again before anything is sent", async () => {
    const list = vi.mocked(api.listConnectors);
    list.mockResolvedValue([signInCal]);
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(created());
    const qc = renderWithClient();
    await screen.findByText("Google sign-in already reads Calendar here");
    fireEvent.click(screen.getByLabelText(/No, another Google account/));

    list.mockResolvedValue([signInCal, signInCon]);
    await act(async () => {
      await qc.invalidateQueries();
    });
    await screen.findByText("Google sign-in already reads Calendar and Contacts here");
    expect((screen.getByLabelText(/No, another Google account/) as HTMLInputElement).checked).toBe(false);
    fill();
    const button = screen.getByRole("button", { name: CTA }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await new Promise((r) => setTimeout(r, 0));
    expect(send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText(/No, another Google account/));
    fireEvent.click(button);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({ address: ADDRESS, appPassword: COMPACT, otherSignIn: "another-account" });
  });
});

// B1 (review of the Console piece): "Add contacts" must leave a calendar the person paused paused. The
// gateway owns that (google2's second review fixes it there, with its own DB test). What the screen owes
// is to show the gateway's answer as served: a sector that comes back paused is shown paused, and is
// never folded into "connected". These mock the FIXED gateway's answer in both forms it may take, so
// they run now and need no marker; each fails on the Console mutation named beside it.
describe("B1: after 'Add contacts', a paused calendar is shown paused", () => {
  const gmailMail = conn({ connectionId: "gm-mail", provider: "gmail", sector: "mail", credentialId: "cred-gm" });
  const pausedCal = conn({
    connectionId: "gm-cal",
    provider: "gmail",
    sector: "calendar",
    credentialId: "cred-gm",
    status: "paused",
  });

  // MUTATION: drop `&& allRunning` from the all-connected branch in send() → red (a "connected" toast
  // names Calendar, and the screen moves on as if it ran).
  it("the gateway answers with the calendar still paused: the screen stays and says paused", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([gmailMail, pausedCal]);
    const send = vi.spyOn(api, "googleOnboard").mockResolvedValue(
      created({
        connectors: [
          { connectionId: "gm-cal", sector: "calendar", status: "paused" },
          { connectionId: "gm-con", sector: "contacts", status: "active" },
        ],
      }),
    );
    renderAt("/connect/gmail", routes);
    fireEvent.click(await screen.findByRole("button", { name: "Add contacts" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith({ useStoredPassword: true }));
    expect(await screen.findByText("paused")).toBeTruthy();
    expect(screen.queryByText("Sources page")).toBeNull();
    expect(screen.queryByText(/connected: .*Calendar/)).toBeNull();
  });

  it("the gateway answers with contacts only: the toast names contacts only", async () => {
    vi.mocked(api.listConnectors).mockResolvedValue([gmailMail, pausedCal]);
    vi.spyOn(api, "googleOnboard").mockResolvedValue(
      created({ connectors: [{ connectionId: "gm-con", sector: "contacts", status: "active" }] }),
    );
    renderAt("/connect/gmail", routes);
    fireEvent.click(await screen.findByRole("button", { name: "Add contacts" }));
    expect(await screen.findByText("Google (app password) connected: Contacts.")).toBeTruthy();
  });
});
